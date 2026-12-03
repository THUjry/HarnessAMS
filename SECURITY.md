# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x (pre-release) | yes |

## Boundaries you should know about

- Custom web routes registered by DSH plugins sit behind the DSH web server's cookie authentication on the web composition (verified on 0.2.3-alpha.3: no cookie → 401; a request labelled `Sec-Fetch-Site: cross-site` → 403 at the web server's request-source fence, before any route policy); the console's write routes add their own same-origin fence for compositions without that authentication. Serve only management UI and static reports on these surfaces; never expose credentials or remote-execution surfaces without adding an auth layer. On a host without the web server's authentication, treat the console as safe for a loopback / personal deployment only.
- Report viewing runs on the plugin's own listener (`src/server/dashorigin.js`), outside the DSH web server: the web server's bind address, an OS-chosen port, and a per-process random token leading every report URL path (`/<token>/dash/<sessionId>/<reportId>/…`). The token is handed out only by `GET /api/dash-base` (a cookie-authenticated same-origin read); without it the listener answers 403, and report files resolve only inside the registered report's own directory (realpath-checked). The report document is served with `Content-Security-Policy: sandbox allow-scripts` — an opaque origin, so its scripts reach no cookie and no route. The listener ignores whatever cookies the browser attaches (cookies are not port-scoped), never logs request headers, and answers GET/HEAD only. The packaged assets (`/harnessams/assets/plotly.min.js`, the license notice) stay reachable under their absolute path without the token: public library bytes behind a whitelist.
- Remote connectivity is delegated entirely to the @linxin666/dsh-ssh plugin: remote checks run a fixed, read-only command set through dsh-ssh's `ssh_exec` tool shell, addressed by host alias (zero gating — no binding, no borrowed session). Credentials, authentication, and connection handling stay inside dsh-ssh (`~/.dsh/dsh-ssh.json`, plaintext 0600 — prefer key auth with no stored passphrase, a restricted account and network-level access control; dsh-ssh performs no host-key verification); the plugin never reads, stores, or transmits credentials. The exec funnel wraps every command in a remote `timeout -s KILL` and annotates channel-open failures with a suspected-MaxSessions hint; a lost connection may replay a non-idempotent command up to 3 times — the batch layer guards submissions with marker+flock idempotency (`.hams_submitted` / `.hams_ssh_done`). dsh-ssh telemetry is ON by default (daily anonymous POST) — deployments can opt out via localStorage `dsh-web-ui-telemetry-opt-out=1` or DNT.

## Reporting a vulnerability

Until the public repository goes live, report privately to the maintainer. Once published, use the GitHub security advisory flow of the repository (link to be added at publication).
