# HarnessAMS

> HarnessAMS top-level entry repo: plugin index + install guide + compatibility matrix; also hosts the aggregate bundle `dsh-harnessams-suite`. Mission: an open-source project doing AMS (analog/mixed-signal) design with an LLM harness, built on the DSH (`@deepseek-ai/dsh`) plugin system — "everything is a plugin". **Current status**: stage 1 (core entry + pre-layout simulation) development complete and feature-frozen; plugins are implemented and smoke-tested but **not yet published** — the npm install commands below become usable after the v0.1.0 release; use the dev-mount until then. This repo's docs describe the current implementation only; development history lives in the root HarnessAMSproject repo's stage chronicle.

## Plugin index

| Plugin | npm package | row id | Responsibility | Stage | Status |
|---|---|---|---|---|---|
| HarnessAMS (top) | `dsh-harnessams` | `harnessams-top` | Sidebar UI + orchestration: console page in the DSH official settings-page row style (core configuration — the working-environment switch, migrated from the project overview and riding the ACTIVE session's project, confirm-gated, a single-key write — plus display settings), project = DSH workspace, right-sidebar strip = project overview + session (per-session dashboard + check params; staged project settings/self-check — the working-environment switch no longer lives in the panel — + AGENTS.md config-table sync + dsh-ssh remote-dir picker); the managed scan channel (`batch_submit` with its local/ssh/lsf schedulers, semantics set by the project's `cluster_env` working environment, D-001 — worker tree from the project's `sim_scripts_dir`; `batch_poll` monitoring with the terminal auto-fetch and a per-point digest), the simulator-agnostic report/ops tools (`gen_sweep_report`/`register_report`/`safe_trash`; D-008: spec-driven pure report renderer + opt-in headless per-chart PNG export gated by the calling session's Report figures option + the RawResults/SimResults/Figs/report-at-root layout; D-003: standalone report registration), the `harnessams_selfcheck` tool, and the automation trio (`config_automation`/`run_automation`/`local_exec`: task CRUD + run over the shared `.harnessams/automation/` .txt command library and the `.harnessams/automation.json` task store, executed per `mode` — `remote` shell scripts on the project's `machine_id` or `local` one host-scope registered-tool call per non-comment line on this host, host-side shell commands through `local_exec` — one command via the official ctx.shell seam, the project as cwd, a deadline plus output caps, automation-internal (direct model calls rejected), its command watched by the always-on red lines, file writes out of the automation contract) — 9 tools — plus five bundled skills (`batch-sweep` the generic scan methodology, `cluster-setup` the cluster toolchain verification/override face (harvest the login startup chain, verify the candidates, explicit pin write — a green self-check pins the measured toolchain automatically, D-006/D-003), `dca-cell-design`, `dca-cascade-analysis`, `automation` the automation task list) registered into the host skill catalog (`src/skills/`) | stage 1 | implemented (this repo, `src/`) |
| HarnessAMS-SmartAnaSim | `dsh-harnessams-smart-ana-sim` | `harnessams-smart-ana-sim` | Simulation, pure tool set usable standalone (D-001): Spectre netlist pre-check for hand-written run directories (`spectre_pre_check` — pure JS, hard PDK isolation), S-parameter reading/extraction, the Virtuoso schematic interaction tools (`gen_vsch_import` / `gen_vsch_export`: ready-to-run command/SKILL-text assembly for the netlist <-> OA round trip), and the on-demand data-integrity diagnostic `post_check` (the single tool-shaped exception to the script-face ruling — collect-style, report-only), plus the directly runnable sweep worker / analysis scripts under `scripts/` and the bundled `smart-spectre` configuration skill | stage 1 | implemented (separate repo) |
| HarnessAMS-SmartPostLayout | (repo in stage 2) | `harnessams-smart-post-layout` | One-click post-layout simulation | stage 2 | not started |
| HarnessAMS-aligner | (repo in stage 3) | `harnessams-aligner` | Multi-level alignment | stage 3 | not started |

## Repository layout

```
src/                     dsh-harnessams — console plugin package:
                         index.js (host-half routes + model-tool registration, plain JS, no build chain),
                         lib/ (zero-dependency leaf primitives: io/paths/remotepath),
                         channel/ (process boundaries: remote.js the dsh-ssh funnel, localchannel.js,
                                  py.js, picker.js, openlocal.js),
                         core/ (domain core: project/session/config stores, self-check orchestration,
                                batch/progress/report engines, automation.js, safetyrules.js,
                                pollframes.js, scriptStage.js),
                         server/ (HTTP route payloads: assets/dashboard/progress/progressRemote/
                                  machines/remotebrowse),
                         tools/ (batch.js, gen_report.js, selfcheck.js, trash.js, automation.js),
                         tool.js / skills.js / subagent.js (registration infra + the byte-mirrored identity policy),
                         client/client.js (browser half — single-file classic script on window.__ModuleLoader__),
                         skills/ (bundled skills), assets/ (plotly.min.js + THIRD_PARTY_NOTICES),
                         scripts/selfcheck/ (compute twins), selfcheck/ (RC gen script + golden dataset)
install_suite/           dsh-harnessams-suite — aggregate bundle (pure patch package)
tests/                   unit tests (bare node --test, from the repo root; see the Test map below)
docs/                    plugin index, compatibility matrix, decisions
CHANGELOG.md / SECURITY.md / PUBLISH.md
```

## Test map

Every functional area maps to its test files (file-level; the suites run with bare `node --test` from the repo root):

| Functional area | Tests |
|---|---|
| `batch_submit` / `batch_poll` — scheduler matrix, submit contract, netlist pre-check gate, wait_sec polling, in-flight frame store publication, abort contract, toolchain pin resolution, auto-naming | `tests/batch.test.mjs` |
| in-flight poll frame store (`core/pollframes.js` — callId-keyed frames shared by `batch_poll` and the session card) | `tests/pollframes.test.mjs` |
| `harnessams_selfcheck` — settings validation and the single write face, orchestration flows, golden dataset, telemetry/auto-pin, routes | `tests/selfcheck.test.mjs` |
| AGENTS.md project-config block (template, values sync, reconcile) | `tests/agentsmd.test.mjs` |
| recommended-workflow table | `tests/selfcheckWorkflow.test.mjs` |
| `gen_sweep_report` / `register_report` — rendering, registration, PNG gate, plotly chain, subagent lineage | `tests/report_inject.test.mjs` |
| `safe_trash` — round-trip, fences, purge, entry-as-item layout restore + `emptyTrash` (per-entry purge, missing root = empty) | `tests/trash.test.mjs` |
| automation task store + shared command library + sequential runner + `config_automation`/`run_automation`/`local_exec` faces + the local tool-call channel (mode, project injection, per-line errors) + the in-memory run status (RUN_MEMORY, the last_run/result routes) + oversize warning + seeded demo + `POST /api/automation/delete` | `tests/automation.test.mjs` |
| safety rules gate (`src/core/safetyrules.js` — pre-execute red lines: a standalone ssh token in any bash/pwsh/`local_exec` command, PDK strings in `read`/`ssh_download` paths and `local_exec` commands) | `tests/safetyrules.test.mjs` |
| per-project config + check-params chain + per-session store | `tests/server.test.mjs`, `tests/checkparams.test.mjs` |
| dashboard/report browsing, pickers, open-local, report-stat routes | `tests/dashboard.test.mjs` |
| progress ladder, project summaries, `/api/progress*` endpoints (callId fast path) | `tests/progress.test.mjs` |
| remote directory browser (`/api/remote-browse`) | `tests/remotebrowse.test.mjs` |
| fork detection | `tests/forkdetect.test.mjs` |
| diagnosis-session handoff | `tests/diagnose.test.mjs` |
| subagent identity policy + cross-repo mirror guard | `tests/subagent.test.mjs` (the same policy is mirrored in the SmartAnaSim repo) |
| plugin entry, tool schemas, system-prompt sections, packaging, client static contracts | `tests/entry.test.mjs` |
| bundled-skill registration and resources | `tests/skills.test.mjs` |
| `src/lib` leaf primitives (io, paths, remotepath) | `tests/lib.test.mjs` |
| first-run guide, console settings-style sections (core config + display), and vendored assets | `tests/guide.test.mjs` |

## The three-tier UI (DSH Web)

The plugin surfaces itself inside the DSH Web client (no separate page URL):

1. **Global console page** — the "HarnessAMS" entry in the left sidebar (next to Plugins / Automation tasks) opens a full page in the DSH official settings-page row style, two sections: **Core configuration** (the working-environment switch — migrated here from the project overview panel; it rides the ACTIVE session's project, stays gated by a confirm dialog because it changes every scheduler's meaning, and writes the single `cluster_env` key) and **Display settings** (the session tool-card toggle, on by default; and the self-check freshness window — a plugin-global number of minutes, `PUT /api/global-config`, stored beside the node toolchain memory in `(DSH_HOME || ~/.dsh)/harnessams.json`, D-003). The page no longer lists machines (the dsh-ssh panel owns hosts) or digital assets (the vendored plotly package keeps serving through `/harnessams/assets/`).

   Remote connectivity is delegated entirely to the **@linxin666/dsh-ssh** plugin (dsh-remote is retired) — HarnessAMS keeps no server registry and no ssh channel of its own. The **remote root is a per-project setting** (`workspace_config.json` settings.remote_root, edited in the project overview settings table), NOT dsh-ssh data. Host management (aliases/credentials) and the **interactive SSH terminal stay in dsh-ssh itself** — HarnessAMS deliberately does not duplicate them. Prefer key-based auth with no stored passphrase; passwords in dsh-ssh are plaintext at `~/.dsh/dsh-ssh.json` (0600).
2. **Project = DSH workspace** — a project is nothing more than a DSH workspace (a local folder). Its whole state is the per-project `.harnessams/` store: `workspace_config.json` (the single config: `workspace` install facts + `settings` incl. the remote root), `sessions.json` (versionless, D-003; every DSH session is a work unit with its own dashboard reports and confirmed check params; a forked session deep-copies the last-active session's entry — deliberately branch-point-independent, detected from the child session log's fork marker; the store is keyed by USER-VISIBLE sessions only — a delegated subagent resolves to its topmost user-visible ancestor, `src/subagent.js` D-003, so delegation-run reports and check tables land in the user session's entry), and `selfcheck/` run directories. The task concept is retired (D-003); legacy `tasks.json` stays on disk unread.
3. **Right-sidebar tab (local projects)** — one plugin tab, **HarnessAMS**, sits in the right-sidebar strip next to the host tabs. Its first-level strip carries exactly two entries (D-003; the task concept is retired): **Project overview** first — the tab's default display, project-scoped (project settings/self-check, detailed below; a module cache re-renders it from the last snapshot on same-project session or strip switches, no blank refetch) — then **this session** with two sub-views: **Dashboard** as the report panel (`gen_sweep_report(spec=...)` registers the generated report into the CALLING session — `exec.agent.id` is the SessionId, and a delegated subagent resolves to its topmost user-visible ancestor (`src/subagent.js`, D-003); no `task=` parameter; `register: false` renders without attaching (attach later with `register_report {report_path}`, which takes ANY existing local HTML — D-003, identity and entry fields auto-filled from the caller); browse the local disk to add existing reports and switch them in a newest-first dropdown, the default view being the latest report (adding is file-first (D-010: the add action pops the plugin's own native OS file chooser through `POST /api/pick-file` — `src/channel/picker.js`, the filter pinned to `*.html;*.htm`; ANY failure (no desktop on web-SSH/remote sessions, spawn failure, timeout) silently falls back to the self-made listing — a user cancel does nothing; `POST /api/pick-directory`, the host's native folder dialog, stays a public route but is no longer chained into the add flow)); the report panel embeds the current report in an iframe (with a ↻ hard-reload button and a `/api/report-stat` mtime/size auto-reload poll, rendering offline through the report HEAD's same-origin plotly route step — read-only `/harnessams/dash/<sessionId>/<reportId>/…` serving), and the **Open** button launches the current report with the OS default application through `POST /api/open-local` — as a local file, so the report's relative plotly/`SimResults/*.js` and `Figs/` references resolve offline (that click also seeds the project plotly copy copy-if-missing and declares `plotly_url` in the project's workspace config, the on-demand step of the report's three-step plotly chain — route default, project-copy and CDN fallbacks — see `docs/decisions.md` D-008); a per-session **Report figures** switch (the `gen_sweep_report` PNG gate, default off) sits above the dashboard toolbar and merges through the same `PUT /api/session-config`) and **Check params** as an editable table of the assembly-layer check parameters — the ideal R/C/L plausibility ranges (six value+unit fields, a unit dropdown per field — ohm~Mohm / fF~uF / pH~nH; scientific notation and plain decimals both parse) plus the unit-check switch and the multiplier (nf/m) ranges — stored PER SESSION in `sessions.json` via `GET/PUT /api/session-config` (unconfirmed drafts show the fallback as gray ghost values with a source line; the effective chain for SmartAnaSim's check library is built-in defaults ← project `check_params.json` fallback ← the session's confirmed table, keyed by the shell-env built-in `DSH_SESSION_ID` (a delegated subagent rides its topmost user-visible ancestor's id, `src/subagent.js` D-003), so a confirmed change takes effect on that session's next assembly run). A project that already has a `.harnessams` store auto-opens the sidebar on a session's first sight — brand-new sessions included, ~2 s after creation; an explicit user close always wins. The sidebar **follows session switches when it was open** (the conversation header's `HarnessAMS` button re-opens the tab; a collapsed sidebar stays collapsed), and the strip selection and the sub-view both survive remounts and reloads (module memory + disk). The remote-terminal sub-view was removed with the dsh-remote retirement: the interactive shell is dsh-ssh's own terminal panel, same credentials.
   The **project settings + project self-check** block is the Overview's config/self-check entry (the per-machine health-check panel is retired; its machine facts live on in the AGENTS.md config table); beside it the **Automation** sub-tab lists the project's automation tasks: an interactive task list (sortable by name/created/updated, click-to-expand detail showing the referenced `.txt` command files one per line, a per-row Run button that flips to Abort while its POST is in flight; the two time columns render relative ages with the absolute stamp on hover, a status column shows the task's last run from the plugin process's memory (empty/running/succeeded/failed/aborted), and clicking a finished status fetches the full result into the dialog echoing the per-command ok/exit/output — runs no longer auto-open it; each row also carries a trailing Delete button behind a confirm dialog — the entry goes, the shared `.txt` files stay; the detail view names the task's channel — remote machine_id shell vs local tool-per-line — and flags command files longer than 50 lines, preferring heavy content uploaded to the server and referenced by path; a fresh project seeds one local demo task, Empty project trash, through `POST /api/project-init`). Runs are manual and agent-free, dispatching per `mode` to the same stateless runner through `GET /api/automation` (the list plus each task's light `last_run`) + `POST /api/automation/run` (same-origin, best-effort abort on disconnect), the full result fetched on demand through `GET /api/automation/result`; configuration is the `config_automation` tool. The button row carries, left to right: **Save to AGENTS.md** — rewrites the marked `hams-config` block at the head of `<workspace>/AGENTS.md` (core-constraints bullets, the yaml with plugin-measured facts — settings snapshot, node/python versions with absolute executables, the latest finished self-check run's id/time/verdicts, remote paths — and the recommended-workflow table for the current settings); **One-click self-check** (see below); **List local environment** — display-only rows (connectivity, node, python with absolute executable paths, write probe; the sky130 row is retired); **Check all & save** — runs the self-check, then saves once it lands. All four buttons funnel into the **`harnessams_selfcheck`** tool runner (action `run`/`status`/`stop`/`env`/`save_agentsmd`) through `POST /api/tool` — and each commits pending table edits first, so the table can never diverge from the file. Conversational agents drive the same tool directly; its optional `settings` object (full, or partial — a partial payload is merged key by key over the stored settings) is validated and written BEFORE the action runs — the single config write face in the system (the retired `POST /api/agents-md` / `PUT /api/project-settings` routes answer 404/405 with a pointer). Store creation lays the AGENTS.md block down as core-constraints bullets plus an EMPTY yaml table (no prose): the workspace's first session reads it in its instruction baseline, runs the checks, fills the table with measured values, and only then starts the task — the user may explicitly waive the self-check, and the agent judges that itself; the plugin's `apply()` itself never writes. `.harnessams/` is plugin storage — the block, not the store, is the model-facing config surface. Plugin writes are external writes (no watcher): the block reaches context on the next session or after the next first-party fs call, as an appended instruction delta — prefix cache intact (mechanism: the DSHstudy context-sync note).

   The settings table renders the `workspace_config.json` `settings` (`cluster_env` in-cluster/out-of-cluster — its switch is the console page's core configuration, confirm-gated because it changes every scheduler's meaning; `run_mode` local/remote, `machine_id` shown as the remote node used for this verification, `remote_root`, `selfcheck_remote_dir`, `scheduler` lsf/ssh, `simulator` spectre/none, `compute_script_local`/`compute_script_remote` python/js, `remote_python`/`remote_spectre_cmd` — the cluster toolchain pins, D-006: absolute paths to the worker interpreter and to the spectre executable; a green self-check pins what its jobs measured automatically and remembers it per node (D-003), the `cluster-setup` skill is the verify/override face; deliberately NOT a table row — the explicit write face is `harnessams_selfcheck` and the AGENTS.md yaml is where they are kept). Columns cascade off the mode/simulator choices (a local project hides machine/scheduler/remote-compute; simulator=none hides the scheduler). The gen_sweep_report PNG gate is not a project setting: it is the session's own **Report figures** option, a switch above the session dashboard (default off). a stored relative `selfcheck_remote_dir` resolves against `remote_root`. The one-click **self-check** then walks the whole pipeline under those settings — machine, connection, environment, permissions, tools and compute — with ideal RC low-pass/high-pass testbenches (3×3 parameter grid, no PDK): `simulator=spectre` runs gen (the package's `gen_selfcheck_rc.py`, directly from its install location with the project root as cwd — nothing is staged into the project, the `script/` folder is retired) → batch_submit(scheduler=local, with the built-in netlist pre-check) → batch_poll → the standalone parser → pointwise verify (locally; in-cluster only), or batch submit/poll → remote parse+verify → result download + cross-check (remotely; an LSF failure is diagnosed immediately and retried once with `scheduler=ssh` when a machine is configured); `simulator=none` skips the simulator entirely and replays a bundled analytic golden dataset through the parser + compute (locally, or upload → remote compute → download + cross-check). Verification compares every frequency point against the analytic RC response (1% tolerance) in the selected compute script — python or js locally (js runs in-process), python or node remotely. Runs land under `<project>/.harnessams/selfcheck/<runId>/`: a clean run's artifacts are deleted at finalize, a diagnosed/failed run keeps its evidence for the diagnosis sessions until the next run cleans history, and finalize unconditionally re-syncs AGENTS.md so `last_selfcheck_*` never goes stale. A green run also auto-pins the toolchain its jobs measured (the worker records its interpreter + resolved spectre into `sweep_progress.json`; finalize writes the two pins and the plugin-global node memory before the sync — D-006/D-003). The status cells restore from the AGENTS.md block after the in-browser run state is gone (page reload): a verdict within the plugin-global freshness window (console display settings, `selfcheck_fresh_min`, default 30 min) keeps its check marks, past the window the cells flag the timeout, a null overall keeps the dash — `GET /api/project` carries the facts. Failures start diagnosis sessions automatically (through the private session-controller channel, `core/diagnose.js`).
4. **Session tool cards (conversation)** — DSH renders a generic JSON card for every model tool call; HarnessAMS registers the `tool.call.toolview` slot for `batch_poll` alone (D-004 — the single monitoring face; keyed by exact wire tool name; every other tool call, `batch_submit` included, stays on the DSH generic card). A card shows a status badge, a progress bar with succeeded/failed/pending counts, and the project-level batch aggregate ("3/5 batches done · 120/360 sims · 240 pending"). The first frame is local and immediate (D-004): a 0/N `submitted` from the run dir's `.batch_job.json` — a carded call never shows a dead placeholder, and even a batch that finished between two polls displays its 0/N first frame and then the N/N result. While the call blocks, the card polls `/api/progress-remote` (the batch's own counters ON the remote host, 5 s, workspace-fenced; server-side single-flight cache keeps it to one ssh exec per run dir per ~4 s) with the local ladder each tick; a `scheduler="local"` run reads the run directory's own files at the same cadence; an unreachable remote keeps the last frame plus a dim note. Settled cards fetch the cross-batch summary once from `/api/progress-summary`; the result view adds the per-point digest (index/status/params). An expandable details section keeps the raw args/result JSON; the console-page display settings toggle turns the cards off (browser-local preference; the off state renders the raw shape itself since the occupied key cannot fall back to the DSH generic card). The onboarding guide covers the cards in its sixth section.
## Simulation execution modes

A sweep always starts with the same write step — hand-author `template*.scs` + `sweep_config.json` (the `dca-cell-design` / `smart-spectre` skill pages carry the template contract: `@@P@@` placeholders on the parameters statement and on include lines (path/`section=` sweeps), the circuit references parameters by name; SI-suffixed numbers only, never scientific notation; ideal R/C/L values are literals or parameter names, never expressions; `m` is rejected by default (a same-line `// m-release` comment releases it); an omitted temperature only warns — the worker fills 27 °C; reserved words on name slots and non-identifier name forms are errors (backslash escapes banned), and a template above 10 KB warns / above 100 KB is rejected) — then only the execution channel differs. All three schedulers submit the SAME run directory + worker through `batch_submit`, which runs the same netlist pre-check automatically before staging anything — no separate validation call is needed (`no_pre_check: true` waives it after a reviewed failure); they differ in WHERE the worker runs — and each scheduler's meaning follows the project's **working environment** (`cluster_env` in `workspace_config.json`, switched by the console-page core-configuration toggle behind a confirm dialog; D-001):

- **in-cluster** — the DSH host itself is a cluster node, on the shared cluster filesystem;
- **out-of-cluster** (the default) — the host sits outside the cluster and every remote operation crosses dsh-ssh (upload/exec/download).

Both environments assume ONE filesystem shared by all cluster nodes; they differ only in whether the DSH host sits on it (in-cluster staging is a plain local copy and nothing ever crosses ssh; out-of-cluster files cross only the host-to-cluster boundary, never node-to-node).

| scheduler | in-cluster | out-of-cluster |
|---|---|---|
| `local` | the DSH host itself, detached background worker (in-cluster ONLY — rejected out-of-cluster) | unavailable |
| `ssh` | another node over ssh: staging stays a local copy, only the detached launch crosses ssh | the ssh node itself, detached launch (a second hop goes through the dsh-ssh proxy config) |
| `lsf` (default) | `bsub` on this host through the official ctx.shell seam; bjobs and the progress files read locally | ssh to the cluster, then `bsub`/`bjobs` there |

All three schedulers share ONE submit contract: the submit is a quick launch (stage, start the worker, verify startup, record `.batch_job.json`, return a non-terminal state) and all monitoring goes through `batch_poll` — only the launch internals differ (local spawn / nohup over ssh / bsub; progress comes from the run-dir ladder / remote progress files / bjobs respectively).

`machine_id` (a dsh-ssh alias) and the fencing `remote_root` resolve from the project settings when omitted — the normal case; a per-call `machine_id` is only for spreading a sweep across nodes. The toolchain pins resolve the same way (D-006): `remote_python` (the interpreter that runs the worker) and `remote_spectre_cmd` (the spectre executable the bundled worker drives) are the project's absolute paths on the cluster side — omit `remote_python` and the pin applies, `null` keeps the bare default, and an explicit value must be an absolute path; a green self-check pins the measured paths automatically and the `cluster-setup` skill verifies/overrides from the login startup chain. In-cluster lsf needs no machine (bsub runs right here). The worker scripts tree for the remote modes is the project's `sim_scripts_dir` (a fresh project records the package install location as its scripts root; a config-explicit project-local root heals lazily at self-check start — D-002; legacy explicit values stay; env `HARNESSAMS_SIM_SCRIPTS_DIR` overrides). A `sim_scripts_dir` argument to `batch_submit` that names an existing directory replaces that root for any scheduler (a custom or test worker tree); any other value is ignored — the session-anchored project root applies (no path walk-up).
**Multi-node**: `machine_id` is a per-call argument, so any dsh-ssh alias works as the target (the machine card / `ssh_list` is the inventory — the configured `machine_id` renders as one AGENTS.md yaml row so the model sees the project's machine; alias inventories and hosts still never appear, the remote side stays paths-only), and `lsf_node` pins an LSF job to a host or host list — `bsub -m "<lsf_node>"` (e.g. `node2`, or `"node2 node3"` to spread). Repeated submits spread one sweep across nodes; the shared filesystem guarantees every node sees the same run directory.

### Mode 1 — local (in-cluster only: the DSH host runs Spectre itself)

Spectre must be installed on the DSH host, and the project must be `cluster_env=in-cluster` (the submit rejects `scheduler="local"` out-of-cluster). The submit spawns the worker as a detached background process (stdio to `.batch_local.out`/`.err` in the run directory, `--work-dir` appended) and returns immediately; the worker carries its own global budget, so a forgotten run still terminates by itself. The poll reads the run directory and checks the worker's pid: a worker that died (bad arguments, a crash) reads `failed` with its stderr tail in `errlog_tail` instead of `running` until `wait_sec` runs out, and a spawn that cannot start (no python on PATH) rejects the submit.

# hand-write template.scs + sweep_config.json per the skill contract (write step)
spectre_pre_check(run_dir=...)                        # validate: @@ placement, sweep presence, value gates
batch_submit(run_dir=..., worker="spectre/spectre_sweep_worker.py", scheduler="local")
batch_poll(run_dir=..., wait_sec=600)                 # bounded blocking wait — the live card window
python <sim_scripts_dir>/spectre/spectre_psf_parse.py --work-dir <run_dir> --format csv   # script-face parsing
gen_sweep_report(spec=...)                            # after your own analysis

Everything lands in the local run directory — analyze immediately, no retrieval step.

### Mode 2 — ssh (detached launch on a node, no LSF)

Same worker, but launched on the target node as a DETACHED background process: the submit's guarded block (`flock` + replay markers + worker + done marker) runs as one `nohup sh -c …` with every fd redirected (stdout/stderr → `ssh_worker.log` in the run dir), so it survives the ssh channel closing; the submit waits ~20 s for the worker's own `.worker_started` marker, records the job file, and returns `running` — then `batch_poll` monitors exactly like the other schedulers. Requires the target's dsh-ssh alias (`machine_id`) and the project's `remote_root`.

spectre_pre_check(run_dir=...)                         # after hand-writing the run dir (write step)
batch_submit(run_dir=..., worker="spectre/spectre_sweep_worker.py",   # machine/root resolve from config;
             scheduler="ssh")                                          # returns running after startup check;
                                                                      # remote_dir omitted -> next Sim<N>_<date>_batch<M>
batch_poll(run_dir=..., wait_sec=600)  # remote progress files, not bjobs; terminal poll auto-fetches
                                       # sweep_progress.json + errlog.txt; bounded blocking wait (cap 600)
gen_sweep_report(spec=SimResults/<name>_spec.json)   # after your own (remote-first) analysis

Gotchas: there is NO per-run ssh deadline — the exec budget is launch-scale and the worker's own global budget is the only run deadline; raw psf/sp artifacts stay where they ran — analyze them there; `overwrite: true` clears the stale replay markers so a finished dir actually re-runs; pressing the session stop settles the submit call at once but the launched worker is deliberately left running — re-submitting is safe (markers + flock), see the abort contract in the `batch_submit` description.

### Mode 3 — LSF (the cluster queue; locally when in-cluster)

The default scheduler. No wall-clock cap — queue wait and execution are both visible through bjobs, so arbitrarily long sweeps are fine.

spectre_pre_check(run_dir=...)                         # after hand-writing the run dir (write step)
batch_submit(run_dir=..., worker="spectre/spectre_sweep_worker.py")   # machine/root resolve from config;
                                                                      # remote_dir omitted -> next Sim<N>_<date>_batch<M>
batch_submit(..., lsf_node="node2")                       # optional: pin the job (bsub -m)
batch_poll(run_dir=..., wait_sec=600)  # bjobs state + point count; "No job found" with full count = completed;
                                       # terminal poll auto-fetches the light result files; the session card
                                       # live-updates through the whole wait
gen_sweep_report(spec=...)             # analysis ran remotely (put/exec/get); local parsing only when debugging


## Schematic round-trip workflow (charter)

The programmatic statement of the Virtuoso schematic round trip. Division of labor: **agent-orchestrated where flexibility is needed, tool-constrained where strictness is needed** — and lightweight CLI first, heavyweight processes (Virtuoso/ocean) only where they are irreplaceable (the SKILL writeback carrier).

| Phase | Who / what | What happens |
|---|---|---|
| 1 | human + `gen_vsch_export` | Draw the schematic and hand the cell path over; export the Spectre netlist headlessly (ocean scheme). For a process never run before in the workspace: run one minimal no-parameter simulation first and hand its run_dir/log over — that configures the required model sections and simulation setup (afterwards learnable from past projects). |
| 2 | agent | Build the testbench and tune at the NETLIST level (hand-written netlists validated by SmartAnaSim's pre-check, run by its workers); get results. |
| 3 | tool | Display results as HTML (`gen_sweep_report`). |
| 4 | SKILL text | Back-annotate device/net names and key parameters into the schematic and form the tb — the `plain_skill` schemes of `gen_vsch_import` / `gen_vsch_export` plus the CDF parameter-writeback recipe in the `smart-spectre` skill. |
| 5 | human | Finalize and configure the final tb manually; run it and double-align against the pre-import design: netlist AND simulation results. |

Two hard disciplines ride on this workflow:

- **Model-source discipline** — injected as the `harnessams:model-source-discipline` system prompt section (order 5400, assembled before the remote-wait policy at 5500): never read files under PDK or model-library directories; model sections and simulator setup come ONLY from the include lines of user-provided simulation logs (`input.scs` / run_dir artifacts); for a never-run process, ask for one minimal no-parameter simulation's log first.
- **Wording rule** — in these repos, "SKILL language" / "SKILL script" always means the Cadence SKILL language (the language itself, never necessarily a file on disk); lowercase `skill` or the bare word means a DSH plugin skill.

The command recipes and pitfalls live in the SmartAnaSim skill pages `virtuoso-import.md` / `virtuoso-export.md`.

## What the npm packages ship (besides the JS)

| Package | Ships beyond the entry JS | Deliberately NOT shipped |
|---|---|---|
| `dsh-harnessams` (`src/`) | `client/` (`client.js` — the browser half, combo-loaded as-is through the package's `./client` export); `lib/` (zero-dependency leaf primitives — io/paths/remotepath, the single implementations of the atomic write, the BOM-tolerant JSON readers, PKG_ROOT/DSH_HOME and the POSIX remote-path helpers); `channel/` (process-boundary modules — remote.js the dsh-ssh funnel with buildChannel/lookupMachine, localchannel, py, picker, openlocal); `core/` (the domain core — the project/session/config stores, the self-check orchestration, and the batch/progress/report engines); `server/` (HTTP route payloads — assets, dashboard, progress, progressRemote, machines, remotebrowse); `tools/` + `tool.js`/`skills.js` (the 9 model tools: `batch_submit` (local/ssh/lsf per `cluster_env`) + `batch_poll` (monitor + terminal auto-fetch) + `gen_sweep_report` + `register_report` + `safe_trash` (restore/purge + the `empty` purge-all) + `harnessams_selfcheck` + `config_automation` + `run_automation` + `local_exec` — the automation trio runs the shared command library per `mode` (`remote` machine_id shell / `local` tool-per-line with host commands through `local_exec`), `core/automation.js` holding the shared runner, the in-memory run status (RUN_MEMORY), the over-50-line-file warning and the fresh-project demo; the report pipeline and trash are pure JS; the report engine's PNG exporter adds jsdom + @napi-rs/canvas + @resvg/resvg-js runtime deps — all prebuilt, zero install scripts); `cordis.patch.yml` (bundle patch); `assets/plotly.min.js` (about 4.6 MB, offline report rendering and `/harnessams/assets/` in-app serving) + `assets/THIRD_PARTY_NOTICES.md` (Plotly attribution and the vendored-asset notices); `scripts/selfcheck/` (`selfcheck_verify.py` + `selfcheck_verify.mjs`, the self-check compute twins — same JSON contract); `selfcheck/` (the RC self-check assets: `script/analysis/gen_selfcheck_rc.py` + `golden/`, a 36-file analytic 3×3 psfascii dataset that replays the pipeline without a simulator) | `docs/`, `tests/`, the repo-root README/AGENTS/CHANGELOG |
| `dsh-harnessams-suite` (`install_suite/`) | `cordis.patch.yml` only (pure patch package) | everything else |

The master `plotly.min.js` travels inside the `dsh-harnessams` tarball, so suite installs get offline reports: report HEADs load it by default through the plugin server's same-origin `/harnessams/assets/` route, and the only per-project copy is created on demand — when a report is opened outside the sidebar — so local-file viewing stays offline-capable (the workspace config gains the `plotly_url` declaration only after that first successful copy; see `docs/decisions.md`, D-008). `PUBLISH.md` holds the must-contain / must-not-contain checks that guard each tarball.

## Installation (available after the v0.1.0 release)

### Path A (standard, recommended): per-plugin install

```powershell
dsh plugin --profile web add --save-exact @linxin666/dsh-ssh@0.4.20    # remote channel — runtime tool-shell consumer, deliberately NOT an npm dependency; pnpm 12 asks to approve the ssh2/cpu-features build scripts (`pnpm approve-builds ssh2 cpu-features --yes`; after an in-place upgrade run `pnpm rebuild ssh2` to (re)build the native binding)
dsh plugin --profile web add dsh-harnessams dsh-harnessams-smart-ana-sim
dsh --profile web    # restart the profile after installing: bundle membership is a startup boundary
```

### Path B (convenience): aggregate bundle, one command (first-party plugins only)

```powershell
dsh plugin --profile web add --save-exact @linxin666/dsh-ssh@0.4.20    # remote channel — NOT part of the suite bundle
dsh plugin --profile web add dsh-harnessams-suite
dsh --profile web --dump-config    # confirm the layers and rows appear as expected
```

### Dev-time mount (usable now)

Write a `cordis.yml` inside the plugin repo (`name` pointing to the absolute path of the entry source file; forward slashes on Windows), then:

```powershell
dsh --profile web --patch <path-to>\cordis.yml --port 3080 --no-open
```

The web profile must already have @linxin666/dsh-ssh exact-pinned for the remote channel — `dsh plugin --profile web add --save-exact @linxin666/dsh-ssh@0.4.20` (runtime tool-shell consumer, deliberately NOT an npm dependency). Configure host aliases in dsh-ssh's own panel; each project sets its own remote root (`remote_root`) in `<project>/.harnessams/workspace_config.json` — the project overview settings table's confirm button is the write face.

Note: with the npm-installed CLI, `--profile web` already names the profile — do **not** append a positional `web` argument (the launcher rejects it with `too many arguments`); flags after the launcher options (such as `--port` / `--open`) reach the web app. Verified against the npm-installed `@deepseek-ai/dsh@0.2.2-rc.5`.

## Environment

- Node.js >= 24.9 (DSH 0.2.2 floor; verified on v24.22.1);
- DSH: `npm i -g @deepseek-ai/dsh` then `dsh --profile web`; **verified version 0.2.2-rc.5** (developer preview — pin the version; before upgrading, check the upstream release notes and rerun the minimal regression; both plugins' `engines.dsh` is exact-pinned to the same version);
- @linxin666/dsh-ssh: `dsh plugin --profile web add --save-exact @linxin666/dsh-ssh@0.4.20` — required at runtime for remote checks/batches (consumed via the DSH tool shell, not a package dependency); **verified version 0.4.20**. Its peerDeps require dsh >= 0.2.2-rc.3 (0.4.18 required >= 0.2.2-rc.2). Deployment notes: telemetry is ON by default (opt out with localStorage `dsh-web-ui-telemetry-opt-out=1` or DNT); there is no host-key verification (prefer a restricted account + key auth); a lost connection replays a non-idempotent exec up to 3 times — the batch layer guards with marker+flock idempotency (see the root repo's dependency-check doc §2).
- Beware: npm hosts an unrelated same-name package `dsh`; remove it first with `npm rm -g dsh` if present;
- Simulation environment (SmartAnaSim): a local Spectre install is required for spectre sweeps — the assembly tool and the snp_* tools run without it (commercial software, not bundled).

## Documentation

- `docs/plugin-index.md`: plugin index (spec/deps/permission boundaries/verified DSH versions);
- `docs/compatibility.md`: DSH version × plugin version compatibility matrix;
- `docs/decisions.md`: the decision list (D-001..D-012, current state only);
- `CHANGELOG.md` / `SECURITY.md` / `PUBLISH.md`: release records, security boundaries, publishing runbook;
- Each plugin repo carries its own README and AGENTS.md.

## Workspace layout (runtime convention)

Simulation runs against a **project** directory (a DSH workspace, created by the user outside any repo). Each project carries its own single config at `<project>/.harnessams/workspace_config.json`: `workspace` (sim_scripts_dir / trash_dir — install-level facts, default-filled at creation; the plotly keys are not default-filled: `plotly_url` is declared only after the first successful on-open plotly copy, `plotly_asset` stays a hand-edit override) and `settings` (cluster_env / run_mode / machine_id / remote_root / selfcheck_remote_dir / scheduler / simulator / compute scripts / the toolchain pins — the overview table's staged + confirmed values; cluster_env switches through the console-page toggle, not the table). Demo projects live as per-design subdirectories (`<project>/<design>/` holding the run directories plus `RawResults/`/`SimResults/`/`Figs/` and the report HTML; an optional `script/analysis/gen_*.py` for legacy scripted assembly); self-check runs under `<project>/.harnessams/selfcheck/<runId>/` (artifacts cleaned after runs). Batch tools and scripts anchor to the project through the calling session or an explicit `project` argument — no path walk-up (D-002). The family-level `harnessams.json` is retired (D-002).
## Customizing the plugin code — no build chain, edit in place

Everything ships as plain source: the plugin entries are plain-JS ESM loaded directly by DSH, and the simulator pipeline logic is plain Python — nothing is transpiled, bundled, or compiled. **Both layers can be edited in place on the running machine**; they differ only in when an edit takes effect:

| Kind | Location | Edit takes effect |
|---|---|---|
| Per-project assembly/analysis scripts (yours to own) | `<project>/<design>/script/analysis/*.py` (e.g. `gen_ota5t.py` — optional, the legacy scripted-assembly path) | next run |
| Framework scripts shipped with the plugins | simulator scripts: SmartAnaSim package dir `scripts/` (or the workspace `sim_scripts_dir`); self-check scripts: this package's `src/scripts/selfcheck/` (the report render is plain JS in `src/tools/gen_report.js` + `src/core/report_render.js` — edits follow the JS row below) | next run |
| Plugin JS entries (`src/index.js` + `src/client/client.js` here, `src/index.js` in SmartAnaSim) | dev-mount: the repo's own `src/` (your edit is the source); installed: `node_modules/<package>/src/` | after restarting that DSH instance |

Why the difference: every tool invocation spawns a fresh `python <script>` process (system Python from `PATH`) that reads the file from disk again — no rebuild, no reinstall, no DSH restart (a sweep already in progress keeps the copy it loaded). The JS entry, in contrast, is loaded once via ESM at startup and cached by the module system, so it needs a restart of that instance; other instances are separate processes and keep running unaffected.

Tune check thresholds, adjust report wording, or add your own adjudication rules by editing the local files directly. Two caveats: keep durable customization in the **workspace** scripts — anything inside the installed package directory (the Python scripts *and* `index.js`) is overwritten when the plugin is upgraded; and the in-package path above follows DSH's profile layout as observed with `dsh plugin --profile web add` — confirm your install location with `dsh plugin --profile web list` if it differs.

## License

[MIT](LICENSE)
