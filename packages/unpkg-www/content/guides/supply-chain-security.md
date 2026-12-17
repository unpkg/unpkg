# Supply Chain Security

UNPKG Shield watches npm releases as they publish and can pin or block compromised versions at the edge before browsers run them.

Source page: https://unpkg.com/guides/supply-chain-security

## UNPKG Shield

[UNPKG Shield](https://shield.unpkg.com/) watches every npm release the moment it publishes and judges each change with a diff-aware classifier informed by OSV, the GitHub Advisory Database, and the OpenSSF malicious-packages feed.

- **Armed domains** get a compromised version pinned or swapped to the last known-good release at the edge (or blocked) before a browser executes it.
- **Monitoring domains** stay unarmed and log matches without changing responses, so you can observe before enforcing.
- **Package owners** can see which domains serve their packages and which versions are in use.

## Shield vs. SRI

Subresource Integrity (SRI) verifies that a file matches a hash you pinned in your HTML. It guarantees the bytes did not change, but it requires updating hashes whenever you upgrade a dependency and does not tell you whether a newly published version is safe.

UNPKG Shield inspects releases as they publish and enforces pin or block rules at the edge, without hash maintenance or a deploy on your side. Use SRI if you want cryptographic verification with no intermediary; use Shield if you want edge-level protection across updates.

Enforcement runs on the request path described on the [network page](https://unpkg.com/network.md), before cache lookup, and pinned responses are served under the clean version's cache key. Join the beta at https://shield.unpkg.com/register.
