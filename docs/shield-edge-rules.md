# Shield edge rules

Shield pin/block directives are authored in the SBOM API (remediations)
and enforced on every UNPKG serving surface before any cache lookup:

| Surface | Rules source |
| --- | --- |
| `unpkg.com` / `www.unpkg.com` (unpkg-www) | Workers KV `shield:edge-rules:v1` (`SHIELD_RULES` binding) |
| `esm.unpkg.com` (unpkg-esm) | same KV namespace/key |
| `app.unpkg.com` (unpkg-app) | same KV namespace/key |
| files origin (unpkg-files, public) | polls the API's authenticated `GET /edge/rules` feed |

The matcher is shared (`packages/unpkg-worker/src/lib/shield.ts`) and is
the TypeScript half of a contract whose Python half lives in the SBOM
API (`app/services/edge_matching.py`). Both must pass every case in
`packages/unpkg-www/test/fixtures/edge_match_conformance.json` (mirrored
in the API repo). The contract rules are documented in the shield.ts
module header; the load-bearing ones:

- A **global block** (`domains` containing `"*"`) matches every request,
  including requests with no `Referer`/`Origin`, and beats any
  domain-specific pin. Domain-scoped rules and global pins still require
  a usable host. A missing, `null`, empty or non-list `domains` covers
  **nothing** — global scope always needs an explicit `["*"]`.
- `from: ["*"]` blocks/pins **every version**, including versions
  published after the rule was created. Exact versions match exactly.
  An empty `from` matches nothing.
- Paths are percent-decoded before matching, exactly as the handlers
  decode them before serving.
- A pin never rewrites into a version that a block covering the host
  would stop (pin-target re-check).
- A pin whose `to` is not an exact semver version (`latest`, `*`, `^2`,
  …) is ignored at the edge (the API also rejects it with 400).
- A pin never rewrites a path whose decoded tail contains a dot segment
  (`..%2F`, `%252e%252e`, `..%5C`, …): the requested version is blocked
  instead, because the rewritten URL could resolve into another package.
  Rewrite tails are re-encoded per segment, and every surface re-parses
  the rewritten URL and blocks unless it still names the same package at
  the pin target.

### Domain rules and transitive imports

Domain scope is decided from the request's `Referer` (then `Origin`).
That makes domain-scoped pins/blocks apply to the **top-level** loads a
customer page makes (`<script src>`, `import` from the page itself).
Modules served by esm.unpkg.com and unpkg.com `?module` import their
dependencies by URL, and the browser sends those transitive requests
with the importing module's URL as `Referer` (`esm.unpkg.com` /
`unpkg.com`), not the customer's page. Domain-scoped rules therefore do
**not** apply to transitive dependencies; **global** rules (`domains:
["*"]`) do, because they match every host (and hostless requests, for
blocks). Use a global block for a takedown that must also cover
transitive imports.
- Feed/KV failures fail open: stale rules are kept, and an unconfigured
  surface serves plain UNPKG. Copies already in browser/downstream
  caches (up to a year, `immutable` on esm) cannot be revoked by a rule.

## Files origin configuration

The origin has no KV binding. Enforcement there is gated on two Fly
secrets (never committed):

- `SHIELD_RULES_URL` — the API's edge-rules feed URL
- `SHIELD_EDGE_API_KEY` — the API's edge API key (bearer)

Unset means the origin serves without Shield enforcement (logged once
at startup of the check path). Set them on both production and staging
apps when rolling out; removing them is the origin-side rollback.

Feed behaviour on the origin: only the process's first fetch is awaited
on the request path (bounded at 2s). After any failed fetch (wrong key,
HTTP error, timeout, payload over 5 MB, newer schema) the origin makes no
further attempt for one refresh interval (`refresh_s`, default 30s), so
a feed outage costs one request and one log line per interval per
machine, never one per request. There is no max stale age: while the
feed is down, the last good rules keep enforcing (see Rollback).

## Pre-deploy checklist (deploy gate)

Before deploying the API change that makes `from_version='*'` an
all-versions rule, run both queries against production and review every
row. Before this change such rows were inert (they matched only the
literal path token `@*`); after it they pin/block **every** version.

```sql
-- Active directives that become all-versions rules on deploy.
SELECT id, package_name, domain_id, action, to_version, source, created_at
FROM remediations
WHERE status = 'active' AND from_version = '*';

-- Intel rows that could feed '*' into automated pins (auto/incident
-- paths now skip '*', but confirm nothing relies on it).
SELECT count(*) FROM known_incidents
WHERE version = '*' OR affected_versions::text LIKE '%"*"%';
```

Expire (roll back) any row from the first query that was not meant as an
all-versions directive **before** deploying. The deploy is blocked until
both results have been reviewed.

## Rollback

**Order matters.** First stop new all-versions rows from being created:
revert the data-platform frontend default (`from_version: '*'` on the
manual pin forms) before rolling back anything else, or new
all-versions rows keep appearing while you roll back.

1. **Rule-level (fastest):** roll back / delete the remediation in the
   API. The write-through KV publish plus the reconciler (every ~60s,
   `EDGE_KV_RECONCILE_INTERVAL`) remove it from KV; workers pick the
   change up on their next refresh (`EDGE_FEED_REFRESH_S=300` → payload
   `refresh_s`, jittered ±1/6, so ~4–6 minutes). End to end, expect up
   to ~60s + ~4–6 min before every worker isolate has the change. The
   block response is `no-store`, so no cache purge is needed for the
   block itself.
   - **Files origin while the feed is down:** a rule-level rollback does
     not reach the origin (it keeps its last good rules; there is no max
     stale age). Unset `SHIELD_RULES_URL` / `SHIELD_EDGE_API_KEY` on the
     Fly app(s) and restart the machines.
   - **`'*'` rows:** list active `from_version = '*'` rows (first query
     in the pre-deploy checklist) and expire/roll back each one that
     should not be an all-versions rule. A code rollback alone leaves
     them in the DB, where a later redeploy reactivates them.
2. **Surface-level:** remove the `SHIELD_RULES` KV binding from a
   worker's `wrangler.json` and redeploy it (or unset the origin
   secrets above) to disable Shield on that surface only. For esm and
   app, remove the `kv_namespaces` entry from **both** the production
   block and the `env.staging` block.
3. **Code-level:** revert the Shield commit(s) and redeploy workers /
   origin. Rules in KV/feed are inert for older workers except that
   older matchers treat `from: ["*"]` as a literal version token and
   require a host for global blocks — i.e. a code rollback also rolls
   back hostless/all-versions enforcement, so prefer rule-level
   rollback during an incident.

**Caches.** Blocks are `no-store` and need no purge. Pinned substitute
bytes are `no-store` to browsers; the edge entry for the clean version is
keyed by the clean URL and is harmless. But 200 responses for a blocked
version that were cached **before** the takedown remain in
`caches.default` and become reachable again the moment Shield is
disabled on a surface. No purge is part of this change; a real takedown
should be accompanied by a cache purge (or a cache-generation bump) for
the affected package so a later rollback cannot re-expose those bytes.

## Known limitations / accepted risks

These are deliberate current behaviour, not bugs. Review them before you
rely on the feature.

- **Manual UI pins default to all versions.** The data-platform manual
  pin forms send `from_version: '*'`, so a pin created from the UI covers
  every version of the package, including future ones, unless the
  operator narrows it. This is intended for now. Check the `from` scope
  of any manual pin before relying on it. To stop new all-versions rows
  during an incident, see the order in Rollback.
- **Expiry and removal reuse the same ruleset version.** When a rule
  expires or is removed, the reconciler republishes the ruleset with the
  same version `v`. Workers and the origin accept an equal-`v` payload,
  and KV is eventually consistent, so a lagging replica can briefly
  re-apply an expired or removed rule until every reader has the new
  payload.
- **Fly origin cold start fails open for concurrent requests.** Only the
  first request after a process starts waits for the feed fetch. Requests
  that arrive while that fetch is in flight do not wait, and are served
  without enforcement for up to the fetch timeout (2s).
- **No max stale age on the origin.** While the feed is unreachable the
  origin keeps enforcing its last good rules indefinitely. See
  [Files origin configuration](#files-origin-configuration) and the
  files-origin note under [Rollback](#rollback).
