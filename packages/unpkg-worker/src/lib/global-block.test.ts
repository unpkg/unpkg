import { describe, expect, it } from "bun:test";

import {
  GLOBAL_BLOCKED_PACKAGE_VERSIONS,
  blockedPackageVersionForPathname,
  buildGlobalBlockResponse,
} from "./global-block.ts";

describe("blockedPackageVersionForPathname", () => {
  it("contains exactly the three listed package@version pairs", () => {
    expect([...GLOBAL_BLOCKED_PACKAGE_VERSIONS].sort()).toEqual([
      "@tty-pt/auren@1.5.2",
      "@tty-pt/mm@1.0.0",
      "@tty-pt/pi-mm@0.8.0",
    ]);

    for (let packageVersion of GLOBAL_BLOCKED_PACKAGE_VERSIONS) {
      expect(blockedPackageVersionForPathname(`/${packageVersion}`)).toBe(packageVersion);
    }
  });

  it.each([
    // Each listed exact version, with and without subpaths.
    "/@tty-pt/mm@1.0.0",
    "/@tty-pt/mm@1.0.0/",
    "/@tty-pt/mm@1.0.0/index.js",
    "/@tty-pt/mm@1.0.0/dist/deep/file.js",
    "/@tty-pt/pi-mm@0.8.0",
    "/@tty-pt/pi-mm@0.8.0/package.json",
    "/@tty-pt/auren@1.5.2",
    "/@tty-pt/auren@1.5.2/index.js",
    // Name case variants resolve to the canonical entry.
    "/@TTY-PT/MM@1.0.0/index.js",
    "/@Tty-Pt/Pi-Mm@0.8.0",
    "/@TTY-PT/AUREN@1.5.2",
    // Percent-encoded forms decode inside the parsers.
    "/%40tty-pt%2Fmm@1.0.0/index.js",
    "/@tty-pt%2fmm@1.0.0/index.js",
    "/%40tty-pt/mm%401.0.0/index.js",
    "/%40TTY-PT%2FMM@1.0.0/index.js",
    "/@tty-pt/mm@%31.0.0/index.js",
    // The esm.sh all-dependencies-external form.
    "/*@tty-pt/mm@1.0.0",
    "/*@tty-pt/pi-mm@0.8.0/index.js",
    "/*@tty-pt/auren@1.5.2",
    "/%2A@tty-pt/mm@1.0.0",
    // Query strings never unblock a listed exact version.
    "/@tty-pt/mm@1.0.0?meta",
    "/@tty-pt/pi-mm@0.8.0/index.js?module",
  ])("blocks %s", (pathname) => {
    expect(blockedPackageVersionForPathname(pathname)).not.toBeNull();
  });

  it("returns the canonical name@version for case and encoded variants", () => {
    expect(blockedPackageVersionForPathname("/@TTY-PT/MM@1.0.0/index.js")).toBe("@tty-pt/mm@1.0.0");
    expect(blockedPackageVersionForPathname("/%40tty-pt%2Fpi-mm@0.8.0")).toBe("@tty-pt/pi-mm@0.8.0");
    expect(blockedPackageVersionForPathname("/*@tty-pt/auren@1.5.2")).toBe("@tty-pt/auren@1.5.2");
  });

  it.each([
    // Other versions of the same packages are unaffected.
    "/@tty-pt/mm@1.0.1",
    "/@tty-pt/mm@0.9.9/index.js",
    "/@tty-pt/mm@2.0.0/index.js",
    "/@tty-pt/pi-mm@0.8.1",
    "/@tty-pt/pi-mm@0.7.0/index.js",
    "/@tty-pt/auren@1.5.3",
    "/@tty-pt/auren@1.5.1/index.js",
    "/@tty-pt/auren@1.5.2-beta.1/index.js",
    // Bare, tag, and range paths are not blocked here: they redirect
    // to an exact-version URL, where the block applies only if
    // resolution lands on a listed version.
    "/@tty-pt/mm",
    "/@tty-pt/mm/",
    "/@tty-pt/mm/index.js",
    "/@tty-pt/mm@latest",
    "/@tty-pt/mm@latest/index.js",
    "/@tty-pt/pi-mm@next",
    "/@tty-pt/mm@^1.0.0",
    "/@tty-pt/mm@~1.0.0/index.js",
    "/@tty-pt/mm@>=1.0.0 <2.0.0",
    "/@tty-pt/auren@^1.5.2",
    // Non-canonical exact spellings likewise resolve by redirect to
    // the canonical exact URL before anything is served.
    "/@tty-pt/mm@v1.0.0/index.js",
    "/@tty-pt/mm@=1.0.0/index.js",
    "/@tty-pt/mm@1.0/index.js",
    "/@tty-pt/mm@1/index.js",
    // Sibling packages under the same scope are unaffected.
    "/@tty-pt/other@1.0.0",
    "/@tty-pt/other@1.0.0/index.js",
    "/@tty-pt/tools@0.8.0/index.js",
    // Near-miss names are unaffected: exact name only, never a prefix.
    "/@tty-pt/mm2@1.0.0",
    "/@tty-pt/mm2@1.0.0/index.js",
    "/@tty-pt/mm-extra@1.0.0/index.js",
    "/@tty-pt/pi-mm2@0.8.0",
    "/@tty-pt/auren2@1.5.2",
    "/@tty-pt2/mm@1.0.0/index.js",
    "/@other/mm@1.0.0/index.js",
    "/mm@1.0.0/index.js",
    "/*@tty-pt/mm2@1.0.0",
    "/*@tty-pt/mm@1.0.1",
    // Control packages are unaffected.
    "/react@18.2.0/index.js",
    "/lodash@4.17.21/lodash.js",
    "/@types/node@22.0.0/index.d.ts",
    // Non-package and incomplete paths.
    "/",
    "/_health",
    "/@tty-pt",
    "/@tty-pt/",
    // A listed version only in the query does not block another package.
    "/react@18.2.0/index.js?deps=@tty-pt/mm@1.0.0",
  ])("does not block %s", (pathname) => {
    expect(blockedPackageVersionForPathname(pathname)).toBeNull();
  });

  it("rollback: removing an entry unblocks exactly that version", () => {
    // Rollback in production is removing entries from the hardcoded
    // set and redeploying every entry point. This exercises the
    // mechanism: with the entry gone, the exact version no longer
    // matches, and the remaining entries still block.
    let entries = GLOBAL_BLOCKED_PACKAGE_VERSIONS as Set<string>;
    entries.delete("@tty-pt/mm@1.0.0");
    try {
      expect(blockedPackageVersionForPathname("/@tty-pt/mm@1.0.0/index.js")).toBeNull();
      expect(blockedPackageVersionForPathname("/@tty-pt/pi-mm@0.8.0/index.js")).toBe("@tty-pt/pi-mm@0.8.0");
      expect(blockedPackageVersionForPathname("/@tty-pt/auren@1.5.2/index.js")).toBe("@tty-pt/auren@1.5.2");
    } finally {
      entries.add("@tty-pt/mm@1.0.0");
    }
    expect(blockedPackageVersionForPathname("/@tty-pt/mm@1.0.0/index.js")).toBe("@tty-pt/mm@1.0.0");
  });
});

describe("buildGlobalBlockResponse", () => {
  it("serves a no-store, CORS-open 403 naming the exact version", async () => {
    let response = buildGlobalBlockResponse("@tty-pt/mm@1.0.0", "GET");

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    expect(await response.text()).toContain("@tty-pt/mm@1.0.0");
  });

  it("serves no body for HEAD", async () => {
    let response = buildGlobalBlockResponse("@tty-pt/mm@1.0.0", "HEAD");

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("");
  });
});
