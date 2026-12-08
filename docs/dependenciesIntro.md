# Dependency components

HarnessAMS is not a self-contained program: it is a set of plugins that run inside the DSH host, its remote capability comes from dsh-ssh, and the simulation scripts ship with SmartAnaSim. This document explains what each of these three dependencies does, how HarnessAMS consumes it, the surfaces to pair up at deployment (hosts and jump hosts, connection-pool semantics), and the most typical Windows workspace-permission failure at host enablement, together with the version pins and upgrade rules.

Install steps are not here; see the [README's Install section](../README.md#install). This repo's own tool surface, sweep channel, self-check and reports are in the matching README chapters.

## 1. Dependencies at a glance

| Component | Role | How it is brought in | How HarnessAMS consumes it |
|---|---|---|---|
| DSH (`@deepseek-ai/dsh`) | Host: agent runtime, model adaptation, tool and skill registration, Web UI, sessions, approval and sandbox | Global install (README Step 2), version `0.2.3-alpha.3` | The registration seams `ctx.tools` / `ctx.skills` / `ctx.webServer` / `ctx.approval` / `ctx.shell`; `engines.dsh` exact-pins the same version |
| `@linxin666/dsh-ssh` | Remote channel: host registry, credentials, connection pool (jump chains included), the four ssh tools | Installed into the same profile (README Step 3), version `0.4.22` | Consumed only through the DSH tool shell — `ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download`; **not a package dependency**, and if it is not installed at runtime there simply is no remote capability |
| HarnessAMS-SmartAnaSim | The simulation tool set: netlist pre-check, S-parameters, the Virtuoso round trip, post-run diagnostics, plus the sweep worker and the parsing scripts | Same profile (Step 3) or on its own | The tools register themselves (this repo does not proxy them); the sweep worker is distributed from its package directory; see [that repo's README](https://github.com/THUjry/dsh-harnessams-SmartAnaSim) |

The three are separable: SmartAnaSim alone gives you the pure tool set; without dsh-ssh, local sweeps and reports still work and only the remote-scheduler tool surface is lost.

## 2. DSH: the host

### 2.1 Everything is a plugin

DSH is DeepSeek AI's open-source general agent runtime (repo `deepseek-ai/deepseek-harness`, MIT), built on the Cordis framework as a TypeScript monorepo. Its shape is not "an AI assistant" but "an assemblable runtime": **the model adapter, the tool registry, the session log and even the agent main loop are all plugins**, each replaceable at the configuration layer. One core invariant runs through everything — **model-visible means logged** — so anything that enters a model request can be rebuilt from the session log, which makes the system replayable and auditable.

HarnessAMS decides its delivery shape by that invariant: never modify the host source, only register plugins. Swapping the model adapter is a configuration line in the host; not one line of HarnessAMS changes.

### 2.2 Profile / Bundle / Patch: why a restart is needed after install

A running `dsh` is a plugin tree layered up at startup:

- **Profile**: a named composition under the harness home, listing the bundles it stacks, the out-of-tree plugins and the user's own patches. The official templates are `web`, `headless` and `sdk`.
- **Bundle**: the distribution format (an npm package) carrying Cordis configuration rows and code; `dsh plugin add` installs it into a profile.
- **Patch**: whole-row replacement or insertion of configuration rows by row id.

Layer order: the bundles a profile lists → the profile's `cordis.patch.yml` → the home-level patch → the command-line `--patch` overlay; a later layer overrides an earlier one by entry `id`, and **an override replaces the whole `config`, it is not a deep merge**.

Two immediate consequences, and the two easiest things to trip over at deployment:

1. **Bundle membership is a startup boundary** — after installing a plugin you must restart that profile; hot reload covers only the patch layer and does not re-resolve the membership list.
2. **A mismatched `engines.dsh` shows up as "plugin row DISABLED"**, not as an install error. If `engines.dsh` is not re-pinned after a host upgrade, the symptom is a plugin that is "installed but not in effect".

To inspect the composed result, `dsh --profile web --dump-config` prints the plugin tree actually mounted this time; the `web` profile supports configuration hot reload, while `headless` / `sdk` are one-shot lifecycles.

### 2.3 This repo's interface to the host

| Surface | Host seam | How this repo uses it |
|---|---|---|
| Model tools | `ctx.tools.register` | 9 tools returning typed results; the tool descriptions and parameter schemas are pinned by a token-budget test |
| Skills | `ctx.skills` | Registers "name + description"; the body is loaded on demand through the host's `skill` tool |
| Browser half | `ctx.webServer.register` | `/api/...` routes; the injected UI panel calls them with `fetch`; the model face and the browser face converge on the same logic |
| Approval | `ctx.approval` | One PDK-related ask-tier rule goes to the host for one-shot approval |
| Long jobs | `ctx.jobs` | A model-initiated remote submission runs as an official background job; the foreground returns a handle in milliseconds |
| Child processes | `ctx.shell` | The in-cluster local scheduler starts the worker through the official shell seam |

The browser and the host process are isolated from each other — a panel cannot reach host functions, and HTTP is the only channel. That is why this repo implements the "UI button" and the "model tool" as the same `POST /api/tool`.

### 2.4 The security model: approval and sandbox

**Approval** is a one-shot inquiry for each sensitive action. The only policies are `ask` (the default, delegated to the responder chain) and `never` (unattended, deterministic rejection); **there is no `auto`**, and with no responder it falls to a fail-closed rejection. A plugin can register a responder on the `approval/request` waterfall to implement a whitelist auto-allow; `allowed-once` applies to that one call only. `never` is enforced before the waterfall dispatches, so no responder can get around it. Every inquiry produces a pair of log-only audit events that never enter the model context.

**Sandbox** constrains the commands and file access an agent initiates: `ctx.sandboxPolicy` holds the deployment default mode (`read-only` by default) and the workspace root, and `ctx.sandbox` wraps argv with the per-call policy before spawn — `bash`, `pwsh`, file writes and persistent PTYs are all constrained, and a rejection comes with fixed wording and **should not be retried in a different form**. Sandbox and approval are bundled into user-visible presets: `workspace-write` (writable workspace plus ask) and `danger-full-access` (everything open plus never, appropriate only for disposable environments).

This repo's always-on red lines take effect before that layer (pre-execute rules), and they are a third independent mechanism acting alongside the sandbox and the responder whitelist; the red-line details are in the README's Security chapter.

### 2.5 Three trust boundaries

Three things easily misjudged at deployment:

1. **Loaded host plugins are not inside the sandbox** — they run in the DSH process. A session running `workspace-write` does not mean a plugin the agent writes and loads on the fly is constrained too.
2. **The web sidebar's user terminal runs with system-user privileges**, unrestricted by the agent sandbox mode.
3. **git goes through the system PATH and follows the execution world** — DSH does not ship git, and every git call is an ordinary command inside `bash` / `pwsh`; a local session uses the local git, a remote workspace uses the remote git. The exception is plugin installation: `dsh plugin add` executes `prepare` outside the sandbox with the host user's privileges, so installing a third-party plugin amounts to running its build scripts as yourself.

### 2.6 Version pins and upgrades

- The host version is pinned exactly at `0.2.3-alpha.3`, and both first-party plugins pin the same version in `engines.dsh`; `@linxin666/dsh-ssh` is pinned at `0.4.22` (the first release of the 0.2.3 line; 0.4.21 is the last of the rc line — **a peer mismatch makes it unloadable**).
- Before upgrading, read the upstream release notes and then run the minimal regression: dev-mount plus UI injection, the sandbox, the write → pre-check → simulate → collect chain, and report generation.
- Plugin update hints exist only on the web sidebar's **Plugins** page (one check on open, a batch check on manual refresh); there is no startup check or notification. A Git source (branch/tag) counts as non-updatable — switch the commit instead. The command `dsh plugin --profile web update <package>` forwards to pnpm verbatim.

### 2.7 The typical failure at enablement: Windows workspace permissions

With both the host and the plugins installed, the easiest failure to misread as a plugin bug — "installed, but nothing runs" — lives at this layer: the tool surface is completely normal and only the constrained shell calls all fail. This section applies to Windows only.

#### 2.7.1 Symptom

When opening a workspace, DSH writes "owner plus DACL" in **one** `SetNamedSecurityInfoW` call. The target directory must allow both changing permissions (`WRITE_DAC`) and changing the owner (`WRITE_OWNER`); if either is missing the whole call is refused:

```
sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(<workspace root>)
```

The trigger is in sandbox initialisation, before any command runs. The symptom is that **every** constrained shell call in that workspace (pwsh, batch files, scripts) fails; the plugin and tool layers are unaffected (file reads and writes, the self-check and configuration writes go through the service process and never touch this sandbox grant). It reproduces for every **new** workspace directory, and fixing one fixes only that one.

#### 2.7.2 The mechanism: three Windows permission facts

| Fact | Meaning | Consequence |
|---|---|---|
| The owner implicitly holds `READ_CONTROL` + `WRITE_DAC` | You can change the permissions of a directory you own | `writeDac` is often true, which makes "permissions are fine" an easy misjudgement |
| The owner does **not** implicitly hold `WRITE_OWNER` | Changing the owner needs an explicit grant or the backup/take-ownership privilege | Under a default ACL `writeOwner` is always false |
| The default group right "Modify (M)" does not include `WRITE_OWNER` | Group rights cannot fill the gap either | Every subdirectory necessarily lacks this right |

Hence "new folders are always broken": the full-control entry that belongs to you on the parent directory is often **this folder only** (no `(OI)(CI)`), so it does not propagate; a subdirectory only inherits group rights such as `Authenticated Users:(M)` from the default ACL above — enough to change permissions, not enough to change the owner.

#### 2.7.3 The correct configuration: an inheritable full control on the parent directory

Do not repair each workspace directory one by one; add one inheritable full-control entry on "the parent directory new workspaces are created in" (the directory is yours, so no administrator is needed):

```powershell
$t   = 'D:\proj\ManualRun'      # every new workspace goes under this parent
$bak = 'D:\proj\acl-before.txt'

icacls $t /save $bak                                        # 1) back up the current state
icacls $t /grant "$env:COMPUTERNAME\$env:USERNAME:(OI)(CI)F" # 2) add inheritable full control (propagates to existing subdirectories)

$p = Join-Path $t '_aclprobe'                               # 3) verify: a fresh temporary directory shows the inherited entry
md $p; icacls $p; rd $p
```

Only when all three checks pass is it in effect: `icacls <new dir>` shows `<user>:(I)(OI)(CI)(F)`; the `Get-Acl` entry has `IsInherited=True` and `FileSystemRights=FullControl`; and a temporary file can be written inside it.

Two ways to roll back: `icacls <dir> /remove:g "<user>"` (drop just that entry) or `icacls <parent> /restore <backup>` (restore everything; DSH session entries return to the backup moment and are re-added automatically the next time a workspace opens).

#### 2.7.4 The second trap: the session SID entry

Besides the ordinary rights, the sandbox write grant also depends on a **session-level SID** entry in the ACL (of the form `S-1-4-...`, a different value per session/workspace). DSH adds it to the **workspace root** when it opens the workspace; if a subdirectory already exists before the grant (typically `.harnessams/`), Windows does not grant it retroactively → the constrained shell cannot write that subdirectory, while the workspace root and newly created subdirectories stay writable.

Rule of handling: **do not pin that SID into the ACL** (it changes); just let the parent ACL propagate once more (the `icacls /grant` in 2.7.3 re-issues the inheritable entries along with it).

A normal newly created subdirectory looks like this, for comparison:

```
Everyone:(CI)(DENY)(DC)                                  # expected by DSH, do not delete
S-1-4-<session SID>:(OI)(CI)(W,D,DC)                     # DSH sandbox write grant, changes per session
BUILTIN\Administrators:(F) / NT AUTHORITY\SYSTEM:(F)
NT AUTHORITY\Authenticated Users:(M)                     # default group rights
BUILTIN\Users:(RX)
Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)          # low integrity label
```

#### 2.7.5 Handling a failure

For a single broken directory, the `diagnose-windows-sandbox-acl` skill script shipped with the session does diagnosis, backup, repair and re-verification in one run:

```powershell
& '<skill dir>\scripts\diagnose-windows-sandbox-acl.ps1' -Path '<failed workspace root>' -AllowRoot '<same directory>' -Out '<forensics dir>'
```

Key points: it must run **unconstrained** and ask for one approval (a restricted token cannot write permissions, so running it inside the sandbox only misreads the sandbox restriction as missing permissions); it never changes file contents or the owner, backs up before each change and re-verifies after it, and prints a rollback command per change; after a failure on the same object do not run it again (the script has already rolled back — stop and hand over to a human).

Read the result from the `RECAP` field `verifications`, not from the "done" actions: `verified` → go back to the restricted state and rerun the original operation; `nextAction=stop` → report and stop; `nextAction=restore_pending_then_stop` → roll back in the order of the printed commands.

Forbidden actions: manually deleting `Everyone:(CI)(DENY)(DC)` (an entry DSH expects), pinning the session SID into the ACL, `icacls /reset /T` or a recursive reset (it wipes DSH's grant entries and the low-integrity label), changing the permissions of the `D:\` root, and rerunning a failed repair.

#### 2.7.6 Related: sandbox × junction, still to be measured

How `workspace-write` sandboxed reads and writes through an NTFS junction (`mklink /J`) to paths outside the workspace behave is **undocumented upstream** and untested in this project. Before a change such as "the agent reads PDK directly inside the sandbox", measure first: (1) with a junction pointing outside the workspace, are sandboxed reads allowed; (2) are writes back blocked (expected to be); (3) the resolution order for paths containing `..` and for symlinks; (4) the fallback plan (a sandbox-policy whitelist, or an in-process read in the assembly layer, following the precedent of the py/batch family).

The current rule stands unchanged: sky130 is hard-isolated, and the assembly layer is the only path that touches PDK.

## 3. dsh-ssh: the remote channel

### 3.1 Division of labour: this repo holds no credentials

Every remote check and batch goes through the DSH tool shell to dsh-ssh's four tools, addressed by **host alias** — the alias is the identity (`id === name === alias`), and `ssh_list` validates that the alias exists in the registry.

Credentials, authentication and connection handling all stay inside dsh-ssh (`~/.dsh/dsh-ssh.json`, plaintext, permissions 0600; prefer passphrase-free keys plus a restricted account plus network-level access control; dsh-ssh performs no host-key verification). This repo never reads, stores or transmits credentials, and caches no connection state.

Two hard rules follow (the README's Security chapter carries the complete table):

- Any command or path containing the string `dsh-ssh.json` is rejected — the plaintext credential file must not enter the model face, and outgoing `ssh_upload` is blocked too (moving the credential file is a leak).
- `bash` / `pwsh` / `local_exec` may not initiate ssh directly: remote execution goes only through tools such as `ssh_exec` and `batch_submit`, which have explicit identity, host, timeout and output boundaries.

The exec funnel additionally wraps every command in a remote `timeout -s KILL`, and annotates channel-open failures with a suspected-MaxSessions hint.

### 3.2 Hosts and project configuration

- **Hosts**: create an entry in the dsh-ssh panel (or in `~/.dsh/dsh-ssh.json`) with address, port, account and credentials. The alias is the only handle.
- **Project side**: `machine_id` (= the dsh-ssh alias) and the remote root `remote_root` live in the project settings and resolve from them by default — that is the normal usage. A per-call `machine_id` (or `lsf_node` → `bsub -m`) is only for spreading one sweep across several nodes.
- **Toolchain pins**: the cluster toolchain is pinned by absolute path (`remote_python`, `remote_spectre_cmd`); omit them and the project pins apply. A green self-check fills the paths its jobs measured into the empty slots and remembers them per node; an explicitly configured pin always wins. A bare command name is refused — it would resolve through the PATH left by the login startup chain, which is not reproducible.
- **Telemetry**: dsh-ssh is ON by default (a daily anonymous POST). Deployment opt-out: localStorage `dsh-web-ui-telemetry-opt-out=1` or DNT.

### 3.3 The second hop and jump hosts (ProxyJump)

An out-of-cluster deployment typically looks like "local machine → login node → compute node". That hop is **delegated entirely to dsh-ssh's proxy configuration; there is zero second-hop logic on the HarnessAMS side** (it never builds a nested `ssh <node>`):

- Give the target-machine entry a jump host, e.g. the alias `node1` with `proxyJump: ["login5"]`: the chain is local machine → login5 (hop) → `forwardOut` → node1 (target), and the worker really runs on node1.
- The project-side `machine_id` names the **target machine's alias** (`node1`), and `remote_root` points at the shared cluster root as usual.
- Two ways to write the jump host: an alias (reusing that alias's own entry and credentials — recommended) or the address form `[user@]host[:port]` (credentials borrowed from the target entry). `proxyJump` and `proxyCommand` are mutually exclusive; use one per entry.
- **Without `proxyJump` configured on the alias there is no implicit second hop**: the worker runs on the connecting host itself (point it at login5 and it runs on login5).

### 3.4 Connection pool and persistence semantics

The pool records a **whole chain per target alias**; the jump host and the target live and die together. The defaults below come from the 0.4.x pool implementation (source-read); re-check against the packaged source after a version change:

| Parameter | Default | Meaning |
|---|---|---|
| Idle timeout | 30 minutes | The whole chain is destroyed when exceeded (client and hops all dropped); the next call re-authenticates both hops |
| keepalive | 15 s × 3 | A broken link is detected in about 45 s, marked broken, and rebuilt on the next call; an in-flight break reconnects and retries automatically (up to 3 times) |
| Pool key | Target alias | The same alias reuses the same chain; **jump hosts are not shared** — using the `login5` alias directly while also jumping to `node1` through login5 occupies two independent login5 sessions |

The whole chain is rebuilt in only three cases: 30 minutes idle, a broken link, an explicit dispose. Two boundaries: the web terminal (PTY) builds a chain per session, never enters the pool and tears down on close; `ssh_tunnel` pins the entry to keep it from being reclaimed as idle.

### 3.5 What it means for the batch lifecycle

One batch's **named probe → script upload → worker execution**, plus every later `batch_poll`, all hit the same persistent chain — within 30 idle minutes the jump host and the target each log in once. After a gap beyond 30 minutes the next poll re-pays the two-hop authentication, which only makes the first beat slower and does not affect correctness.

Replay on a broken link is covered by idempotency markers: the worker command carries `.hams_ssh_done` (a finished batch short-circuits instead of rerunning), and the LSF family uses `.hams_submitted` (marker plus flock). These markers are the companion of dsh-ssh's "a broken connection replays up to 3 times" semantics — not optional.

The out-of-cluster `lsf` scheduler benefits the same way: `bsub` is submitted through the same alias's `ssh_exec` and shares the same pooled chain with `ssh` mode.

How to observe: configure `proxyJump` on the target and fire two `ssh_exec` calls in a row — the second should be clearly faster than the first; or look at `who` on the remote side and see each session count grow by exactly one.

## 4. HarnessAMS-SmartAnaSim

SmartAnaSim is the second first-party plugin in the chain, but it has **no reverse dependency** on HarnessAMS: its 6 tools register themselves, and the worker plus the parsing/diagnostic scripts run with plain Python and reference no tool of the top-level plugin.

There is exactly one dependency on the HarnessAMS side — **the sweep worker scripts are distributed from its package directory** (the workspace's `sim_scripts_dir` points there, or the self-check lazily repairs the script root), and `batch_submit` uploads or copies the scripts to the run host at submission time.

The tool surface, the five pre-check families, the S-parameter chain, the Virtuoso round-trip recipes and the script interfaces are in [that repo's README](https://github.com/THUjry/dsh-harnessams-SmartAnaSim).

## 5. Versions and compatibility

| Component | Pinned version | Symptom on mismatch |
|---|---|---|
| DSH host | `0.2.3-alpha.3` | plugin row DISABLED (decided at startup, not an install error) |
| dsh-ssh | `0.4.22` | peer mismatch → unloadable; the remote tool surface is absent |
| Node.js | >= 24.22.3 or >= 26.13.1 | the 0.2.3 host floor |
| Python | 3.x (bring your own) | the sweep worker, the parsers and the self-check scripts cannot run |

The compatibility matrix and verified combinations are in `docs/compatibility.md`; the upgrade procedure is in the root project's dependency and upgrade checklist.

## 6. References

- DSH upstream: repo `deepseek-ai/deepseek-harness`, docs site <https://deepseek-harness.github.io/deepseek-harness/>; architecture, Cordis, approval and sandbox are in `docs/architecture.md`, `docs/cordis-primer.md`, `docs/subsystems/approval.md` and `docs/subsystems/sandbox.md` respectively.
- dsh-ssh: the packaged README of `@linxin666/dsh-ssh` 0.4.22 and its `lib/index.js` (the implementation basis for the connection chain, the pool and the defaults).
- This repo: the README (install, tool surface, security), `docs/compatibility.md` (version matrix), `docs/decisions.md` (decisions and trade-offs) and `PUBLISH.md` (release runbook).
