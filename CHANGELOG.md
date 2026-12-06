# Changelog

A stage-level summary of what changed, newest stage last. Both stages belong to the 0.1.x preview line: stage 1 is the released `0.1.0` baseline (2026-11-10) as frozen on 2026-11-27, stage 2 is unreleased. Each bullet is one user-visible change; implementation detail lives in the code, the design trade-offs in `docs/decisions.md`.

## Preview stage 1 — core entry and pre-layout simulation (2026-10-25 → 2026-11-27)

- Three-tier UI inside the DSH Web client: a global console page, project = DSH workspace, and a right-sidebar tab; the browser half is one plain-JS file with no build chain, and the UI is bilingual (zh/en).
- Per-project configuration in `<project>/.harnessams/workspace_config.json`, with the `AGENTS.md` project-config block as the model-facing surface (constraints, measured settings snapshot, recommended-workflow table).
- One-click project self-check with no LLM in the flow: ideal RC low-pass/high-pass testbenches on a 3×3 grid through the whole pipeline, pointwise 1% verification, or a bundled analytic golden replay when no simulator is configured.
- Managed scan channel: `batch_submit` (local / ssh / lsf) plus `batch_poll` as the single monitoring face, on one quick-launch-plus-poll contract; remote submissions are idempotent under connection replays (marker + flock).
- Remote connectivity delegated entirely to `@linxin666/dsh-ssh` (the earlier dsh-remote channel is retired); the interactive terminal and the host registry stay in dsh-ssh, and each project owns its remote root.
- Cluster toolchain pinned by absolute paths (`remote_python`, `remote_spectre_cmd`), measured by a green self-check and remembered per node; the `cluster-setup` skill verifies or overrides the pins.
- `gen_sweep_report` as a pure spec-driven renderer (curve charts, data table, optional PNG export) with offline plotly delivery, `register_report` for any existing local HTML, and hybrid viewing (embedded viewer plus OS-default open).
- `safe_trash` recycle-bin deletion: move, list, restore, purge — nothing is destroyed by default.
- Live progress card for `batch_poll` with an instant local first frame and a remote progress endpoint; a per-session cap on points per scan rejects oversized grids at submit time.
- Hand-written run directories as the recommended workflow, with the pure-JS netlist pre-check running automatically inside `batch_submit`; the earlier assembly tool is retired.
- Bundled skills `batch-sweep`, `cluster-setup`, `dca-cell-design` and `dca-cascade-analysis`; the aggregate bundle `dsh-harnessams-suite` installs the first-party plugins in one command.
- Session model: the task concept is retired, every session is a work unit in `sessions.json`, forks deep-copy the last-active entry, and a delegated subagent resolves to its topmost user-visible session.

## Preview stage 2 — preview feature set (2026-11-27 → 2026-12-04, unreleased)

- Workflow automation: a task store over a shared `.txt` command library, sequential stateless runs, a `remote` shell channel and a `local` tool-per-line channel with `local_exec` for host commands, in-memory run status with a Details dialog, progress-prompt copy, optional auto-analysis on failure, and two seeded demo tasks.
- Always-on pre-execute safety red lines with no tiers and no escape hatch: raw `ssh` tokens and PDK strings in commands or paths are denied, PDK strings in `bash` / `pwsh` / `ssh_exec` commands become a one-shot approval, and any command or path carrying `dsh-ssh.json` is denied in both directions.
- Reports grew into a three-section page (linked main charts → data table → standalone aux charts) with Ctrl/Cmd multi-select, a Smith chart kind backed by the new `smith-chart` skill, marker annotations on every chart kind with the full plotly symbol vocabulary, and a per-session switch for PNG export.
- Report viewing moved to the plugin's own separate-origin listener with a sandboxed document and a per-process path token; every write route carries a same-origin fence and packaged assets are revalidated instead of pinned.
- Model-initiated remote submits became background host jobs: the tool returns a typed handle at once, the job file records submitting / complete / submit_failed, and `batch_poll` bridges the provisional state without any remote call.
- A scheduler-consistency gate rejects a model submit whose remote scheduler differs from the project's setting; relative tool paths now anchor to the session project in both repos.
- Console page rebuilt in the DSH official settings-page style (core configuration + display settings); in-cluster work is temporarily shelved (the switch is locked).
- Self-check failure delivery is configurable (`inject` into the starting session or a new diagnosis session), and a green run fills only the unpinned toolchain entries — an explicitly configured pin stays authoritative.
- Remote directory browser became a sortable table with ages, a refresh button and folder creation; the automation list gained status, relative-time, progress-prompt and auto-analysis columns.
- A stale `sim_scripts_dir` no longer wedges the batch channel: the scripts root is validated by the worker file and falls back to a usable packaged sibling with a warning.
- Host upgrade to DSH `0.2.3-alpha.3` with `@linxin666/dsh-ssh` `0.4.22` and re-pinned `engines.dsh`; tool descriptions were compressed to a per-tool token budget enforced by a test.
- The working form is `cluster_env` × `scheduler`: `run_mode` is removed as a setting and `scheduler=local` is offered in both environments — a detached worker on this host in-cluster, the same detached launch as `ssh` straight on the login node out-of-cluster (a remote single machine, no queue and no second hop); the settings validator follows the six cells (which forms need `machine_id` and `remote_root`), and the settings table shows the machine and remote rows only where the selected form uses them.
- Python usage is classified in four classes and HarnessAMS no longer resolves a python of its own: every interpreter comes from the SmartAnaSim plugin (a `python_path` config, else the system python, published as a service). The self-check assembles its testbench in-process and verifies remotely in python only — the `compute_script_local`/`compute_script_remote` settings and the local/remote compute rows are removed — and a host without python still verifies locally through the in-process computation.
- The copy server modules hand to the user (the seeded demo task name/description, the approval prompt) lives in one bilingual dictionary, `src/client/noUI.js`, under the client dictionary's key discipline.
- Test baseline is 289 node tests (289 pass); a Chinese `README-zh.md` now sits beside the English one.
