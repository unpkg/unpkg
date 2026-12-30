import {
  buildBlockResponse,
  buildRulesMap,
  decodePathname,
  evaluateShieldPath,
  isPackagePath,
  rewriteKeepsPackage,
  type ShieldRulesMap,
} from "unpkg-worker";

/**
 * Shield enforcement for the public files origin (fly.unpkg.com).
 *
 * The origin has no Workers KV binding, so it cannot read
 * `shield:edge-rules:v1` like the www/esm/app workers. Instead it polls
 * the SBOM API's authenticated HTTPS edge-rules feed — the same ruleset
 * assembly that publishes to KV — and enforces the identical shared
 * matcher before serving /file, /build or /list bytes. This closes the
 * direct-origin bypass: a global block holds even for a hostless
 * request straight to the origin.
 *
 * Configuration (Fly secrets, never fly.json):
 *   SHIELD_RULES_URL       e.g. https://<api-host>/api/v1/edge/rules
 *   SHIELD_EDGE_API_KEY    the API's EDGE_API_KEY bearer value
 * Unconfigured = fail-open (today's behaviour), logged once. That is a
 * deliberate rollout gate: enforcement starts when the secrets are set,
 * and removing them is the origin-side rollback.
 *
 * Failure philosophy matches the workers: feed errors keep stale rules
 * and never break serving; a cold process awaits ONE bounded fetch (its
 * first attempt) so enforcement is live from boot, then refreshes
 * stale-while-revalidate on the payload's refresh_s cadence (clamped
 * 15..600s). Every later fetch runs in the background.
 *
 * Failure backoff: after a failed attempt (network error, timeout,
 * non-2xx, oversized/invalid payload, newer schema) no further attempt is
 * made for refreshMs, whether or not rules are held. So a wrong key or a
 * feed outage costs at most one feed request (and one error log) per
 * refresh interval per process — never one per request — and requests in
 * the backoff window never wait on the network (fail-open with no rules,
 * stale rules otherwise). There is deliberately no max stale age (product
 * decision): stale rules keep enforcing while the feed is down.
 */

const ORIGIN_PREFIXES = ["/file", "/build", "/list"] as const;
const FETCH_TIMEOUT_MS = 2_000;
const REFRESH_MIN_S = 15;
const REFRESH_MAX_S = 600;
const DEFAULT_REFRESH_S = 30;
/** Feed payloads above this size are rejected (stale rules kept). */
export const MAX_FEED_BYTES = 5 * 1024 * 1024;

export interface ShieldOriginOptions {
  rulesUrl?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export class ShieldOriginChecker {
  private rulesUrl: string | undefined;
  private apiKey: string | undefined;
  private fetchFn: typeof fetch;
  private now: () => number;
  private rules: ShieldRulesMap | null = null;
  private rulesVersion = 0;
  private fetchedAt = 0;
  private refreshMs = DEFAULT_REFRESH_S * 1000;
  private inFlight: Promise<void> | null = null;
  private loggedUnconfigured = false;
  /** Whether any fetch was ever attempted (only the first may be awaited). */
  private attempted = false;
  /** Time of the last FAILED attempt, or null when the last attempt succeeded. */
  private failedAt: number | null = null;

  constructor(options: ShieldOriginOptions = {}) {
    this.rulesUrl = options.rulesUrl ?? process.env.SHIELD_RULES_URL;
    this.apiKey = options.apiKey ?? process.env.SHIELD_EDGE_API_KEY;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  get configured(): boolean {
    return Boolean(this.rulesUrl && this.apiKey);
  }

  /**
   * Check one origin request. Returns a block Response, a rewritten
   * Request (pin), or null to serve the original request unchanged.
   */
  async check(request: Request): Promise<Response | Request | null> {
    const url = new URL(request.url);
    // Mirror the handler exactly: it slices the raw prefix off and
    // percent-decodes the remainder, so `/file%2Fpkg@1.0.0/…` serves
    // bytes too and must be matched (isPackagePath decodes).
    const prefix = ORIGIN_PREFIXES.find((p) => url.pathname.startsWith(p));
    if (!prefix) return null;
    const packagePath = url.pathname.slice(prefix.length);
    if (!isPackagePath(packagePath)) return null;

    if (!this.configured) {
      if (!this.loggedUnconfigured) {
        this.loggedUnconfigured = true;
        console.warn(
          "Shield origin check unconfigured (SHIELD_RULES_URL/SHIELD_EDGE_API_KEY unset): serving without Shield enforcement"
        );
      }
      return null;
    }

    try {
      const rules = await this.currentRules();
      if (!rules) return null; // cold fetch failed: fail-open
      // Match on the package path decoded exactly ONCE, as the handler
      // decodes the remainder after the prefix (so %2F spellings serve
      // bytes too). Never re-parse the decoded string as a URL: that
      // would resolve decoded `..` segments the handler keeps.
      const decoded = decodePathname(packagePath);
      const matchPath = decoded.startsWith("/") ? decoded : "/" + decoded;
      const decision = evaluateShieldPath(matchPath, url.search, request, rules);
      if (decision.type === "block") {
        return buildBlockResponse(decision.pkg, decision.version);
      }
      if (decision.type === "rewrite") {
        const rewrittenUrl = new URL(prefix + decision.location, url.origin);
        // Belt-and-braces: the rewritten URL must still name the same
        // package at the pin target once parsed; otherwise block.
        if (!rewriteKeepsPackage(rewrittenUrl, decision.pkg, decision.rule.to!, prefix)) {
          return buildBlockResponse(decision.pkg, decision.version);
        }
        return new Request(rewrittenUrl, request);
      }
    } catch (error) {
      console.error("Shield origin check failed (fail-open):", error);
    }
    return null;
  }

  private async currentRules(): Promise<ShieldRulesMap | null> {
    const now = this.now();
    if (this.rules && now - this.fetchedAt < this.refreshMs) return this.rules;
    // Failure backoff: no attempt (and no wait) until refreshMs has passed
    // since the last failed attempt. Serve stale rules, or fail open.
    if (this.failedAt != null && now - this.failedAt < this.refreshMs) return this.rules;
    if (!this.rules && !this.attempted) {
      // Cold: the process's very first attempt is awaited (bounded by
      // FETCH_TIMEOUT_MS) so a fresh machine enforces from boot.
      await this.refresh();
      return this.rules;
    }
    // Stale-while-revalidate (or a cold retry after backoff): never on
    // the request path.
    void this.refresh();
    return this.rules;
  }

  private refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<void> {
    this.attempted = true;
    const ok = await this.fetchAndAccept();
    // Success clears the backoff; failure (re)starts it. Logged inside
    // fetchAndAccept, i.e. once per actual attempt.
    this.failedAt = ok ? null : this.now();
  }

  /** One feed attempt. Returns false on any failure (rules unchanged). */
  private async fetchAndAccept(): Promise<boolean> {
    try {
      const response = await this.fetchFn(this.rulesUrl!, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        console.error(`Shield rules feed fetch failed: HTTP ${response.status} (keeping stale rules)`);
        return false;
      }
      const text = await readCapped(response, MAX_FEED_BYTES);
      if (text == null) {
        console.error(`Shield rules feed payload exceeds ${MAX_FEED_BYTES} bytes (keeping stale rules)`);
        return false;
      }
      const payload = JSON.parse(text) as {
        schema?: unknown;
        v?: unknown;
        rules?: unknown;
        refresh_s?: unknown;
      } | null;
      if (payload == null || typeof payload !== "object") {
        console.error("Shield rules feed payload is not an object (keeping stale rules)");
        return false;
      }
      if (typeof payload.schema === "number" && payload.schema > 1) {
        console.error(`Shield rules feed schema ${payload.schema} newer than supported (keeping stale rules)`);
        return false;
      }
      const version = typeof payload.v === "number" ? payload.v : 0;
      // Never regress to an older ruleset (mirrors the worker guard). The
      // feed answered, so this is not a failure; retry next interval.
      if (this.rules && version < this.rulesVersion) {
        this.fetchedAt = this.now();
        return true;
      }
      this.rules = buildRulesMap(payload.rules ?? []).map;
      this.rulesVersion = version;
      this.fetchedAt = this.now();
      if (typeof payload.refresh_s === "number" && Number.isFinite(payload.refresh_s)) {
        const clamped = Math.min(REFRESH_MAX_S, Math.max(REFRESH_MIN_S, payload.refresh_s));
        this.refreshMs = clamped * 1000;
      }
      return true;
    } catch (error) {
      console.error("Shield rules feed fetch failed (keeping stale rules):", error);
      return false;
    }
  }
}

/**
 * Read a response body as text, or null when it exceeds `maxBytes`
 * (checked against Content-Length up front, then while streaming, so an
 * oversized or lying response is never fully buffered).
 */
async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Process-wide checker, configured from the environment. */
export const shieldOriginChecker = new ShieldOriginChecker();
