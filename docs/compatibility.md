# Compatibility matrix (DSH version × plugin version)

> Maintenance discipline: this table is maintained at the top level; each plugin pins its verified host version in `engines.dsh` (never `*`). After a DSH upgrade, rerun the minimal regression before updating this table. Minimal regression checklist: dev-mount + UI injection, sandbox, the answerer, the write → pre-check → simulate → collect chain, and report generation.

| DSH version | dsh-harnessams | dsh-harnessams-smart-ana-sim | dsh-harnessams-suite | Notes |
|---|---|---|---|---|
| 0.2.3-alpha.3 | 0.1.0 (preview) | 0.1.0 (preview) | 0.1.0 (preview) | Current pinned target. `engines.dsh` and the three `@deepseek-ai/dsh-*` dev/peer dependencies are exact-pinned to this host; `@linxin666/dsh-ssh` 0.4.22 was verified end-to-end on a cluster node (its peer range requires DSH >= 0.2.3-alpha.2 — 0.4.21 is the last release for the 0.2.2-rc line, and a mismatched peer leaves the plugin unloadable). Tests at the current baseline: 291 node tests in this repo (290 pass, 1 skipped where no sibling SmartAnaSim checkout exists) and 89 in SmartAnaSim (77 under `python -m pytest`). Verified on this host: dev-mount smoke (the `/harnessams` routes live), the browser UI smoke (sidebar panel, console sections, style-variable inheritance, the model → tool chain, the tool card) and the remote face (the self-check's remote LSF chain). Not yet verified on a real install: the SmartAnaSim config-render assertion, the packaged-sibling scripts-root fallback under a real npm layout, hot-reload route rebinding and the report viewer's port rebinding (all unit-tested only). |

Node.js floor for this host line: >= 24.22.3 or >= 26.13.1 (verified on v24.22.3).

Older compatibility rows are development history and are deliberately not kept here.
