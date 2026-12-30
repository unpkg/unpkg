import { parseEsmPackagePathname } from "./esm-url.ts";
import { parsePackagePathname } from "./pkg-pathname.ts";

/**
 * Global package-version block: these exact package@version pairs are
 * not served by UNPKG.
 *
 * Blast-radius controls, by design:
 * - Exact `name@version` matching only. No wildcards, no prefix or
 *   scope-wide matching, and no name-only entries: other versions of
 *   these packages, sibling packages under the same scope, and
 *   near-miss names are all unaffected.
 * - Bare, tag, and range paths (e.g. `/@tty-pt/mm`, `/@tty-pt/mm@latest`,
 *   `/@tty-pt/mm@^1.0.0`) are NOT blocked here. They flow through the
 *   normal redirect resolution to an exact-version URL, and the block
 *   applies at that exact URL if — and only if — resolution lands on a
 *   listed version. The same goes for non-canonical exact spellings
 *   (`v1.0.0`, `=1.0.0`, `1.0`): they resolve by redirect to the
 *   canonical exact URL, where the block applies. (The files origin
 *   never resolves ranges at all; it 404s non-exact versions.)
 * - Fail-closed applies to the exact set only: a listed version is
 *   refused unconditionally (every subpath, every referer, `?meta`
 *   included), and everything else follows the normal serving path.
 * - The set is hardcoded, so there is no feed, KV read, or config
 *   service in the path: no feed outage can widen, narrow, or drop
 *   the block, and no entry point can diverge from another. The cost
 *   is that changing the set is a code change plus a redeploy of every
 *   entry point.
 *
 * Rollback is exactly that: remove the entries and redeploy every
 * entry point (www, app, and esm workers plus the files origin). The
 * block response is `no-store` and the check runs before any cache
 * lookup, so no cache purge is needed in either direction — blocked
 * entries cached before the block stay unreachable while it is live,
 * and removal unblocks on the next request after deploy.
 *
 * Entries are `name@version` with the name lowercased; matching
 * lowercases the parsed package name, so case variants of the name
 * cannot slip past. The version must match byte-for-byte.
 */
export const GLOBAL_BLOCKED_PACKAGE_VERSIONS: ReadonlySet<string> = new Set([
  "@tty-pt/auren@1.5.2",
  "@tty-pt/mm@1.0.0",
  "@tty-pt/pi-mm@0.8.0",
]);

/**
 * Returns the canonical blocked `name@version` named by a request
 * pathname, or null if the pathname does not name a listed exact
 * version.
 *
 * Reuses the same parsers the serving paths use, so the block sees
 * exactly the package and version the handler would serve: scoped
 * names, any name case, percent-encoded forms (`%40tty-pt%2Fmm%401.0.0`
 * decodes inside the parsers), any subpath, and the ESM `/*pkg`
 * all-dependencies-external form at every entry point, not just
 * esm.unpkg.com. A pathname with no version, a tag, or a range never
 * matches — see the redirect-resolution note above.
 *
 * The query string is ignored: callers pass `url.pathname`, and any
 * `?`/`#` suffix is stripped defensively, so `?meta` (or any other
 * param) on a listed exact version is still blocked, while a listed
 * version appearing only in a query value does not block an unrelated
 * package.
 *
 * Callers with a route prefix (`/browse/`, `/file`, `/list`, `/build`)
 * strip it before calling, mirroring their own routing. Every entry
 * point calls this before any cache lookup (and, in unpkg-www, before
 * Shield, so a Shield pin cannot rewrite a blocked request into a
 * served one).
 */
export function blockedPackageVersionForPathname(pathname: string): string | null {
  let path = pathname.split(/[?#]/, 1)[0];

  for (let parse of [parsePackagePathname, parseEsmPackagePathname]) {
    let parsed = parse(path);
    if (parsed == null || parsed.version == null) continue;

    let packageVersion = `${parsed.package.toLowerCase()}@${parsed.version}`;
    if (GLOBAL_BLOCKED_PACKAGE_VERSIONS.has(packageVersion)) {
      return packageVersion;
    }
  }

  return null;
}

/**
 * Static block response, mirroring the Shield block stub's headers:
 * 403, `no-store` (never cached by browsers or the edge, so the block
 * takes effect and lifts immediately), and CORS-open so browser
 * callers can read the refusal instead of an opaque network error.
 * Only the canonical `name@version` is reflected, as text/plain.
 *
 * Pass the request method so HEAD responses carry no body.
 */
export function buildGlobalBlockResponse(packageVersion: string, method?: string): Response {
  return new Response(method === "HEAD" ? null : `Blocked: ${packageVersion} is not served by UNPKG.\n`, {
    status: 403,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
    },
  });
}
