# Plugin index

> Basis: the top-level repo's responsibilities — each plugin's package, version, dependencies, permission boundaries and verified DSH version. The status column reflects the current implementation; update it when a plugin ships.

| Plugin | npm package | row id | Dependencies | Permission boundary | Verified DSH | Status |
|---|---|---|---|---|---|---|
| HarnessAMS (top) | `dsh-harnessams` | `harnessams-top` | peer + dev: `@deepseek-ai/dsh-host-webserver`, `@deepseek-ai/dsh-client-ui-renderer`, `@deepseek-ai/dsh-client-locale` (all exact-pinned to the verified DSH version); runtime: `jsdom`, `@napi-rs/canvas`, `@resvg/resvg-js` for the headless PNG export (prebuilt, no install scripts) | webServer routes under `/harnessams` (read APIs plus the write routes — session config, the tool funnel, automation, self-check analysis — each behind a same-origin fence); `workspaceRegistry` (read-only session-to-workspace mapping); the dsh-ssh tool shell by alias (`ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download`, zero gating); local command execution through Node `child_process` (host plugin, outside the agent sandbox); its own report-viewer listener on a separate origin | 0.2.3-alpha.3 | implemented, preview (install from GitHub; npm pending) |
| SmartAnaSim | `dsh-harnessams-smart-ana-sim` | `harnessams-smart-ana-sim` | none of the `@deepseek-ai/dsh-*` packages; runtime: `@deepseek-ai/schemastery` for the family toggles | assembly-layer rejection (the netlist checks run before the simulator); scripts spawn the system Python; no web routes, no credentials, no SSH | 0.2.3-alpha.3 | implemented, preview (install from GitHub; npm pending) |
| SmartPostLayout | (repo in roadmap stage 2) | `harnessams-smart-post-layout` | — | — | — | not started |
| aligner | (repo in roadmap stage 3) | `harnessams-aligner` | — | — | — | not started |

The aggregate bundle `dsh-harnessams-suite` is a pure patch package that restates every member row (npm dependencies alone do not apply config layers); `@linxin666/dsh-ssh` is deliberately not a member.

Install methods and bundle membership: the repo `README.md`. Compatibility matrix: `compatibility.md`.
