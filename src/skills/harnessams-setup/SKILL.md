---
name: harnessams-setup
description: >
  Onboarding: bring a project to a green self-check. Inventory the env and
  hosts, write the project settings, run harnessams_selfcheck and read its
  result; step in only when auto-pinning cannot decide - a user-supplied log
  such as spectre.out wins (use the absolute paths it prints), else harvest
  the login startup files, verify candidates with ssh_exec, then pin
  remote_python / remote_spectre_cmd. For first-time setup, a failed
  self-check, or a remote command missing spectre, python3 or module.
---

# harnessams-setup - onboarding: bring the project to a green self-check

"Enabled" has one criterion: this project's `harnessams_selfcheck` is all green. It runs the whole pipeline for real under the current settings (generate -> submit -> poll -> parse -> point-by-point verify), with no LLM in the flow; all green means machine, connection, environment, permissions, tools and compute are all through, and the two toolchain pins (`remote_python`, `remote_spectre_cmd`) are written automatically and remembered per node, so the next project on the same machine starts pinned. This skill walks you to that criterion and takes over when the automation cannot decide: a first-time setup on a new project or a new cluster, a self-check that is not green, a remote command that cannot find `spectre` / `python3` / `module`, or a user who wants another interpreter. The submission flow itself is the `batch-sweep` skill; the netlist rules are the `smart-spectre` skill of SmartAnaSim.

**Never guess a path, never choose an interpreter by taste.** A path enters the settings only after it was measured (the self-check's own jobs, or Stage 1 and 2 below); when candidates disagree the user decides.

**Remote operations go through dsh-ssh's `ssh_*` tools only** (`ssh_list`, `ssh_exec`, `ssh_upload`, `ssh_download`), never raw shell ssh: the host's pre-execute gate denies any command carrying a bare ssh.

**Clocks are not comparable across machines.** The local host and the cluster nodes are not synchronized: never order events or measure elapsed time across hosts by timestamps; measure on one side.

**Startup files are the user's.** Read only, never edit; when one of them is the reason a command is missing, report the exact line and let the user decide.

## Three things you cannot see (ask, never guess)

- **The host table**: managed in dsh-ssh's own panel; the model can neither read nor write it (commands and paths carrying the name of its credential file are denied outright). An empty `ssh_list` means no host is configured: ask the user to add one in the dsh-ssh panel, then stop and wait.
- **The remote root**: the user's own directory. If the user wrote one, use it; if not, `ssh_exec` a listing of the candidates under the parent directory the user pointed at (or `$HOME`) and ask the user to choose. Never invent one.
- **The project settings table**: that is the sidebar UI. The model's read face is the config block of the project `AGENTS.md`; the write face is the `settings` argument of `harnessams_selfcheck`; `.harnessams/` is plugin storage - do not read it.

## Step 0 - inventory (read-only)

Three in parallel:

1. The `## Project Config (HarnessAMS)` block of the project `AGENTS.md`: the yaml gives the current `cluster_env` / `scheduler` / `simulator` / `machine_id` / `remote_root`, the two pins, and the last self-check verdict (`last_selfcheck_*`).
2. `harnessams_selfcheck { action: "env" }`: the local facts - Node and Python versions and absolute paths, the workspace disk capacity and writability.
3. `ssh_list`: the configured hosts; the project's `machine_id` must be one of them.

Sum up as one table for the user: `item / current state / gap` (host, remote root, scheduler, the two pins, last self-check verdict). Gaps are filled in Step 1; a gap that cannot be filled from here (no host, no remote root) means stop and ask the user.

## Step 1 - write the project settings

    harnessams_selfcheck { action: "save_agentsmd", settings: { machine_id: "<alias>", remote_root: "<the absolute remote path the user chose>", scheduler: "ssh" } }

`settings` is a partial merge: only the keys named change, the rest stay put. The write re-renders the `AGENTS.md` config block at the same time - the sidebar settings table, the config file and `AGENTS.md` are always the same one set of facts.

Values: `machine_id` comes from `ssh_list`; `remote_root` is an absolute remote path; `scheduler` is one of `lsf` / `ssh` / `local` (default `ssh`); `simulator` is one of `spectre` / `none` (`none` = the self-check runs on the bundled golden data with no simulation: it proves the chain, not the simulator).

The working form follows from `cluster_env` x `scheduler`; there is no other switch:

| cluster_env | scheduler | where the job runs | required |
|---|---|---|---|
| out-of-cluster (the current default) | `ssh` (default) | detached on another node, through dsh-ssh's second hop | `machine_id` + `remote_root` |
| out-of-cluster | `local` | directly on the login node (a remote single machine, no queue) | `machine_id` + `remote_root` |
| out-of-cluster | `lsf` | through dsh-ssh to the cluster, then bsub | `machine_id` + `remote_root` |
| in-cluster (deferred) | `local` | background on this host | neither |
| in-cluster (deferred) | `ssh` | another node | `machine_id` + `remote_root` |
| in-cluster (deferred) | `lsf` | bsub directly on this host | `remote_root` |

The `ssh` form expects the dsh-ssh host entry to carry a second hop: without one the job runs directly on the `machine_id` host, with a reminder attached - for a single directly-reached machine choose `local`, and do not leave `ssh`.

In-cluster work is deferred: the working-environment switch on the console page is locked, and a fresh project is always out-of-cluster; do not change `cluster_env` on your own.

## Step 2 - one-click self-check, read the result

    harnessams_selfcheck { action: "run" }
    harnessams_selfcheck { action: "status", run_id: "<the id returned by run>" }

`run` returns a `run_id` at once; `status` takes one snapshot - each step's `item` / `ok` / `detail` and the overall verdict. Never blind-sleep: take `status` at the polling interval, or wait for the result in the UI.

**All green = enabled.** The self-check records what its jobs really ran under (interpreter, the spectre it resolved, the host name) into the progress file, fills only the two pins that are still null, and remembers them per node; the `AGENTS.md` config block syncs to the same values.

**Not green**: read the failing step's `detail`, fix accordingly, rerun. Connection class: back to Step 0 to check the host and the alias. Command not found, or candidates disagree: on to the "toolchain pin" section below (with a log in the user's hands, read the log first). Permission class: check that `remote_root` is writable. Compute class: look at licenses and resources. `{ action: "stop", run_id }` cancels a running self-check.

Where the diagnosis prompt goes after a failed self-check is decided by `selfcheck_end_action`: `inject` injects it into the session that started the self-check; `session` (default) starts a new session for the analysis.

## Background: why a bare name is not enough

- **Interactive login shell** (what a human gets typing `ssh node`): `/etc/profile` -> `/etc/profile.d/*.sh` -> `~/.bash_profile` -> `~/.bashrc`. RHEL/Rocky-style clusters define the `module` function in `/etc/profile.d/modules.sh` (Environment Modules; Lmod clusters ship their own profile.d entry), and every `module load <mod>` prepends that tool's absolute `bin/` directory to PATH.
- **Non-interactive command** (every exec the plugin issues, every worker): skips `/etc/profile` entirely. Whether `~/.bashrc` runs depends on how the remote shell is invoked (distros built with `SSH_SOURCE_BASHRC` run it for `ssh host cmd`): measure it in Stage 2, never assume it.
- **An alias binds a command for humans only.** `alias python3=/abs/path` never expands in a non-interactive shell. It says where the user's interactive `python3` lives, and that is all it says: a lead to collect, never a path a job can use.
- **`module` is a shell function, not a binary**: it exists in a command only if the chain that command ran defines it. Worker scripts never call `module`; the pinned absolute paths make it unnecessary.
- bsub jobs inherit the environment of the shell that submitted them.

## Toolchain pin: harvest -> verify -> pin (when the automation cannot decide)

The common case needs none of these three stages: a green self-check pins the toolchain it measured. Take over only when the automation cannot decide - nothing was measured (an older worker, `simulator=none`), candidates disagree, a command is missing, or the user wants an interpreter outside PATH.

### Where the leads come from, in order: a log the user supplied > startup files

**When the user supplies a log such as `spectre.out`, read the log first: the absolute directories it prints take precedence over the leads in the startup files.** A `spectre.out`, a spectre `.log`, a job output (`bsub.err`, `ssh_worker.log`) or a terminal error the user pasted is evidence of a real run: the absolute paths printed in it - the command line that invoked spectre, the netlist and model files it read, the files an error names, the directory of that run - are what that job actually got; the startup files are only the configured intent, and when the two disagree the log wins.

So: with a log, take the candidate paths from the log first, and pin them only after checking them as in Stage 2 (exists, executable, `-V`); for a command the log does not cover, or with no log, read the startup files (Stage 1). When the user did not write a remote root and the log shows the run directory, that directory (or its parent) is the first candidate for the remote root - ask the user to confirm, then use it.

Three limits: (1) first confirm the log came from the host this project submits through (match the host name and user name in the log) - a path printed by a run on another machine may not hold on this one; (2) relative paths in the log are relative to that run's directory: take only the absolute directories as printed, never complete them; (3) a log carries host identifiers (user name, host name, license address): read it in the session only, never write it into any repo or document.

### Stage 1 - harvest: read the startup files (read-only)

With a log from the user, the leads were already taken from it in the section above, and this stage only covers the commands the log left out; with no log, start from the startup files. Run on the host the project submits through. That is the remote node of the sidebar settings table, which you cannot see: take the host from what the user wrote, and when they did not name it, ask which configured host (`ssh_list` shows the candidates) before probing anything: a login node and a compute node can resolve the same command differently. Every command goes through dsh-ssh `ssh_exec`, never raw shell ssh; an in-cluster project (deferred) runs them on this host.

    ls -1 /etc/profile /etc/profile.d/ ~/.bash_profile ~/.bashrc 2>/dev/null
    cat /etc/profile ~/.bash_profile ~/.bashrc
    grep -nE 'module (load|purge|switch)|PATH|alias (python3?|spectre|bsub|bjobs)=' /etc/profile /etc/profile.d/*.sh ~/.bash_profile ~/.bashrc

Follow every `source` or `.` line into the file it names. Collect four kinds of leads for each key command (`spectre`, `python3`, `bsub` / `bjobs`):

- `module load <mod>`: the modulefile states the absolute directories. For the modules that can supply a key command (not every module in the file) `bash -lc "module show <mod>"` prints the modulefile's path; `cat` it and read its `prepend-path PATH /abs/tools/bin` line, and note the variables the tool needs beside PATH (`LD_LIBRARY_PATH` and friends).
- `export PATH=...`: the absolute directories prepended, in order.
- `alias <cmd>=/abs/path`: where the user chose to bind that command. Record it as a CANDIDATE, the user's own answer for that command, still to be verified.
- `source` lines: follow them; the chain is as long as it is.

Where a line sits matters as much as what it says: unconditional in `~/.bashrc` reaches non-interactive commands; `~/.bash_profile`, or anything behind an "interactive only" guard, is for humans only.

Startup files are the user's. Read them, never edit them. If one of them is the reason a command is missing, report the exact line and let the user decide.

Result of stage 1, shown to the user: a table `command | where it comes from (file and line: module, export, alias or source - or the log) | candidate absolute path`; the leads taken from the log join the same table, with the log's file and line as the source.

### Stage 2 - verify: measure what a job really gets (ssh_exec)

    command -v spectre; command -v python3                      # what a non-interactive exec resolves: the job's view
    bash -lc "command -v spectre; command -v python3"           # what a login shell's PATH resolves (aliases do not expand here: stage 1 harvested them)
    ls -l <candidate>                                          # exists? a real binary, a symlink or a wrapper script
    <spectre candidate> -V                                     # its version line (prints and exits, on stderr, no license)
    <python candidate> -c "import sys; print(sys.version)"      # the worker needs Python >= 3.7
    <python candidate> -c "import numpy"                       # optional: the snp tools use it, else the bundled numfallback

Reading the results:

- Both `command -v` rows print the same absolute path: that is the command's real path. Pin the path `command -v` printed, as printed; do not "improve" it with `readlink -f` (a wrapper script needs its own location).
- The rows disagree: typical on a cluster that publishes `python3` as an alias while the non-interactive PATH finds a tool-vendored python first. Both are candidates. Report each with its version (and numpy or not) and recommend the cluster's own interpreter over a tool-vendored one (a python vendored inside an EDA install leaves with that tool); the user chooses.
- A candidate that neither row resolves (an alias target, for instance) is checked by the last three probes alone: it is the path the user chose for their interactive shell.
- `spectre` is missing from the non-interactive row: its module loads sit behind an interactive guard. An absolute path only helps if spectre also finds the libraries its module sets up (`LD_LIBRARY_PATH` and friends); the self-check in Step 2 is the test that decides.

Result of stage 2: `command | absolute path | version`, plus every disagreement spelled out.

### Stage 3 - pin: write the absolute paths into the project

After the user confirms the paths:

    harnessams_selfcheck { action: "run", settings: { remote_python: "<abs path>", remote_spectre_cmd: "<abs path>" } }

`settings` is a partial merge: only the keys named change, nothing else in the table moves (the pins have no row in that table: this call is their write face, and the AGENTS.md yaml is where they are kept). The write also updates the plugin-global node memory (the machine's current pin pair), so a fresh project on the same node prefills, and an explicit `null` STAYS null (the memory itself says unpinned; only a later green run re-measures). The self-check then runs the whole pipeline under exactly those two paths (gen -> batch_submit -> batch_poll -> parse -> verify); when it passes, the pin is proven. Its finalize re-syncs AGENTS.md, whose yaml now carries `remote_python` and `remote_spectre_cmd` as the rows every later session reads.

From then on:

- `batch_submit`: omit `remote_python`. The pinned interpreter runs the worker, and for the bundled worker `spectre/spectre_sweep_worker.py` the pinned spectre is passed as `--spectre-cmd` unless `worker_args` names one.
- Remote parsers: `ssh_exec` them with the interpreter named by the `remote_python` row.
- An explicit `remote_python` argument must be an absolute path. Bare names are rejected: they resolve to whatever the startup chain left first on PATH.
- `null` in a row means not yet measured (the temporary state of a machine no green self-check has run under, or an explicit clear): the bare default (`python3`, `spectre` on PATH) applies (the interpreter the self-check verified; never bare `python`). The next green run fills the row with what its jobs measured.

## Shared NFS home

Login and compute nodes normally mount one NFS home, so every node reads the same `~/.bashrc`: one harvest covers the whole cluster and module versions cannot drift between the submit node and the execution nodes. Verify per node only when homes are node-local (rare: ask the admin). Software trees are shared the same way, so one absolute path holds on every node.

## Reference-cluster ~/.bashrc skeleton (sanitized)

    # ~/.bashrc on the reference cluster (sanitized)
    [ -f /etc/bashrc ] && . /etc/bashrc
    # unconditional: a non-interactive command stops here, not at /etc/profile
    export MODULEPATH=/opt/env/module/cadence:/opt/env/module/synopsys:/opt/env/module/GNU
    module purge
    module load calibre_2024.4
    # re-runs /etc/profile.d: makes `module` self-contained for non-interactive shells
    source /etc/profile
    module load IC618            # virtuoso + spectre family
    module load SPECTRE21.1
    alias python3=/opt/GNU/python3.12/bin/python3

What the three stages found on this cluster (measured through the plugin's own exec channel on a compute node):

- `spectre`: Stage 1, `module load SPECTRE21.1`, unconditional in `~/.bashrc`, and its modulefile prepends two absolute `bin/` directories. Stage 2, both `command -v` rows printed the same path in the module's `tools/bin` (a symlink), `-V` answered with a version line; that absolute path is the pin.
- `python3`: Stage 1, no export names it, and the alias line is the user's binding (a 3.12 install). Stage 2, both `command -v` rows resolved `python3` inside the calibre module's install first (a tool-vendored 3.8, which carries numpy), and the alias target carries no numpy. Two candidates, two versions went to the user; the pin is the 3.12, the cluster's own interpreter. Without numpy the worker, the psf parser and the snp tools still run: they are standard-library only, and the snp tools fall back to the bundled numfallback. The self-check passed under that pin.
- Both rows agreeing means the non-interactive exec on this cluster does pick up the `~/.bashrc` module loads. That is a measurement, not a rule: on the next cluster the rows may disagree.
- `module`: a function, available in every command because `~/.bashrc` re-runs `/etc/profile`.

The skeleton is a pointer, not a template: another cluster's files differ, and the stages, not this listing, decide what gets pinned.

## After enabling

- Day-to-day submission, watching, retrieval and reports are the `batch-sweep` skill; the rules for a hand-written netlist are the `smart-spectre` skill.
- Rerun this skill when the cluster or the host changes, a module default or a tool version changes, a green self-check turns red, or a remote command again cannot find `spectre` / `python3` / `module`.
