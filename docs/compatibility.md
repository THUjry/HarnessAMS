# Compatibility matrix (DSH version × plugin version)

> Maintenance discipline: this table is maintained at the top level; each plugin pins its verified host version in `engines.dsh` (never `*`). After a DSH upgrade, rerun the minimal regression before updating this table. Minimal regression checklist: dev-mount + UI injection, sandbox, the answerer, the write → pre-check → simulate → collect chain, and report generation.

| DSH version | dsh-harnessams | dsh-harnessams-smart-ana-sim | dsh-harnessams-suite | Notes |
|---|---|---|---|---|
| 0.3.0-rc.4 | 0.1.0 (preview) | 0.1.0 (preview) | 0.1.0 (preview) | Current pinned target. `engines.dsh` and the three `@deepseek-ai/dsh-*` dev/peer dependencies are exact-pinned to this host; the rc.3→rc.4 source diff touches only the Bash tool (execution accepts an omitted `description` while the model schema still requires it), its terminal-card model/tests/docs, and version bumps, so no plugin code change was needed. `@linxin666/dsh-ssh` 0.4.29 is installed in the web profile (peer `@deepseek-ai/dsh >=0.3.0-rc.3`, React 19; the four ssh tools, storage and patch are unchanged; the optional remote-projects aggregation added in 0.4.29 is not consumed) and its host tools register through the tool shell. Session-controller prompt requests carry `mode: 'queue'`. Tests at the current baseline: 315 node tests in this repo (315 pass) and 89 in SmartAnaSim (76 under `python -m pytest`). Verified on this host: unit suites, dev-mount smoke (both rows composed and enabled; `/harnessams/api/info` live; `/harnessams/api/machines` returns the host registry through the `ssh_list` tool; no cookie → 401 and cross-site → 403). Not re-run in this migration: the browser UI smoke, the self-check remote LSF chain, a real-install SmartAnaSim config-render assertion, the packaged-sibling scripts-root fallback, hot-reload route rebinding and the report viewer's port rebinding. |

Node.js floor for this host line: >= 24.22.3 or >= 26.13.1 (verified on v24.22.3).

Older compatibility rows are development history and are deliberately not kept here.
