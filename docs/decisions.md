# Design decisions

The decisions that shape HarnessAMS, grouped by theme and ordered by how much they affect what you see and do. Each entry states what was chosen, why, and what the choice costs — including the traps that shaped it. The developer-facing version of this record (file names, contracts, invariants) is kept with the project sources, not in this repo.

## 1. The suite has three parties

**DSH is the host platform; HarnessAMS and SmartAnaSim are two peer plugins on it.** The plugins are not stacked — the test is not "how abstract is it": driving `bsub` is just as low-level, but it is generic scheduling, so it belongs to HarnessAMS.

- **DeepSeek Harness (DSH) — the host platform.** Consumed as an npm package; this project never modifies its code. It supplies four things:
  - **A capability surface**: the plugin (cordis) system and tool/skill registration, system-prompt sections, WebUI injection and sidebar pages, approvals, background jobs, the host shell, directory and file picker services, session and agent traversal, and the global store under `~/.dsh`.
  - **The official suite**: generic task skills ship with the host (Office-style documents and the like) — the piece a self-built harness cannot get. EDA-semantic suites (Spectre, Cadence) are not supplied by it.
  - **Distribution**: plugins are packaged as npm packages and registered through a profile. `engines.dsh` pins the host version exactly, so a host upgrade must be re-pinned on the spot or the plugin row goes DISABLED.
  - **Intermediate steps stay un-coded**: the host already covers sessions, files, shell, jobs, approvals and skills, so intermediate steps are plain natural language plus ordinary scripts — no tool or service is built for them. The system Python gets no virtualenv, UI goes through WebUI injection, and deletes go to the recycle bin by default.
- **HarnessAMS — the generic scheduling layer plus the UI entry.** The host plugin shell, the sidebar/console/overview UI, project and session storage, the three schedulers behind `batch_submit` / `batch_poll` (local, ssh, lsf), report rendering and viewing, the safety red lines, self-check orchestration, the automation surface, and the bundled method skills (`batch-sweep`, `harnessams-setup`, `automation`, the two `dca` skills, `smith-chart`). It owns "how to run a batch computation reliably, watch it, bring results back and produce a report" — no EDA semantics.
  - **Always-on red lines**: a pre-execute listener is registered unconditionally when the plugin loads. No tiers, no escape hatch. It denies four classes of call:
    1. A `bash` / `pwsh` / `local_exec` command carrying a standalone `ssh` token. The boundary is "the preceding character is outside `[A-Za-z0-9_.-]`" and "the next is whitespace, a quote or the end", so argument positions, `bash -c "ssh …"` nesting, pipes, `$(ssh …)` and line-leading forms all match — deliberately, so the denial cannot be dodged by re-nesting. `dsh-ssh`, `ssh-keygen`, `sshpass`, `ssh_exec` and `x.ssh` are never hit by accident; matching is case-insensitive and recognizes `ssh.exe` and full paths.
    2. A `read` whose `file_path` contains "PDK".
    3. An `ssh_download` whose `remotePath` or `localPath` contains "PDK", and a `local_exec` whose `command` does (alias fields are exempt, fenced per field).
    4. Any command or file-path argument carrying `dsh-ssh.json` — uploads included, because moving a credential file is a leak too.
    - **Trap:** a PDK string in an `ssh_exec` / `bash` / `pwsh` `command` is an **ask**, not a denial — those have legitimate path-only uses (verify a directory, count files, check a corner), but a remote `cat` or `grep` would return PDK content into the model, so it cannot pass silently. With no approval responder (server-side plugin calls) or a policy of `never`, the ask becomes a deterministic reject with its reason. The deny reason is the feedback channel: it is a model-visible tool result that says why and what to use instead.
- **SmartAnaSim — the layer that talks to EDA software and data.** `spectre_pre_check` (netlist pre-check), `snp_read` / `snp_extract` (S-parameters), `gen_vsch_import` / `gen_vsch_export` (Virtuoso round-trip command assembly), `post_check` (on-demand data-integrity diagnosis), plus the bundled `smart-spectre` configuration skill. It owns "what Spectre and Cadence files look like, and how to read and write them".

Four invariants:

1. **SmartAnaSim is usable standalone.** It installs and runs with no other plugin present; its tool descriptions, file headers and skill text never name a HarnessAMS tool.
2. **The dependency points one way.** SmartAnaSim never imports HarnessAMS; HarnessAMS may consume SmartAnaSim assets. The shared subagent-policy module has SmartAnaSim as its source and a byte-identical mirror in HarnessAMS.
3. **The generality test.** A mechanism that a non-EDA scenario could reuse goes to HarnessAMS; only something carrying EDA semantics goes to SmartAnaSim.
4. **Code provenance.** Everything is written from scratch and DSH is consumed only as an npm package. The single exception is the `ssh_*` tool shell from `@linxin666/dsh-ssh`, consumed through the host tool registry.

## 2. Concept alignment

### 2.1 A project is a workspace

The same thing under two names: a `<project>/` directory on disk, a registered workspace on the host side. Configuration lives in `<project>/.harnessams/workspace_config.json`; the project root holds only `.harnessams/`, `AGENTS.md` and the design folders. There is no such thing as a sub-workspace inside a project — an explicit `project` argument and "the calling session's mapped project" resolve to the same level, through a single seam.

Two corollaries, both of which exist because of real failures:

- **The project anchor is the session, never a path walk-up.** The host process's working directory is not your project, and a walk-up finds the wrong `.harnessams` as soon as two projects share a parent.
- **Relative paths resolve against the session's project root**, never the host's cwd. The remote toolchain is always pinned to absolute paths; a bare command name is rejected, because a bare name resolves to whatever the login startup chain left first on `PATH`.

**Trap:** a report's configuration root (session store, Plotly source, registration) is always the session's project. With no session project there is no registration — the report still renders, but nothing is written into a store that does not exist.

### 2.2 The session is the core

- **The session is the only work unit, and every piece of state is keyed by it.** The session entry holds the display name, registered reports, the selected dashboard report, check parameters, the PNG-export flag and the points-per-scan cap; it is merged per session, trimmed to 1000 entries (limits.js `max_session_entries`), and a new session starts empty. Report registration and automation entry keys hang off the session too.
- **Identity:** the executing agent's id *is* the session id, and it reaches every worker through the environment. Check parameters are the built-in defaults with the session's confirmed table merged over them; `batch_submit` hands that table to the pre-check explicitly, and the engine reads no store.
- **The effective session is the topmost user-visible session.** A delegated subagent walks up to its first non-subagent ancestor, and every session-keyed store shares that rule — so a report produced by a delegated run lands in the session you can actually see. A fork carries no parent link; the only durable signal is the end-seed marker inherited in the child session's log, so a fork copy takes the last-active session's current snapshot — deliberately independent of the branch point — and only when the asking session has no entry of its own.
- **The PNG-export flag and the points-per-scan cap are the session's own options**, and the UI is their only write face. The sidebar's top level is exactly "project overview + this session" (the latter being dashboard + check parameters); the task concept is retired.

### 2.3 Storage is classified by scope, with one read/write discipline

The axis is "what is the reach and who may write", not durability:

- **Global** — `~/.dsh/harnessams.json`: shared across projects. It remembers each machine's current toolchain pin pair (keyed by dsh-ssh machine alias), the freshness window for the panel's state restore (`display.selfcheck_fresh`, a duration string), and the runtime business timings under `timing` and `progress_remote` (see 3.8). Reads fail open, writes are atomic read-modify-write, and it only ever fills fields that are still empty — it never overrides a value the project already holds, and a remembered null is never filled back in.
- **Plugin-internal** — `<project>/.harnessams/`: the config, session and automation stores, the shared command library, and runtime artifacts and caches. Only the plugin reads and writes these; the model does not read them during normal work.
- **Shared project-wide** — the managed block in `AGENTS.md`: one set of facts used by both the model and the plugin, and the only project-level configuration face the model may edit. It **outranks `workspace_config.json`**, and both the write face and the read face reconcile against it, so a hand edit takes effect immediately and survives the next values sync.

Read/write control:

- **Read lenient, write strict, and whoever writes owns the consistency.** Reads pass unknown fields through and skip bad entries with a visible warning; writes are validated before they land, and a writer re-reads the latest snapshot, changes only its own fields and writes back — concurrency mismatches are resolved by the writer, never by overwriting someone else's write.
- **There is exactly one write face for configuration**: the `settings` payload of `harnessams_selfcheck`. There is no state migration — archived `*_old` state is never read, an unknown enum falls back to its default, and a bad row is refused with a reason instead of being silently dropped.
- **The `AGENTS.md` block is tables and entries, never prose**: core constraint entries, a yaml table mirroring the configuration plus measured environment facts and the latest self-check verdict, and a recommended-workflow table. Rows that do not apply are omitted rather than set to null; an alias list and host addresses are never rendered.
- **Trap:** those tables are what an agent reads inside the project. When the workflow or a tool's parameter surface changes, the workflow table has to change in the same commit — otherwise the agent is following a stale script.

## 3. Engineering conventions

### 3.1 Languages: JavaScript primary, Python secondary

Everything logical inside the plugins is a single JavaScript implementation — tool definitions, server routes, UI, storage reads and validation, the netlist check engine, report rendering, progress reading, self-check orchestration (the testbench assembly and the local verification included), the red lines. Python appears in exactly four classes:

1. Code that must run **where the data is**: the sweep worker, the result parsers and diagnostics (a cluster node cannot be assumed to have Node), the `smart-spectre` ADE setup reader and example parsers, and the self-check's remote verify script `selfcheck_verify.py`.
2. S-parameter numerics that need numpy (the pure-stdlib fallback asset included).
3. Assets bundled with a skill — the `scripts/` a skill page documents; never on a tool path.
4. Development and test helpers under `tests/`.

Assembly scripts a project writes for itself (`script/analysis/gen_*.py`) are user code, outside this classification. **A new Python class needs its own decision.** The corollary matters in practice: a check that can be done in JavaScript must not sink into Python. The netlist pre-check is pure JS and the self-check assembles its testbench in-process, so HarnessAMS has no hard dependency on host python: every spawn it makes on the host takes the interpreter from the SmartAnaSim plugin, which owns the suite's one resolver (its `python_path` config, else the system python; a per-call argument or a project pin outranks it). The remote side has exactly one runtime, python — nothing is ever executed under node there.

### 3.2 Package and pin

npm packages named `dsh-harnessams-*`, row ids `harnessams-<name>`, and a mandatory `engines.dsh` pinned to exactly the host's version. **Trap:** a host upgrade must be re-pinned on the spot, or the plugin row goes DISABLED — the plugin is not merely degraded.

### 3.3 Fixture and content language gate

Both plugin repos are pure English with no non-ASCII file names. The exemptions are the bilingual face — `README-zh.md` — and the bilingual copy tables: the whole `zh.json` locale file plus the zh dictionary lines of `src/client/client.js`, `src/client/client.guide.js` (the console page's first-run guide, a package-local chunk) and `src/client/noUI.js`; everywhere else non-ASCII is written as `\uXXXX`, and server source never carries product copy as escapes; test assertions and input fixtures are not subject to the escape rule. Fixtures may not contain real cluster accounts, intranet IPs, local drive paths or EDA environment fingerprint module names. The gate is a pre-commit hook in both repos (its source is not cloned with the repo, so a fresh clone needs it reinstalled).

### 3.4 Tests

Both repos keep a fixed, fully green baseline; the tool surface's token budget is part of the tests, and the feature↔test mapping lives in the Test map table of each repo's `src/AGENTS.md`.

### 3.5 Tool descriptions versus skills

A tool description states function and contract only — quick launch, abort, poll discipline, the settings keys it reads, how to write a report spec. Long methods and recipes live in skill bodies: a bundled skill registers only its name and description line, and the body is loaded on demand. HarnessAMS tools stay eagerly declared; deferred loading is explicitly not used.

### 3.6 Script staging

A new project's scripts root is the package install location, recorded in the configuration at creation. Nothing is staged into the project. Every consumer resolves the effective root the same way: use the configured root if it carries the worker, otherwise fall back to a usable packaged sibling, otherwise let the submit fail loudly rather than silently run something else. **A worker name is relative to that root** — the bundled one is `spectre/spectre_sweep_worker.py` — so a bare file name is a path-form slip, not a bad root: the miss names the path found in the tree instead of pointing at `workspace.sim_scripts_dir`.

**Trap:** a local `.harnessams/scripts` copy exists only if the configuration explicitly points at it, and it self-heals copy-if-missing from the package tree at self-check start — it never overwrites a file you edited. `<project>/script/` is not a convention; a project never grows that tree.

**The tree uploads once.** A submit stages the worker scripts tree to one (machine, remote scripts root) pair once and records it in `<project>/.harnessams/scripts_synced.json` — one entry per pair, carrying a digest of the local tree. A later submit skips the upload while the digest matches and uploads again once the tree was edited or upgraded. `sync_scripts: true` forces an upload (the self-check does this, so it is the refresh entry after an upgrade) and `sync_scripts: false` never uploads. The check runs inside the naming critical section, so of two concurrent submits only the first one writes the remote tree. **Trap:** the marker knows only the local tree — a remote copy deleted or edited by hand is not noticed until the local tree changes or a submit forces the upload.

### 3.7 The abort contract

Every tool respects the session stop; a job that has already started is a deliberate orphan.

- When the stop fires, the tool call settles at once: every channel primitive carries the calling tool's abort signal, passes it into the nested host tool batch, and races that batch locally.
- **Why the race:** the host never abandons a tool body it has started — an aborted batch drains until the body goes quiet — and the ssh file-transfer path has no abort route at all. Without the race, a stop would wait for the full transfer budget.
- A local spawn rides the host shell's signal; SmartAnaSim's Python spawn passes it into the child process; the self-check's direct channel calls ride their own cancellation controller, so stopping a self-check cancels in-flight remote calls instead of waiting them out.
- **A job that has already started is left alone** — local spawn, detached ssh block and `bsub` alike. Markers plus a file lock make re-submitting idempotent, so killing the local wait never forces a remote transfer to finish.
- **Trap:** an aborted call means the remote and local state is *uncertain*, and the host rewrites an aborted call's result to a bare "tool call aborted", throwing the tool output away. The re-verify guidance therefore lives in the tool descriptions: check the progress file and the start/done markers before concluding anything, and use `batch_poll` once a job file exists. `batch_poll`'s "no job record" error states that uncertainty outright instead of hinting that you should submit again.
- Instant tools have no abort surface at all: the netlist pre-check, the S-parameter readers, the Virtuoso pair, report rendering and the recycle bin.
- **The one exception** is a published background submit: its task rides the job's own signal, so a session stop no longer touches it. `job_kill`, owner disposal and service teardown own its lifecycle, and the cancel window closes at launch. The stop button's guarantee applies to blocking tools. The batch watcher that follows a submit belongs to the same lifecycle; only its verdict ever reaches the model.

### 3.8 Business constants and where they live

Every time-shaped field in the plugin-global store is a duration string `<number><unit>` (units `s` / `min` / `h`; the user's unit is kept in the file), parsed to seconds and converted to milliseconds only at timer boundaries; a missing or invalid entry fails open to its built-in default. `timing` holds `poll_gap` (`"5s"`), `bridge_gap` (`"1s"`), `tick_budget` (`"30s"`), `watch_cap` (`"20min"`), `poll_turn_budget` (`"20min"`), `wait_sec_cap` (`"10min"`) and `tool_timeout` (`"30s"`, the one shared timeout of the SmartAnaSim python tool path, read standalone from the store by that package); `progress_remote` holds `cache_ttl` (`"4s"`), `cache_max` (`64`) and `poll_timeout` (`"10s"`), and `display.selfcheck_fresh` is a duration string in 1..86400 seconds (default `"30min"`). HarnessAMS reads the timing sections per action in `core/globalstore.js` — `tools/batch.js`, `core/selfcheck.js` (the poll gap is shared; the other self-check budgets stay hardcoded), `core/selfcheckWorkflow.js` (the recommended-workflow table's Monitor row reads `poll_turn_budget` on every render) and `server/progressRemote.js` — and the console page edits the execution-limit, polling-parameter and display rows: a key absent from the JSON starts empty, a save writes the duration string with its unit (changing the unit rewrites it for the entered number), clearing removes the key so the built-in default takes over, and `PUT /api/global-config` patches only the fields the writer owns (unknown keys and non-positive values are rejected, null clears). Capacity limits live in one plain JS table per repo, `src/limits.js` (no loader, read by JS only; Python-side constants stay put and the JS template byte bounds mirror the Python ones under a test), with the defaults raised; the worker's `PROGRESS_PERIOD_SEC` is 10 s and its `max_parallel` default is 16. Both repos ship a `docs/constants.md` listing where every business constant is stored and how to change it.

### 3.9 Client package-local chunks

A client can ship a second file with no build chain: the host's `dsh-client-modules` package-local chunk channel requires the chunk to sit beside the Client entry (`exports['./client']`) and be named `client.<name>.js`, registering itself as `{ id: <package name>, chunk: 'client.<name>.js', factory: (require) => exports }`. The entry lists `deps: ['./client.<name>.js']` so the host downloads and registers the chunk first, and the entry factory can then `require('./client.<name>.js')` synchronously. No build chain is introduced. **The revision is derived from the entry file only** (mtime / size), and the chunk URL carries the same rev with `immutable` — under dev-mount, editing only the chunk requires the entry file to change too (otherwise the browser keeps the old chunk); reinstalling a new version changes it naturally. Current example: HarnessAMS's `src/client/client.guide.js` (the console page's first-run guide: the `guide.*` strings, the guide stylesheet and `GuideView`).

## 4. Domain concepts

### 4.1 In-cluster, out-of-cluster, and the three schedulers

A project is either *out-of-cluster* (the default: the DSH host sits outside the cluster) or *in-cluster* (the host is itself a cluster node). Both assume one filesystem shared by all cluster nodes; they differ only in whether the host sits on it.

- **In-cluster requires all of the following** — miss one and the mode does not run at all, it does not degrade:
  - the DSH host is itself a cluster node;
  - all cluster nodes share one filesystem;
  - the local machine has a usable Python and Spectre;
  - scripts and data live on the shared disk.
- **Out-of-cluster presumes none of them**: the machine need not be a node, need not see the shared filesystem, need not have the simulator. The working form is `cluster_env` × `scheduler`: `local` means two things — in-cluster a detached worker on this host, out-of-cluster the same detached launch as `ssh` straight on the login node (a remote single machine — no queue, no second hop, and no second-hop warning). The validator follows the six cells: a form that targets a machine requires `machine_id` (every out-of-cluster form and in-cluster `ssh`), a form on the remote chain requires `remote_root` (everything but in-cluster `local`). The self-check runs in-cluster `local` as its local chain on this host; every other form is the remote chain, and the `ssh` fallback remains the LSF retry only.
- **File boundary:** in-cluster staging writes straight to the shared path and no file ever crosses ssh; out-of-cluster crosses exactly one boundary, host ↔ cluster, through dsh-ssh uploads and downloads — never node to node.
- **The three schedulers:**

  | Scheduler | In-cluster | Out-of-cluster |
  |---|---|---|
  | `local` | detached worker spawned on this host | runs directly on the login node |
  | `ssh` | detached launch on any other node over ssh | runs on another node through a second hop |
  | `lsf` | `bsub` from the host | `bsub` through the ssh node |

- **Default scheduler: `ssh`.** A fresh project's settings default to `ssh`, and `batch_submit` / `batch_poll` fall back to `ssh` when the `scheduler` argument is omitted, so the argument fallback and the project setting agree.

- **The second hop (ProxyJump):** each machine's jump chain is kept as reported; an empty chain means direct. When the **worker itself runs on that host** (`scheduler: "ssh"`) and the chain is empty, the submit carries a warning — this entry has no second hop in dsh-ssh, this run is **direct**, and the fix is to add the chain in the dsh-ssh panel. A queue submit (`lsf`) and the out-of-cluster `local` run upload to that host and launch there (`bsub` / the login-node launch), so they target a submit host: a direct connection is the point of the schedule, and no second-hop warning rides the result. **A missing hop never blocks a submit**; an alias that is absent from the dsh-ssh registry is still a hard up-front error.
- **One submit contract across the three schedulers.** `batch_submit` launches quickly — stages the run directory and script tree, starts the worker, verifies startup, records the job file — and returns a non-terminal state. A background watcher reads the batch and reports the verdict; `batch_poll` is the budgeted foreground wait and the single face that retrieves the light files: the progress file and the error log. Raw psf/sp data stays on the executing host, and deep analysis runs there too. `overwrite: true` clears stale replay markers inside the lock, so a finished batch can be re-run while a replay of the same call still short-circuits. Every real launch then clears the previous run's progress file, error log and start marker — under `overwrite` the old point receipts too — after the replay check, so a re-run opens on its own 0 of N and never on the earlier run's terminal frame.
- **The ssh launch is detached** — a guarded command chain under `nohup` with every descriptor redirected, so it survives the channel closing. The foreground waits about 20 s for the worker's start marker within a 60 s budget, and there is **no** per-run wall-clock deadline: the worker's own global budget is the only limit. Re-submitting is idempotent.
- **A model-initiated remote submit is a background host job.** Every local check (size gate, scheduler gate, netlist pre-check, machine, worker, upload plan) runs first and fails inline; the remote chain runs as a host job whose lifecycle belongs to job cancellation, owner disposal and service teardown — not to the session stop. The job file has three states: submitting, complete, and submit_failed with its failing step. Batch naming is a critical section over the remote root, and each machine alias allows at most three concurrent submits. Its watcher is a second host job, registered the moment the record completes: it reads the batch every 5 s and its completion notice carries the verdict in `batch_poll`'s own result shape. A batch that fails a point while it keeps running gets two notices: the watcher settles on the first failure (the current frame in poll shape, no file pull) and a successor watch reports the terminal verdict. It retires as `completed` after 20 minutes with the latest counts — the job runs on, and whether to keep waiting or stop it is the model's decision — reports `failed` only when it loses the batch, and a new submit into the same run directory supersedes it.
- **Post-check wording:** a job that is PEND right after `bsub` is the expected state — it reports `queued` with no warning. Running without a start marker, a job that has already exited, or a check that cannot be read all produce "go poll" warnings; the tool never says "verification failed".
- **A failed frame explains itself:** a wrong frame names the first non-success point and where the errlog is; a batch that failed before its first point adds the tail of its startup log — `bsub.err` under LSF, `ssh_worker.log` for a detached launch — the same reason the in-cluster local poll reads `.batch_local.err`.
- **Progress:** the card has a first frame the instant it is called, with zero ssh — the local ladder reads progress, start marker, job file, then config. The remote truth comes from a dedicated endpoint that resolves machine, directory and job server-side (10 s, answers `200 unreachable` on failure so the card keeps its last frame, 4 s single-flight per run directory). Polling defaults to a snapshot. While the submit's watcher is live, a poll waits on the watcher and makes no remote request of its own. A custom worker must accept the work directory and write progress atomically with a trailing newline.
- **Foreground poll budget and the two-stage watcher:** a blocking `batch_poll` (`wait_sec > 0`) is allowed only while the current turn is under `timing.poll_turn_budget` (default 20 minutes) old — past that the call fails on purpose and names three ways out (write the next step into the plan and end the turn, wait for the watcher notice, or snapshot with `wait_sec: 0`), with `force_wait: true` as the escape hatch. Turn age is measured from the host `session/event` stream's `turn/start`; snapshots are free and a session the plugin never saw a turn start for fails open. A submit's watcher is the first-failure stage (`reportFirstFailure`): on a tick that finds `state=running` with `failed>0` it settles with the current frame (no file pull), clears its registration and starts a successor terminal watch; the job settles as `completed` with detail `first failure at n/N — the batch keeps running` (or `poll for the verdict` when the successor is refused). A passing batch still sends one notice; a failing batch sends two, both settled by the host job registry and delivered by `dsh-tool-jobs`. The successor keeps the 20-minute window and the `supersedeBatchWatch` semantics.
- **Limits and resolution:** the session's points-per-scan cap (default 100) is computed from the sweep config and enforced **before anything is staged or uploaded**; an oversized grid must be split into several batches. `machine_id` is resolved from project settings when omitted, and a per-call value (or `bsub -m`) is only for spreading across nodes. The remote side of `AGENTS.md` writes paths only, never aliases.

### 4.2 Batches and design folders

- **A batch:** one sweep is one batch, named `Sim<N>_<YYYYMMDD>_batch<M>` (same day and same index bumps the batch number, otherwise the index bumps and the batch restarts at 1). The batch is the unit of scheduling, monitoring and retrieval. Its remote directory defaults to the next free name under the remote `RawResults`; raw data lands locally in `RawResults/`, compact results in `SimResults/`.
- **A design folder:** one design is one folder, and the project root holds only `.harnessams/`, `AGENTS.md` and the design folders. A design folder carries its run directories, `RawResults/`, `SimResults/`, `Figs/` and the report HTML.
- The progress layer recognizes `<project>/Sim*/`, `sweep/Sim*/` and the legacy `sweep/RoundN/top`.

## 5. SmartAnaSim specifics

### 5.1 The line between the tool face and the script face

`snp_read` is the only entry point for `.sNp` / `sp.sp` data files; it writes a lossless params CSV that `snp_extract` consumes. Sweep execution and ordinary result parsing are a **script face** — directly runnable Python. **Data processing is not tool-shaped.** The one tool-shaped exception is `post_check`, an on-demand data-integrity diagnosis: collecting, scanning every point, capturing every violation and aggregating them into one classified report with no file artifacts, for when results look wrong, empty or incomplete.

### 5.2 The template file name is part of the submit contract

`template*.scs` files are uploaded under their own names, and `netlist_template` in the sweep config must match one of them verbatim. A mismatch, a missing declaration, or a declared-but-absent file all fail the submit.

### 5.3 The netlist gate, built into the submit

The pre-check is pure JavaScript — there is no Python on the check path, which is why the submit side needs no local Python. It validates one run directory:

- **Language format**: no scientific notation, and a template size gate that warns past 10 KB and refuses past 100 KB.
- **Sweep parameters** must be present, and values resolve through the session's check parameters: an expression in an R/C/L value position is refused, while a zero value is a legal degenerate case.
- **Names**: a reserved-word collision from the merged official table is an error in instance, subckt, model, net and parameter positions; `in`/`out`-style net names are exempt, as are must-not-declare parameters. Names must be C identifiers; net names may additionally be pure integers or bang forms, and backslash escapes are refused.
- **Multipliers**: `nf` must be a positive integer 1..128 and warns past a configurable threshold (default 50); `m` is refused by default and, once released by a `// m-release` line comment, must be a positive integer 1..1000. Session entries older than the multiplier table are dropped per entry on read.

**Trap:** the tool's description states function only and never tells the model to "check first" — because `batch_submit` already runs exactly the same gate before staging anything, passing the calling session's confirmed table explicitly (nested calls do not carry the exec identity reliably). Findings fail the submit as an error list. `no_pre_check: true` is an explicit waiver for a reviewed failure, and a missing tool degrades fail-open to a warning. The self-check's preparation step assembles its testbench in-process, so every submit passes the same gate.

## 6. HarnessAMS specifics

### 6.1 The dca skills are self-contained examples

- **The pair:** `dca-cell-design` holds cell design (the calculator plus the sky130 example set); `dca-cascade-analysis` holds cascade analysis and the absorbed generator (where the control word is binary and its width is the bit length of the largest index). The method text in the skill bodies carries no concrete frequency limits or device values.
- **The method:** total parallel-arm current comes from the ideal formula, switch on-resistance is a direct input, ideal R/C is paired with real sky130 switches, and simulation outranks the analytic prediction.
- **Two layers of examples:** a runnable process package (bare `sp` analysis-name templates, switch models transcribed under the no-PDK-models exemption, lvt switch FOM data, plain-nfet on-resistance/off-capacitance characteristics) and a verified example layer (a guide plus one folder per design with a `design.json` and both states of the netlist). The 4-bit cascade example ships only as cell netlists, results and a report.
- **Hygiene and documentation:** no asymmetric vocabulary, no dates (two paper citations excepted), no machine paths, accounts or IPs. The cascade report keeps its own analysis folder and CDN-Plotly convention, separate from the layout `gen_sweep_report` produces. The documentation only points the way — how to use the tools the plugin already provides — and leaves the mechanism to `batch-sweep` and `smart-spectre`.

### 6.2 Self-check

- A run lands under `<project>/.harnessams/selfcheck/<runId>` and its reads are fenced to the project. A clean run's artifacts are deleted at finalize, a failed run keeps its evidence, and the next run cleans up history. Finalize re-syncs `AGENTS.md` unconditionally, and check parameters never enter the configuration file.
- Measured toolchain facts are settings keys: the local Python version and path (the python the SmartAnaSim plugin resolves on this host), and a three-state numpy flag for both local and remote (`yes` importable natively, `fallback` only with the staged fallback asset, `no` neither, null not yet measured). The remote three-state lands with the worker telemetry on a fully green run, together with the pins.
- **The remote chain has a worker-start gate:** every non-LSF remote poll step (`ssh` and the out-of-cluster `local` run) waits for the worker's first progress marker (or the done replay marker) before polling — a 2 s direct probe loop, a live "waiting for worker start" step line, an abort only after three consecutive probe errors (exit 1 means "not there yet", never a failure), and the poll budget as the ceiling. Once the marker exists, the chain runs to a terminal state exactly like the LSF one. **The LSF chain skips this gate**, because a queued job's state is precisely the information a file gate would hide.

### 6.3 Reports and the dashboard

- **Registration:** `register_report` attaches any existing local HTML — hand-written or third-party — to the calling session's dashboard. The path must be an existing regular `.html` / `.htm` file, registration is idempotent by absolute path, a session holds at most 100 reports (limits.js `max_reports`), and a failure throws. `gen_sweep_report` registers by default; `register: false` only renders and never touches the session store. Both share the caller anchor and the single-session merged write, and both surface stored read warnings.
- **A pure renderer:** raw-data processing belongs to the model; the tool takes a spec and draws. Input is a spec JSON whose rounds carry points and curves inline or by file reference, with table columns being the union across points. Output: the report at the project root and its data JS in `SimResults/<report basename>/` — **one directory per report, named after the HTML file**, so two reports with the same round ids do not overwrite each other's data (the same `out` name does overwrite). The project root is the design folder: `project_dir` in the spec, absolute or relative to the session project root, and without it the spec must sit directly inside `<design>/SimResults/`. PNGs land in `Figs/` only when the session's PNG-export flag is on; export fails open.
- **Charts are curve charts only** — one trace per parameter combination, with scalar metrics in the table and summary cards, never in a chart. Cross-highlighting keys on trace order, never on labels: label matching breaks as soon as names collide, and a DOM hit-test fallback covers hosts where the chart's own click event never fires. The batch dropdown inside a report sorts by round id in descending natural order, and the spec's `default_round` names the round the page opens on — the first-listed round when it is omitted, an unknown id rejected — so the order decides nothing about which round opens; the sidebar lists reports newest-first and embeds them 1:1.
- **Plotly is delivered in three steps:** the in-app asset route (the default src — same-origin, zero per-project copies), then a relative per-project copy, then the CDN. The project copy is a runtime artifact that is never committed and is seeded **only** when a report is opened outside the sidebar — nothing is seeded at generation time. The project config stays Plotly-free until a copy actually exists, and the declaration is then added surgically, leaving unknown keys and existing custom or http(s) values untouched. An http(s) override is used verbatim as the only src, in which case PNG export skips with a visible reason.
- **Viewing is hybrid.** The dashboard embeds a report in an iframe served by the plugin's **own** listener on a separate origin, with a per-process random token leading the URL, a hard-refresh button and an mtime/size reload poll. The Open button launches the same file with the OS default program.
  - **Trap:** the report document *must* live on that own origin. It is served with a sandbox CSP, which makes it an opaque origin whose scripts can reach neither cookies nor routes — and the browser labels every request it makes `Sec-Fetch-Site: cross-site`, so the host's request-source fence rejects it before any route policy runs. File resolution belongs to the dashboard itself, fenced to the report's directory with a realpath check, and the listener ignores cookies, never logs request headers, answers only GET/HEAD and dies with the plugin.
- **Report ids are confirmed before they mount.** The sidebar builds the iframe URL from `(sessionId, reportId)` and the viewer resolves that pair from `sessions.json` on every request, so an add writes first and renders after: `SessionDashboard` keeps the report in a `pendingId` outside the selectable list until the PUT confirms (a failed write rolls back through `persistConfig`), and `resolveReportFile` retries only an unknown session/report id 3 x 50 ms before the 404 — file-level 404s and 403s are not retried.
- **Opening a file is a view action, never an execution surface.** The route accepts only an absolute, existing regular file with a viewable extension and no quoting-breaking characters, behind a same-origin guard. It spawns the platform opener directly as an argument vector.
  - **Trap:** it deliberately does **not** go through the host shell, whose workspace-write sandbox cannot start on hosts whose workspace contains `%TEMP%` — a restricted-token runner on Windows refuses the launch, so every local command would fail. The route never accepts an executable or script path, and never accepts arguments.

### 6.4 Pickers

- **One module owns every picking backend**: the native file dialog and the built-in one-level listing. Both resolve to the same result shapes and **neither throws**.
- **Adding a report is file-first.** The host provides no file-picking service (its directory picker is hardcoded to folders), so the plugin ships its own: on Windows a bundled PowerShell dialog spawned directly — one synthesized Alt keypress brings the background dialog to the foreground, exit 0 is the chosen absolute path, 2 is a cancel, 1 is an error, and a tree kill fences a hung dialog at ten minutes. On Linux it tries zenity, then kdialog; other platforms report unsupported. The filter is pinned to `.html`/`.htm` and the route re-checks the extension.
- **Any failure falls back silently to the built-in listing** — no desktop in a web-SSH session, a failed spawn, a timeout, a non-HTML pick — and a cancel is a no-op. Nothing surfaces as an error the user has to dismiss, and the dialog itself contains no system-level controls. Manual path input carries a client-side extension gate, because without it the round trip to storage would leave an optimistic row behind.

### 6.5 The automation subsystem

- **Two artifacts.** A flat shared command library of plain `.txt` files — single-segment printable ASCII names, contents stored verbatim with zero parsing, reusable across tasks, where an identical write is idempotent and a different write edits the library; deleting a task never deletes its files. And a task store with no version key: lenient read, strict write, self-healing on the next write.
- **Identity and faces.** An entry key is minted at creation from the creating session (a delegated subagent resolves to its topmost user-visible session) plus a local timestamp, with an incrementing suffix on same-second collisions. `config_automation` is the only write face; `run_automation` is the agent's debug-run face and takes only the key; the **default** trigger is the sidebar's manual Run button, which never goes through the agent.
- **Execution is stateless, and the mode picks the channel.** There is no in-memory registry gating execution: every run re-reads the command files from disk in order and returns the full per-command result. `remote` (the default) runs each file on the project's machine through the ssh funnel, 120 s per file, one failure not interrupting the rest, with stdout and stderr each truncated to 20k characters. `local` runs each non-comment line as one registered-tool call on this host, without an ssh shell.
  - **Trap:** in the local channel only host-scoped registered tools are visible — agent-scoped tools such as the shell or file-write tools are not, while dsh-ssh's `ssh_exec` is host-scoped and therefore usable. A tool that declares a `project` parameter has the running task's project path injected, with an inline value winning. A failing line is independent of the others, whether it throws or reports failure in its value.
- **`local_exec` is automation-internal.** It runs one host-side shell command through the official shell seam with the task's project as cwd, a 1..110 s deadline and an output cap; a direct model call is rejected by a caller gate. Its command is still watched by the always-on red lines, and shell commands **may** write files.
- **Run status lives in the plugin process's memory only.** The list route returns a lightweight last-run summary and the full payload comes from a separate result route; nothing is written to disk, so a host restart clears it, and the task store never carries a run record. On abort, a remote run is marked remote-uncertain (the remote orphan is deliberate) and a local run is likewise marked uncertain.
- **A command file over 200 lines warns** (limits.js `oversize_lines`) — heavy content belongs on the server, referenced by path. A new project without a task store is seeded with two local example tasks (list the project's recycle bin, then empty it, with copy in the client's language); existing storage is never re-seeded and a deleted task never comes back.

## 7. Cluster details

### 7.1 Toolchain pins: measure, pin, remember

- **Every executable the batch channel starts on the cluster side runs by absolute path.** The remote Python setting is the interpreter that runs the worker — on every scheduler, `local` included — and the remote Spectre setting is passed to the bundled worker as its command argument unless your own worker arguments name one. `null` means "not measured yet" and falls back to the bare defaults (`python3` and `spectre` on `PATH`); a bare `python` is never used.
- **The shape of a pin** is an absolute POSIX path to an executable: ASCII, no whitespace or shell characters, no `..`, at most 400 characters. A normalizer guards every face — the settings file and the tool arguments — and an invalid stored value reads as unpinned. A pin is not a row in the settings table: its explicit write face is the self-check's `settings` payload (an explicit null clears the node memory too), and `AGENTS.md` yaml is where it is stored.
- **Priority:** a per-call interpreter beats the settings pin, which beats the bare default. A per-call value must also be absolute, because a bare name resolves to whatever the login startup chain left first on `PATH`.
- **Measurement drives it.** The worker records what it actually ran under — the interpreter, the resolved Spectre, the hostname — in its progress file. A fully green self-check fills only the pins that are still empty and remembers them per node, so the next project on that machine starts with pins.
  - **Trap:** an explicitly configured pin always stays authoritative. It may be a launcher that patches the interpreter environment, and the measured value reports the real binary behind it — overwriting with the measurement would silently change the environment your jobs run in. With no telemetry, nothing is written: a path is never guessed.
- **The `harnessams-setup` skill is the onboarding face.** It walks a project to a green self-check (inventory, project settings, the run and its result) and covers what automation cannot decide: it harvests the login startup chain read-only (the profile scripts and what they source, looking for modules, `PATH` and alias lines), verifies with ssh probes (what a non-interactive command resolves versus what a login shell does, existence, Python ≥ 3.7), and pins through the self-check. A log the user supplies (`spectre.out` and the like) outranks the startup files: the absolute directories it prints are the first candidates, checked the same way before they are pinned. Paths are never guessed, and when candidates disagree you choose — the advice being that the cluster's own interpreter outranks one bundled with an EDA tool. A shell alias binds only the interactive shell: it is a lead to harvest, never a path a job depends on, and aliases are never removed from your files.

### 7.2 The remote root is picked, never typed

`remote_root` can only be set through the dsh-ssh browse selector; there is no free-input row. The initial level walks a ladder — the staged draft root, the saved root, then that machine's `$HOME` (with no root anywhere, the guided start simply *is* `$HOME`) — and a plain-listing fallback keeps symlinked directories visible. The settings table marks every row that is out of sync with the settings, and follows external writes with a 1 s poll, so a new session never paints a row red.

### 7.3 Stopping a self-check

The stop action flips a cancellation flag, aborts in-flight tool calls, kills LSF jobs best-effort and finalizes as cancelled with its evidence kept — and it **never** enters the "last self-check" facts. The submit step's detail is failure-first (a stale job record is demoted to a note), and the polling step streams live counts into its step line.

### 7.4 Execution-safety guidance lives in the system prompt

A dedicated prompt section carries the safety core and one waiting rule: ask first when the chain breaks, no improvised workarounds, dsh-ssh tools only, never raw shell ssh, and a running batch is waited on through its background watcher or a bounded `batch_poll` — never a blind sleep. The rest of the working method (the watch window, the foreground wait, card refresh) lives in the project's workflow table and in the `batch-sweep` skill.

**Why:** prompts stay short and stable, and the numbers that change live in one place.

### 7.5 A tiered remote-exec gate is a design, not an implementation

A pre-execute listener controlled by a plugin setting would offer three tiers: `off` (the default), a whitelist (recommended: fixed, argument-free commands anchored to the whole command string with zero write capability, everything else asked, and "outside the whitelist" meaning refuse under a `never` approval policy), and ask-all. The plugin's own calls are exempt in every tier.

**Why tiers instead of static analysis:** in a default DSH deployment the approval axis idles — pre-execute lets everything through — and a command's effects cannot be bounded lexically except for fixed, argument-free commands. A hard lockdown needs no plugin at all: make the session read-only.
