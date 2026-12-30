import { describe, expect, it } from "bun:test";

import { ShieldOriginChecker } from "./shield-origin.ts";

const RULES = [
  { action: "block", pkg: "evil-pkg", from: ["*"], domains: ["*"] },
  { pkg: "chalk", from: ["5.0.1"], to: "5.0.0", domains: ["nytimes.com"] },
];

function checkerWithFeed(rules: unknown[] = RULES, v = 7) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("Authorization"),
    });
    return Response.json({ schema: 1, v, rules, refresh_s: 300 });
  }) as typeof fetch;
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
        headers: { Referer: "https://nytimes.com/" },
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
    }) as typeof fetch;
    const checker = new ShieldOriginChecker({
      rulesUrl: "https://api.example.test/api/v1/edge/rules",
      apiKey: "test-key",
      fetchFn,
    });
    const request = () => new Request("https://fly.unpkg.com/file/evil-pkg@1.0.0/index.js");
    expect(await checker.check(request())).toBeNull();
    down = false;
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
    }) as typeof fetch;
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
});
