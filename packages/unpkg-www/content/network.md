# Network & Architecture

How UNPKG serves npm files: Cloudflare's global edge, digest-verified origin fetches, cache eviction, and UNPKG Shield.

Source page: https://unpkg.com/network

## The path of a request

1. **Browser cache.** Exact-version files are cached here for up to a year. Shield-pinned responses are never stored here.
2. **Cloudflare edge cache.** Permanent URLs are served from the Cloudflare data center nearest the user without reaching the origin.
3. **Worker cache layers.** File and listing caches keyed by `package@version` and by cache generation after an eviction.
4. **File origin.** Verified fetches with retries and resume across 11 regions. Corrupt entries are evicted and refetched.
5. **npm tarball.** The source of truth: byte-for-byte what the maintainer published.

If a version is compromised on a domain using UNPKG Shield, enforcement runs in the Worker before any cache lookup, rewriting the request to a known-good version or blocking it.

## Edge caching and verification

- Every file is digest-checked before it enters any cache layer. Corrupt entries are evicted and refetched rather than served.
- Exact-version file URLs are cached at the edge for a year. Range and tag URLs redirect to the resolved permanent URL first.
- Operators can evict one exact `package@version` from every cache layer without disturbing other versions.
- For domains using UNPKG Shield, rules run before any cache lookup, so a compromised version is rewritten to a known-good version or blocked before a cached copy can be served.

## Behavior summary

| Request | What happens |
|---|---|
| Exact version + file | Served from the nearest cache; permanent URL |
| Range or dist-tag | Redirects to the resolved exact-version URL |
| Missing file | Resolves entry points from `package.json` (`exports`, then `main`, honoring the `unpkg` field) |
| Shield-pinned version | Rewritten to the known-good version before cache lookup; not stored in the browser cache |
| Withdrawn version | Evictable per exact `package@version` without touching other versions |

## Single-CDN architecture

UNPKG runs on Cloudflare rather than splitting traffic across multiple CDNs. We give up multi-CDN failover in exchange for a simpler stack where edge caching, digest verification, and Shield enforcement operate as one system. Exact pinning maximizes cache hits and reproducibility; looser specifiers trade a redirect for automatic updates. See the cache performance guide: https://unpkg.com/guides/cache-performance.md

## Related

- Status: https://unpkg.com/status.md
- Supply chain security: https://unpkg.com/guides/supply-chain-security.md
