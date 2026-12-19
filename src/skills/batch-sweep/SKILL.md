---
name: batch-sweep
description: >
  Parameter-sweep methodology: batch_submit with its three schedulers
  (local workers, ssh, LSF; semantics follow the project's cluster_env), a background watcher per batch, batch_poll as the
  budgeted foreground wait, multi-node submission (machine_id, bsub -m lsf_node),
  run-directory naming, remote-first analysis, and the gen_sweep_report
  spec flow. Spectre netlist/config rules live in the smart-spectre skill.
  Trigger on batch simulation, sweep submission, monitoring or reports.
---

# batch-sweep — the managed scan flow (HarnessAMS suite)

The scan flow is the plugin tool surface itself — no bundled scripts. Faces: `batch_submit` (submit; each submit starts a background watcher), `batch_poll` (the budgeted foreground wait + light-result retrieval; the only tool with a session progress card) and `gen_sweep_report` (report). The worker scripts live in the project's staged copy under `.harnessams/scripts/` (laid down at project initialization — the sidebar-open moment — with the self-check start as backstop, source: the SmartAnaSim package — e.g. `spectre/spectre_sweep_worker.py`); the template*.scs / sweep_config.json rules and the parser CLIs are NOT repeated here — load the `smart-spectre` skill for them.

## Working environment first (cluster_env)

Read the project AGENTS.md config block before choosing a scheduler: its yaml carries the `cluster_env` / `scheduler` / `remote_root` / `remote_python` / `remote_spectre_cmd` rows and its workflow table names the recommended flow. Both environments share ONE cluster filesystem; they differ in whether the DSH host sits on it. `.harnessams/` is plugin storage — do not read it; the config block is the whole model-facing surface. A green self-check pins the toolchain rows it measured automatically (and remembers them per node plugin-globally, so fresh projects on a known machine start pinned); a null row is the not-yet-measured state — the bare default the self-check verified applies until then.

- **in-cluster** (the DSH host is a cluster node): `local` runs on this host; `ssh` runs on another node (staging is a local copy, only the execution crosses ssh); `lsf` submits bsub LOCALLY (no machine needed, transfers are local copies).
- **out-of-cluster** (the default): everything remote crosses dsh-ssh — `local` runs directly on the login node (the remote single machine — no queue, no second hop; a direct dsh-ssh entry is the norm here, not a missing jump chain); `ssh` runs on another node through a second hop (the dsh-ssh proxy config); `lsf` submits through the ssh node.

## Execution modes

All three schedulers submit the SAME run directory + worker; they differ in where the worker runs (per the environment above):

| Mode | Selection | in-cluster | out-of-cluster |
|---|---|---|---|
| local | `batch_submit(scheduler="local")` | this host, background — poll with `batch_poll` | the login node directly: the same detached launch and progress-file poll as `ssh` |
| ssh | `batch_submit(scheduler="ssh")` | another node over ssh: staging is a local copy, only the detached launch crosses ssh | the ssh node itself, detached launch (a second hop goes through the dsh-ssh proxy config) |

The ssh mode launches the worker as a DETACHED background process: the guarded block (`flock` + replay markers + worker + done marker) runs as one `nohup sh -c` with stdout/stderr in the run directory's `ssh_worker.log`, so it survives the ssh channel closing; the submit waits ~20 s for the worker's own `.worker_started` marker before returning `running`. There is NO per-run ssh deadline — the exec budget is launch-scale and the worker's own global budget is the only run deadline. Pressing the session stop settles the submit call at once but deliberately leaves the launched worker running: re-verify with the ABORT recipe in Monitor below, then re-submit (markers + flock make it idempotent; `overwrite: true` clears stale replay markers for a rerun).

**One sweep layer per simulation.** Every spectre simulation carries exactly ONE sweep layer — never nest sweep layers inside one deck. A multi-dimensional study decomposes into several single-layer runs merged in data (e.g. a 2-D port-impedance sweep plus one `sweeppss` per point).
| lsf | `batch_submit(scheduler="lsf")` — default | bsub on this host, bjobs polled locally | the cluster's queue through the ssh node |

`remote_root`, `machine_id` and the toolchain pins resolve from the project config when omitted — the normal case. The pins are the project's absolute paths on the cluster side: `remote_python` (the interpreter that runs the worker) and `remote_spectre_cmd` (the spectre executable the bundled worker drives); a green self-check measures and pins them automatically, and the `harnessams-setup` skill is the onboarding face that takes over when the automation cannot decide. Pass `machine_id` (a configured dsh-ssh host, any of them works as the target) only to spread a sweep across nodes; pass `remote_root` only as a one-off override.

**Multi-node**: `machine_id` is per call, and `lsf_node` pins an LSF job to a host or host list — `bsub -m "<lsf_node>"` (e.g. node2, or "node2 node3"). Spread one sweep across nodes with repeated submits; the shared filesystem guarantees every node sees the same run directory.

## Run directory naming: `Sim<N>_<YYYYMMDD>_batch<M>`

Local and remote run directories follow `<base>/Sim<N>_<YYYYMMDD>_batch<M>/`. `batch_submit` generates the next free name under `remote_root` automatically when `remote_dir` is omitted — same `Sim` index continues with `batch<M>+1` on the same day, a new day starts a new `Sim<N>+1`. Pass `remote_dir` explicitly only to reuse a specific location. Raw simulation data lives under `RawResults/` (remote `<remote_root>/RawResults/Sim*` is the batch_submit default; local runs live under `<project>/RawResults/`), processed compact results in `<project>/SimResults/`, report figures in `<project>/Figs/` (the session's **Report figures** option), and the HTML report at the project root.

## Workflow

1. **Prepare** — create the run directory with `template*.scs` + `sweep_config.json` (the authoring rules live in the `smart-spectre` / dca-cell-design skills — load them). Projects that prefer scripted assembly may keep a `gen_*.py` and run it directly — the optional legacy path (see smart-spectre).
2. **Submit** — `batch_submit {run_dir, worker: "spectre/spectre_sweep_worker.py", worker_args: ["--config", "sweep_config.json", "--max-parallel", "8"], scheduler: "local"|"ssh"|"lsf", lsf_node?: "node2"}`. Out-of-cluster submits upload the run directory over ssh; the worker scripts tree goes with them once per (machine, remote scripts root) and again only when the local tree changes — `sync_scripts: true` forces the upload, `false` never uploads. In-cluster the staging is a local copy on the shared filesystem. Both write `.batch_job.json` in the local run directory (an in-cluster local submit writes it after spawning the worker on this host; the out-of-cluster local run writes the remote record like `ssh`). `sim_scripts_dir` set to an existing directory replaces the worker scripts root (custom or test worker tree). `overwrite: true` replaces a batch that already ran in the target directory: the stale replay markers, the previous run's progress file, errlog and point receipts are cleared before the launch, so the re-run opens on its own 0 of N (without it a finished dir short-circuits to its old result). Never re-submit into a directory where a job is still running: stop that job first (`ssh_exec`: `bkill` the LSF job, or kill the worker's pid from `.worker_started`) or pick a new directory. A model call on a remote scheduler (lsf/ssh, or the out-of-cluster local run) returns a background job handle at once (`kind: "background"`, state `submitting`): the staging, the batch-dir naming and the launch run as a host job, and its completion notice names the job id and the watcher that follows. A failed submit leaves `state: "submit_failed"` with `step` and `error` in `.batch_job.json`, which the next `batch_poll` reports.
3. **Wait for the watcher; poll only to hold the turn** — every submit starts a background watcher that reads the batch every 5 s and reports the verdict through its completion notice, in `batch_poll`'s own shape. Do other work and wait for that notice: never blind-sleep, and do not poll while there is anything else to do. A batch that fails a point reports that first failure at once (`first failure at n/N — the batch keeps running`) and its successor watch reports the final verdict later — do not re-submit into that run directory while the batch runs. The watcher retires after 20 minutes with the latest counts — that is not a failure and the job keeps running; whether to keep waiting or stop it is your call. `batch_poll {run_dir, wait_sec}` is the FOREGROUND wait for when nothing else is left: while the watcher is live the call rides it and makes no remote request of its own, and `wait_sec` (≤600) holds the call until the batch settles or the budget ends — but a blocking poll is budgeted to the turn: once the turn is 20 minutes old the call fails on purpose (write your next step into the plan and end the turn; the watcher notice resumes the work, `force_wait: true` blocks anyway and `wait_sec: 0` snapshots stay free). For an in-cluster `scheduler="local"` run the frame comes from the run directory itself and knows whether the worker is still alive: one that died reads `failed` with its stderr tail in `errlog_tail` and its file named in `errlog` — fix the cause and resubmit, do not keep polling. **Timing trap:** judge completion by the per-point meta count (the poll's `completed` counts exactly those), not by the progress file alone — it may lag or be mid-write right after the run ends. The result is one verdict line — `All success at <time>`, or `Wrong at <time>: n/N success` with the first non-success point and the path of `errlog.txt` (`none` when there is none). A batch that died before its first point (`0/N success`, `errlog: none`) adds `startup_log_tail`: the tail of its startup log (`bsub.err` under LSF, `ssh_worker.log` for a detached launch), where a broken import or bad worker arguments explain themselves. The per-point records (`index` / `status` / `params` / `elapsed_sec` / `error`) are read from `sweep_progress.json` in the run directory, which a terminal state auto-fetches together with `errlog.txt` when there is one; before the terminal state both files sit only in the batch dir on the executing host (`ssh_exec`). Raw psf/sp data stays remote by design. The session card refreshes itself every 5 s while a poll call is in flight. After an abort or an uncertain stop, re-verify ON the remote side before deciding: `ssh_exec` to check which markers exist (`sweep_progress.json` still updating, `.worker_started` present, `.hams_ssh_done` present), tail `errlog.txt`, then resubmit (`overwrite: true` reruns a finished dir) or keep waiting.
4. **Analyze — REMOTE by default** — run the parsing/metrics ON the host that holds the data and pull back only compact results (the put/exec/get triple) into `<project>/SimResults/`: `ssh_exec` the staged analyzers (or your own self-contained script) over the remote batch dir, then `ssh_download` the compact JSON. For local runs (or a debug copy) the same parser runs directly with python — the smart-spectre skill documents the CLI. For S-parameter matrix CSV dumps and passive-device extraction call `snp_read` / `snp_extract`.
5. **Report** — `gen_sweep_report {spec: <path>}` is a pure renderer: YOU process the data (dB conversion, multi-batch aggregation) and write a small spec JSON into `<project>/SimResults/`, then call it — the report lands at `<project>/<out>` and registers into the calling session's dashboard. Pass `register: false` to render without attaching; `register_report {report_path: <file>}` then attaches any local HTML (external pages included) into the calling session's dashboard.

Local runs replace step 2 with `scheduler="local"` (the same watcher follows the spawn); step 3 then needs no more than one `batch_poll {run_dir, wait_sec: 600}`; steps 4–5 are identical (analyze locally — the run directory already holds everything — then the same spec flow).

## The report spec, worked

`gen_sweep_report` draws only; you compute. A spec is `{project_dir?, title?, conclusions?, out?, meta?, default_round?, rounds:[...]}` — `out` is a bare `.html` filename (the data JS lands in `SimResults/<name>/`), `meta` is a plain string, `conclusions` renders above the rounds, `default_round` is the id of the round the page opens on (the first-listed one when omitted, so round ids need not be ordered to suit the display), and `project_dir` is the design folder the report lands in (absolute, or relative to the session project root; without it the spec must sit directly inside `<design>/SimResults/`). Each round: `{id, title?, points, curves?, smith?, aux?, note?}`; points/curves/smith/aux may be inline or one `{"$file": "SimResults/curves.json"}` reference resolved against the project root (big arrays belong in files). A round showing every fragment:

```json
{
  "id": "Sim0_20261201_batch1",
  "title": "IV curves across Vgs bias",
  "points": [
    {"index": 0, "label": "Vgs = 0.9 V", "params": {"vgs": 0.9}, "metrics": {"gm_max": 5.1e-4}},
    {"index": 1, "label": "Vgs = 1.0 V", "params": {"vgs": 1.0}, "metrics": {"gm_max": 9.9e-4}}
  ],
  "curves": {
    "x_signal": "vds",
    "signals": [{"name": "id"}, {"name": "gm"}],
    "points": [
      {"index": 0, "x": [0.0, 0.6, 1.2], "y": {"id": [2e-5, 4.1e-4, 4.8e-4], "gm": [1e-4, 5.1e-4, 2.2e-4]}},
      {"index": 1, "x": [0.0, 0.6, 1.2], "y": {"id": [3e-5, 8.2e-4, 9.9e-4], "gm": [1.5e-4, 9.9e-4, 3.1e-4]}}
    ],
    "markers": [{"label": "peak gm @ Vgs=1.0", "signal": "gm", "x": 0.6, "y": 9.9e-4, "symbol": "star"}]
  },
  "smith": {
    "title": "S22* conjugate match (50 Ohm)",
    "series": [{"index": 0, "label": "Vgs = 1.0 V", "zre": [0.12, 0.4], "zim": [-0.34, 0.2], "dash": "dot"}],
    "markers": [{"label": "conjugate center", "zre": 0.14, "zim": 0.54, "symbol": "star", "color": "red", "size": 14}]
  },
  "aux": [
    {"title": "gm_max trend (standalone)", "kind": "curve", "x_label": "Vgs (V)", "y_label": "gm_max (S)",
     "series": [{"label": "gm_max", "x": [0.9, 1.0], "y": [5.1e-4, 9.9e-4]}]},
    {"title": "load rings", "kind": "smith", "series": [{"label": "Pout = 12.4 dBm", "zre": [0.17, 0.45], "zim": [0.45, 0.17], "dash": "dot"}]}
  ]
}
```

Contract notes: every curve chart of a round plots the SAME `x_signal` — `curves.points` is one `{index, x:[], y:{signal:[]}}` entry per design point, keyed into the table by `index`; a `signals` entry may set `dB: true` for a dB-scaled trace. `smith` series are z-plane arrays (`z = (1+G)/(1-G)`, 50 Ohm default), one series = one design point, markers single z points; the smith-chart skill computes that fragment. `aux` fragments are STANDALONE charts below the points table, never cross-linked (curve kind: free x/y plus x/y markers; smith kind: z-plane series plus z markers). Marker `symbol` takes any plotly symbol name plus the `-open`/`-dot` suffixes (unknown names are rejected up front); a marker `signal` scopes one curve chart (omitted = every chart of the round). Ctrl/Cmd-click multi-selects rows/charts for the cross-highlight. Write the spec into `<project>/SimResults/` and call `gen_sweep_report {spec: ...}`; PNG export rides the session's Report figures option.

## LSF / cluster gotchas

- The remote write fence is the project's configured `remote_root` (mirrored in the AGENTS.md config block) — `remote_dir` must stay under it.
- `bjobs` "No unfinished job found" means the job left the queue; completion is confirmed by the point count reaching the configured total.
- One template file per run directory (multiple `template*` files are rejected at submit).
- Submission is idempotent against connection replays (LSF marker + flock); `overwrite: true` deliberately waives the short-circuit for a rerun.
