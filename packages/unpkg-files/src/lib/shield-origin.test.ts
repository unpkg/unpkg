import { describe, expect, it } from "bun:test";

import { MAX_FEED_BYTES, ShieldOriginChecker } from "./shield-origin.ts";

/** Await the checker's in-flight background refresh, if any. */
async function settle(checker: ShieldOriginChecker): Promise<void> {
  await (checker as unknown as { inFlight: Promise<void> | null }).inFlight;
}

const FEED_URL = "https://api.example.test/api/v1/edge/rules";

const RULES = [
  { action: "block", pkg: "evil-pkg", from: ["*"], domains: ["*"] },
  { pkg: "chalk", from: ["5.0.1"], to: "5.0.0", domains: ["example.com"] },
];

function checkerWithFeed(rules: unknown[] = RULES, v = 7) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("Authorization"),
    });
    return Response.json({ schema: 1, v, rules, refresh_s: 300 });
  }) as unknown as typeof fetch;
  const checker = new ShieldOriginChecker({
    rulesUrl: "https://api.example.test/api/v1/edge/rules",
    apiKey: "test-key",
    fetchFn,
  });
  return { checker, calls };
}

describe("ShieldOriginChecker", () => {
  it("blocks hostless direct-origin /file requests under a global block", async () => {
    const { checker, calls } = checkerWithFeed();
    const result = await checker.check(
      new Request("https://fly.unpkg.com/file/evil-pkg@99.0.0/index.js")
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(403);
    expect(calls).toHaveLength(1);
    expect(calls[0].authorization).toBe("Bearer test-key");
  });

  it("blocks /build and /list and percent-encoded prefixes", async () => {
    const { checker } = checkerWithFeed();
    for (const path of [
      "/build/evil-pkg@1.0.0/index.js",
      "/list/evil-pkg@1.0.0/",
      "/file%2Fevil-pkg@1.0.0/index.js",
      "/file/evil-pkg%401.0.0/index.js",
    ]) {
      const result = await checker.check(new Request(`https://fly.unpkg.com${path}`));
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(403);
    }
  });

  it("leaves sibling packages and non-package paths untouched", async () => {
    const { checker } = checkerWithFeed();
    expect(
      await checker.check(new Request("https://fly.unpkg.com/file/evil-pkg-2@1.0.0/index.js"))
    ).toBeNull();
    expect(await checker.check(new Request("https://fly.unpkg.com/_health"))).toBeNull();
  });

  it("rewrites a domain pin to the clean version", async () => {
    const { checker } = checkerWithFeed();
    const result = await checker.check(
      new Request("https://fly.unpkg.com/file/chalk@5.0.1/index.js", {
        headers: { Referer: "https://example.com/" },
      })
    );
    expect(result).toBeInstanceOf(Request);
    expect(new URL((result as Request).url).pathname).toBe("/file/chalk@5.0.0/index.js");
  });

  it("fails open when unconfigured", async () => {
    const checker = new ShieldOriginChecker({ rulesUrl: undefined, apiKey: undefined });
    // Env may be set in some environments; force the unconfigured state.
    (checker as unknown as { rulesUrl?: string }).rulesUrl = undefined;
    (checker as unknown as { apiKey?: string }).apiKey = undefined;
    expect(checker.configured).toBe(false);
    expect(
      await checker.check(new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js"))
    ).toBeNull();
  });

  it("fails open when the feed is unreachable, then enforces once it recovers", async () => {
    let down = true;
    const fetchFn = (async () => {
      if (down) throw new Error("feed down");
      return Response.json({ schema: 1, v: 7, rules: RULES, refresh_s: 300 });
    }) as unknown as typeof fetch;
    let now = 1_000_000;
    const checker = new ShieldOriginChecker({
      rulesUrl: "https://api.example.test/api/v1/edge/rules",
      apiKey: "test-key",
      fetchFn,
      now: () => now,
    });
    const request = () => new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js");
    expect(await checker.check(request())).toBeNull();
    down = false;
    // Still inside the failure backoff: fail open, no new attempt.
    expect(await checker.check(request())).toBeNull();
    now += 30_001; // past the default 30s backoff
    // The retry runs in the background (never awaited after the first
    // attempt); this request still fails open.
    expect(await checker.check(request())).toBeNull();
    await settle(checker);
    const result = await checker.check(request());
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(403);
  });

  it("keeps stale rules when a refresh fails", async () => {
    let now = 1_000_000;
    let down = false;
    const fetchFn = (async () => {
      if (down) throw new Error("feed down");
      return Response.json({ schema: 1, v: 7, rules: RULES, refresh_s: 15 });
    }) as unknown as typeof fetch;
    const checker = new ShieldOriginChecker({
      rulesUrl: "https://api.example.test/api/v1/edge/rules",
      apiKey: "test-key",
      fetchFn,
      now: () => now,
    });
    const request = () => new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js");
    expect((await checker.check(request())) as Response).toBeInstanceOf(Response);
    down = true;
    now += 60_000; // past refresh: stale-while-revalidate, still blocks
    const result = await checker.check(request());
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(403);
  });

  it("feed down: N sequential requests cause exactly one fetch within the backoff window", async () => {
    let now = 1_000_000;
    let fetches = 0;
    const fetchFn = (async () => {
      fetches++;
      return new Response("unauthorized", { status: 401 });
    }) as unknown as typeof fetch;
    const checker = new ShieldOriginChecker({ rulesUrl: FEED_URL, apiKey: "wrong", fetchFn, now: () => now });
    const request = () => new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js");
    for (let i = 0; i < 25; i++) {
      expect(await checker.check(request())).toBeNull();
      now += 1_000; // 25 requests over 25s, all inside the 30s backoff
    }
    expect(fetches).toBe(1);
    now += 10_000; // past the backoff: exactly one more (background) attempt
    for (let i = 0; i < 5; i++) {
      expect(await checker.check(request())).toBeNull();
      await settle(checker);
    }
    expect(fetches).toBe(2);
  });

  it("stale refresh failures are gated by the same backoff", async () => {
    let now = 1_000_000;
    let fetches = 0;
    let down = false;
    const fetchFn = (async () => {
      fetches++;
      if (down) throw new Error("feed down");
      return Response.json({ schema: 1, v: 7, rules: RULES, refresh_s: 15 });
    }) as unknown as typeof fetch;
    const checker = new ShieldOriginChecker({ rulesUrl: FEED_URL, apiKey: "test-key", fetchFn, now: () => now });
    const request = () => new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js");
    expect(await checker.check(request())).toBeInstanceOf(Response);
    expect(fetches).toBe(1);
    down = true;
    now += 16_000; // stale: one background attempt, which fails
    expect(await checker.check(request())).toBeInstanceOf(Response);
    await settle(checker);
    expect(fetches).toBe(2);
    for (let i = 0; i < 10; i++) {
      now += 1_000; // still inside the 15s backoff
      const result = await checker.check(request());
      expect((result as Response).status).toBe(403); // stale rules keep enforcing
      await settle(checker);
    }
    expect(fetches).toBe(2);
    down = false;
    now += 6_000; // backoff over: recovery
    await checker.check(request());
    await settle(checker);
    expect(fetches).toBe(3);
  });

  it("rejects an oversized payload by Content-Length, keeping null rules", async () => {
    let fetches = 0;
    const fetchFn = (async () => {
      fetches++;
      return new Response("{}", { headers: { "Content-Length": String(MAX_FEED_BYTES + 1) } });
    }) as unknown as typeof fetch;
    const checker = new ShieldOriginChecker({ rulesUrl: FEED_URL, apiKey: "test-key", fetchFn, now: () => 0 });
    expect(await checker.check(new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js"))).toBeNull();
    expect(fetches).toBe(1);
  });

  it("rejects an oversized streamed payload, keeping stale rules", async () => {
    let now = 1_000_000;
    let big = false;
    const fetchFn = (async () => {
      if (!big) return Response.json({ schema: 1, v: 7, rules: RULES, refresh_s: 15 });
      // No Content-Length: the cap must hold while streaming.
      const padding = " ".repeat(MAX_FEED_BYTES);
      const body = JSON.stringify({ schema: 1, v: 8, rules: [], refresh_s: 15 }) + padding;
      return new Response(new Blob([body]).stream());
    }) as unknown as typeof fetch;
    const checker = new ShieldOriginChecker({ rulesUrl: FEED_URL, apiKey: "test-key", fetchFn, now: () => now });
    const request = () => new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js");
    expect(await checker.check(request())).toBeInstanceOf(Response);
    big = true;
    now += 16_000;
    await checker.check(request());
    await settle(checker);
    now += 1_000; // inside backoff after the rejected payload
    const result = await checker.check(request());
    expect(result).toBeInstanceOf(Response); // the v7 block still enforces
    expect((result as Response).status).toBe(403);
  });

  it("never rewrites a pin into another package via a traversal tail", async () => {
    const { checker } = checkerWithFeed([
      { pkg: "chalk", from: ["*"], to: "5.0.0", domains: ["*"] },
    ]);
    for (const tail of ["..%2F..%2Fother@1.0.0/x.js", "%252e%252e/%252e%252e/other@1.0.0/x.js", "%2e%2e%2fother@1.0.0/x.js"]) {
      const result = await checker.check(
        new Request(`https://fly.unpkg.com/file/chalk@5.0.1/${tail}`, {
          headers: { Referer: "https://example.com/" },
        })
      );
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(403);
    }
    const encoded = await checker.check(
      new Request("https://fly.unpkg.com/file/chalk@5.0.1/a%3Fb%23c.js", {
        headers: { Referer: "https://example.com/" },
      })
    );
    expect(encoded).toBeInstanceOf(Request);
    const url = new URL((encoded as Request).url);
    expect(url.pathname).toBe("/file/chalk@5.0.0/a%3Fb%23c.js");
    expect(url.search).toBe("");
  });

  it("matches the once-decoded path: a decoded dot segment cannot hide a blocked version", async () => {
    const { checker } = checkerWithFeed();
    const result = await checker.check(
      new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/%2E%2E%2Findex.js")
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(403);
  });
});
