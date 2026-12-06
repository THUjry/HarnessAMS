# scripts/

The self-check verify script shipped inside the `dsh-harnessams` package.

- `selfcheck/` — `selfcheck_verify.py`, the pointwise RC verification. It runs where the data sits: the self-check uploads it next to the run directory and the remote chain runs it under the cluster python (the only runtime the remote side is assumed to have). Locally the orchestrator runs it python-first, under the interpreter the SmartAnaSim plugin resolves; without a python the identical comparison runs in-process (`verifyRun` in `src/core/selfcheck.js`). One JSON contract either way: the last stdout line is `[selfcheck] {json}`.

Nothing else lives here. The sweep worker, the PSF parser and the diagnostic script belong to the SmartAnaSim package's own `scripts/` tree (that is what the batch channel uploads remotely, through the project's `sim_scripts_dir`); the report pipeline and the recycle bin are pure JS in this package, and the self-check testbench is assembled in-process.

Anything placed here is governed by the `files` whitelist in `package.json` and the must-contain / must-not-contain checks in `PUBLISH.md` at the repo root.
