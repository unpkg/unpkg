import {
  buildBlockResponse,
  buildRulesMap,
  decodePathname,
  evaluateShieldRequest,
  isPackagePath,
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
 * and never break serving; a cold process awaits one bounded fetch so
 * enforcement is live from boot, then refreshes stale-while-revalidate
 * on the payload's refresh_s cadence (clamped 15..600s).
 */

const ORIGIN_PREFIXES = ["/file", "/build", "/list"] as const;
const FETCH_TIMEOUT_MS = 2_000;
const REFRESH_MIN_S = 15;
const REFRESH_MAX_S = 600;
const DEFAULT_REFRESH_S = 30;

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
      // Match on the decoded package path (the handler decodes the
      // remainder after the prefix, so %2F spellings serve bytes too).
      const decoded = decodePathname(packagePath);
      const matchPath = decoded.startsWith("/") ? decoded : "/" + decoded;
      const matchUrl = new URL(matchPath + url.search, url.origin);
      const decision = evaluateShieldRequest(matchUrl, request, rules);
      if (decision.type === "block") {
        return buildBlockResponse(decision.pkg, decision.version);
      }
      if (decision.type === "rewrite") {
        const location = prefix + decision.location;
        return new Request(new URL(location, url.origin), request);
      }
    } catch (error) {
      console.error("Shield origin check failed (fail-open):", error);
    }
    return null;
  }

  private async currentRules(): Promise<ShieldRulesMap | null> {
    const now = this.now();
    if (this.rules && now - this.fetchedAt < this.refreshMs) return this.rules;
    if (this.rules) {
      // Stale-while-revalidate: serve with stale rules, refresh behind.
      void this.refresh();
      return this.rules;
    }
    // Cold: one bounded await so a fresh machine enforces from boot.
    await this.refresh();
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
    try {
      const response = await this.fetchFn(this.rulesUrl!, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        console.error(`Shield rules feed fetch failed: HTTP ${response.status} (keeping stale rules)`);
        return;
      }
      const payload = (await response.json()) as {
        schema?: unknown;
        v?: unknown;
        rules?: unknown;
        refresh_s?: unknown;
      };
      if (typeof payload.schema === "number" && payload.schema > 1) {
        console.error(`Shield rules feed schema ${payload.schema} newer than supported (keeping stale rules)`);
        return;
      }
      const version = typeof payload.v === "number" ? payload.v : 0;
      // Never regress to an older ruleset (mirrors the worker guard).
      if (this.rules && version < this.rulesVersion) return;
      this.rules = buildRulesMap(payload.rules ?? []).map;
      this.rulesVersion = version;
      this.fetchedAt = this.now();
      if (typeof payload.refresh_s === "number" && Number.isFinite(payload.refresh_s)) {
        const clamped = Math.min(REFRESH_MAX_S, Math.max(REFRESH_MIN_S, payload.refresh_s));
        this.refreshMs = clamped * 1000;
      }
    } catch (error) {
      console.error("Shield rules feed fetch failed (keeping stale rules):", error);
    }
  }
}

/** Process-wide checker, configured from the environment. */
export const shieldOriginChecker = new ShieldOriginChecker();
