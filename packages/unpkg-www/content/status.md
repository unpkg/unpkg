# Status & Reliability

Live reachability checks run from your browser against UNPKG's endpoints.

Source page: https://unpkg.com/status

## Endpoints checked from the status page

The status page at https://unpkg.com/status runs live checks from your browser against:

- The file-serving Worker (`unpkg.com` health endpoint)
- File delivery (edge, cache layers, and origin path)
- The Metadata API (`?meta` listings)
- ES module conversion (`esm.unpkg.com`, beta)
- The package browser (`app.unpkg.com` reachability)

Each check reports `Operational` or `Not reachable` from your network. It is a per-visitor reachability check, not a global uptime figure or SLA.

## Contact

- Support: support@unpkg.com
- About and project details: https://unpkg.com/about.md
