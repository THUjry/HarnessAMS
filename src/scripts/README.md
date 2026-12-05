# scripts/

Python assets shipped inside the `dsh-harnessams` package, executed by the plugin's model tools through `src/channel/py.js` (`runPython` spawns a fresh system-Python process per call).

- `selfcheck/` — the project self-check compute twins (`selfcheck_verify.py` and `selfcheck_verify.mjs`), spawned by the self-check orchestration. They implement one JSON contract: the python twin runs locally or on the remote host, the `.mjs` twin runs in-process locally or under `node` remotely.

Nothing else lives here. The sweep worker, the PSF parser and the diagnostic script belong to the SmartAnaSim package's own `scripts/` tree (that is what the batch channel uploads remotely, through the project's `sim_scripts_dir`); the report pipeline and the recycle bin are pure JS in this package.

Anything placed here is governed by the `files` whitelist in `package.json` and the must-contain / must-not-contain checks in `PUBLISH.md` at the repo root.
