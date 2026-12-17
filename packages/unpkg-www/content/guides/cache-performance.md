# Cache Performance

UNPKG is fast because most requests are answered from cache at the edge. This guide explains what gets cached, for how long, and how to write URLs that hit it.

Source page: https://unpkg.com/guides/cache-performance

## Permanent URLs are the fast path

npm never lets a published version be overwritten, so an exact-version file URL is permanent. UNPKG caches those responses at the edge for a year. URLs without a fully resolved version, such as `https://unpkg.com/preact@10`, must resolve first and redirect, so they are never the direct cache hit. **For the best chance of a cache hit, use the full package version and file path in production URLs**, like `https://unpkg.com/preact@10.5.0/dist/preact.min.js`.

Pinned URLs never change, so you only get bug fixes when you update the version. Semver ranges and dist-tags pick up new releases automatically, at the cost of a redirect on every request. A patch-level range (such as `preact@10.26`) takes patch releases automatically while keeping major and minor upgrades manual.

## Verified cache entries

Every file is length- and digest-verified against the origin response before it is cached. An entry that fails verification is evicted and refetched instead of served. When a version must be withdrawn, operators can evict that exact `package@version` from every cache layer without affecting other versions. See the [network page](https://unpkg.com/network.md) for details.
