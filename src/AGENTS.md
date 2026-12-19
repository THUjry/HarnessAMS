# AGENTS.md - HarnessAMS `src/` (the npm package root)

> Module map and implementation contracts for the package source. The repo-root `AGENTS.md` carries the repo rules and the tool surface; this file carries what a change inside `src/` must respect. Current state only - development history lives in the root project's chronicle, decision rationale in `docs/decisions.md`, host-level pitfalls (cordis service access, route disposers, port binding, sandbox response headers) in the root project's `AGENTS.md`.

## Layering

`src/` is the npm package root: `package.json` `files[]` is the tarball allowlist, and a module missing from it ships a package that cannot load (`tests/packlist.test.mjs` resolves every relative import inside the real pack list).

| Layer | Criterion |
|---|---|
| `lib/` | leaf primitives, node builtins only, no project or session context |
| `channel/` | process boundaries: local shell, dsh-ssh funnel, host python, file dialogs, OS open |
| `core/` | domain core: state stores, self-check orchestration, batch / progress / report / automation engines |
| `server/` | HTTP route payloads plus the report viewer's own-origin listener |
| `tools/` | the model tool faces |
| `client/` | the browser half plus the non-UI copy dictionary |
| root | entry, tool / skill registration infra, the byte-mirrored `subagent.js`, package data dirs |

Imports point inward: `lib` <- `channel` / `core` <- `server` / `tools` <- `index.js`. `client/` is loaded by the host module loader as classic scripts and imports nothing from the host half; `client.guide.js` is a package-local chunk of the client entry (`deps` in the entry registration, synchronous `require('./client.guide.js')`), not a separate module of its own. A cycle is a defect: `core/agentsmd.js` takes its remote-path helpers from `lib/paths.js` instead of `core/batch.js` for exactly that reason.

## Root modules

| File | Role |
|---|---|
| `index.js` | host-half entry: assembles the layers, registers the `/harnessams` routes and the model tools, exports the two system-prompt sections as static constants |
| `tool.js` | compiles the author-facing parameter DSL into the object-rooted JSON Schema the registry projects to the model; `required` may only be `true` (omit it for optional) |
| `skills.js` | registers every `skills/<name>/SKILL.md` into the host `ctx.skills` catalog (name + description only, bodies load on demand through the host `skill` tool) |
| `subagent.js` | subagent identity and per-session state policy; byte-identical mirror of the SmartAnaSim copy, which is the source of truth |
| `limits.js` | the single JS capacity-limit table (no loader; change this file only) |

## `lib/`

| File | Role |
|---|---|
| `io.js` | the single implementation of the promisified `execFile`, the BOM-tolerant JSON readers and the atomic tmp+rename writers |
| `paths.js` | the path primitives: package location and host home (`DSH_HOME`), and the POSIX remote path string logic; no fs and no channel |

## `channel/`

| File | Role |
|---|---|
| `localchannel.js` | in-cluster local channel: `bsub` / `bjobs` on this host, transfers are local copies, command execution goes through the official `ctx.shell` seam |
| `remote.js` | the only dsh-ssh shell: the `callTool` batch-contract funnel plus `execRemote` (remote `timeout -s KILL` wrapper, exit 137 = deadline, suspected-MaxSessions hint, outer AbortSignal sized for the replays) |
| `py.js` | host python channel: reads the SmartAnaSim service (`dshSmartAnaSim`) through `ctx.get` and trusts the answer; this package resolves no interpreter of its own |
| `picker.js` + `windows/picker.ps1` | the add-report picking surface: the plugin's own native file dialog (win32 spawns the PowerShell script), a manual absolute path, and the self-made directory listing as fallback |
| `linux/bash.js` | Linux bash executable resolution for the Linux interaction layer |
| `windows/powershell.js` | Windows PowerShell 5.1 executable resolution for the dialog child |
| `openlocal.js` | opens a report with the OS default application: a view action, never an execution surface (extension whitelist, existing regular file, quoting-safe characters, same-origin guard) |

## `core/`

| File | Role |
|---|---|
| `settings.js` | `<project>/.harnessams/workspace_config.json`: the settings section, its validation, and `SCHEDULE_FORMS` - the single source of truth for the six working forms; the worker scripts root resolution (`resolveScriptsSourceInfo`, the single implementation): a fresh project resolves its worker tree from the package install location (`packagedScriptsCandidates`), a root is usable only when it carries the worker file (`isUsableScriptsRoot`), a configured root that lost the worker file falls back to the first usable packaged sibling (`chooseScriptsRoot`, `fallback` flagged for the callers that warn), and the `HARNESSAMS_SIM_SCRIPTS_DIR` override never falls back |
| `project.js` | tier 2: session-to-workspace mapping over `ctx.workspaceRegistry`, the per-session store `sessions.json`, plus `anchorToolPath` / `resolveProjectTool` |
| `reconcile.js` | AGENTS.md block -> `workspace_config.json` reconciliation: every config write adopts the block's values first |
| `agentsmd.js` | writes the one marked project-config block (constraints, yaml, recommended-workflow table) |
| `selfcheckWorkflow.js` | builds that recommended-workflow table |
| `selfcheck.js` | self-check orchestrator: the pipeline steps, artifact-driven verdicts, evidence handling, finalize sync |
| `diagnose.js` | starts the diagnosis session for failed steps through the private session-controller channel |
| `checks.js` | local environment facts for the "list local environment" action and the AGENTS.md block |
| `checkparams.js` | the built-in check-parameter table and the session-table validator; the submit side hands the calling session's table to the pre-check |
| `batch.js` | batch channel internals: submit / poll command builders, the job file, terminal verdicts, the launch-time clean slate, the startup-log read, and the submit side of the worker scripts root: the final validation of the resolved root with actionable guidance (`simScriptsDir`), the result warning when a packaged root stood in for an unusable configured one (`scriptsRootWarning`), the per-call root override (`submitScriptsRoot`) |
| `batchstate.js` | the in-process state of the batch lifecycle: background-submit coordination (the in-process registry of submits in flight, the per-`remote_root` naming critical section, `BG_SUBMIT_CONCURRENCY` alias slots, stale-submitting detection), the in-flight batch watchers (one per run directory: what `batch_poll` waits on, superseded by a new submit into the same directory, a terminal verdict cached for the polls that follow), and the in-flight poll frames keyed by `exec.callId` for the session tool cards |
| `progress_files.js` | the single run-directory reading ladder (`sweep_progress.json`, `.worker_started`, `.batch_job.json`, `sweep_config.json`) shared by the server endpoints and the tools' local poll branch |
| `scriptTree.js` | the worker scripts tree: the single listings of the python tree and its sibling assets bucket, the copy-if-missing project-local staging into `<project>/.harnessams/scripts` (healed at self-check start, and only for a config that points the scripts root at the project's own tree - the packaged default root needs no copy), and the sync marker (`<project>/.harnessams/scripts_synced.json`): one entry per (machine alias, remote scripts root) with a digest of the local tree, so the tree uploads once until it changes |
| `automation.js` | automation store and stateless runner: task store, command library, in-memory run status, progress tracking, diagnosis fire-and-forget, the analyze / update routes, the over-50-line warning, fresh-project seeding |
| `report_render.js` | report HTML and data-JS templates plus the Node-side chart-spec builder |
| `figs_export.js` | headless per-chart PNG export (jsdom + the bundled plotly + resvg) over the same chart specs |
| `safetyrules.js` | the always-on pre-execute gate |
| `globalstore.js` | plugin-global store (`~/.dsh/harnessams.json`): node toolchain pins, local facts, display settings, and the `timing` / `progress_remote` configuration sections (duration strings, fail-open) |
| `forkdetect.js` | fork detection from the child log's end-seed marker, without chasing the branch point |

## `server/`

| File | Role |
|---|---|
| `dashboard.js` | report file resolution and payloads: each report's own directory is the boundary, MIME by extension, realpath fence; an unknown session/report id is retried 3 x 50 ms before the 404 (the sidebar's store write can still be in flight); and the packaged assets behind `/harnessams/assets/<name>` (whitelist by lookup, daily revalidation with a content+time ETag) plus the console's asset status (`assetsStatus`) |
| `dashorigin.js` | the plugin-owned listener report documents are served from: the web server's bind address, an OS-chosen port, a per-process token leading the path, `Content-Security-Policy: sandbox allow-scripts`, no cookies, no request-header logging |
| `machines.js` | read-only projection of the dsh-ssh host registry (`ssh_list`), no credentials |
| `progress.js` | `/api/progress` and `/api/progress-summary` file reads behind the tool cards |
| `progressRemote.js` | remote live progress for the `batch_poll` card |
| `remotebrowse.js` | remote directory browser: the initial level walks staged draft root -> `settings.remote_root` -> remote `$HOME`, an unlistable rung falls to the next and the last rung carries a `fallback` flag |

## `tools/`

| File | Tools |
|---|---|
| `batch.js` | `batch_submit`, `batch_poll` |
| `gen_report.js` | `gen_sweep_report`, `register_report` |
| `selfcheck.js` | `harnessams_selfcheck` (actions `run` / `status` / `stop` / `env` / `save_agentsmd`, optional `settings` write) |
| `trash.js` | `safe_trash` |
| `automation.js` | `config_automation`, `run_automation`, `local_exec` |

## `client/`

| File | Role |
|---|---|
| `client.js` | the browser half's entry as one classic script registered on `window.__ModuleLoader__` (no build chain; the host's package-local chunk channel serves the second file, `client.guide.js`, listed in the registration deps and required synchronously); locale-owned copy in the `L = { zh, en }` dictionary (the guide's lines come from the chunk and are merged in before `makeTr()`); every console section wrapped in the error boundary |
| `client.guide.js` | the console page's first-run guide as a package-local chunk: its own `{ id, chunk: 'client.guide.js', factory }` registration exporting `{ zh, en, css, GuideView }` — the `guide.*` zh/en dictionary lines, the guide stylesheet lines (appended inside the entry's one `<style>`), and the guide view (`tr` passed in as a prop); the first-run flag, centered entry and persistent button stay in `client.js` |
| `noUI.js` | the non-UI twin dictionary `NOUI = { zh, en }`: one `'key': 'text',` entry per line, literal text, `noUI(key)` returns a fresh `{en, zh}` pair and throws on an unknown key; product copy that reaches the user from the host half lives here, never inline and never escaped |

## Data directories

`assets/` (the project's single master `plotly.min.js` plus `THIRD_PARTY_NOTICES.md`), `locale/` (`en.json`, `zh.json` plugin-manager metadata), `scripts/selfcheck/` (`selfcheck_verify.py`, the verify script that runs where the data sits), `selfcheck/golden/` (the analytic psfascii dataset for `simulator=none`), `skills/` (the six bundled skills), `cordis.patch.yml`, `package.json`.

## Contracts that span modules

1. **Session identity**: every per-session store write keys on the effective session id - `exec.agent.id`, or a delegated subagent's topmost user-visible ancestor through `subagent.js`. The store stays keyed by user-visible sessions only.
2. **Relative tool arguments** resolve against the calling session's project root through `anchorToolPath`; a nested pre-check receives the anchored absolute path and the calling session's confirmed check table (its `check_params` argument - the engine reads no store; a session that confirmed none passes nothing and the built-in defaults apply).
3. **Working forms**: `SCHEDULE_FORMS` is the only source for which of the six `cluster_env` x `scheduler` forms needs `machine_id` and `remote_root` and which chain it runs; validation, the self-check chain choice and the submit-side local / remote decision all read it, and the client mirrors only the two row-visibility predicates (it cannot import server modules).
4. **Settings write face**: exactly one - the `harnessams_selfcheck` `settings` argument (full or partial, merged key by key, validated and written before the action runs), reached by the UI through `POST /api/tool`. `GET /api/project-settings` is table-init only.
5. **dsh-ssh consumption**: only `ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download`, all through `channel/remote.js`. Results are structured values on `result.value` and connect or channel failures arrive as values, not throws; `tools.execute` requires the batch input shape with a signal. A broken connection replays a non-idempotent exec up to three times, so submit commands carry marker + flock guards and `overwrite: true` clears stale markers and tags the fresh ones. Every real launch then clears the previous run's state files first - `sweep_progress.json`, `errlog.txt`, `.worker_started`, and under `overwrite` the old point receipts too - after the in-lock replay check, so a replay still finds the finished run untouched while a re-run opens on its own 0 of N. `ssh_download` is single-file and the upload tool has no `recursive`.
6. **Submit contract**: every scheduler is a quick launch (stage the run directory, start the worker, verify startup, record the job file, return a non-terminal state). A model call's remote submit runs as a `ctx.jobs` task coordinated by `batchstate.js`; the job file goes `submitting` -> the complete record or `submit_failed` with `step` / `error`. The worker scripts tree uploads once per (machine alias, remote scripts root) - `scriptTree.js`, checked inside the naming critical section - unless `sync_scripts` says otherwise (`true` forces, `false` never). The moment the record is complete a second `ctx.jobs` task, the batch watcher (`batchstate.js`), starts reading the batch every 5 s: its completion notice carries the verdict in `batch_poll`'s result shape, a first failed point while the batch runs settles the watch early and hands the batch to a successor watch that reports the terminal verdict (two notices, both job settlements; a green batch keeps one), it retires as `completed` after 20 minutes while the job runs on, it is `failed` only when it loses the batch, a terminal verdict stays cached for the polls that follow, and a new submit into the same run directory supersedes it. `batch_poll` is the foreground wait: with a live or settled watcher and no override arguments it waits on the watcher and makes no remote request of its own; otherwise it polls by itself. A blocking poll (wait_sec > 0) is budgeted to the current turn — its start time comes from the host's `session/event` turn/start stream, kept per session in `tools/batch.js` — and once the turn is 20 minutes old the call fails with the wrap-up guidance; `force_wait: true` overrides and `wait_sec: 0` snapshots stay free. An unknown turn start (a plain tool embed, a session loaded mid-turn) fails open. The light files a terminal poll pulls back (`sweep_progress.json`, `errlog.txt`) are never staged as inputs. Terminal verdicts are artifact-driven and failure-first: a `sweep_progress.json` with `status: failed`, a bjobs `EXIT` / `ZOMBI` line, or an `errlog.txt` in the run directory each decide `failed` before any other signal, and `partial` is terminal for that submission. A batch that failed before its first point adds the tail of its startup log - `bsub.err` under LSF, `ssh_worker.log` for a detached launch.
7. **Report pipeline**: `report_render.chartSpecs()` feeds both the browser page and `figs_export.js`; each report owns its data directory `SimResults/<report base name>/`; registration targets the calling session and `register: false` opts out. The spec's `default_round` names the round the page opens on (the first-listed one when omitted; an unknown id is rejected). The document is served by `dashorigin.js` while file resolution stays in `dashboard.js`. The viewer resolves `(sessionId, reportId)` from the store per request, so the iframe only ever names a confirmed id - the sidebar holds a just-added report out of its selectable list until its PUT answers, and `resolveReportFile` retries an unknown id (3 x 50 ms) before the 404 so an in-flight write cannot strand a frame.
8. **Self-check runs** land in `<project>/.harnessams/selfcheck/<runId>/`. A clean run's artifacts are deleted at finalize, a diagnosed or failed run keeps its evidence, the next run's start cleans historical evidence, and `selfcheck_run.json` always survives. Finalize re-syncs the AGENTS.md block unconditionally, so the recorded self-check facts can never go stale.
9. **Automation**: the task store is `.harnessams/automation.json` and the command library `.harnessams/automation/`; run status is process memory (`RUN_MEMORY`) and never a disk record. A local task calls one host-scope registered tool per non-comment line with the project injected; `local_exec` is automation-internal and a caller gate rejects a direct model call.
10. **Safety gate**: `safetyrules.js` is always on, not config-gated and without an escape hatch - a standalone ssh token in any `bash` / `pwsh` / `local_exec` command is denied, PDK strings in `read` / `ssh_download` paths or `local_exec` commands are denied, a `dsh-ssh.json` string in any command or in a `read` / `ssh_upload` / `ssh_download` path is denied, and a PDK string in a `bash` / `pwsh` / `ssh_exec` command is an ask handed to `ctx.approval`.
11. **Python**: precedence is the per-call `remote_python` argument, then the project pin, then the SmartAnaSim resolver; when no interpreter is resolved the local verify falls back to the in-process computation.
12. **Routes**: `ctx.webServer.register(route)` takes a single argument and returns the disposer - an effect must `return` it.

## Test map

The one function-to-test map of this package: each area maps to the test files that cover it (file-level, no line numbers or test names). Keep it in the same commit that adds, removes or re-homes a test file; the suites run with bare `node --test` from the repo root.

| Area | Test files |
|---|---|
| `index.js`, `tool.js`: plugin metadata, the `/harnessams` prefix route, the model tools, both system-prompt sections, every tool's object-rooted JSON Schema, the packaging contract | `tests/entry.test.mjs` |
| Per-tool model-face token budget | `tests/toolbudget.test.mjs` |
| Tarball allowlist: every packaged module ships the relative targets it imports | `tests/packlist.test.mjs` |
| Write routes: cross-site and opaque-origin refusal, the JSON content-type gate | `tests/routesguard.test.mjs` |
| `subagent.js`: the effective session id walk, seeded-chain inheritance, the byte-identical mirror guard | `tests/subagent.test.mjs` |
| `skills.js` and the bundled skill bodies: catalog registration, resources, the smith-chart series fragment | `tests/skills.test.mjs` |
| `lib/` (`io.js`, `paths.js`) | `tests/lib.test.mjs` |
| `batch_submit` / `batch_poll` - `tools/batch.js`, `core/batch.js`, `core/batchstate.js`, `core/scriptTree.js`, `channel/remote.js`: scheduler matrix, submit contract, pre-check gate, wait_sec polling, abort contract, toolchain pin resolution, auto-naming, relative `run_dir` anchoring, background submit, the background watcher, the scripts sync marker, the launch-time clean slate, the startup-log tail, the worker scripts root | `tests/batch.test.mjs` |
| `core/batchstate.js`: the callId-keyed in-flight frame store | `tests/pollframes.test.mjs` |
| `core/progress_files.js`, `server/progress.js`, `server/progressRemote.js`: the run-directory reading ladder, project summaries, the `/api/progress*` endpoints | `tests/progress.test.mjs` |
| `core/project.js`: `anchorToolPath` | `tests/anchorpaths.test.mjs` |
| `core/project.js` with `core/settings.js` and `core/checkparams.js`: the session-to-workspace mapping, the per-session store, `resolveProjectTool`, settings validation, the built-in check table and the session table | `tests/server.test.mjs`, `tests/checkparams.test.mjs`, `tests/subagent.test.mjs` |
| `harnessams_selfcheck` - `core/selfcheck.js`, `tools/selfcheck.js`, `core/globalstore.js`, `core/reconcile.js`, `channel/py.js`: settings validation and the single write face, orchestration flows, the golden dataset, auto-pin, routes, `selfcheck_end_action` | `tests/selfcheck.test.mjs` |
| `core/agentsmd.js`: the AGENTS.md project-config block (template, values sync, reconcile) | `tests/agentsmd.test.mjs` |
| `core/selfcheckWorkflow.js`: the recommended-workflow table | `tests/selfcheckWorkflow.test.mjs` |
| `core/diagnose.js`: the diagnosis-session handoff | `tests/diagnose.test.mjs` |
| `core/forkdetect.js`: fork detection | `tests/forkdetect.test.mjs` |
| `gen_sweep_report` / `register_report` - `tools/gen_report.js`, `core/report_render.js`, `core/figs_export.js`: rendering, registration, the PNG gate, the smith kind and aux charts, relative `spec` / `report_path` anchoring | `tests/report_inject.test.mjs` |
| `server/dashboard.js`, `channel/picker.js`, `channel/openlocal.js`: report file resolution, pickers, open-local, the viewer-origin handout | `tests/dashboard.test.mjs` |
| `server/dashorigin.js`: the report viewer listener (own origin, path token, sandbox CSP, lifecycle) | `tests/dashorigin.test.mjs` |
| `server/machines.js`, `server/dashboard.js` (the asset status), `core/checks.js`, `channel/remote.js`: the dsh-ssh host projection, the plotly asset status, local environment facts | `tests/server.test.mjs` |
| `server/remotebrowse.js`: the remote directory browser | `tests/remotebrowse.test.mjs` |
| `safe_trash` - `tools/trash.js`: round trip, fences, purge, empty, rollback | `tests/trash.test.mjs` |
| Automation - `tools/automation.js`, `core/automation.js`: the task store, the shared command library, the sequential runner, `config_automation` / `run_automation` / `local_exec`, the in-memory run status | `tests/automation.test.mjs` |
| `core/safetyrules.js`: the pre-execute red lines (ssh token, PDK string, `dsh-ssh.json`) | `tests/safetyrules.test.mjs` |
| `client/noUI.js`: the bilingual copy dictionary, key usage parity, no escaped CJK code point in server modules | `tests/noui.test.mjs` |
| `core/globalstore.js` and `limits.js`: global timing / progress_remote config sections, duration parsing, console row patch routes, capacity limits table | `tests/globalconfig.test.mjs` |
| `client/client.js`, `client/client.guide.js`, `assets/`, `server/dashboard.js` (the vendored list): the first-run guide, the console sections, bilingual copy, vendored packages | `tests/guide.test.mjs` |
