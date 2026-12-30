import { expect, describe, it, beforeAll, afterAll } from "bun:test";

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { packageTarballs } from "../../test/fixtures.ts";
import { ConcurrencyLimiter, resetDefaultTarballLimiterForTests } from "./concurrency.ts";
import { FileCache, resetDefaultFileCacheForTests } from "./file-cache.ts";
import { resetDefaultExtractedCacheForTests } from "./extracted-cache.ts";
import { handleRequest } from "./request-handler.ts";
import { resetDefaultTarballCacheForTests, TarballCache } from "./tarball-cache.ts";

function dispatchFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let request = input instanceof Request ? input : new Request(input, init);
  return handleRequest(request);
}

function fileResponse(path: string): Response {
  return new Response(Bun.file(path));
}

describe("handleRequest", () => {
  let globalFetch: typeof fetch | undefined;

  beforeAll(() => {
    globalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      let request = input instanceof Request ? input : new Request(input, init);
      let url = new URL(request.url);

      switch (url.href) {
        case "https://registry.npmjs.org/React/-/React-18.2.0.tgz":
          // The real registry is case-sensitive: no uppercase React tarball exists.
          return new Response("Not found", { status: 404 });
        case "https://registry.npmjs.org/@ffmpeg/core/-/core-0.12.6.tgz":
          return fileResponse(packageTarballs["@ffmpeg/core"]["0.12.6"]);
        case "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz":
          return fileResponse(packageTarballs.lodash["4.17.21"]);
        case "https://registry.npmjs.org/preact/-/preact-10.26.4.tgz":
          return fileResponse(packageTarballs.preact["10.26.4"]);
        case "https://registry.npmjs.org/react/-/react-18.2.0.tgz":
          return fileResponse(packageTarballs.react["18.2.0"]);
        case "https://registry.npmjs.org/@tty-pt/mm/-/mm-1.0.1.tgz":
        case "https://registry.npmjs.org/@tty-pt/other/-/other-1.0.0.tgz":
        case "https://registry.npmjs.org/@tty-pt/mm2/-/mm2-1.0.0.tgz":
          return new Response("Not Found", { status: 404 });
        case "https://registry.npmjs.org/missing-package/-/missing-package-0.0.0.tgz":
          return new Response("Not Found", { status: 404 });
        case "https://registry.npmjs.org/timeout-package/-/timeout-package-0.0.0.tgz":
          throw new DOMException("The operation timed out.", "TimeoutError");
        case "https://registry.npmjs.org/stalled-package/-/stalled-package-0.0.0.tgz": {
          let signal = init?.signal;
          return new Response(
            new ReadableStream({
              start(controller) {
                // Resolve the response headers, then stall while reading a gzip body
                // until the fetch timeout aborts it.
                controller.enqueue(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]));
                signal?.addEventListener(
                  "abort",
                  () => controller.error(signal.reason),
                  { once: true }
                );
              },
            })
          );
        }
        default:
          throw new Error(`Unexpected URL: ${url}`);
      }
    }) as unknown as typeof fetch;
  });

  afterAll(() => {
    if (globalFetch) {
      globalThis.fetch = globalFetch;
    }
  });

  describe("overload shedding", () => {
    it("returns 429 with Retry-After when the tarball queue times out", async () => {
      // One slot, 10 ms queue timeout: the first request occupies the
      // slot parsing lodash while the second queues and is shed.
      resetDefaultTarballLimiterForTests(new ConcurrencyLimiter(1, 10));
      try {
        let first = dispatchFetch("https://files.unpkg.com/file/lodash@4.17.21/lodash.js");
        let second = await dispatchFetch("https://files.unpkg.com/file/lodash@4.17.21/package.json");
        expect(second.status).toBe(429);
        expect(second.headers.get("Retry-After")).toBe("1");
        let firstResponse = await first;
        expect(firstResponse.status).toBe(200);
      } finally {
        resetDefaultTarballLimiterForTests(undefined);
      }
    });
  });

  describe("/_purge", () => {
    function purgeRequest(token?: string, body: unknown = { packageName: "lodash", version: "4.17.21" }) {
      return dispatchFetch("https://files.unpkg.com/_purge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    }

    it("is disabled when no purge token is configured", async () => {
      let previous = process.env.UNPKG_PURGE_TOKEN;
      delete process.env.UNPKG_PURGE_TOKEN;
      try {
        let response = await purgeRequest("anything");
        expect(response.status).toBe(503);
      } finally {
        if (previous !== undefined) process.env.UNPKG_PURGE_TOKEN = previous;
      }
    });

    it("rejects wrong tokens and bad bodies, evicts both tiers with the right token", async () => {
      let tarballDir = await mkdtemp(path.join(os.tmpdir(), "unpkg-purge-tarballs-"));
      let fileDir = await mkdtemp(path.join(os.tmpdir(), "unpkg-purge-files-"));
      process.env.UNPKG_PURGE_TOKEN = "test-token";
      let fileCache = new FileCache({ directory: fileDir, maxBytes: 100_000_000, promotionThreshold: 1 });
      try {
        resetDefaultTarballCacheForTests(
          new TarballCache({ directory: tarballDir, maxBytes: 100_000_000, admissionThreshold: 1 })
        );
        resetDefaultExtractedCacheForTests(null);
        resetDefaultFileCacheForTests(fileCache);

        expect((await purgeRequest("wrong-token")).status).toBe(401);
        expect((await purgeRequest("test-token", { packageName: "lodash" })).status).toBe(400);

        // Populate both tiers, then purge and confirm the entry is
        // gone and stats report the eviction per tier.
        let before = await dispatchFetch("https://files.unpkg.com/file/lodash@4.17.21/package.json");
        expect(before.status).toBe(200);
        expect(fileCache.stats().entries).toBe(1);

        let response = await purgeRequest("test-token");
        expect(response.status).toBe(200);
        let payload = (await response.json()) as { evicted: { tarball: boolean; file: boolean } };
        expect(payload.evicted.file).toBe(true);
        expect(payload.evicted.tarball).toBe(true);
        expect(fileCache.stats().entries).toBe(0);

        // Second purge is a clean no-op, and the file still serves
        // (re-downloaded from the registry: purge is not a blocklist).
        let again = await purgeRequest("test-token");
        expect(((await again.json()) as { evicted: { file: boolean } }).evicted.file).toBe(false);
        let after = await dispatchFetch("https://files.unpkg.com/file/lodash@4.17.21/package.json");
        expect(after.status).toBe(200);
      } finally {
        delete process.env.UNPKG_PURGE_TOKEN;
        resetDefaultTarballCacheForTests(null);
        resetDefaultExtractedCacheForTests(undefined);
        resetDefaultFileCacheForTests(undefined);
        await rm(tarballDir, { recursive: true, force: true });
        await rm(fileDir, { recursive: true, force: true });
      }
    });
  });

  describe("/file requests", () => {
    it("serves a file", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/@ffmpeg/core@0.12.6/package.json");
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
    });

    it("serves a file in a subdirectory", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/react@18.2.0/cjs/react.development.js");
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toMatch(/^text\/javascript/);
    });

    it("matches package names in any case", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/React@18.2.0/package.json");
      expect(response.status).toBe(200);
    });

    it("matches filenames in any case", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/react@18.2.0/readme.md");
      expect(response.status).toBe(200);
    });

    it("returns 404 for a missing package name in the URL", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file");
      expect(response.status).toBe(404);
    });

    it("returns 404 for a missing version in the URL", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/react/package.json");
      expect(response.status).toBe(404);
    });

    it("returns 404 for an unresolved version", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/react@18/package.json");
      expect(response.status).toBe(404);
    });

    it("returns 404 for a missing filename in the URL", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/react@18.2.0/");
      expect(response.status).toBe(404);
    });

    it("returns 404 for a missing package", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/missing-package@0.0.0/package.json");
      expect(response.status).toBe(404);
    });

    it("returns 504 when fetching a package times out", async () => {
      let response = await dispatchFetch(
        "https://files.unpkg.com/file/timeout-package@0.0.0/package.json"
      );
      expect(response.status).toBe(504);
    });

    it("survives a timeout while consuming a tarball body", async () => {
      let timeout = AbortSignal.timeout;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      AbortSignal.timeout = () => {
        let controller = new AbortController();
        timeoutId = setTimeout(() => {
          controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
        }, 10);
        return controller.signal;
      };

      try {
        let response = await dispatchFetch(
          "https://files.unpkg.com/file/stalled-package@0.0.0/package.json"
        );
        expect(response.status).toBe(504);

        let healthResponse = await dispatchFetch("https://files.unpkg.com/_health");
        expect(healthResponse.status).toBe(200);
        await Bun.sleep(10);
      } finally {
        clearTimeout(timeoutId);
        AbortSignal.timeout = timeout;
      }
    });

    it("returns 404 for a missing file", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/react@18.2.0/missing-file.txt");
      expect(response.status).toBe(404);
    });
  });

  describe("/list requests", () => {
    it("lists the files in a package", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/list/react@18.2.0");
      expect(response.status).toBe(200);
      let json = (await response.json()) as any;
      expect(json.prefix).toBe("/");
      expect(Array.isArray(json.files)).toBe(true);
      expect(json.files.length).toBe(20);
    });

    it("lists the files in a package subdirectory", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/list/react@18.2.0/cjs");
      expect(response.status).toBe(200);
      let json = (await response.json()) as any;
      expect(json.prefix).toBe("/cjs");
      expect(Array.isArray(json.files)).toBe(true);
      expect(json.files.length).toBe(10);
    });

    it("lists the files in a package with more than 1000 files", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/list/lodash@4.17.21");
      expect(response.status).toBe(200);
      let json = (await response.json()) as any;
      expect(json.prefix).toBe("/");
      expect(Array.isArray(json.files)).toBe(true);
      expect(json.files.length).toBe(1054);
    });

    it("returns 404 for a missing package", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/list");
      expect(response.status).toBe(404);
    });

    it("returns 404 for a missing version", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/list/react");
      expect(response.status).toBe(404);
    });

    it("returns 404 for an unresolved version", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/list/react@18");
      expect(response.status).toBe(404);
    });
  });

  describe("/build requests", () => {
    it("builds an ESM artifact for a JavaScript file", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/build/preact@10.26.4/src/component.js?target=es2022");
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(response.headers.has("X-UNPKG-Build-Key")).toBe(true);
      expect(response.headers.get("X-UNPKG-Build-Input")).toBe("/src/component.js");
    });

    it("bundles package-internal imports by default", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/build/preact@10.26.4/src/component.js?target=es2022");
      expect(response.status).toBe(200);
      let text = await response.text();
      expect(text).toContain("// unpkg-package:/src/util");
      expect(text).not.toContain('from "./util?target=es2022";');
    });

    it("resolves package roots before building", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/build/preact@10.26.4?target=es2022");
      expect(response.status).toBe(200);
      expect(response.headers.get("X-UNPKG-Build-Input")).toBe("/dist/preact.module.js");
    });

    it("returns 404 when the build input does not exist", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/build/preact@10.26.4/missing.js?target=es2022");
      expect(response.status).toBe(404);
    });

    it("returns 415 for unsupported source types", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/build/preact@10.26.4/component.vue?target=es2022");
      expect(response.status).toBe(415);
    });
  });

  describe("/transform requests", () => {
    it("transforms inline TSX source", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/transform?target=es2022&jsx=automatic&external=*", {
        method: "POST",
        body: JSON.stringify({
          filename: "/inline.tsx",
          source: "export const view: JSX.Element = <div />;",
        }),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/javascript; charset=utf-8");
      expect(await response.text()).toContain('from "react/jsx-runtime";');
    });
  });

  describe("global package-version block", () => {
    it.each([
      "https://files.unpkg.com/file/@tty-pt/mm@1.0.0/index.js",
      "https://files.unpkg.com/list/@tty-pt/pi-mm@0.8.0",
      "https://files.unpkg.com/build/@tty-pt/auren@1.5.2/index.js?target=es2022",
      // Case and percent-encoded variants of a listed exact version.
      "https://files.unpkg.com/file/@TTY-PT/MM@1.0.0/index.js",
      "https://files.unpkg.com/list/%40tty-pt%2Fpi-mm@0.8.0",
    ])("blocks %s without fetching the tarball", async (url) => {
      // The fetch mock throws on any registry URL, so reaching the
      // tarball path would surface as a 500, not this 403.
      let response = await dispatchFetch(url);

      expect(response.status).toBe(403);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await response.text()).toContain("is not served by UNPKG");
    });

    it("blocks HEAD with no body", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/@tty-pt/mm@1.0.0/index.js", {
        method: "HEAD",
      });

      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
    });

    it.each([
      // Other version of the same package: reaches the registry
      // (mocked 404), so it is a plain not-found, not a block.
      "https://files.unpkg.com/file/@tty-pt/mm@1.0.1/index.js",
      // Sibling package under the same scope.
      "https://files.unpkg.com/file/@tty-pt/other@1.0.0/index.js",
      // Near-miss name.
      "https://files.unpkg.com/file/@tty-pt/mm2@1.0.0/index.js",
      // Bare and range paths are not blocked either; this origin
      // 404s non-exact versions instead of resolving them.
      "https://files.unpkg.com/file/@tty-pt/mm/index.js",
      "https://files.unpkg.com/file/@tty-pt/mm@^1.0.0/index.js",
    ])("does not block %s", async (url) => {
      let response = await dispatchFetch(url);

      expect(response.status).toBe(404);
    });

    it("does not block a control package", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/file/react@18.2.0/package.json");

      expect(response.status).toBe(200);
    });

    it("exempts /_health", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/_health");

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("OK");
    });

    it("exempts /_purge so blocked entries can still be evicted", async () => {
      let previous = process.env.UNPKG_PURGE_TOKEN;
      process.env.UNPKG_PURGE_TOKEN = "test-token";
      try {
        let response = await dispatchFetch("https://files.unpkg.com/_purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer test-token",
          },
          body: JSON.stringify({ packageName: "@tty-pt/mm", version: "1.0.0" }),
        });

        expect(response.status).toBe(200);
        let payload = (await response.json()) as { package: string; version: string };
        expect(payload.package).toBe("@tty-pt/mm");
        expect(payload.version).toBe("1.0.0");
      } finally {
        if (previous === undefined) {
          delete process.env.UNPKG_PURGE_TOKEN;
        } else {
          process.env.UNPKG_PURGE_TOKEN = previous;
        }
      }
    });

    it("exempts /transform, which never fetches a package", async () => {
      let response = await dispatchFetch("https://files.unpkg.com/transform?target=es2022&external=*", {
        method: "POST",
        body: JSON.stringify({
          filename: "/inline.ts",
          source: 'import mm from "@tty-pt/mm"; export default mm;',
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('from "@tty-pt/mm"');
    });
  });
});
