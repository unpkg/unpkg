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

- A **global block** (`domains: ["*"]` or absent) matches every request,
  including requests with no `Referer`/`Origin`, and beats any
  domain-specific pin. Domain-scoped rules and global pins still require
  a usable host.
- `from: ["*"]` blocks/pins **every version**, including versions
  published after the rule was created. Exact versions match exactly.
  An empty `from` matches nothing.
- Paths are percent-decoded before matching, exactly as the handlers
  decode them before serving.
- A pin never rewrites into a version that a block covering the host
  would stop (pin-target re-check).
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

## Rollback

1. **Rule-level (fastest):** roll back / delete the remediation in the
   API. The write-through KV publish plus the 60s reconciler remove it
   from KV; workers pick the change up within their refresh TTL
   (payload `refresh_s`, clamped 15–600s). The block response is
   `no-store`, so no cache purge is needed for the block itself.
2. **Surface-level:** remove the `SHIELD_RULES` KV binding from a
   worker's `wrangler.json` and redeploy it (or unset the origin
   secrets above) to disable Shield on that surface only.
3. **Code-level:** revert the Shield commit(s) and redeploy workers /
   origin. Rules in KV/feed are inert for older workers except that
   older matchers treat `from: ["*"]` as a literal version token and
   require a host for global blocks — i.e. a code rollback also rolls
   back hostless/all-versions enforcement, so prefer rule-level
   rollback during an incident.
