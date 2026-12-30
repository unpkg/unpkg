
/**
 * Shield version pinning/blocking, shared by every UNPKG serving surface
 * (www, esm, app workers via the SHIELD_RULES KV binding; the files
 * origin via the authenticated HTTPS edge-rules feed).
 *
 * This module is the TypeScript half of the Shield<->unpkg edge contract.
 * The Python half lives in the SBOM API's `app/services/edge_matching.py`.
 * Both implementations MUST agree on every case in
 * `test/fixtures/edge_match_conformance.json` — that fixture file is the
 * executable contract. Contract rules (do not change without updating the
 * fixtures AND both implementations):
 *
 * 1. Package names compare case-insensitively (lowercased on both sides).
 * 2. Versions match EXACTLY, or `from: ["*"]` matches every version of
 *    the package — including versions published after the rule was
 *    created (all-versions takedown; no server-side expansion or
 *    re-expansion needed). No semver ranges at the edge. Range/tag URLs
 *    resolve to exact versions via short-lived redirects before the swap,
 *    except an all-versions rule also matches the tag token itself. An
 *    empty/absent `from` matches NOTHING (explicit "*" is required, so a
 *    malformed legacy rule can never widen into a package-wide block).
 * 3. Domains: exact match or parent-domain suffix match
 *    (`app.example.com` matches `example.com`, but `evilexample.com`
 *    does not). `"*"` matches everything. A missing, `null`, empty or
 *    non-list `domains` covers NOTHING: global scope requires an explicit
 *    `["*"]`, so a publisher regression or hand-edited KV value can never
 *    widen a scoped rule into an internet-wide, hostless takedown.
 * 4. `Referer` is primary; the `Origin` header is the fallback. A GLOBAL
 *    block (domains containing "*") matches with neither header present
 *    — a takedown must not be evadable by omitting Referer. Every other
 *    rule (domain-scoped pin/block, and global pin) still requires a
 *    usable host: neither header -> no match for those (fail-open).
 * 5. Actions: `pin` (default when absent) rewrites to `to`; `block`
 *    serves a static 403 stub. A pin whose `to` is not an exact semver
 *    version (e.g. "latest", "*", "^2") is ignored: a non-exact target
 *    would redirect back into a `from: ["*"]` pin forever. Unknown actions are IGNORED (fail-open),
 *    so the feed can introduce new actions without breaking older
 *    workers. Unknown fields are likewise ignored.
 * 6. Precedence among rules covering the same package+version: a global
 *    block beats everything (including a domain-specific pin — a
 *    takedown has no per-domain escape hatch). Otherwise the rule with
 *    the most specific domain match for the requesting host wins (a
 *    matching named domain beats `*`; a longer matching domain beats a
 *    shorter parent domain; a rule's specificity is its strongest
 *    matching domain). At equal specificity, `block` beats `pin`.
 *    Remaining ties keep feed order. A winning pin's target version is
 *    re-checked: if any block covering this host (global blocks cover
 *    every host) matches the target, the request is blocked instead of
 *    rewritten. Matchers apply precedence themselves, so decisions do
 *    not depend on publisher ordering.
 * 7. The pathname is percent-decoded before matching, exactly as the
 *    request handlers decode it before resolving/serving, so encoded
 *    spellings (`/pkg%401.0.0/`, `/pkg@1.0.%30/`, `/%40scope%2Fpkg@…`)
 *    cannot slip past the matcher. Undecodable pathnames fall back to
 *    the raw spelling, mirroring the handlers.
 * 8. Pin rewrite safety: if the decoded path tail (after `/pkg@version`)
 *    contains a dot segment (".", "..", "%2e", ".%2e", "%2e.", "%2e%2e",
 *    case-insensitive; segments split on "/" and "\"), the pin does NOT
 *    rewrite and the requested version is blocked instead — a rewrite
 *    could otherwise resolve into a different package. Tail segments are
 *    re-encoded (encodeURIComponent per "/" segment) when building the
 *    rewrite location, so decoded `?`, `#`, `%`, `\` and spaces stay
 *    inside the filename. Surfaces additionally re-parse the rewritten URL
 *    and block unless it still names the same package at the pin target.
 *
 * Failure philosophy (stated in both repos):
 *     The edge degrades to plain unpkg; the API degrades to human review.
 *
 * Correctness notes for the rules cache:
 * - Refresh is time-based (jittered soft TTL), out-of-band via
 *   `context.waitUntil`: KV read latency can never add to response time.
 * - In-memory replacement is always safe because of the in-flight guard: a
 *   read that completes did so after the previous accept, so its server
 *   state is newer or equal. The version/hash comparison only skips
 *   redundant rebuilds — it is an optimization, not a correctness gate.
 * - TTLs use local fetch time only. Server timestamps are never compared
 *   against the worker clock for correctness.
 * - The Cache API put is guarded by `v` so a slow read cannot regress a
 *   newer DC-wide entry written by a fresher isolate.
 * - Payloads with a newer `schema` than supported are ignored entirely,
 *   so an API deploy can never confuse an older worker.
 * - KV reads are gated to ~1/soft-TTL/isolate even when KV is failing,
 *   so an outage can never turn request rate into billed reads.
 * - The SBOM API publishes the ruleset to Workers KV; workers read it
 *   from the `SHIELD_RULES` binding (same namespace/key on www, esm and
 *   app) and never contact the API. The files origin has no KV binding;
 *   it polls the API's authenticated HTTPS feed instead (see
 *   unpkg-files shield-origin) and enforces the same matcher.
 *   KV null reads as an empty ruleset (and is cached like any other
 *   result — null reads are billed), while a thrown or corrupt KV read
 *   is ignored: stale rules are kept and retried next TTL.
 * - Accepted memory is monotonic in `v`: KV is eventually consistent and
 *   may hand back an older version after a newer accept, so older `v`
 *   never replaces accepted state (the Cache API put is guarded the
 *   same way).
 * - The payload's `refresh_s` (when a finite number) re-centers the soft
 *   TTL (clamped 15..600s, jittered ±1/6), so the refresh/cost knob stays
 *   server-side. Absent `refresh_s` keeps this isolate's current TTL.
 *
 * Deliberate non-goals: enforcement events are NOT reported back to the
 * API (no beacons). The worker is pure local request rewriting; the only
 * outbound call it ever makes is the KV rules read. Firing visibility
 * comes from feed-change logs plus CDN request logs, joined
 * data-platform-side.
 */

/** Minimal structural surface of the SHIELD_RULES KVNamespace binding. */
export interface ShieldKV {
  get(key: string, type: "text"): Promise<string | null>;
}

/** Any worker env carrying the optional SHIELD_RULES KV binding. */
export interface ShieldEnv {
  SHIELD_RULES?: ShieldKV;
}

export type ShieldAction = "pin" | "block";

export interface ShieldRule {
  action: ShieldAction;
  from: Set<string>;
  to: string | null;
  domains: Set<string>;
  /**
   * Opaque API-provided references (remediation ids). Inert at runtime —
   * matching never reads them — but kept parsed so the rule shape stays
   * uniform across the feed, the worker, and the API-side simulator.
   */
  refs?: string[];
}

export type ShieldRulesMap = Map<string, ShieldRule[]>;

export type ShieldDecision =
  | { type: "none" }
  | {
      type: "rewrite";
      location: string;
      rule: ShieldRule;
      /** Requested package (lowercased) and version, for the block fallback. */
      pkg: string;
      version: string;
    }
  | { type: "block"; rule: ShieldRule; pkg: string; version: string };

const RULES_CACHE_KEY = new Request("https://shield-internal/rules");
const MAX_SUPPORTED_SCHEMA = 1;
// KV key for the ruleset. MUST match the backend's EDGE_KV_KEY.
const KV_RULES_KEY = "shield:edge-rules:v1";
// Jittered per isolate so DCs don't refresh in lockstep (thundering herd).
const SOFT_TTL_MIN_MS = 25_000;
const SOFT_TTL_MAX_MS = 35_000;
const HARD_TTL_MS = 3_600_000;
// Bounds for the server-driven refresh interval (payload `refresh_s`).
const REFRESH_MIN_S = 15;
const REFRESH_MAX_S = 600;

export interface ShieldDeps {
  cache: Cache;
  /** Test seam / override; production reads `env.SHIELD_RULES`. */
  kv?: ShieldKV;
}

function defaultDeps(): ShieldDeps {
  // `caches.default` is missing in @cloudflare/workers-types, and the
  // whole Cache API is absent outside a worker (tests, origin). A
  // miss-only stub keeps every caller fail-open instead of throwing.
  const cache = (
    typeof caches !== "undefined"
      ? // @ts-expect-error - see above
        (caches.default as Cache)
      : ({
          async match() { return undefined; },
          async put() {},
          async delete() { return false; },
        } as unknown as Cache)
  );
  return { cache };
}

let rulesMap: ShieldRulesMap | null = null;
let rulesVersion = 0;
let rulesHash = "";
let rulesFetchedAt = 0;
let lastRefreshAttempt = 0;
let softTtlMs = softenTtl(30);
let refreshInFlight: Promise<void> | null = null;

/** Test-only: reset module state between cases. */
export function __resetShieldStateForTests(): void {
  rulesMap = null;
  rulesVersion = 0;
  rulesHash = "";
  rulesFetchedAt = 0;
  lastRefreshAttempt = 0;
  softTtlMs = SOFT_TTL_MIN_MS;
  refreshInFlight = null;
}

/** Test-only: force the cached rules to look stale. */
export function __ageShieldRulesForTests(ageMs: number): void {
  rulesFetchedAt = Date.now() - ageMs;
  lastRefreshAttempt = Date.now() - ageMs;
}

/** Jitter a refresh center (±1/6) so isolates don't refresh in lockstep. */
function softenTtl(refreshS: number): number {
  const center = Math.min(REFRESH_MAX_S, Math.max(REFRESH_MIN_S, refreshS));
  return center * 1000 * (5 / 6 + Math.random() * (1 / 3));
}

/**
 * Adopt the payload's `refresh_s` as this isolate's soft TTL. Non-numeric
 * values are ignored (the isolate keeps its current TTL), so older
 * payloads without the field behave exactly as before.
 */
function adoptRefreshS(value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  softTtlMs = softenTtl(value);
}

function scheduleRefresh(env: ShieldEnv, context: ExecutionContext, deps: ShieldDeps): void {
  // At most one KV read per soft TTL per isolate — including when KV is
  // failing. Without this gate, every request past a failed refresh would
  // trigger another attempt, so a KV outage would turn the fleet's request
  // rate into billed reads. With it, total KV reads are bounded by (live
  // isolates / soft TTL) by construction, in success and failure alike.
  const now = Date.now();
  if (now - lastRefreshAttempt < softTtlMs) return;
  lastRefreshAttempt = now;
  context.waitUntil(refreshRules(env, deps));
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

interface RulesPayload {
  schema?: unknown;
  v?: unknown;
  rules?: unknown;
  refresh_s?: unknown;
}

export function buildRulesMap(rules: unknown): { map: ShieldRulesMap; hash: string } {
  const map: ShieldRulesMap = new Map();
  if (!Array.isArray(rules)) return { map, hash: fnv1a("[]") };
  for (const rule of rules) {
    if (rule == null || typeof rule !== "object") continue;
    const entry = rule as Record<string, unknown>;
    // Unknown fields are ignored so the feed can evolve (schema versioning)
    // without breaking older workers.
    if (typeof entry["pkg"] !== "string") continue;
    const action = entry["action"] == null ? "pin" : entry["action"];
    if (action !== "pin" && action !== "block") continue; // unknown future action: ignore
    if (action === "pin" && (typeof entry["to"] !== "string" || !EXACT_VERSION_RE.test(entry["to"]))) continue; // malformed or non-exact pin target: ignore
    const pkg = entry["pkg"].toLowerCase();
    const from = Array.isArray(entry["from"]) ? entry["from"].filter((v): v is string => typeof v === "string") : [];
    // Missing, null or non-list domains cover nothing: global scope
    // requires an explicit ["*"], so a malformed rule can never widen a
    // scoped rule into a hostless, internet-wide one.
    const domains = Array.isArray(entry["domains"])
      ? entry["domains"].filter((d): d is string => typeof d === "string").map((d) => d.toLowerCase())
      : [];
    const shieldRule: ShieldRule = {
      action,
      from: new Set(from),
      to: typeof entry["to"] === "string" ? entry["to"] : null,
      domains: new Set(domains),
    };
    if (Array.isArray(entry["refs"])) {
      const refs = entry["refs"].filter((r): r is string => typeof r === "string");
      if (refs.length) shieldRule.refs = refs;
    }
    const existing = map.get(pkg) ?? [];
    existing.push(shieldRule);
    map.set(pkg, existing);
  }
  return { map, hash: fnv1a(JSON.stringify(rules)) };
}

export async function getShieldRules(
  env: ShieldEnv,
  context: ExecutionContext,
  deps: ShieldDeps = defaultDeps()
): Promise<ShieldRulesMap | null> {
  // No KV binding, no Shield. The worker never contacts the API.
  if (!env.SHIELD_RULES) return null;

  const now = Date.now();
  if (rulesMap && now - rulesFetchedAt < HARD_TTL_MS) {
    if (now - rulesFetchedAt > softTtlMs) {
      scheduleRefresh(env, context, deps);
    }
    return rulesMap;
  }

  // Memory empty or hard-expired: try the Cache API (populated by other
  // isolates in this DC), then always revalidate in the background since
  // this isolate's view is cold.
  try {
    const cached = await deps.cache.match(RULES_CACHE_KEY);
    if (cached) {
      const data = (await cached.json()) as RulesPayload;
      if (typeof data.schema === "number" && data.schema > MAX_SUPPORTED_SCHEMA) {
        scheduleRefresh(env, context, deps);
        return null;
      }
      const built = buildRulesMap(data.rules ?? []);
      rulesMap = built.map;
      rulesVersion = typeof data.v === "number" ? data.v : 0;
      rulesHash = built.hash;
      rulesFetchedAt = now;
      adoptRefreshS(data.refresh_s);
      scheduleRefresh(env, context, deps);
      return rulesMap;
    }
  } catch {
    // Fall through to background refresh; a corrupt cache entry must never
    // break requests.
  }

  // DC cold start: skip Shield for this request (fail-open), warm in background.
  scheduleRefresh(env, context, deps);
  return null;
}

export async function refreshRules(env: ShieldEnv, deps: ShieldDeps = defaultDeps()): Promise<void> {
  // In-flight guard: concurrent refreshes collapse into one. This also
  // orders accepted reads (each completes after the previous accept),
  // which is what makes in-memory replacement unconditionally safe.
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = doRefresh(env, deps).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function doRefresh(env: ShieldEnv, deps: ShieldDeps): Promise<void> {
  try {
    // deps.kv is the test seam; production falls through to the binding.
    const kv = deps.kv ?? env.SHIELD_RULES;
    if (!kv) return;
    const outcome = await readKvRules(kv);
    if (outcome === "missing") {
      // Null reads as an empty ruleset — and is cached like any other
      // result (null reads are billed; an uncached null would re-read
      // on every request). The v-guard inside accept keeps this from
      // regressing newer accepted state if the key was just deleted.
      await acceptRulesPayload({ schema: 1, v: 0, rules: [] }, deps);
      return;
    }
    // Unreadable (thrown or corrupt) reads are ignored: stale rules are
    // kept and retried next TTL. There is no other source — the worker
    // never contacts the API.
    if (outcome === "unreadable") return;
    await acceptRulesPayload(outcome, deps);
  } catch (error) {
    console.error("Shield rules refresh failed:", error);
  }
}

/** Read the ruleset value from KV. Never throws. */
async function readKvRules(kv: ShieldKV): Promise<unknown | "missing" | "unreadable"> {
  let raw: string | null;
  try {
    raw = await kv.get(KV_RULES_KEY, "text");
  } catch {
    return "unreadable";
  }
  if (raw === null) return "missing";
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return "unreadable";
  }
}

/**
 * Validate and accept one rules payload into isolate memory and the
 * DC-wide cache. Returns whether the payload was accepted.
 */
async function acceptRulesPayload(data: unknown, deps: ShieldDeps): Promise<boolean> {
  if (data == null || typeof data !== "object") return false;
  const payload = data as RulesPayload;
  if (typeof payload.schema === "number" && payload.schema > MAX_SUPPORTED_SCHEMA) return false;
  const built = buildRulesMap(payload.rules ?? []);
  const version = typeof payload.v === "number" ? payload.v : 0;
  // KV is eventually consistent: a read may hand back an older `v` than
  // this isolate already accepted. Never regress accepted memory (the
  // Cache API put below is guarded the same way).
  if (rulesHash !== "" && version < rulesVersion) return false;
  // Always advance the fetch clock on success: this sets this isolate's
  // next refresh ~one soft TTL out. The map rebuild is skipped when the
  // content is identical (pure optimization).
  rulesFetchedAt = Date.now();
  if (built.hash !== rulesHash) {
    rulesMap = built.map;
    rulesHash = built.hash;
    rulesVersion = version;
  } else if (version > rulesVersion) {
    rulesVersion = version;
  }
  adoptRefreshS(payload.refresh_s);
  // Put guard: never let a slow read regress a newer DC-wide entry.
  try {
    const cached = await deps.cache.match(RULES_CACHE_KEY);
    if (cached) {
      const cachedData = (await cached.json()) as RulesPayload;
      if (typeof cachedData.v === "number" && cachedData.v > version) return true;
    }
    await deps.cache.put(
      RULES_CACHE_KEY,
      new Response(JSON.stringify(data), {
        headers: { "Cache-Control": `max-age=${HARD_TTL_MS / 1000}` },
      })
    );
  } catch {
    // Cache write failure must never break requests.
  }
  return true;
}

const PKG_VERSION_RE = /^\/((?:@[^/]+\/)?[^/@]+)@([^/]+)/;

/**
 * Exact semver version (no ranges, tags or wildcards). Prerelease is
 * allowed; build metadata ("+build.1") is rejected because www/esm resolve
 * it back to the base version and redirect, which would loop against a
 * from="*" (or from=<base>) pin. Mirrors edge_matching.py.
 */
export const EXACT_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

const DOT_SEGMENTS = new Set([".", "..", "%2e", ".%2e", "%2e.", "%2e%2e"]);

/**
 * True when a DECODED path tail contains a dot segment (contract rule 8).
 * Splits on "\" too: WHATWG URL treats it as a separator for http(s).
 */
export function hasDotSegment(decodedTail: string): boolean {
  return decodedTail.split(/[/\\]/).some((segment) => DOT_SEGMENTS.has(segment.toLowerCase()));
}

/** Re-encode a decoded path tail per "/" segment (contract rule 8). */
export function encodePathTail(decodedTail: string): string {
  return decodedTail.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

/**
 * Belt-and-braces for a pin rewrite: parse the rewritten URL exactly as
 * the serving code will, and require that it still names the requested
 * package at the pin target. `stripPrefix` removes a surface prefix
 * (`/file`, `/*`) before matching.
 */
export function rewriteKeepsPackage(
  rewritten: URL,
  pkg: string,
  to: string,
  stripPrefix = ""
): boolean {
  let pathname = rewritten.pathname;
  if (stripPrefix) {
    if (!pathname.startsWith(stripPrefix)) return false;
    pathname = pathname.slice(stripPrefix.length);
    if (!pathname.startsWith("/")) pathname = "/" + pathname;
  }
  const match = decodePathname(pathname).match(PKG_VERSION_RE);
  return match != null && match[1].toLowerCase() === pkg && match[2] === to;
}

/**
 * Percent-decode a pathname the same way the request handlers do
 * (parsePackagePathname / parseEsmPackagePathname), so the matcher sees
 * the package@version that will actually be resolved and served.
 * Undecodable input falls back to the raw spelling, mirroring them.
 */
export function decodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/** Fast precheck so non-package paths (/, /_health, /run) skip Shield entirely. */
export function isPackagePath(pathname: string): boolean {
  return PKG_VERSION_RE.test(decodePathname(pathname));
}

/** True when the rule is global: domains contains "*" (explicit only). */
export function isGlobalRule(rule: ShieldRule): boolean {
  return rule.domains.has("*");
}

/** Exact version match, or `from: ["*"]` for every version (incl. future). */
export function versionMatches(rule: ShieldRule, version: string): boolean {
  return rule.from.has("*") || rule.from.has(version);
}

export function normalizeHost(value: string | null): string | null {
  if (!value) return null;
  try {
    const host = new URL(value.trim()).hostname;
    if (!host) return null;
    return host.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

export function domainMatches(ruleDomain: string, host: string): boolean {
  const normalized = ruleDomain.toLowerCase().replace(/\.$/, "");
  if (normalized === "*") return true;
  if (host === normalized) return true;
  return host.endsWith(`.${normalized}`);
}

/**
 * Specificity of one rule domain for `host`, or null if it does not cover.
 * `*` covers everything at specificity 0. A named domain scores by its
 * label count, so an exact/subdomain token (`app.example.com`) beats a
 * parent token (`example.com`) for the same host. Mirrors the Python
 * matcher's `_domain_specificity` in `edge_matching.py`.
 */
export function domainSpecificity(ruleDomain: string, host: string): number | null {
  const normalized = ruleDomain.toLowerCase().replace(/\.$/, "");
  if (normalized === "*") return 0;
  if (host === normalized || host.endsWith(`.${normalized}`)) {
    return normalized.split(".").length;
  }
  return null;
}

/** Strongest domain match a rule has for `host` (null = not covered). */
export function ruleSpecificity(rule: ShieldRule, host: string): number | null {
  let best: number | null = null;
  for (const domain of rule.domains) {
    const score = domainSpecificity(domain, host);
    if (score != null && (best == null || score > best)) {
      best = score;
    }
  }
  return best;
}

/**
 * Match one request against the rules. Pin rules return the rewritten
 * path+search (only the version token changes; the package segment keeps
 * its original case). Block rules return the matched rule so the caller
 * can serve the static block stub. Precedence is contract rule 6
 * (global block first; see the module header).
 */
export function evaluateShieldRequest(
  url: URL,
  request: Request,
  rules: ShieldRulesMap
): ShieldDecision {
  return evaluateShieldPath(decodePathname(url.pathname), url.search, request, rules);
}

/**
 * Same as evaluateShieldRequest, for an ALREADY-DECODED pathname (decoded
 * exactly once, as the serving handler decodes it). The files origin uses
 * this so the matcher never decodes twice or URL-normalizes a decoded
 * string (which would resolve decoded `..` segments the handler keeps).
 */
export function evaluateShieldPath(
  pathname: string,
  search: string,
  request: Request,
  rules: ShieldRulesMap
): ShieldDecision {
  const match = pathname.match(PKG_VERSION_RE);
  if (!match) return { type: "none" };

  const rawPackage = match[1];
  const version = match[2];

  const packageRules = rules.get(rawPackage.toLowerCase());
  if (!packageRules) return { type: "none" };

  const host = normalizeHost(request.headers.get("Referer")) ?? normalizeHost(request.headers.get("Origin"));

  // Precedence (contract rule 6): global block first, then most specific
  // domain match, then block over pin, then feed order. With no usable
  // host only a global block can match (contract rule 4).
  let rule: ShieldRule | null = null;
  let bestKey: [number, number, number, number] | null = null;
  for (const [index, candidate] of packageRules.entries()) {
    if (!versionMatches(candidate, version)) continue;
    // A pin never rewrites its own target version (matters for
    // from: ["*"] pins, which would otherwise rewrite every request).
    if (candidate.action === "pin" && candidate.to === version) continue;
    const globalBlock = candidate.action === "block" && isGlobalRule(candidate);
    const specificity = host ? ruleSpecificity(candidate, host) : globalBlock ? 0 : null;
    if (specificity == null) continue;
    const key: [number, number, number, number] = [
      globalBlock ? 1 : 0,
      specificity,
      candidate.action === "block" ? 1 : 0,
      -index,
    ];
    if (
      bestKey == null ||
      key[0] > bestKey[0] ||
      (key[0] === bestKey[0] &&
        (key[1] > bestKey[1] ||
          (key[1] === bestKey[1] && (key[2] > bestKey[2] || (key[2] === bestKey[2] && key[3] > bestKey[3])))))
    ) {
      bestKey = key;
      rule = candidate;
    }
  }
  if (!rule) return { type: "none" };

  if (rule.action === "block" || rule.to == null) {
    return { type: "block", rule, pkg: rawPackage.toLowerCase(), version };
  }

  // Pin-target re-check (contract rule 6): never rewrite INTO a version
  // that a block covering this host would stop. Global blocks cover
  // every host, including a hostless request.
  for (const candidate of packageRules) {
    if (candidate.action !== "block") continue;
    if (!versionMatches(candidate, rule.to)) continue;
    if (isGlobalRule(candidate) || (host != null && ruleSpecificity(candidate, host) != null)) {
      return { type: "block", rule: candidate, pkg: rawPackage.toLowerCase(), version };
    }
  }

  // Contract rule 8: a decoded tail with a dot segment could resolve
  // into another package once the location is parsed as a URL. Never
  // rewrite it; block the requested version instead.
  const tail = pathname.slice(match[0].length);
  if (hasDotSegment(tail)) {
    return { type: "block", rule, pkg: rawPackage.toLowerCase(), version };
  }

  // match[0] is the `/pkg@version` prefix of the DECODED pathname; splice
  // in the safe version. The tail is re-encoded per segment so decoded
  // `?`/`#`/`%` cannot become query, fragment or structure.
  const prefix = match[0].slice(0, -version.length) + rule.to;
  return {
    type: "rewrite",
    location: prefix + encodePathTail(tail) + search,
    rule,
    pkg: rawPackage.toLowerCase(),
    version,
  };
}

export interface ShieldApplication {
  /** Set when the request is blocked; return it as-is. */
  blockResponse: Response | null;
  /** The request to serve (rewritten when a pin fired). */
  request: Request;
  url: URL;
  /** True when a pin rewrite was applied (serve the copy no-store). */
  shielded: boolean;
}

/**
 * Enforce Shield for one worker request, before any cache lookup.
 * Fail-open by construction: unconfigured binding, cold rules cache, KV
 * errors and unexpected exceptions all degrade to serving the original
 * request — except that a matched global block still blocks hostless
 * requests (that is matching, not failure handling).
 *
 * `stripLeadingStar` is for esm's `/*pkg@version` external-all spelling:
 * the star is removed for matching and restored on a pin rewrite.
 */
export async function applyShield(
  request: Request,
  env: ShieldEnv,
  context: ExecutionContext,
  options: { stripLeadingStar?: boolean; deps?: ShieldDeps } = {}
): Promise<ShieldApplication> {
  const url = new URL(request.url);
  const unchanged: ShieldApplication = { blockResponse: null, request, url, shielded: false };
  const matchPathname =
    options.stripLeadingStar && url.pathname.startsWith("/*")
      ? "/" + url.pathname.slice(2)
      : url.pathname;
  if (!isPackagePath(matchPathname)) return unchanged;
  try {
    const rules = options.deps ? await getShieldRules(env, context, options.deps) : await getShieldRules(env, context);
    if (!rules) return unchanged;
    const matchUrl = matchPathname === url.pathname ? url : new URL(matchPathname + url.search, url.origin);
    const decision = evaluateShieldRequest(matchUrl, request, rules);
    if (decision.type === "block") {
      return { ...unchanged, blockResponse: buildBlockResponse(decision.pkg, decision.version) };
    }
    if (decision.type === "rewrite") {
      const location =
        matchPathname === url.pathname ? decision.location : "/*" + decision.location.slice(1);
      const rewrittenUrl = new URL(location, url.origin);
      // Belt-and-braces (contract rule 8): the URL parser must not have
      // moved the request to another package or version.
      const starred = matchPathname !== url.pathname;
      if (!rewriteKeepsPackage(rewrittenUrl, decision.pkg, decision.rule.to!, starred ? "/*" : "")) {
        return { ...unchanged, blockResponse: buildBlockResponse(decision.pkg, decision.version) };
      }
      const rewritten = new Request(rewrittenUrl, request) as typeof request;
      return { blockResponse: null, request: rewritten, url: new URL(rewritten.url), shielded: true };
    }
  } catch (error) {
    console.error("Shield enforcement failed (fail-open):", error);
  }
  return unchanged;
}

/**
 * Static block stub. Deliberately static (only the request-derived
 * package@version is reflected, as text/plain): there is no data-driven
 * body to inject into, and nothing to tune per incident. `no-store` so
 * browsers never cache the block — rule removal unblocks immediately.
 * (The worker never edge-caches non-200s either, so no purge is needed.)
 */
export function buildBlockResponse(packageName: string, version: string): Response {
  return new Response(
    `Blocked by Shield: ${packageName}@${version} is not served due to a security advisory.\n`,
    {
      status: 403,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cross-Origin-Resource-Policy": "cross-origin",
      },
    }
  );
}
