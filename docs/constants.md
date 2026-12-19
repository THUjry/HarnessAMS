# Business constants and where they live

This file lists every business-level constant in the HarnessAMS plugin, where it is stored, what it controls, and how to change it. Duration values in `~/.dsh/harnessams.json` are strings `<number><unit>` with unit `s` / `min` / `h` (the runtime reads them as seconds, converting to milliseconds only at timer boundaries).

## 1. Plugin-global store: `~/.dsh/harnessams.json`

Location resolution: `HARNESSAMS_GLOBAL_STORE` (absolute path, used by tests) -> `(DSH_HOME || ~/.dsh)/harnessams.json`. Missing or malformed entries fail open to the built-in defaults; writes are atomic read-modify-write and keep all sections. The timing / progress_remote / display rows live on the HarnessAMS console page (left sidebar entry "HarnessAMS", under Execution limits, Polling parameters and Display settings); a row starts empty when the JSON has no key, saving writes the field as a duration string such as `"5min"` (the unit the user picked stays in the file and comes back on reload; changing the unit rewrites the string for the entered number), clearing the input removes the key. Hand-editing the file works too.

| Section / key | Default | Purpose | How to configure |
|---|---|---|---|
| `timing.poll_gap` | `"5s"` | `batch_poll` re-poll gap, background watcher tick, and the self-check poll interval | Hand-edit the JSON; re-read on each `batch_submit` / `batch_poll` / self-check action |
| `timing.bridge_gap` | `"1s"` | `batch_poll` bridge tick while a background submit is still `submitting` (local job-file reads) | Same |
| `timing.tick_budget` | `"30s"` | One remote poll/check exec budget and the wait for a watcher's first frame | Same |
| `timing.watch_cap` | `"20min"` | Background watcher observation window (retires with the latest frame; the job keeps running) | Same; tool descriptions embed the value loaded at plugin start |
| `timing.poll_turn_budget` | `"20min"` | Foreground `batch_poll(wait_sec>0)` turn-age budget; `force_wait: true` or `wait_sec: 0` bypasses; also rendered into the AGENTS.md workflow table's Monitor row | Same |
| `timing.wait_sec_cap` | `"10min"` | Upper bound for a single `batch_poll` `wait_sec` | Same |
| `timing.tool_timeout` | `"30s"` | Shared tool timeout for SmartAnaSim python tool calls (probe, `runPython` default, `post_check`, `snp_read`, `snp_extract`) | Hand-edit; re-read on each tool call in the SmartAnaSim package |
| `progress_remote.cache_ttl` | `"4s"` | Single-flight cache window for `/api/progress-remote` | Hand-edit; re-read per request |
| `progress_remote.cache_max` | `64` | Max entries in the remote-progress cache | Same |
| `progress_remote.poll_timeout` | `"10s"` | Timeout of the remote progress poll exec | Same |
| `display.selfcheck_fresh` | `"30min"` | Self-check verdict freshness window (duration string, 1..86400 seconds) | Console page config row (`PUT /harnessams/api/global-config`) or hand-edit |
| `nodes.<machine_id>` | `{}` | Remembered toolchain pins (`remote_python`, `remote_spectre_cmd`, `remote_python_numpy`) measured by a green self-check | Written by self-check finalize / `harnessams_selfcheck` pin writes; hand-read only |
| `local` | `null` | This host's measured python facts | Written by self-check finalize |

## 2. Project config: `<workspace>/.harnessams/workspace_config.json`

| Section / key | Default | Purpose | How to configure |
|---|---|---|---|
| `workspace.sim_scripts_dir` | resolved SmartAnaSim scripts root | Worker scripts tree for `batch_submit` | Hand-edit; or `HARNESSAMS_SIM_SCRIPTS_DIR` override |
| `workspace.trash_dir` | `.harnessams/trash` | Recycle-bin directory for `safe_trash` | Hand-edit |
| `workspace.plotly_url` | absent | Project-local plotly declaration (seeded on demand) | Hand-edit / seeded copy |
| `workspace.plotly_asset` | absent | Seed source override for the plotly copy | Hand-edit only |
| `settings.cluster_env` | `out-of-cluster` | Working environment (`in-cluster` / `out-of-cluster`) | `harnessams_selfcheck` settings, console UI, or AGENTS.md config block |
| `settings.scheduler` | `ssh` | Scheduler (`lsf` / `ssh` / `local`) | Same |
| `settings.simulator` | `spectre` | Simulator (`spectre` / `none`) | Same |
| `settings.machine_id` | `null` | dsh-ssh alias for remote work | Same |
| `settings.remote_root` | `null` | Remote root path fence | Same |
| `settings.selfcheck_remote_dir` | `.harnessams/selfcheck` | Self-check remote artifact dir | Same |
| `settings.selfcheck_end_action` | `session` | Failed self-check handoff (`inject` / `session`) | Same |
| `settings.remote_python` | `null` | Cluster python executable pin | Same |
| `settings.remote_spectre_cmd` | `null` | Cluster spectre executable pin | Same |
| `settings.local_python_*` / `remote_python_numpy` | `null` | Measured python facts (loose validation) | Written by self-check finalize; not a knob |

## 3. Session store: `<workspace>/.harnessams/sessions.json`

| Key | Default | Purpose | How to configure |
|---|---|---|---|
| `sessions.<id>.max_points_per_scan` | `100` (limits.js) | Per-session scan-size ceiling enforced by `batch_submit` | Session panel field; hand-edit |
| `sessions.<id>.check_params` | absent (engine defaults) | Confirmed netlist check-parameter table passed to `spectre_pre_check` | Session panel / confirm flow |
| `sessions.<id>.display`, `dashboard_selected`, `report_figs`, `reports` | — / `[]` | Sidebar view state, report list, figure export toggle | UI / `register_report` tool |

## 4. Capacity limits: `src/limits.js` (JS modules only)

Every value is a positive integer; `src/limits.js` is the single JS-side table (no UI; change the source file). HarnessAMS `src/limits.js`:

| Key | Default | Consumers / purpose |
|---|---|---|
| `max_name` | `400` | Report and automation name/title cap (project store, automation store, report tool) |
| `max_reports` | `100` | Reports per session (store writer, report tool, sidebar writer) |
| `max_session_entries` | `1000` | Sessions kept in `sessions.json` (oldest pruned) |
| `max_report_path` | `1000` | Report path length cap |
| `max_desc` | `10000` | Automation description length |
| `max_commands` | `256` | Commands per automation / file refs per task |
| `max_content` | `1000000` | Command-file content length (chars) |
| `max_output` | `100000` | Captured stdout/stderr per automation command |
| `max_prompt_entries` | `32` | Command results shown in an automation analysis prompt |
| `max_prompt_text` | `4000` | Per-field text cap in that prompt |
| `oversize_lines` | `200` | Command-file line warning threshold |
| `run_memory_max` | `500` | In-memory automation run statuses kept per process |
| `max_batches` | `256` | Batches listed in `/api/progress-summary` |
| `store_max` | `256` | In-flight poll frames kept by `core/batchstate.js` |
| `max_entries` | `1000` | Remote directory listing entries |
| `max_failed_entries` | `20` | Failed steps kept in a diagnosis prompt |
| `max_text_chars` | `4000` | Per-field text cap in a diagnosis prompt |
| `max_raw_lines` | `100` | Raw rows kept per failed step |
| `max_raw_line_chars` | `1000` | Per-line cap for those rows |
| `max_analyze_steps` | `64` | Self-check steps included in the analyze prompt |
| `max_runs` | `32` | In-memory self-check run records |
| `max_points_preview` | `500` | Per-point digest carried on a poll frame |
| `max_walk` | `128` | Subagent ancestor walk depth (`src/subagent.js`) |
| `max_string_chars` | `1000` | Path/fact string length validation in settings/global store |
| `watch_max_failed_checks` | `3` | Consecutive failed watcher checks before the watch gives up |
| `bg_submit_concurrency` | `3` | Background submits per dsh-ssh alias |
| `default_max_points_per_scan` | `100` | Session scan ceiling fallback |

## 5. Environment variables

| Variable | Purpose |
|---|---|
| `HARNESSAMS_GLOBAL_STORE` | Override the global store file path (tests, custom layouts) |
| `HARNESSAMS_SIM_SCRIPTS_DIR` | Override the worker scripts root |
| `DSH_HOME` | DSH home directory (default `~/.dsh`); locates `harnessams.json` |

## 6. Still hardcoded (change source to change value)

| Constant | Value | Location / purpose |
|---|---|---|
| `DEFAULT_CHECK_PARAMS` | `r [0.1,1e6]`, `c [1e-15,1e-6]`, `l [1e-13,1e-8]`, `nf [1,128]`, `m [1,1000]`, `nf_warn 50`, `unit_check true` | `src/core/checkparams.js` (mirrors SmartAnaSim `src/precheck.js`); overridable per session via `check_params` |
| Self-check total budget | `1800 s` | `src/core/selfcheck.js` `TOTAL_BUDGET_SEC` |
| Self-check poll budget | `600 s` | `src/core/selfcheck.js` `POLL_BUDGET_SEC` |
| Self-check worker-start gate | `2 s` interval, `3` channel failures | `src/core/selfcheck.js` |
| Self-check tolerance | `0.01` | `src/core/selfcheck.js` `TOLERANCE` |
| Self-check RC fixture | R `1k/2k/5k`, C `1n/2n/5n`, AC `1k..100M dec=50`, `timeout_per_point 120`, `max_parallel 16` | `src/core/selfcheck.js` |
| Automation command timeout | `120 s`; `local_exec` `60 s` default, `110 s` max | `src/core/automation.js`, `src/tools/automation.js` |
| Batch exec timeouts | `30 s` (poll/ls/check), `60 s` (ls batch), `90 s` (bsub submit) | `src/tools/batch.js` |
| Channel timeouts | default `40 s`; remote wrapper overhead `+90 s`, outer `3×(timeout+90s)+60s`; upload/download `300 s`; machine list `10 s`; picker `600 s`; OS open guard `15 s` | `src/channel/*.js` |
| Server retries | report miss `3 × 50 ms`; remote browse exec `20 s`; request body cap `1 MiB` | `src/server/*.js`, `src/index.js` |
| Client timers | request `30 s` / long `120 s`; sleeps 1/3/5/10/30/60 s; retry windows 24×5 s | `src/client/client.js` |
| Report/export layout | export width `1280`; chart timeout `20 s`; chart heights/margins/fonts | `src/core/figs_export.js`, `src/core/report_render.js` |
| Safety patterns | raw `ssh` token, `pdk`, `dsh-ssh.json` matchers | `src/core/safetyrules.js` (policy, not configurable) |
