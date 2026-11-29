# Compatibility matrix (DSH version × plugin version)

> Maintenance discipline: the top level maintains the matrix; plugins pin their verified range in `engines.dsh` (never `*`); after a DSH upgrade, rerun the minimal regression before updating this table. Minimal regression checklist: dev-mount + UI injection, sandbox×junction, answerer, the write->pre-check->simulate->collect chain, and report generation.

| DSH version | dsh-harnessams | dsh-harnessams-smart-ana-sim | dsh-harnessams-suite | Notes |
|---|---|---|---|---|
| 0.2.2-rc.5 | 0.1.0 (in development) | 0.1.0 (in development) | 0.1.0 (in development) | Current pinned target; verified (engines.dsh exact-pin rc.5 with the host upgrade, @linxin666/dsh-ssh 0.4.20; tests at the current baseline 220/220 + 78/78; dev-mount smoke on rc.5: /harnessams routes live and session-gated API answering — browser UI smoke and the remote-face round (batch ssh/lsf + selfcheck remote + IAB) deferred, tracked in dev/todo) |

Older compatibility rows are development history and live in the root repo's stage chronicle.
