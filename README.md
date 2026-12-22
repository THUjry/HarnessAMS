![HarnessAMS: the engineer rides in the carriage while the robot drives, and two horses — LLM and EDA TOOLS — pull the load](docs/images/cover.png)

# HarnessAMS

[Chinese](README-zh.md) | **English**

<!-- The intro is the plugin locale's meta.description (`src/locale/en.json`) verbatim; change the locale first, then this line. -->
**Intro**: HarnessAMS implements a native agentic AMS design workflow. Its core is to CLI-ify the individual EDA tools so they can be operated in parallel outside the existing workflow. Deterministic steps — checking, batch submission, monitoring, retrieval, reporting — become tools that the agent orchestrates freely, while registered always-on safety red lines constrain the agent. It also provides user-friendly surfaces: a GUI, HTML reports, workflow automation and a self-check. The tool and skill surface keeps growing with the workflow; the simulator-facing half lives in SmartAnaSim.

## Related documents

| Document | Contents |
|---|---|
| `docs/dependenciesIntro.md` | Dependency components: the DSH host (everything is a plugin, Profile/Bundle/Patch, approval and sandbox), the dsh-ssh remote channel (hosts, jump hosts, connection pool), Windows workspace permissions, the SmartAnaSim split |
| `docs/plugin-index.md` | Plugin index: package, row id, dependencies, permission boundaries, verified DSH versions |
| `docs/compatibility.md` | Compatibility matrix: DSH version × plugin version |
| `docs/decisions.md` | Decisions and trade-offs (the current conclusions, with the history of what they replaced) |
| `CHANGELOG.md` | Change log |
| `PUBLISH.md` | Release runbook and packaging checks |
| `SECURITY.md` | Security policy and how to report a vulnerability |
| [SmartAnaSim repo README](https://github.com/THUjry/dsh-harnessams-SmartAnaSim/blob/main/README.md) | The simulation tool set: pre-check rules, S-parameters, the Virtuoso round trip, script interfaces |

## 1. Design philosophy

### 1.1 Where it starts: legacy Virtuoso does not fit agents

The new agent-driven analog design platforms are still not good enough — nowhere near "one sentence, one circuit" — but they already speed up an existing workflow considerably. The catch is that a "new car" like Virtuoso 26 costs money, takes time and has to be learned from scratch, so most teams will keep designing in an "old car" like IC618 for the short term. Letting an agent operate legacy Virtuoso in the engineer's place runs into five walls:

- **Interaction is serial only.** A SKILL script driving the CIW over IPC can only run serially; one long task freezes the whole interface.
- **Humans and agents collide.** A SKILL script fights the engineer for window focus, and two Virtuoso instances easily contend for file locks.
- **No permission boundary.** Virtuoso passes no caller information and cannot host an approval step, so the agent's privileges equal the user's own.
- **Models are poor at GUI work.** On graphical tasks a model still cannot reliably beat an engineer plus a GUI.
- **The cell name carries the index.** Renaming means "unlock, rename, replace globally, save" — slow and prone to file interlock, so the result is a bare version suffix such as `_v0p4`.

For at least the next year the final design still needs a human review, and the deliverable is necessarily an editable, readable `.oa` design library; reading and writing `.oa` requires an EDA software license, and with Cadence's customization on top, Virtuoso is unavoidable in practice.

HarnessAMS starts from this: **CLI-ify as many point tools as possible and let the agent orchestrate them outside Virtuoso; schematic and layout editing stays inside Virtuoso.** The agent is then neither limited by the legacy feature set nor holding a schematic license. The goal is not to push the ceiling of what an agent can do, but to shape the tool surface into a "power screwdriver" that fits the agent's hand.

To be explicit: this is **not automating the existing EDA platform** — not scripting GUI clicks or wrapping Virtuoso in an "automation shell". That approach is bound by the platform's own serial interaction and permission model, and it produces no reproducible intermediate artifacts. What this project does is an **agentic-native rework**: redesign the tool surface for the way an agent consumes it — deterministic steps become tools (checking, submission, monitoring, retrieval, reporting), failure semantics are explicit, batch work runs in the background, dangerous paths are fenced up front — while the existing GUI serves humans only. Netlists, scripts and reports are readable, diffable plain text, so the whole flow is reproducible outside Virtuoso.

### 1.2 The four core components

The four core components are the **DeepSeek Harness (DSH) base**, the **EDA interface SmartAnaSim (SAS)**, the **workflow and UI plugin HarnessAMS (HA)**, and the third-party **dsh-ssh**.

DSH is DeepSeek's open-source LLM harness, designed around "everything is a plugin": the host keeps a very small core, and tools, skills, UI, storage and remote connectivity are all registered and composed through plugins, with **user plugins on equal footing with native features**. The in-house part can therefore stay small — sessions, tool registration, skills, the Web UI and permissions are already solved upstream; the work is plugging into stable interfaces. The browser is the UI, and it runs on Windows, macOS, Linux and HarmonyOS.

On top of DSH's platform capabilities, HarnessAMS registers EDA capabilities as a tool surface: the **HA top-level plugin** owns the UI, projects, sweeps and workflow automation; **SAS** owns netlist pre-check, S-parameters, the Virtuoso round trip and data diagnostics. The two plugins can be used separately or installed together as one suite. Deterministic checking, submission, polling, retrieval, parsing and reporting are all tools or scripts; the model handles orchestration, error diagnosis and cross-data-point analysis. The important decisions stay with the human; after the decision, the agent executes on its own. Batch jobs run in the background and report progress by polling, so the model does not sit in the foreground on a `sleep`, and sweep points can be spread across several machines.

What each of the three dependencies does, how HarnessAMS consumes them, and which surfaces must be configured at deployment (hosts and jump hosts, connection-pool semantics, Windows workspace permissions) is covered in [`docs/dependenciesIntro.md`](docs/dependenciesIntro.md).

### 1.3 Core judgements

**The harness is the body; EDA tools are the execution surface.** Models update on a monthly cadence, EDA tools stay stable for years. Put the adaptation in the harness layer and a model upgrade is a capability upgrade; the EDA side keeps only a thin tool surface, with no business logic buried in the simulator's or the GUI's private state.

**Under every GUI is a command, and the agent works on commands and netlists directly.** Clicks in a GUI like ADE or Calibre all end up as one long command; the GUI just binds "workflow orchestration" and "tool invocation" to a human hand. HarnessAMS splits the two: orchestration goes to the model and the skills, execution goes to the tools and the scripts. Netlists are readable, diffable and reproducible, which suits review by agent and human alike.

**Deterministic work goes to code, flexible work stays with the model.** Checking, scheduling, parsing and rendering are deterministic, so they are code; trade-off decisions, error diagnosis and cross-data-point analysis are flexible, so they go to the model. That boundary shapes the tool surface: the pre-check is a pure-JS check engine, submission is a deterministic channel, report rendering is pure JS — the model does not have to "remember" those rules, and no check is dropped because the context drifted.

**Check up front, but do not box the task in.** A netlist passes the pre-check before submission: format, sweep parameters, ideal R/C/L value ranges, multiplier gates, reserved words and identifiers, and the template size gate are all intercepted at the assembly layer. When it is genuinely needed, the `no_pre_check` escape hatch is there — read the failure reason, review by hand, then release; a missing temperature is only a warning, and the worker fills 27 °C. The same pre-check is built into `batch_submit` (§5.3), and no tool description tells the model to "run the check once first".

**Human in the loop, single entry point.** The target user is an IC engineer with basic coding ability — not a software developer, and not someone who never writes code at all. One-sentence circuit generation is not the goal at this stage: a brand-new design starts with too little information for the model to give sufficiently fine instructions; once execution is factored out, thinking and deciding become the real bottleneck. HarnessAMS takes over the repetitive part of "execution"; judgement stays with the human. The delivery shape converges accordingly: two plugins plus one suite, installed once, configured once, upgraded once; SSH uses dsh-ssh's connection pool and host management, and reports, progress cards, sessions and permissions all reuse host capabilities.

The full conclusions, the history of what they replaced and what each trade-off cost are in [`docs/decisions.md`](docs/decisions.md).

### 1.4 Concept mapping

A traditional EDA flow is organized by "task" — one directory per corner, one record per attempt, one session per person. A harness does not cut it that way: **one session can carry several tasks back to back**, and a task is no longer an entity of its own (this repo has retired the concept) but a stretch of tool calls and artifacts inside a session. The unit of organization becomes project → design folder → batch / design point → report.

Where the traditional concepts land inside the harness:

| In a traditional design flow | Its counterpart in the harness | Notes |
|---|---|---|
| Design project / project directory | **Project = DSH workspace** | On disk it is `<project>/`; on the host side it is a registered workspace. The root holds only `.harnessams/`, `AGENTS.md` and design folders — there is no "sub-workspace", and the `project` argument resolves to the same layer as the calling session |
| One design (cell / circuit) | **Design folder** | One design, one folder: the run directory sits directly under it, next to `RawResults/`, `SimResults/`, `Figs/` and the report HTML |
| One simulation task (task) | **A stretch of tool calls in a session** | No entity of its own; several can run back to back; state is keyed by session, not by task |
| Lab notebook / work log | **Session** | The only unit of work: reports, check parameters and automation entries all hang off the session; a subagent walks up the parent chain to the topmost user-visible session, so a delegated run's report lands in the session you can see |
| Parameter sweep table / corner list | **Run directory**: `template*.scs` + `sweep_config.json` | The single contract for the parameter grid; a total above the session's `max_points_per_scan` (default 100) must be split into batches before staging and upload |
| One submission / one batch of jobs | **Batch** `Sim<N>_<YYYYMMDD>_batch<M>` | The unit of scheduling, monitoring and retrieval; the batch directory defaults to the next free name under `<remote_root>/RawResults` |
| The result of one parameter combination | **Design point** | One curve in a report = one design point; curves and Smith charts in the same report share cross-highlighting |
| Result directory / data archive | **`RawResults/` (raw) + `SimResults/` (compact)** | Raw psf/sp and deep analysis stay on the executing host; only light result files come back locally, so the data never enters the context |
| Simulation report | **HTML report + session dashboard registration** | Each report owns its data directory, so two reports never overwrite each other's data |
| Environment scripts / init config | **Project settings + the managed `AGENTS.md` block** | Storage is scoped three ways: global `~/.dsh/harnessams.json`, plugin-internal `<project>/.harnessams/`, and the project-wide `AGENTS.md`; reads are permissive, writes are strict |

The harness's own vocabulary:

| Concept | Meaning |
|---|---|
| Harness (the driving layer) | The runtime that carries the model, tools, sessions and permissions; in this project, DSH |
| Plugin | An npm package that registers tools / skills / UI / routes with the host; both HA and SAS are plugins |
| Tool | A deterministic function the model can call, with a schema and explicit failure semantics |
| Skill | An on-demand instruction page; it executes nothing and registers no capability, and its body is fetched through the host's `skill` tool |
| Always-on red line | A hard rule at the pre-execute layer: no tiers, no escape hatch |
| Escape hatch | An explicit exemption argument such as `no_pre_check`; review by hand before using it |

## 2. Install and requirements

### Requirements

- **Local machine**: Python 3; Node.js and Git; pnpm and DSH (the host is pinned to `0.3.0-rc.4`).
- **Cluster side**: reachable over SSH; Spectre and its license; Python 3.
- **Running DSH inside the cluster** needs glibc >= 2.28: old CentOS 7 will not do, CentOS 8 / RHEL 8 or newer is the minimum; upgrading glibc alone is also an option if the OS stays.

### Install

The npm packages are not published yet, so the preview plugins install straight from GitHub. The four steps below use Windows as the example; a machine that already has Python / Node.js / Git / DSH can jump to the matching step.

**Step 0 · Confirm Python**: run `python` in a terminal and confirm that `python` on PATH points at a usable Python 3 interpreter.

**Step 1 · Install Node.js and Git**: download from the official sites, or use an administrator terminal:

```powershell
winget install --id OpenJS.NodeJS.24 -e --accept-source-agreements --accept-package-agreements
winget install --id Git.Git -e -s winget --accept-package-agreements --accept-source-agreements
```

**Step 2 · Install pnpm and DSH**: open another administrator terminal:

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned   # only needed when script execution is blocked by policy
npm i -g pnpm
npm i -g @deepseek-ai/dsh@0.3.0-rc.4
```

**Step 3 · Start DSH and add the plugins on the plugins page**: open one more terminal:

```powershell
dsh --profile web
```

Once DSH is up (skip the login), click "Add plugin" in the top-right corner of the plugins page and enter these three, one after another:

```
@linxin666/dsh-ssh@0.4.29
https://github.com/THUjry/dsh-harnessams-SmartAnaSim
https://github.com/THUjry/HarnessAMS#path:src
```

Installing dsh-ssh raises a script-execution warning; choose "Allow these scripts and retry". With all three in, confirm that the three plugins below are enabled.

**While it runs**:

- DSH takes about 10 seconds to start; the browser not responding during that time is normal.
- The browser page is only a shell: as long as the DSH process is alive, closing the page does not abort a running flow — reopen it and carry on.
- Never close the PowerShell window that started DSH — closing it means DSH exits, and running tasks and background jobs are interrupted with it.

## 3. How the plugins divide the work

### 3.1 HarnessAMS: UI and workflow

| Area | What it does | Tools / skills |
|---|---|---|
| Sweep channel | Quick launch and monitoring of a run directory: `local` / `ssh` / `lsf` as three schedulers, with the netlist pre-check run automatically before submission; a model-initiated remote submission is a background job that starts a background watcher reporting the batch verdict, the worker scripts tree uploads once per remote scripts root, and the foreground returns a typed handle immediately; `batch_poll` is the budgeted foreground wait (a first failed point gets its own notice, the final verdict follows) | `batch_submit`, `batch_poll` |
| Reports | Takes a model-written spec JSON and produces an HTML report (curve charts, Smith charts, a data table, auxiliary charts, Ctrl multi-select, optional PNG) registered in the session dashboard; any existing local HTML can be attached too | `gen_sweep_report`, `register_report` |
| Project self-check | Six segments — machine, connection, environment, permissions, tools, compute — walking the whole pipeline on an ideal RC testbench (a 3×3 grid, no PDK) with no LLM in the loop; with no simulator it replays a bundled golden dataset. It is also the only write face for project settings | `harnessams_selfcheck` |
| Workflow automation | Task records live in `.harnessams/automation.json` and the command library is `automation/*.txt` beside it; `remote` runs shell on the named machine, `local` makes one tool call per line with host commands going through `local_exec` | `config_automation`, `run_automation`, `local_exec` |
| Recycle bin | Move in, list, restore, purge and empty; nothing is destroyed by default | `safe_trash` |
| UI | The console page (working-environment switch, display settings), the project overview (settings and self-check), the session dashboard (report panel, per-session check parameters) and the live progress card for `batch_poll` | carried by the tools above; no dedicated tool |
| Method | The generic sweep method, onboarding, unit-cell design, cascade analysis, task-list usage and Smith series computation | skills `batch-sweep`, `harnessams-setup`, `dca-cell-design`, `dca-cascade-analysis`, `automation`, `smith-chart` |

The mechanics of a sweep (schedulers and working environment, terminal verdicts, machine and toolchain resolution) are in [`docs/dependenciesIntro.md`](docs/dependenciesIntro.md) and this repo's skill pages; so is the fix for `windows-acl workspace grant failed (Win32 5)` when creating a workspace on Windows.

### 3.2 SmartAnaSim: the simulation tool set

| Area | What it does | Tools / skills |
|---|---|---|
| Netlist pre-check | Pure JS checking, nothing executed and nothing written: format, sweep parameters, ideal R/C/L value ranges, multiplier gates, reserved words and identifiers, the template size gate | `spectre_pre_check` |
| S-parameters | Convert first, then extract: Touchstone / psfascii / params CSV → a per-frequency S/Z/Y curve CSV plus a summary; from that CSV, extract transformer, inductor, transmission-line and coupled-line parameters | `snp_read`, `snp_extract` |
| Virtuoso round trip | Only assembles runnable command / SKILL text, never executes and never writes files; on failure, paste the text into an already-open CIW as the fallback | `gen_vsch_import`, `gen_vsch_export` |
| Post-run diagnostics | Collect-style data-integrity scan, classified into a report; it never repairs data | `post_check` |
| Script face | The sweep worker and the psfascii parser run as plain Python; the data is never moved into the context | `scripts/spectre/*.py` |
| Configuration skill | A root page plus six companion pages: CLI usage, syntax and reserved words, import/export recipes, PCell CDF invocation, reading an ADE setup | skill `smart-spectre` |

It does not depend on this repo and its tools are usable on their own; this repo only consumes the worker scripts it ships when submitting a sweep. Tool rules, script interfaces and skill pages are in [that repo's README](https://github.com/THUjry/dsh-harnessams-SmartAnaSim/blob/main/README.md).

### 3.3 Dependencies

DSH is the host; dsh-ssh provides remote connectivity and is consumed through the tool shell at runtime (not as a package dependency); the aggregate package `dsh-harnessams-suite` installs both first-party plugins in one command (a pure patch package; dsh-ssh is deliberately not part of it). The relationship and the configuration surfaces are in [`docs/dependenciesIntro.md`](docs/dependenciesIntro.md).

## 4. Security boundaries

For the two security surfaces — permissions (SSH) and data (PDK) — the project builds three fences:

| Fence | SSH permission limit | PDK confidentiality |
|---|---|---|
| System prompt | Identity and hosts stay inside dsh-ssh; no bare connections | Only the model sections the user supplied are included; PDK directories are never read |
| Tool guidance | Remote execution goes through dsh-ssh; the model sees only aliases, never the real configuration | The model only touches simulation results; the assembly layer is the only PDK path |
| Safety rules | A bare ssh token in `bash` / `pwsh` / `local_exec` is denied; any command or path containing the string `dsh-ssh.json` is denied | A PDK string in `read` / `ssh_download` / `local_exec` is denied |

DSH's equal-footing design lets HA, a third-party plugin, rewrite the system prompt too: before the agent sees any user message, it sees the plugin's safety requirements. The safety rules themselves are hard-coded in `src/core/safetyrules.js` and hooked at the pre-execute interception layer, independent of any configuration tier — even if the packaged source is tampered with by the agent, the current session cannot get around them; that would take a DSH restart to become a hole.

The full always-on red-line table (no tiers, no escape hatch; the denial reason is a model-visible tool result):

| Case | Verdict |
|---|---|
| A standalone `ssh` token in a `bash` / `pwsh` / `local_exec` command (case-insensitive, including `ssh.exe` and full-path forms; `dsh-ssh`, `ssh-keygen`, `sshpass`, `ssh_exec` never trip it) | denied |
| A PDK string in a `read` path, an `ssh_download` path or a `local_exec` command | denied |
| The string `dsh-ssh.json` in any command (`bash` / `pwsh` / `local_exec` / `ssh_exec`) or any path (`read` / `ssh_upload` / `ssh_download`) | denied |
| A PDK string in a `bash` / `pwsh` / `ssh_exec` command | one-shot approval through `ctx.approval`; with no approval responder (server-side plugin calls) or an approval policy of `never`, a deterministic rejection carrying the reason |

The remaining boundaries:

- **Remote connectivity is delegated entirely to @linxin666/dsh-ssh.** Credentials, authentication and connection handling stay inside dsh-ssh (`~/.dsh/dsh-ssh.json`, plaintext 0600; no host-key verification — prefer keys, a restricted account and network-level access control); this plugin never reads, stores or transmits credentials. Hosts, jump hosts and connection-pool semantics are in [the dependency introduction](docs/dependenciesIntro.md).
- **Deletion does not destroy by default.** Destructive operations move the path into the project recycle bin (`safe_trash`); a failed metadata write rolls back, and only empty directories are removed.
- **Report viewing runs on the plugin's own listener**, not inside the DSH web server: a per-process random token leads every report URL, the report document carries `Content-Security-Policy: sandbox allow-scripts` (an opaque origin, so its scripts reach no cookie and no route), and the listener answers GET/HEAD only.
- **No promise of absolute security.** In an open-source project the model can see all the source, so absolute security is out of reach. Circuit knowledge is not a confidentiality promise either: the context necessarily contains the whole process and the design results, and the risk depends on usage — only data whose operating logic is written down (netlists, scripts, reports, failure analyses) can be learned by the model. The hard boundary on the OpenSSH side is not this project's to give either: same uid means same identity, and the real boundary is decoupling credentials from network addresses (a dedicated account plus keys plus VPN / bastion). Users still need tighter limits in their own environment.

### Supported versions

| Version | Supported |
|---|---|
| 0.1.x (preview) | yes |

Please report vulnerabilities through this repo's GitHub private reporting (Security ▸ Report a vulnerability).

## 5. Citation

If you use HarnessAMS in academic work, please cite:

```bibtex
@software{jiang2026harnessams,
  title   = {HarnessAMS: A Native Agentic AMS Design Workflow},
  author  = {Jiang, Ruiyang and Jia, Haikun},
  year    = {2026},
  url     = {https://github.com/THUjry/HarnessAMS},
  note    = {School of Electrical and Information Engineering, Tsinghua University; MIT License}
}
```

**Author affiliation:** School of Electrical and Information Engineering, Tsinghua University.

**Contact:** [jiangruiyang@bupt.cn](mailto:jiangruiyang@bupt.cn)

License: [MIT](LICENSE)
