# Security

Please report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/Shadojus/open-sky-telemetry/security/advisories/new),
not in a public issue. Only the latest version on `main` is supported.

## What this project can and cannot reach

- No accounts, secrets, database, shell access or user-chosen file paths. The REST and MCP servers only read bundled data and compute.
- Outbound requests go to two hosts only (`celestrak.org`, `services.swpc.noaa.gov`), HTTPS only, redirects refused, response size capped.
- The REST server binds to `127.0.0.1` by default. It has no authentication: before exposing it, put a reverse proxy with its own rate limiting in front, because behind a proxy all clients share one address.
- The MCP server speaks stdio to the client that started it and opens no port.
