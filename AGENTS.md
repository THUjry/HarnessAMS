# AGENTS.md - HarnessAMS (top-level repo)

> Rules for AI agents and human maintainers working in this repo. Read this file before changing anything here. This repo is the entry repo of the HarnessAMS multi-plugin system: plugin index, install guide and compatibility matrix, hosting the aggregate bundle `dsh-harnessams-suite` (in `install_suite/`); the top-level console plugin source lives in `src/`. Content is English-only and self-contained; the exceptions are display copy, enforced by the pre-commit content gate: the console UI is bilingual (`src/client/client.js` carries the zh/en dictionaries, `src/locale/*.json` the plugin-manager metadata) and so is the copy server modules hand to the user, kept in `src/client/noUI.js`. Everything model-facing or technical stays English-only.

## What this repo owns

- Package `dsh-harnessams` / row id `harnessams-top`; the aggregate bundle `dsh-harnessams-suite` is a pure patch package whose patch explicitly restates every member row (npm dependencies alone do not apply config layers).
- `engines.dsh` locks the verified DSH version (currently `0.2.3-alpha.3`); an exact pin that does not cover the running host gets the plugin row DISABLED at startup, dev-mount rows included. An upgrade requires re-running the minimal regression before updating `docs/compatibility.md`.
- Suite division (§1): this repo owns the managed scan methodology - the batch channel, the report and ops tools, the project self-check and the automation trio. SmartAnaSim is a pure standalone tool set and references no other plugin's tools anywhere in its surface; each package carries the skill for its own surface. The sweep worker scripts ship with SmartAnaSim: a fresh project's scripts root is the package install location recorded in the workspace config, and a config-explicit project-local root heals lazily at self-check start (§3.6). The self-check assembles its RC testbench in-process, so a project `script/` folder is not a convention.
- What this repo does not do: no mirroring of other plugins' sources, no hosting of other plugins' patches, no overriding other plugins' config defaults in its own patch.

## Where the details live

| Topic | File |
|---|---|
| module map, layering, cross-module contracts (session identity, anchoring, working forms, settings write face, dsh-ssh consumption, submit and verdict contract, report pipeline, self-check runs, automation, safety gate, python, routes) | `src/AGENTS.md` |
| decisions grouped by theme and cited by section number (`§x.y`), current state only | `docs/decisions.md` |
| function-to-test map | the Test map table in `src/AGENTS.md` |
| publish checklist and tarball content rules | `PUBLISH.md` |
| report viewer and route security notes | `SECURITY.md` |
| development history | the root project's stage chronicle (this repo records no per-wave history) |

## Model tools (9)

| Tool | Purpose | Face |
|---|---|---|
| `batch_submit` | stage a run directory and launch the sweep worker on the scheduler the project's working form allows; a model call's remote submit returns a typed handle at once | `src/tools/batch.js` |
| `batch_poll` | one verdict line (all success, or the first non-success point with the errlog path) plus the point counts; per-point detail is read from the run directory's `sweep_progress.json`, which a terminal state auto-fetches together with `errlog.txt` when the run wrote one; optional blocking wait | `src/tools/batch.js` |
| `gen_sweep_report` | render a model-written spec JSON into a self-contained HTML report (curve and smith charts, optional PNG export) and register it into the calling session | `src/tools/gen_report.js` |
| `register_report` | register any existing local `.html` into the calling session's dashboard | `src/tools/gen_report.js` |
| `safe_trash` | move paths into the project trash, fenced restore / purge / empty | `src/tools/trash.js` |
| `harnessams_selfcheck` | actions `run` / `status` / `stop` / `env` / `save_agentsmd`, plus the single settings write face | `src/tools/selfcheck.js` |
| `config_automation` | add / update / delete automation tasks over the shared command library | `src/tools/automation.js` |
| `run_automation` | the agent debug run face: entry key plus the analysis prompt language | `src/tools/automation.js` |
| `local_exec` | one host shell command through the official `ctx.shell` seam; automation-internal, a direct model call is rejected | `src/tools/automation.js` |

Bundled skills (registered into the host `ctx.skills` catalog by `src/skills.js`): `batch-sweep` (the generic scan methodology), `cluster-setup` (once-per-cluster toolchain bootstrap: harvest the login startup chain, verify the candidates as absolute paths, pin them in the project settings), `dca-cell-design`, `dca-cascade-analysis`, `automation` (the automation task list and the execution contract behind the trio), `smith-chart` (the Smith-chart series computation feeding `gen_sweep_report`'s smith kind).

## Product surfaces

- **Three-tier client UI plus JSON APIs**: tier 1 is a global console page in the DSH official settings-page row style (core configuration plus display settings), tier 2 maps project = DSH workspace through `ctx.workspaceRegistry` with each project owning its `.harnessams/` store, tier 3 is the right-sidebar tab whose first-level strip is project overview plus this session. All APIs are served through `ctx.webServer.register` under `/harnessams`. README §3.1 describes the surfaces, `src/AGENTS.md` the modules behind them.
- **Project settings and self-check (§2.1)**: settings live in `<project>/.harnessams/workspace_config.json`, the overview renders a staged table whose edits commit through the confirm button or any action button, so UI, json and the project's `AGENTS.md` block can never diverge. The one-click self-check walks the whole pipeline under the current settings with no LLM in the flow and verifies pointwise against the analytic RC response; failure delivery follows `settings.selfcheck_end_action` (inject into the starting session, or a new diagnosis session).
- **Remote connectivity** is delegated entirely to `@linxin666/dsh-ssh` (exact-pinned): machines are aliases in its host registry, each project's remote root is its own `settings.remote_root`, and the interactive SSH terminal is dsh-ssh's own panel - none of it is duplicated here.
- **Safety and routes**: destructive operations move paths to the trash folder (`safe_trash`, never destroying), and the always-on pre-execute red lines deny raw ssh tokens, PDK reads and the `dsh-ssh.json` credential store while asking once for a PDK string in a command (see `src/AGENTS.md`). Custom routes sit behind the DSH web server's cookie authentication and the write routes add their own same-origin fence - serve only management UI and static reports on them; report documents are served by the plugin's own listener with a per-process token and `Content-Security-Policy: sandbox allow-scripts` (see `SECURITY.md`).
- **System prompt sections**: `harnessams:model-source-discipline` (order 5400: never read files under PDK or model-library directories; model sections and simulator setup come only from the include lines of user-provided simulation logs) and `harnessams:remote-wait-policy` (order 5500, safety-core-only: ask-first on a broken chain, no improvised fallbacks, dsh-ssh tools only, never raw shell ssh). Both are exported static constants in `src/index.js`, mirrored in `tests/entry.test.mjs`; the schematic round-trip workflow charter lives in `README.md`.

## Repo rules

- **Language rule** (suite-wide, `docs/decisions.md` §3.1): everything inside the plugin is JS single-implementation by default; Python is confined to four classes - code that must run where the data is (this package's `selfcheck_verify.py`; the sweep worker ships with SmartAnaSim), S-parameter numerics that need numpy, assets bundled with a skill, and development/test helpers under `tests/`. The remote side has exactly one runtime, python: nothing is ever executed under node there. This package has no hard dependency on host python - every spawn takes the interpreter from the SmartAnaSim service and the local verify falls back to in-process computation.
- **Test scratch directories**: every directory a test creates is born under the git-ignored `tests_workspace/` at the repo root - `testsWorkspace()` in `tests/helpers.mjs` - never in the system temp directory (no `os.tmpdir()` in tests). A run leaves its directories behind there; delete the folder at any time.
- **Wording rule**: "SKILL language" / "SKILL script" always means the Cadence SKILL language - the language itself, never necessarily a file on disk; lowercase `skill` or the bare word means a DSH plugin skill. Applies repo-wide (docs, tool text, skill text).
- **Markdown style rule**: every `.md` file keeps one paragraph per line - no manual hard-wrapping inside a paragraph (repo-wide, bundled skill pages included). Exempt from merging: YAML frontmatter, fenced code blocks, tables, list-marker lines, and intentionally indented command blocks.
- **No per-wave development history**: this file and README describe current state only - never wave, retirement or migration history. Decision evolution folds into its successor in `docs/decisions.md`.
- **`src/assets/` holds the master `plotly.min.js`** for the whole HarnessAMSproject tree (plus its THIRD_PARTY_NOTICES). Never add a second copy anywhere under the project; it ships inside the `dsh-harnessams` tarball and is served in-app at `/harnessams/assets/plotly.min.js` (decision record: §6.3).
- **Generated HTML pages have no bundler safety net**: one JavaScript syntax error silently blanks the whole page, so keep the per-section try/catch isolation and test-render after edits. The client half has the same discipline through error boundaries; after editing `client.js`, run `node --check src/client/client.js` and reload a dev-mount page before considering the edit done.
- **sky130 closure fact**: `combined_models/` alone is not a working copy - `corners/*.spice` reference `cells/` models through two levels of relative includes, so the minimal closure is combined_models plus those cells files.
- **Content gates** - a local pre-commit hook under `.git/hooks/` (untracked; recreate it after a fresh clone) scans the staged index, excludes vendored `src/assets`, and refuses the commit when a scanner itself fails. (1) Fixture hygiene: tests and docs never carry real cluster account tokens, private-net IPs, local drive paths or the dev machine name - use the neutral placeholders (`op`, `test_user`, documentation-range `192.0.2.x` IPs, `D:/proj/...`). (2) English-only content: no CJK scripts or fullwidth punctuation anywhere in the staged tree and no non-ASCII file names. The exceptions are the bilingual face: `README-zh.md` as a whole, `src/locale/zh.json` as a whole, and the zh dictionary lines of `src/client/client.js` and `src/client/noUI.js`, recognized by line shape - `'key': 'text',` on a line of its own, without a trailing comment. Write any other such character as a `\uXXXX` escape - except product copy, which belongs in a dictionary and is never escaped inside a server module (a test guards this).
- **Commits**: local commits are at the agent's discretion (no per-commit approval needed); pushing is always manual - automated flows must never push. Messages in English (`<verb> <scope>: <summary>`), one topic per commit.
