import { afterEach, describe, expect, it } from "bun:test";

import type { Env } from "./env.ts";
import worker from "./worker.ts";

const env = {
  ASSETS_ORIGIN: "https://app.unpkg.com",
  DEV: false,
  FILES_ORIGIN: "https://files.unpkg.com",
  MODE: "test",
  ORIGIN: "https://app.unpkg.com",
  WWW_ORIGIN: "https://unpkg.com",
} as Env;

const context = {
  waitUntil() {
    throw new Error("A blocked or cached response should not write to the cache");
  },
} as unknown as ExecutionContext;

// worker.fetch expects an incoming Request (with CfProperties); the DOM
// Request built in tests is equivalent at runtime.
type WorkerRequest = Parameters<typeof worker.fetch>[0];

function workerRequest(url: string, init?: RequestInit): WorkerRequest {
  return new Request(url, init) as unknown as WorkerRequest;
}

let originalCaches = globalThis.caches;
let originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.caches = originalCaches;
  globalThis.fetch = originalFetch;
});

// Seeds the edge cache with a servable entry and counts lookups, so a
// block that ran after cache.match (or not at all) would serve it, and
// a request the block must not touch is visibly served from cache.
function seedCache(body: string): { matchCalls: () => number } {
  let matchCalls = 0;
  globalThis.caches = {
    default: {
      async match() {
        matchCalls++;
        return new Response(body, {
          headers: {
            "Cache-Control": "public, max-age=31536000",
            "Content-Type": "text/html; charset=utf-8",
          },
        });
      },
      async put() {},
    },
  } as unknown as CacheStorage;
  globalThis.fetch = (async () => {
    throw new Error("A blocked or cached request must not fetch from the origin");
  }) as unknown as typeof fetch;
  return { matchCalls: () => matchCalls };
}

describe("worker global package-version block", () => {
  it.each([
    "https://app.unpkg.com/@tty-pt/mm@1.0.0/files/index.js",
    "https://app.unpkg.com/@tty-pt/pi-mm@0.8.0",
    "https://app.unpkg.com/@tty-pt/auren@1.5.2/files/index.js",
    "https://app.unpkg.com/%40TTY-PT%2FMM@1.0.0",
  ])("blocks %s before the seeded cache is consulted", async (url) => {
    let seeded = seedCache("blocked-body");

    let response = await worker.fetch(workerRequest(url), env, context);

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await response.text()).not.toContain("blocked-body");
    expect(seeded.matchCalls()).toBe(0);
  });

  it("blocks HEAD with no body", async () => {
    let seeded = seedCache("blocked-body");

    let response = await worker.fetch(
      workerRequest("https://app.unpkg.com/@tty-pt/mm@1.0.0", { method: "HEAD" }),
      env,
      context
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
    expect(seeded.matchCalls()).toBe(0);
  });

  it.each([
    // Other versions of the same packages.
    "https://app.unpkg.com/@tty-pt/mm@1.0.1/files/index.js",
    "https://app.unpkg.com/@tty-pt/pi-mm@0.8.1",
    "https://app.unpkg.com/@tty-pt/auren@1.5.3",
    // Sibling package under the same scope.
    "https://app.unpkg.com/@tty-pt/other@1.0.0/files/index.js",
    // Near-miss name.
    "https://app.unpkg.com/@tty-pt/mm2@1.0.0/files/index.js",
    // Control package.
    "https://app.unpkg.com/react@18.2.0/files/index.js",
  ])("does not block %s", async (url) => {
    let seeded = seedCache("unaffected-body");

    let response = await worker.fetch(workerRequest(url), env, context);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("unaffected-body");
    expect(seeded.matchCalls()).toBe(1);
  });
});
