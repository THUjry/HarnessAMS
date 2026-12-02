# Compatibility matrix (DSH version × plugin version)

> Maintenance discipline: the top level maintains the matrix; plugins pin their verified range in `engines.dsh` (never `*`); after a DSH upgrade, rerun the minimal regression before updating this table. Minimal regression checklist: dev-mount + UI injection, sandbox×junction, answerer, the write->pre-check->simulate->collect chain, and report generation.

| DSH version | dsh-harnessams | dsh-harnessams-smart-ana-sim | dsh-harnessams-suite | Notes |
|---|---|---|---|---|
| 0.2.3-alpha.3 | 0.1.0 (in development) | 0.1.0 (in development) | 0.1.0 (in development) | Current pinned target; verified (engines.dsh exact-pin re-pinned to alpha.3, @linxin666/dsh-ssh 0.4.22 verified end-to-end on node1; tests at the current baseline 252/252 + 77/77; dev-mount smoke on alpha.3: /harnessams routes live via the plotly asset probe, the browser UI smoke green — sidebar panel, console sections, style-variable inheritance, the model -> tool chain, the toolview card — and the remote-face round green — the selfcheck remote LSF chain; the SmartAnaSim config-render assertion is left for the installed-face check, dev-mount plugins staying out of the installed-plugins list) |

Older compatibility rows are development history and live in the root repo's stage chronicle.
