// Entry + packaging tests for the three-tier plugin (run: bare `node --test` from the
// repo root — a directory argument fails on Node 24).
// The client half is a combo-loaded classic script (no ESM import), so it is covered by
// a syntax check plus static contract assertions rather than a module import.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { name, inject, apply, toolDefinitions } from '../src/index.js'
import { makeTool } from '../src/tool.js'

test('plugin metadata', () => {
  assert.equal(name, 'dsh-harnessams')
  assert.deepEqual(inject, ['webServer', 'workspaceRegistry', 'tools', 'systemPrompt', 'skills', 'shell', 'agents'])
  assert.equal(typeof apply, 'function')
})

test('apply registers the /harnessams prefix route and the model tools', async () => {
  const routes = []
  const registered = []
  const ctx = {
    effect: (fn) => { fn() },
    webServer: { register: (r, label) => routes.push({ ...r, label }) },
    tools: { register: (t) => registered.push(t.name) },
  }
  await apply(ctx)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/harnessams')
  assert.equal(typeof routes[0].handler, 'function')
  assert.deepEqual(registered.sort(), [
    'batch_poll', 'batch_submit',
    'config_automation', 'gen_sweep_report',
    'harnessams_selfcheck', 'local_exec', 'register_report',
    'run_automation', 'safe_trash',
  ])
})

test('apply injects both system prompt sections (fail-open)', async () => {
  // with the systemPrompt service: two namespaced sections in the free
  // 5000–9000 order band — the model-source discipline first (5400, higher
  // priority: smaller order assembles earlier), then the wait policy (5500)
  const sections = []
  const ctx = {
    effect: (fn) => fn(),
    webServer: { register: () => {} },
    tools: { register: () => {} },
    systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
  }
  await apply(ctx)
  assert.equal(sections.length, 2)
  const byName = Object.fromEntries(sections.map((s) => [s.name, s]))
  const discipline = byName['harnessams:model-source-discipline']
  const policy = byName['harnessams:remote-wait-policy']
  assert.ok(discipline, 'model-source section registered')
  assert.equal(discipline.order, 5400)
  assert.match(discipline.text, /Never read PDK or model-library files/)
  assert.match(discipline.text, /include lines already present in the user's simulation logs/)
  assert.match(discipline.text, /reuse them verbatim/)
  assert.match(discipline.text, /ask the user for a past run's log/)
  assert.ok(policy, 'wait-policy section registered')
  assert.equal(policy.order, 5500)
  // 2026-11-30 shrink (the "rules only, no justifications" ruling): the
  // workflow pointer to AGENTS.md, the no-blind-sleep rule (wait for the
  // batch's background watcher, or hold the turn with batch_poll), ask-first
  // on failure, dsh-ssh tools only,
  // and the enforced legs (raw shell ssh, PDK reads) as one hard fact each —
  // the reasons live in the safety gate's deny text, not here
  assert.match(policy.text, /lives in the project's AGENTS\.md config block/)
  assert.match(policy.text, /Never blind-sleep while jobs run: a submitted batch is watched in the background and reports its own verdict/)
  assert.match(policy.text, /hold the turn with batch_poll \(bounded wait_sec\) when nothing else is left/)
  assert.ok(!/poll cadence/.test(policy.text), 'no poll-cadence guidance in the policy')
  assert.match(policy.text, /stop and ask the user; never improvise a workaround/)
  assert.match(policy.text, /dsh-ssh tools \(ssh_exec\/ssh_upload\/ssh_download\) only/)
  assert.match(policy.text, /already hard-denied by the pre-execute safety gate/)
  assert.ok(policy.text.length < 700, 'the policy stays compact (rules only)')
  assert.ok(discipline.text.length < 500, 'the discipline stays compact (rules only)')
  // fail-open: without the service, apply still mounts routes/tools quietly
  const bare = {
    effect: (fn) => fn(),
    webServer: { register: () => {} },
    tools: { register: () => {} },
  }
  await apply(bare) // must not throw
})

test('every tool compiles to an object-rooted JSON Schema with typed properties', () => {
  const defs = toolDefinitions()
  assert.equal(defs.length, 9)
  for (const def of defs) {
    const tool = makeTool(def)
    assert.equal(tool.parameters.type, 'object', `${def.name} parameters root`)
    for (const [, prop] of Object.entries(tool.parameters.properties)) {
      assert.equal(typeof prop.type, 'string', `${def.name} property type`)
      assert.notEqual(prop.required, false, `${def.name} must not carry required:false`)
    }
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(tool.output.schema.additionalProperties, true)
    assert.equal(typeof tool.output.render, 'function')
  }
})

test('packaging contract: client half declared and whitelisted', async () => {
  const pkg = JSON.parse(await readFile(new URL('../src/package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./client'], './client/client.js', 'client export must point at client/client.js')
  assert.equal(pkg.dsh?.client?.platform, 'web', 'dsh.client.platform must be web')
  assert.ok(Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.length > 0,
    'dsh.client.inject must list the client module dependencies')
  for (const dep of pkg.dsh.client.inject) {
    assert.ok(pkg.peerDependencies?.[dep], `peer dependency missing for client inject: ${dep}`)
    assert.ok(pkg.devDependencies?.[dep], `dev dependency missing for client inject: ${dep}`)
  }
  for (const f of ['index.js', 'client/', 'server/', 'tools/', 'lib/', 'channel/', 'core/', 'scripts/', 'selfcheck/', 'cordis.patch.yml', 'assets/']) {
    assert.ok(pkg.files.includes(f), `files whitelist must include ${f}`)
  }
  // the headless PNG pipeline's runtime deps (all prebuilt, zero install scripts)
  for (const dep of ['jsdom', '@napi-rs/canvas', '@resvg/resvg-js']) {
    assert.ok(pkg.dependencies?.[dep], `runtime dependency missing: ${dep}`)
  }
  const st = await stat(new URL('../src/assets/plotly.min.js', import.meta.url))
  assert.ok(st.size > 4_000_000, `src/assets/plotly.min.js too small: ${st.size} bytes`)
})

test('client half: syntax valid and registers the three tiers', async () => {
  execFileSync(process.execPath, ['--check', new URL('../src/client/client.js', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')])
  execFileSync(process.execPath, ['--check', new URL('../src/client/client.guide.js', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')])
  const src = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  assert.ok(src.includes("window.__ModuleLoader__.load"), 'must register as a classic script')
  assert.ok(src.includes("exports.apply = apply"), 'must export apply for the loader')
  for (const slot of ["'main'", "'sidebar.panellist'", "'sidebar.right.pane.tab'",
    "'conversation.session.header.actions'", "'tool.call.toolview'"]) {
    assert.ok(src.includes(slot), `client must inject the ${slot} slot`)
  }
  assert.ok(src.includes("sidebarRightTabs"), 'client must register the right-sidebar tab')
  assert.ok(src.includes("sessionId"), 'task body must consume sessionId props')
  // Dashboard auto-refresh: store poll + report-stat poll
  assert.ok(src.includes('/report-stat'), 'TaskDashboard must poll /api/report-stat')
  assert.ok(src.includes('setInterval'), 'auto-refresh must poll on an interval')
  assert.ok(src.includes('visibilitychange'), 'polling must pause/resume on tab visibility')
  // Sub-view persistence: the DSH host remounts the sidebar slot
  // body around agent tool cards, so the selection must live outside React state
  assert.ok(src.includes('hams-task-view'), 'sub-view choice must persist via localStorage')
  assert.ok(src.includes('rememberTaskView'), 'view switch must write the persisted choice')
  assert.ok(src.includes('useState(readTaskView)'), 'TaskSidebarBody must restore the persisted view on mount')
})

test('client half: simulation tool cards keyed by exact wire tool names', async () => {
  const src = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  assert.ok(src.includes("slots.inject('tool.call.toolview'"), 'must inject the tool card slot')
  // The endpoints hang off the /harnessams/api prefix (API constant) — pin the
  // composed forms so an '/api/api/…' double-prefix cannot slip in.
  // the batch_poll card swaps the single-run source for the remote poll.
  assert.ok(src.includes("API + (remote ? '/progress-remote' : '/progress')"), 'cards must pick the local/remote progress endpoint')
  assert.ok(src.includes("API + '/progress-summary"), 'cards must poll the progress-summary endpoint')
  assert.ok(src.includes('normRemoteProg'), 'remote payloads must normalize to the prog shape')
  assert.ok(src.includes('remoteErr'), 'unreachable remotes must surface a note, not a blank card')
  // The card's remote source carries its own callId: an in-flight call is
  // served from the tool's published frames; a settled one falls back.
  assert.ok(src.includes("remote && callId ? '&callId=' + enc(callId) : ''"), 'the remote progress URL must carry the card callId')
  assert.ok(src.includes('callId: props.callId'), 'the card must pass its callId into the progress hook')
  // A failed frame must not show its losses twice (failed:N AND pending:total):
  // the result view takes the payload's own pending when it carries one.
  assert.ok(src.includes('v: d.pending ?? ('), 'result card prefers the payload pending')
  // A key typo never renders (silent generic-card fallback), so the carded
  // tool names are pinned against the model-facing tool surface verbatim —
  // batch_poll is the one carded tool.
  const m = /const SIM_CARD_TOOLS = \[([^\]]+)\]/.exec(src)
  assert.ok(m, 'SIM_CARD_TOOLS list must exist')
  const cardTools = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
  assert.deepEqual(cardTools.sort(), ['batch_poll'])
  assert.ok(src.includes('hams-toolview'), 'card display toggle must persist via localStorage')
  assert.ok(src.includes('TOOLVIEW_EVENT'), 'mounted cards must flip without a reload')
  assert.ok(src.includes('DisplaySettingsSection'), 'console page must host the display toggle')
  const guide = await readFile(new URL('../src/client/client.guide.js', import.meta.url), 'utf8')
  assert.ok(guide.includes("sec('guide.s8t', 'guide.s8')"), 'guide must cover the tool cards')
})

test('client half: single tab — two-entry strip (project overview + this session)', async () => {
  const src = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  // ONE tab: its first-level strip is exactly two entries — the project
  // overview (default) and the current session's own capsule.
  assert.ok(src.includes('function ProjectOverviewView'), 'project overview view component')
  assert.ok(src.includes("config.display === 'overview' && h(ProjectOverviewView"), 'overview renders as the strip selection')
  assert.ok(src.includes("'tasks.projectOverview'"), 'project overview strip capsule copy key')
  assert.ok(src.includes("'tasks.sessionTab'"), 'session strip capsule copy key')
  assert.ok(src.includes("'/session-config?sessionId='") && src.includes('putSessionConfig'), 'per-session config persists via sessions.json')
  // The sidebar follows session switches by tracking open state
  assert.ok(src.includes('const sidebarOpenState'), 'open-state tracking')
  assert.ok(src.includes('right.openTab(TAB_KIND)'), 'reopen targets the HarnessAMS tab')
  assert.ok(src.includes('overviewMemory'), 'same-project remount cache stays')
  // The overview branch carries its own subtab pair — the config & overview
  // view (the settings table + project self-check) and the automation list;
  // the choice persists like the session sub-view so a host remount reopens
  // the same sub-page.
  assert.ok(/id: 'config', labelKey: 'tasks\.viewConfig'/.test(src), 'OVERVIEW_VIEWS must carry the config view')
  assert.ok(/id: 'automation', labelKey: 'tasks\.viewAutomation'/.test(src), 'OVERVIEW_VIEWS must carry the automation placeholder view')
  assert.ok(src.includes('hams-overview-view'), 'overview sub-view choice must persist via localStorage')
  assert.ok(src.includes('useState(readOverviewView)'), 'ProjectOverviewView must restore the persisted view on mount')
  assert.ok(src.includes('rememberOverviewView'), 'overview view switch must write the persisted choice')
  // The automation sub-view carries the interactive list: the component, its
  // six endpoints (list / run / update / analyze / delete / result), the
  // confirm dialog copy, the analysis column/button copy, and the column
  // copy domain (zh/en symmetry is the dict key-set test's business)
  assert.ok(src.includes('function AutomationList'), 'automation list component')
  assert.ok(src.includes("API + '/automation?sessionId='"), 'the list reads GET /api/automation')
  assert.ok(src.includes("API + '/automation/run'"), 'runs go through POST /api/automation/run')
  assert.ok(src.includes("API + '/automation/update'"), 'the auto-analysis checkbox writes POST /api/automation/update')
  assert.ok(src.includes("API + '/automation/analyze'"), 'the analysis buttons go through POST /api/automation/analyze')
  assert.ok(src.includes("API + '/automation/delete'"), 'row deletion goes through POST /api/automation/delete')
  assert.ok(src.includes("API + '/automation/result?sessionId='"), 'a recorded status fetches the run details')
  assert.ok(src.includes("'auto.colName'"), 'automation column copy key')
  assert.ok(src.includes("'auto.colStatus'"), 'status column copy key')
  assert.ok(src.includes("'auto.stEmpty'"), 'the never-run status copy key')
  assert.ok(src.includes("'auto.colPrompt'"), 'the progress-prompt column copy key')
  assert.ok(src.includes("'auto.colAuto'"), 'the auto-analysis column copy key')
  assert.ok(src.includes('hams-check'), 'the auto-analysis checkbox style class')
  assert.ok(src.includes('navigator.clipboard.writeText'), 'copy mode writes the clipboard on click')
  assert.ok(src.includes("justifyContent: 'space-between'"), 'the dialog footer seats the analysis buttons left of close')
  assert.ok(src.includes("'auto.copyPrompt'"), 'the dialog copy button copy key')
  assert.ok(src.includes("'auto.newSession'"), 'the dialog session button copy key')
  assert.ok(src.includes('function fmtRelative'), 'relative-time formatter for the time columns')
  assert.ok(src.includes('last_run'), 'the list consumes the process-memory run status')
  assert.ok(src.includes("'auto.detailBtn'"), 'the run-details entry is the Details button beside the status text')
  assert.ok(!src.includes('hams-statuslink'), 'the status text itself carries no click affordance')
  assert.ok(src.includes("'auto.delTitle'"), 'delete confirm dialog copy key')
  assert.ok(src.includes("'auto.modeLocal'"), 'the detail view names the execution channel')
  // the table's column order: run, status, name, created, updated, then the
  // pinned prompt / auto-analysis / delete columns — status is pinned wide
  // enough to seat the label plus the Details button on one line; the two
  // 5-char columns pin the CONTENT box at exactly five full-width chars (5em;
  // the cell's 16px padding sits outside a content-box width), the delete
  // column's +16px covers its 2-char button chrome
  assert.ok(src.indexOf("tr('auto.colStatus'))") < src.indexOf('AUTOMATION_COLS.map'),
    'the status column sits left of the sortable columns')
  assert.ok(src.includes("width: 'calc(6.5em + 24px)'"), 'the status column seats the label and Details button on one line')
  assert.ok(src.indexOf('statusCell(a)') < src.indexOf('txt(a.name)'), 'the row seats the status cell before the name')
  assert.ok(src.includes("width: '5em'"), 'the prompt column content is pinned at 5 full-width chars')
  assert.ok((src.match(/width: '5em'/g) ?? []).length >= 2, 'the auto-analysis column is pinned at 5 full-width chars too')
  assert.ok(src.includes("width: 'calc(2em + 16px)'"), 'the delete column fits its 2-char button plus chrome')
  // the self-check panel: the end-action select and the both-buttons funnel —
  // the inject delivery targets whichever session started the run, so a
  // refactored button must keep sharing startRun. The select STAGES the key
  // into the draft (the launch/save buttons commit it — no immediate save,
  // nothing unrelated can block the change); the copy-progress-prompt button
  // rides its own analyze route
  assert.ok(src.includes("'selfchk.endAction'"), 'the self-check end-action select copy key')
  assert.ok(src.includes("'selfchk.endInject'"), 'the inject option copy key')
  assert.ok(src.includes("'selfchk.diagInjected'"), 'the injected diagnosis record copy key')
  assert.ok(src.includes("updateSetting('selfcheck_end_action'"), 'the select stages the settings key into the draft (saved at launch, not on change)')
  assert.ok(!src.includes('commitEndAction') && !src.includes('selfchk.endSaveFailed'), 'no immediate single-key commit on the end-action change')
  assert.ok(src.includes("API + '/selfcheck/analyze'"), 'the copy-progress-prompt button posts the self-check analyze route')
  assert.ok(src.includes("'selfchk.copyPrompt'"), 'the copy button copy key')
  assert.ok(src.includes('setCheckAllRunId'), 'the check-all auto-save is gated on the run id this click started')
  assert.ok(src.includes('setCheckAllPending(true); void startRun()'), 'check-all-and-save rides the same startRun funnel as one-click self-check')
  assert.ok(src.includes('machineDefaultDone'), 'a still-unset machine_id stages the first dsh-ssh host as the default')
  assert.ok(src.includes('machineDefaultDone.current = false'), 'the prefill shot re-arms when the panel re-targets a different project')
  assert.ok(src.includes("'pset.machineUnselected'"), 'an unselected remote node shows the red not-selected mark in the status cell')
  // The check sub-view keeps its contract (per-session)
  assert.ok(/id: 'check', labelKey: 'tasks\.viewCheck'/.test(src), 'TASK_VIEWS must carry the check view')
  assert.ok(src.includes("API + '/session-config"), 'check sub-view reads through the session-config API')
  assert.ok(src.includes('fallback_params'), 'unconfirmed table shows the fallback source')
  assert.ok(src.includes('check.oldValue'), 'unconfirmed edits must show the old value')
})

test('client half: single scroll, no horizontal overflow, 8-line clamp, per-session selection', async () => {
  const src = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  // ONE scroll container: the task tab's outer .hams-body; the overview is
  // plain flowing content (no nested body box, no height:100% chain)
  assert.equal((src.match(/className: 'hams-body'/g) ?? []).length, 1, 'exactly one scroll container element')
  assert.ok(src.includes('.hams-body { padding: 8px 10px; overflow-y: auto; overflow-x: hidden;'), 'scroll container bans horizontal scroll')
  assert.ok(src.includes("flex: 'none', fontSize: 'var(--dsh-content-font-size, 14px)'"), 'overview flows, no height chain')
  assert.ok(src.includes("flex: '1 0 auto'"), 'task branch grows instead of clipping')
  // no horizontal overflow anywhere: wrap-anywhere at the roots + table cells + pre
  assert.ok((src.match(/overflow-wrap: anywhere/g) ?? []).length >= 6, 'overflow-wrap: anywhere across roots/tables/pre')
  assert.ok(src.includes('word-break: break-all'), 'pre blocks break long tokens')
  // 8-line clamp with a measured toggle
  assert.ok(src.includes('function ClampText'), 'clamp component exists')
  assert.ok(src.includes('.hams-clamp { overflow: hidden; max-height: 12em; }'), '8 lines x 1.5 line-height clamp')
  assert.ok(src.includes("tr(open ? 'common.collapse' : 'common.expand')"), 'clamp toggle copy')
  // dropdown options follow the theme (hover-only-readable bug)
  assert.ok(src.includes('.hams-select { color-scheme: light dark; }'), 'select color-scheme')
  assert.ok(src.includes('.hams-select option { background: canvas; color: canvasText; }'), 'option colors')
  // per-session CONFIG with fork-split first-seen: a forked session
  // deep-copies the previously active session's CURRENT config (deliberately
  // branch-point-independent); a brand-new session starts empty; every change
  // merge-PUTs through the versionless sessions.json
  assert.ok(src.includes('const sessionConfigState = new Map()'), 'per-session config map')
  assert.ok(src.includes('function sessionConfigOf(sessionId, fork, fallbackSource)'), 'first-seen fork split via sessionConfigOf')
  assert.ok(src.includes('function forkCopySource('), 'copy source: last-active, else the store recency tail')
  assert.ok(src.includes('function cloneSessionConfig'), 'deep copy (fork inherits the whole config)')
  assert.ok(src.includes('adoptWith(!!d?.fork, sessions)'), 'the server fork verdict drives the split')
  assert.ok(src.includes('const lastActiveSessionId = { id: null }'), 'last-active session memory')
  assert.ok(src.includes('function putSessionConfig(sessionId, { retries = 4 } = {})'), 'merge-PUT persistence (bounded-retry form)')
  assert.ok(src.includes("API + '/session-config?sessionId='"), 'session-config API wired')
  // store read warnings: every session-config GET captures the read-side
  // skip notices and the session branch renders one warn line (tr summary +
  // ClampText detail); the zh/en key pair is enforced by the dict-key test
  assert.ok(src.includes('const storeWarningsOf = (d)'), 'store warning capture helper')
  assert.ok(src.includes('setStoreWarnings((prev) => (sameWarnings(prev, ws) ? prev : ws))'), 'warnings captured from the GETs without re-render churn')
  assert.ok(src.includes("'tasks.storeSkipped'"), 'summary line tr key')
  assert.ok(src.includes("h(ClampText, { text: storeWarnings.join('\\n') })"), 'detail folds via ClampText')
  assert.ok(src.includes('.hams-storewarn {'), 'the warn line carries its own box rule')
  // default-open: initialized project + untouched host layout tabs
  assert.ok(src.includes('sessionSidebarUntouched(sessionId)'), 'untouched-layout gate')
  assert.ok(src.includes('r.project?.initialized'), 'default-open keys off initialized')
  assert.ok(src.includes('autoOpenedFor'), 'once per page lifetime')
})

test('client half: fork adopt awaits session persistence before mounting an inherited report', async () => {
  const src = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  // adoptWith must not setConfig a dashboard-selected config before the
  // fork's own sessions.json entry has landed: the /dash iframe mount reads
  // that entry, and a fire-and-forget PUT (or a fork session not yet in the
  // workspace registry, a transient 404) leaves the iframe 404ing until a
  // manual refresh. Both halves are pinned: await-before-setConfig and a
  // bounded retry on the PUT itself.
  assert.ok(src.includes('const adoptWith = async (fork, sessionsMap)'), 'adoptWith must be async')
  assert.ok(src.includes('await putSessionConfig(sessionId)'), 'first-seen adopt must await persistence before setConfig')
  assert.ok(src.includes('if (!alive) return'), 'stale adopt after unmount must not setConfig')
  assert.ok(src.includes('function putSessionConfig(sessionId, { retries = 4 } = {})'), 'bounded retry contract')
  assert.ok(src.includes('const attempt = (left) => fetchJson(API + \'/session-config?sessionId=\''), 'retry ladder present')
})

test('client half: zh/en dictionaries keep identical key sets', async () => {
  const src = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  const guide = await readFile(new URL('../src/client/client.guide.js', import.meta.url), 'utf8')
  const blockKeys = (text, name) => {
    let start = text.indexOf(name + ': {')
    if (start < 0) start = text.indexOf(name + ' = {')
    assert.ok(start >= 0, `dict block ${name} must exist`)
    const open = text.indexOf('{', start)
    let depth = 0
    let end = -1
    for (let i = open; i < text.length; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}') { depth--; if (depth === 0) { end = i; break } }
    }
    const keys = []
    const re = /^\s+'([A-Za-z0-9_.-]+)':/gm
    let mm
    const body = text.slice(open, end)
    while ((mm = re.exec(body))) keys.push(mm[1])
    return keys
  }
  const sameKeys = (text, probes) => {
    const zh = blockKeys(text, 'zh')
    const en = blockKeys(text, 'en')
    assert.equal(zh.length, en.length, 'same key count')
    assert.deepEqual([...zh].sort(), [...en].sort(), 'same key sets')
    for (const probe of probes) {
      assert.ok(zh.includes(probe), `zh dictionary must carry ${probe}`)
    }
  }
  sameKeys(src, ['card.agg.line', 'set.toolview', 'tasks.guideDesc'])
  sameKeys(guide, ['guide.s8', 'guide.s3slurm'])
})

test('client half: config row titles and hints stay within 80 half-width chars', async () => {
  const src = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  const width = (s) => [...s].reduce((n, c) => n + (c.codePointAt(0) > 0x2e7f ? 2 : 1), 0)
  const isConfigKey = (k) => k.startsWith('gc.') || k === 'set.limitsTitle' || k === 'set.pollingTitle'
    || k.startsWith('set.fresh') || k.startsWith('set.toolview') || k.startsWith('set.default')
    || k.startsWith('set.invalid') || k.startsWith('set.unit_')
  const re = /^\s+'((?:gc\.|set\.)[A-Za-z0-9_.-]+)':\s*'([^'\n]*)'/gm
  const seen = new Map()
  let m
  while ((m = re.exec(src))) {
    const [, key, text] = m
    if (!isConfigKey(key)) continue
    seen.set(key, (seen.get(key) ?? 0) + 1)
    assert.ok(width(text) <= 80, `${key} exceeds 80 half-width chars (${width(text)}): ${text}`)
  }
  for (const key of ['set.freshTitle', 'set.freshHint', 'set.limitsTitle', 'set.pollingTitle',
    'set.defaultVal', 'set.unit_s', 'set.unit_min', 'set.unit_h',
    'gc.toolTimeout', 'gc.toolTimeoutHint', 'gc.watchCap', 'gc.watchCapHint',
    'gc.pollTurnBudget', 'gc.pollTurnBudgetHint', 'gc.waitSecCap', 'gc.waitSecCapHint',
    'gc.cacheMax', 'gc.cacheMaxHint', 'gc.pollGap', 'gc.pollGapHint',
    'gc.bridgeGap', 'gc.bridgeGapHint', 'gc.tickBudget', 'gc.tickBudgetHint',
    'gc.cacheTtl', 'gc.cacheTtlHint', 'gc.pollTimeout', 'gc.pollTimeoutHint']) {
    assert.equal(seen.get(key), 2, `${key} must have zh and en copies`)
  }
})
