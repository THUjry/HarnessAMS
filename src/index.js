// HarnessAMS top-level plugin host half: the /harnessams/* API surface backing the
// three-tier client UI (see client.js for the UI itself):
//   tier 1 (global console page) — machines (the dsh-ssh host registry), digital assets;
//   tier 2 (project = DSH workspace) — session-to-workspace mapping + the per-session
//            config store at <workspace>/.harnessams/sessions.json (D-003);
//   tier 3 (session sidebar) — the Overview project settings / self-check surface:
//            the four buttons and the settings table all land on ONE tool,
//            harnessams_selfcheck (tools/selfcheck.js), through POST /api/tool —
//            the same tool a conversational agent calls in-chat (its `settings`
//            argument is the single config write face, workspace_config.json).
//            The remote working-directory browser (GET /api/remote-browse) and
//            the dashboard report viewer (its own listener on a separate
//            origin, server/dashorigin.js; GET /api/dash-base hands out the
//            base URL) are separate read surfaces; the browser's one write — creating a validated
//            ASCII subdirectory (POST /api/remote-browse/mkdir) — rides the
//            same dsh-ssh exec funnel as the self-check's remote probes.
// On the web composition every route sits behind the DSH web server's cookie
// authentication (the client is same-origin); the write routes add their own
// same-origin fence (sameOriginError) for compositions without it. Only local
// management reads/writes live here — no credentials, no remote-execution
// passthrough.
// The Dashboard viewer is display-only: session-registered local HTML
// reports are served read-only (bounded by each report's own directory) by
// the plugin's own listener on a separate origin (server/dashorigin.js — GET
// /api/dash-base hands its origin + token to the client), plus a one-level
// listing for the add-report picker (/api/browse — the dialog's FALLBACK path;
// its primary local access is the plugin's own native FILE chooser at POST
// /api/pick-file, 2026-11-26: system file dialog first, any failure silently
// falls back to the listing) — no file writes.
// Two routes spawn an OS process straight from this plugin's code, each fenced:
// POST /api/open-local (view a report with the OS default application —
// viewable-extension whitelist + existing regular file + quoting-safe
// characters, same-origin) and POST /api/pick-file (the native file chooser —
// a .html/.htm filter and an absolute path, same-origin). POST
// /api/pick-directory pops the HOST's native folder dialog through the
// 'directoryPicker' service (read via ctx.get without an inject declaration;
// headless embeds simply get 503) and is no longer chained into the add-report
// flow — it stays a public route.
// Remote connectivity is delegated entirely to @linxin666/dsh-ssh (ssh_* tools
// by alias, zero gating); each project's remote root is its own setting
// (workspace_config.json settings.remote_root — the family harnessams.json and
// its remote_machines map are retired, 2026-11-19 D-002).
// Model tools: harnessams_selfcheck (self-check + config), the batch channel
// (batch_submit with its local/ssh/lsf schedulers, semantics set by the
// project's cluster_env — D-001 — + batch_poll with the
// terminal auto-fetch; worker scripts come from the project's
// workspace.sim_scripts_dir), the simulator-agnostic report/ops tools
// (gen_sweep_report / safe_trash) and the automation trio (config_automation
// — task CRUD over the shared .txt command library at .harnessams/automation/
// + the automation.json task list; run_automation — the agent debug run face;
// local_exec — the local channel's host-command face, automation-internal
// with a caller gate; the manual run route POST /api/automation/run is the
// same runner, agent-free).
// The session tool cards read two extra read-only endpoints (/api/progress and
// /api/progress-summary, server/progress.js) to draw the simulation progress
// cards inside the conversation — no execution surface, pure file reads.
import fsp from 'node:fs/promises'
import os from 'node:os'
import { sessionProject, readSessionConfigs, writeSessionConfig } from './core/project.js'
import { isForkSession } from './core/forkdetect.js'
import { remoteMachinesStatus, fetchMachines, checkableMachines } from './server/machines.js'
import { initProjectStorage, healFromGlobalMemory, readSettings, declarePlotlyUrl } from './core/settings.js'
import { reconcileSettings } from './core/reconcile.js'
import { parseFacts } from './core/agentsmd.js'
import { getFreshMin, setFreshMin } from './core/globalstore.js'
import { readCheckParams } from './core/checkparams.js'
import { registerSafetyGate } from './core/safetyrules.js'
import { remoteBrowse, remoteMkdir } from './server/remotebrowse.js'
import { serveAsset, assetsStatus } from './server/assets.js'
import { resolveReportFile } from './server/dashboard.js'
import { createDashOrigin } from './server/dashorigin.js'
import { resolveOpenableFile, openWithDefaultApp } from './channel/openlocal.js'
import { pickDirectory, pickFile, browseDir } from './channel/picker.js'
import { seedProjectPlotly } from './core/report_render.js'
import { progressPayload, progressSummaryPayload, progressFence } from './server/progress.js'
import { progressRemotePayload } from './server/progressRemote.js'
import { registerTools } from './tool.js'
import { batchTools } from './tools/batch.js'
import { genReportTools } from './tools/gen_report.js'
import { selfcheckTools, runSelfcheckAction } from './tools/selfcheck.js'
import { safeTrashTool } from './tools/trash.js'
import { automationTools } from './tools/automation.js'
import { readAutomations, runAutomation, updateAutomation, analyzeAutomation, deleteAutomation, ensureDefaultAutomation, commandFileMeta, readRunStatus, readRunMemory } from './core/automation.js'
import { analyzeSelfcheck } from './core/selfcheck.js'
import { localPythonPresence } from './core/checks.js'
import { registerSkills } from './skills.js'

export const name = 'dsh-harnessams'
// workspaceRegistry/tools/systemPrompt/skills/shell are required on the web
// composition (all ship with dsh-base); the handlers still guard against
// undefined so degraded embeds fail soft, not loud. systemPrompt is declared
// for the waiting-policy section, skills for the bundled-skill catalog and
// shell for the in-cluster local execution seam (ctx.shell, the official host
// shell — bsub/bjobs on this host when cluster_env=in-cluster). agents backs
// the subagent identity policy (src/subagent.js — the session anchoring walk
// over live agent headers).
// (cordis blocks ctx access to undeclared services — optional chaining
// cannot save that, live-caught 2026-11-21.)
export const inject = ['webServer', 'workspaceRegistry', 'tools', 'systemPrompt', 'skills', 'shell', 'agents']

// Execution safety rules injected into the system prompt while this plugin is
// enabled. 2026-11-30 shrink (the "rules only, no justifications" ruling): the
// text states the rules in four sentences — workflow pointer to the project
// AGENTS.md config block, poll-instead-of-sleep for running jobs, ask-first
// on failure, dsh-ssh tools only — and the
// enforced legs (raw shell ssh, PDK reads, dsh-ssh.json credential-store
// access) as one hard fact each, with no
// reasoning: the pre-execute safety gate (src/core/safetyrules.js) already
// denies them, so explanations only burn prompt tokens. Static text,
// registered once at plugin load, so the KV prefix stays stable. Prose, not
// bullets: the assembled host prompt is plain paragraphs.
export const REMOTE_WAIT_POLICY = 'HarnessAMS execution rules: the recommended workflow (cluster_env, scheduler) lives in the project\'s AGENTS.md config block — read it before acting. Never blind-sleep while jobs run: poll progress with batch_poll (bounded wait_sec) instead of sleeping. If a step fails or the chain stalls, stop and ask the user; never improvise a workaround. Remote access goes through the dsh-ssh tools (ssh_exec/ssh_upload/ssh_download) only; raw shell ssh, PDK reads and the plaintext dsh-ssh.json store are already hard-denied by the pre-execute safety gate.'

// Model-source discipline (2026-11-23, the schematic round-trip wave; shrunk
// 2026-11-30 with the same rules-only ruling): model sections and simulator
// setup come only from include lines already present in user-provided
// simulation logs; PDK reads never happen (the gate denies them anyway).
// Same registration shape as the policy above — static text, one section,
// KV-stable.
export const MODEL_SOURCE_DISCIPLINE = 'HarnessAMS model-source discipline: model includes, sections and simulator setup come only from the include lines already present in the user\'s simulation logs (a past run\'s input.scs or artifacts) — reuse them verbatim. Never read PDK or model-library files; when the setup is unknown, ask the user for a past run\'s log instead.'

export function toolDefinitions(ctx = {}) {
  return [...selfcheckTools(ctx), ...batchTools(ctx), ...genReportTools(ctx), safeTrashTool(ctx), ...automationTools(ctx)]
}
// Current tool surface: harnessams_selfcheck (self-check + project config),
// batch_submit (local/ssh/lsf, per cluster_env) / batch_poll (monitor + terminal
// auto-fetch), gen_sweep_report (pure JS report renderer), safe_trash,
// config_automation + run_automation + local_exec (the automation trio).

export function apply(ctx) {
  // The report viewer's own listener (server/dashorigin.js): bound to the web
  // server's address, started on first use by /api/dash-base, closed with the
  // plugin. Nothing listens until a dashboard asks for it.
  const dashOrigin = createDashOrigin({ registry: ctx.workspaceRegistry, host: ctx.webServer?.host })
  ctx.effect(() => {
    // register(route) is single-argument and returns the route disposer; the
    // effect must hand it up, or a remount reuses the stale route entry and
    // throws "duplicate prefix route" (and, before that throw, serves through
    // a handler whose fiber is already disposed).
    const disposeRoute = ctx.webServer.register({
      kind: 'prefix',
      path: '/harnessams',
      handler: (req, res) => { void handle(req, res, ctx, dashOrigin).catch((e) => { try { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })) } catch { /* already responded */ } }) },
    })
    if (ctx.logger?.info) ctx.logger.info('[harnessams] routes mounted at /harnessams')
    else console.log('[harnessams] routes mounted at /harnessams')
    return disposeRoute
  }, 'harnessams webserver routes')
  ctx.effect(() => () => dashOrigin.close(), 'harnessams report viewer listener')
  ctx.effect(() => {
    const names = registerTools(ctx, toolDefinitions(ctx))
    if (ctx.logger?.info) ctx.logger.info('[harnessams] registered %d tools', names.size)
    else console.log('[harnessams] registered', names.size, 'tools')
  }, 'harnessams tools')
  ctx.effect(() => {
    // always-on rules on the tool waterfall (src/core/safetyrules.js):
    // raw shell ssh from bash/pwsh/local_exec, PDK strings in read/ssh_download
    // and local_exec (deny), the dsh-ssh.json string in any command or path
    // (deny), PDK strings in bash/pwsh and ssh_exec commands (ask)
    if (ctx.logger?.info) ctx.logger.info('[harnessams] safety gate active (raw ssh + PDK reads/downloads + dsh-ssh.json denied; bash/pwsh/ssh_exec PDK ask)')
    else console.log('[harnessams] safety gate active')
    return registerSafetyGate(ctx)
  }, 'harnessams safety gate')
  ctx.effect(() => {
    // belt-and-braces: inject declares the service, but a hand-rolled embed
    // without it still loads the rest of the plugin
    if (!ctx.systemPrompt?.section) return
    return ctx.systemPrompt.section({
      name: 'harnessams:remote-wait-policy',
      order: 5500, // after TOOLS_SDK (5000), before DELIVERABLE_FILE_REFERENCES (9000)
      text: REMOTE_WAIT_POLICY,
    })
  }, 'harnessams system prompt section')
  ctx.effect(() => {
    // same belt-and-braces guard; ordered BEFORE the wait policy (5500) —
    // smaller order = earlier in the assembled prompt = higher priority
    if (!ctx.systemPrompt?.section) return
    return ctx.systemPrompt.section({
      name: 'harnessams:model-source-discipline',
      order: 5400, // after TOOLS_SDK (5000), before remote-wait-policy (5500)
      text: MODEL_SOURCE_DISCIPLINE,
    })
  }, 'harnessams model-source prompt section')
  ctx.effect(() => {
    // Bundled skills (src/skills/<name>/SKILL.md -> ctx.skills catalog):
    // fail-open — see skills.js. The catalog carries name + description
    // only; bodies load on demand through the `skill` tool.
    const names = registerSkills(ctx)
    if (names.length) {
      if (ctx.logger?.info) ctx.logger.info('[harnessams] registered %d skills: %s', names.length, names.join(', '))
      else console.log('[harnessams] registered', names.length, 'skills:', names.join(', '))
    }
  }, 'harnessams skills')
}

async function readBodyJson(req, limit = 1 << 20) {
  // A declared Content-Type must be JSON. A browser's cross-site no-cors POST
  // can only send text/plain, so this closes the classic CSRF shape on top of
  // the Fetch-Metadata fence; header-less clients (curl, tests) still pass.
  const ct = req.headers['content-type']
  if (typeof ct === 'string' && ct.trim() && !/^application\/json\s*(;|$)/i.test(ct.trim())) {
    const e = new Error('unsupported media type (expected application/json)')
    e.status = 415
    throw e
  }
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(c)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Shared same-origin fence for the write routes, on top of the web server's
// cookie authentication: reject Fetch-Metadata that says the request came
// from another site (a cross-site no-cors text/plain POST can still carry a
// JSON body; sec-fetch-site sees through it) and any Origin that is not this
// host — including the literal "null" an opaque origin sends (sandboxed
// iframe, file:, data:). Non-browser clients (curl, tests) send neither
// header and pass. Returns the rejection message or null.
function sameOriginError(req) {
  const sfs = req.headers['sec-fetch-site']
  if (typeof sfs === 'string' && sfs !== 'same-origin' && sfs !== 'none') return 'cross-site requests are not accepted'
  const origin = req.headers.origin
  if (typeof origin === 'string') {
    if (origin === 'null') return 'cross-origin requests are not accepted'
    const host = req.headers.host
    let originHost = null
    try { originHost = new URL(origin).host } catch { /* unparseable -> rejected below */ }
    if (host && originHost !== host) return 'cross-origin requests are not accepted'
  }
  return null
}

// The dsh-ssh remote-browse family's error -> status mapping (shared by the
// mkdir and listing routes): the funnel's thrown shapes map onto 503/404, the
// module's own name/dir validation prefixes onto 400, anything else 502.
function remoteErrorStatus(msg) {
  if (/^name |^dir /.test(msg)) return 400
  if (/dsh-ssh hosts unavailable/.test(msg)) return 503
  if (/no such dsh-ssh host/.test(msg)) return 404
  if (/remote_root is required/.test(msg)) return 409
  return 502
}

async function handle(req, res, ctx, dashOrigin = null) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const route = url.pathname.replace(/^\/harnessams/, '') || '/'
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }

  // ---- static assets (plotly single copy; whitelist lookup) ----
  if (route.startsWith('/assets/')) {
    serveAsset(req, res, route.slice('/assets/'.length))
    return
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Write surface is narrow by design: per-session configs (sessions.json)
    // and the single tool funnel (self-check + workspace_config.json settings +
    // AGENTS.md sync — all project-local file writes; the one remote write is
    // the browser's mkdir, a single validated ASCII directory name through
    // the dsh-ssh exec funnel).
    // Every write route passes the same-origin fence ONCE here, before any
    // body is read or any project is resolved (2026-12-03 review: four
    // routes — session-config, tool, project-init, global-config — each
    // forgot their own copy).
    const guard = sameOriginError(req)
    if (guard) { json(403, { error: guard }); return }
    if (req.method === 'PUT' && route === '/api/session-config') {
      // merge-write ONE session's entry ({ sessionId, state }) — never a stale
      // full-file clobber of sibling sessions
      const sessionId = url.searchParams.get('sessionId')
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const w = await writeSessionConfig(project.path, body?.sessionId, body?.state)
      if (w.error) { json(400, { error: w.error }); return }
      json(200, { ok: true, project, sessions: w.sessions })
      return
    }
    if (req.method === 'POST' && route === '/api/tool') {
      // The one funnel behind the Overview's four buttons (and anything else
      // that wants the same behavior in-chat): body { sessionId, action,
      // settings?, run_id?, lang? } — the project resolves from the session,
      // then the harnessams_selfcheck action runner executes. Passing settings
      // stages a config write before the action (the table's confirm button).
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const r = await runSelfcheckAction(ctx, {
        sessionId,
        project,
        action: typeof body?.action === 'string' ? body.action : '',
        settings: body?.settings,
        runId: body?.run_id,
        lang: body?.lang === 'zh' ? 'zh' : 'en',
        // the UI funnel is USER-initiated (D-002): an AGENTS.md reconcile
        // problem blocks the save with an error here, where the in-chat agent
        // caller only gets warnings
        source: 'user',
      })
      if (r.error) { json(r.code ?? 400, { error: r.error }); return }
      json(200, r)
      return
    }
    if (req.method === 'POST' && route === '/api/automation/run') {
      // The sidebar Automation list's run button (body { sessionId, key }) —
      // the MANUAL, agent-free trigger of the phase-2 automation feature: the
      // same runner the run_automation tool calls (core/automation.js
      // runAutomation — per the task's mode: sequential ssh_exec on the
      // project's machine_id, or local tool calls without the ssh wrapper;
      // the whole result returns with this call; the run's status lands in
      // the process-memory record the status column reads). Same-origin guard
      // like the other untokened POSTs with remote side effects
      // (remote-browse/mkdir); a client disconnect mid-run aborts the
      // in-flight channel (KILL + close
      // best-effort, the remote command may orphan — the aborted response is
      // discarded, the client-side cancel is what the user sees).
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const key = body?.key
      if (!key || typeof key !== 'string') { json(400, { error: 'missing key (the automation index key)' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const ac = new AbortController()
      const onClose = () => { if (!res.writableEnded) ac.abort() }
      res.on?.('close', onClose) // optional: plain-object test responses have no emitter
      try {
        const r = await runAutomation(ctx, { project, key, signal: ac.signal, lang: body?.lang === 'zh' ? 'zh' : 'en' })
        if (r.error) { json(r.code ?? 400, { error: r.error }); return }
        json(200, r)
      } finally {
        res.off?.('close', onClose)
      }
      return
    }
    if (req.method === 'POST' && route === '/api/automation/update') {
      // The sidebar Automation list's auto-analysis checkbox (body { sessionId,
      // key, auto_analysis }) — the UI face of updateAutomation, field-scoped:
      // ONLY the boolean rides, so a browser call cannot rewrite names or
      // commands (the config_automation tool stays the full config write
      // face). Same-origin guard like the other untokened POSTs.
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const key = body?.key
      if (!key || typeof key !== 'string') { json(400, { error: 'missing key (the automation index key)' }); return }
      if (typeof body?.auto_analysis !== 'boolean') { json(400, { error: 'auto_analysis must be a boolean' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const r = await updateAutomation(project.path, { key, auto_analysis: body.auto_analysis })
      if (r.error) { json(r.code ?? 400, { error: r.error }); return }
      json(200, r)
      return
    }
    if (req.method === 'POST' && route === '/api/automation/analyze') {
      // The Automation analysis buttons (body { sessionId, key, mode, lang? }):
      // builds the run-state prompt (running=progress / failed=debug /
      // done·aborted=summary) from the process-memory record and either
      // returns it (mode=copy — the client writes the clipboard) or spawns a
      // diagnosis session (mode=session; the debug-phase record lands on the
      // memory entry, which is also how the auto_analysis hook reports).
      // Read-only on the store; same-origin guard like the other POSTs.
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const key = body?.key
      if (!key || typeof key !== 'string') { json(400, { error: 'missing key (the automation index key)' }); return }
      const mode = body?.mode
      if (mode !== 'copy' && mode !== 'session') { json(400, { error: 'mode must be "copy" or "session"' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const r = await analyzeAutomation(ctx, { project, key, mode, lang: body?.lang === 'zh' ? 'zh' : 'en' })
      if (r.error) { json(r.code ?? 400, { error: r.error }); return }
      json(200, r)
      return
    }
    if (req.method === 'POST' && route === '/api/selfcheck/analyze') {
      // The self-check panel's copy-progress-prompt button (body { sessionId,
      // run_id?, lang }): resolve the run (the client's live run id, else the
      // AGENTS.md facts' last synced run, project-fenced) and return the
      // phase prompt — running=progress / failed=debug (the exact prompt a
      // failed run delivers) / finished=summary. Copy-only: this face never
      // spawns or injects anything (mode=session stays the automation
      // sibling's shape; the failed-run delivery is diagnoseSteps' business).
      // Read-only on the store; same-origin guard like the sibling POSTs.
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const r = await analyzeSelfcheck({ project, runId: body?.run_id, lang: body?.lang === 'zh' ? 'zh' : 'en' })
      if (r.error) { json(r.code ?? 400, { error: r.error }); return }
      json(200, r)
      return
    }
    if (req.method === 'POST' && route === '/api/automation/delete') {
      // The sidebar Automation list's delete button (body { sessionId, key }) —
      // the UI face of deleteAutomation: the entry goes, the shared command
      // files stay (the config_automation tool's delete action is the same
      // back end). Same-origin guard like the other untokened POSTs; a purely
      // local fs write, so no abort wiring.
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const key = body?.key
      if (!key || typeof key !== 'string') { json(400, { error: 'missing key (the automation index key)' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const r = await deleteAutomation(project.path, { key })
      if (r.error) { json(r.code ?? 400, { error: r.error }); return }
      json(200, r)
      return
    }
    if (req.method === 'POST' && route === '/api/project-init') {
      // Project initialization hook (D-002 2026-11-25; D-002 2026-11-26): the
      // sidebar opening a project backfills the workspace config, lays the
      // AGENTS.md template, reconciles json <- AGENTS.md, heals null
      // toolchain pins from the plugin-global node memory, and seeds the
      // default automation demo task on a store-less project. NO script staging
      // and NO sim_scripts_dir flip happen here — the package location stays
      // the scripts root (the self-check start is the lazy-heal backstop for
      // legacy project-local roots). Idempotent; the client fires it once per
      // project per page load.
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      try {
        const init = await initProjectStorage(project.path)
        // D-002: reconcile json ← AGENTS.md BEFORE the heal — a hand-edited
        // block (e.g. a .harnessams deletion that kept AGENTS.md) adopts at the
        // sidebar-open moment; invalid rows warn into the response (this is an
        // automatic surface, no user to block). Agent semantics by design.
        const rec = await reconcileSettings(project.path).catch(() => null)
        const healed = await healFromGlobalMemory(project.path)
        // the automation list is never empty out of the box: the demo task
        // seeds once, exactly when automation.json does not exist, its copy in
        // the language the client renders in (a failure warns into the
        // response, it never blocks the init)
        const seeded = await ensureDefaultAutomation(project.path, { lang: body?.lang === 'zh' ? 'zh' : 'en' })
          .catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
        json(200, {
          ok: true,
          project,
          ...init,
          adopted: rec?.adopted ?? [],
          warnings: [...(rec?.warnings ?? []), ...(seeded.error ? [`automation seed failed: ${seeded.error}`] : [])],
          healed: healed.healed ?? [],
          automation_seeded: seeded.created === true,
        })
      } catch (e) {
        json(500, { error: `project init failed: ${String(e?.message ?? e)}` })
      }
      return
    }
    if (req.method === 'POST' && route === '/api/open-local') {
      // Open a local file with the OS default application — the system-browser
      // viewing path for reports (body { sessionId, path }). This is the FIRST
      // route that can trigger an OS process, so it carries its own fence:
      // viewable-extension whitelist + existing regular file + quoting-safe
      // characters (channel/openlocal.js), plus the shared same-origin guard
      // (sameOriginError — untokened POST routes only accept same-origin
      // fetches). The window opens on the DSH host's desktop — in-cluster/
      // headless hosts may have no default handler and the spawn error
      // surfaces inline.
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const target = await resolveOpenableFile(body?.path)
      if (target.error) { json(target.code ?? 400, { error: target.error }); return }
      // Seed the project plotly copy before launching the viewer (user
      // ruling 2026-11-26): a report opened OUTSIDE the sidebar renders as a
      // file:// document whose step-1 relative reference needs the copy, and
      // this click is exactly what creates it (copy-if-missing; the
      // report-resolved route step serves the packaged copy anyway when the
      // page is viewed from the DSH web origin). When the copy exists at the
      // default target afterwards (seedProjectPlotly's present flag), the
      // workspace config gains the plotly_url declaration (declarePlotlyUrl —
      // the config stays plotly-free until this click succeeds). Both steps
      // fail-open — a seed or declare problem never blocks the open. Report
      // documents only; PNGs/logs don't need it.
      let plotlySeed = null
      if (/\.(html?)$/i.test(target.abs)) {
        try { plotlySeed = seedProjectPlotly(project.path) } catch (e) { plotlySeed = { seeded: false, reason: String(e?.message ?? e) } }
        if (plotlySeed?.present === true) {
          try { plotlySeed.declared = (await declarePlotlyUrl(project.path)).added } catch { plotlySeed.declared = false }
        }
      }
      const opened = await openWithDefaultApp(ctx, target.abs)
      if (opened.error) { json(500, { error: opened.error }); return }
      json(200, { ok: true, project, path: target.abs, plotly_seed: plotlySeed })
      return
    }
    if (req.method === 'POST' && route === '/api/remote-browse/mkdir') {
      // Create one directory in the remote browser's current listing (body
      // { sessionId, machineId, dir, name }) — the browser's single remote
      // write: a plain `mkdir` of ONE validated printable-ASCII path segment
      // under the listed directory (server/remotebrowse.js remoteMkdir through
      // the dsh-ssh exec funnel; an existing name errors with "File exists"
      // instead of silently succeeding). Shared same-origin guard as
      // open-local (sameOriginError).
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const sessionId = body?.sessionId
      if (!sessionId || typeof sessionId !== 'string') { json(400, { error: 'missing sessionId' }); return }
      const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
      if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
      const machineId = body?.machineId
      if (!machineId || typeof machineId !== 'string') { json(400, { error: 'missing machineId (a configured dsh-ssh host alias)' }); return }
      try {
        const r = await remoteMkdir(ctx, machineId, body?.dir, body?.name)
        json(200, { ok: true, path: r.path })
      } catch (e) {
        const msg = String(e?.message ?? e)
        json(remoteErrorStatus(msg), { error: msg })
      }
      return
    }
    if (req.method === 'POST' && route === '/api/pick-directory') {
      // Pop the host's native OS folder chooser (2026-11-26 ruling: system
      // open first for local directory access; ANY failure here silently
      // falls back to the self-made listing in the client). No body, no
      // sessionId — a folder pick has no project dependency. Delegates to the
      // host 'directoryPicker' service through picker.js (ctx.get, no inject
      // declaration — headless embeds where the service never exists just
      // get 503). Same-origin guard as open-local: an untokened route that
      // disturbs the host desktop with a modal dialog accepts same-origin
      // fetches only. Not chained into the add-report flow anymore (the file
      // picker below replaced its folder detour); kept as a public route.
      const r = await pickDirectory(ctx)
      if (r.error) { json(r.code ?? 500, { error: r.error }); return }
      json(200, { ok: true, ...(r.canceled ? { canceled: true } : { path: r.path }) })
      return
    }
    if (req.method === 'POST' && route === '/api/pick-file') {
      // Pop OUR OWN native OS FILE chooser (2026-11-26: the host ships no
      // file-picker service, so picker.ps1 + picker.js implement it). The
      // dialog's filter is pinned to *.html;*.htm and the result is
      // re-checked here — the picked thing IS a single html file with its
      // absolute path, which is what makes the "html single file" contract
      // direct (no one-html-per-folder judgment). ANY failure (no desktop on
      // web-SSH remote sessions, spawn failure, the 10-minute timeout, a
      // non-html pick) is an error the client silently trades for the
      // self-made listing; a cancel is a 200 no-op. Same-origin guard as
      // pick-directory: same desktop-disturbing modal, same rule. No body,
      // no sessionId.
      // optional ctx seam (the openLauncher pattern): a plain-object test
      // harness injects spawnImpl; the real host ctx is a proxy that THROWS
      // on undeclared reads, so the probe is guarded and production always
      // lands on the real dialog spawn
      let internals
      try {
        if (ctx && typeof ctx.harnessPickFileInternals === 'object' && ctx.harnessPickFileInternals) internals = ctx.harnessPickFileInternals
      } catch { /* no seam — the real spawn */ }
      const r = await pickFile({ title: 'Pick an HTML report (HarnessAMS)' }, internals)
      if (r.error) { json(r.code ?? 500, { error: r.error }); return }
      if (r.canceled) { json(200, { ok: true, canceled: true }); return }
      if (!/\.html?$/i.test(r.path)) { json(400, { error: `the picked file must end in .html (or .htm): ${r.path}` }); return }
      json(200, { ok: true, path: r.path })
      return
    }
    if (req.method === 'PUT' && route === '/api/global-config') {
      // The plugin-global display config (D-003: ~/.dsh/harnessams.json) —
      // today the self-check freshness window the console's display settings
      // own. Body { selfcheck_fresh_min } (minutes, 1..1440).
      let body
      try { body = await readBodyJson(req) } catch (e) { json(e.status ?? 400, { error: `bad JSON body: ${e.message}` }); return }
      const r = await setFreshMin(body?.selfcheck_fresh_min)
      if (r.error) { json(400, { error: r.error }); return }
      json(200, { ok: true, selfcheck_fresh_min: r.value })
      return
    }
      json(405, { error: 'GET only (PUT /api/session-config, PUT /api/global-config, POST /api/tool, POST /api/automation/run, POST /api/automation/update, POST /api/automation/analyze, POST /api/automation/delete, POST /api/project-init, POST /api/open-local, POST /api/remote-browse/mkdir, POST /api/pick-directory, POST /api/pick-file)' })
    return
  }

  if (route === '/api/info') {
    json(200, {
      ok: true, plugin: 'dsh-harnessams',
      config: 'per-project <workspace>/.harnessams/workspace_config.json (the family harnessams.json is retired)',
      display: { selfcheck_fresh_min: await getFreshMin() },
      tiers: {
        console: 'sidebar entry "HarnessAMS" (client half)',
        project: ctx.workspaceRegistry ? 'workspaceRegistry mapped' : 'workspaceRegistry unavailable (tier 2 degraded)',
        sessions: '/api/session-config?sessionId=…',
        tool: 'POST /api/tool {sessionId, action: run|status|stop|env|save_agentsmd} — the harnessams_selfcheck surface',
      },
    })
    return
  }

  // ---- tier 3 Overview: the machine list (the settings table's machine
  // dropdown consumes the same projection; the remote root is a separate
  // per-project setting, not a machine fact) ----
  if (route === '/api/checks') {
    const sessionId = url.searchParams.get('sessionId')
    const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
    if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
    const list = await fetchMachines(ctx.tools)
    json(200, {
      ok: true, type: 'local', project,
      buttons: [{ id: 'local', item: 'Local environment' }],
      machines: list.ok ? checkableMachines(list.machines) : [],
      machinesTotal: list.ok ? (list.machines?.length ?? 0) : 0,
      machinesReason: list.ok ? null : list.reason,
    })
    return
  }

  // ---- tier 3 Overview: project settings (workspace_config.json settings
  // section; the write path is POST /api/tool with a settings object) ----
  if (route === '/api/project-settings') {
    const sessionId = url.searchParams.get('sessionId')
    const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
    if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
    let settings
    try { ({ settings } = await readSettings(project.path)) } catch (e) { json(500, { error: `workspace_config.json unreadable: ${e.message}` }); return }
    json(200, { ok: true, settings })
    return
  }
  if (route === '/api/automation') {
    // The sidebar Automation list (phase-2): the project's automation.json
    // task list (lenient read — warnings ride along; entries carry their mode
    // and per-file line metadata) plus the machine_id the remote-mode runs
    // would target (the settings table's dsh-ssh alias; null = remote runs
    // refuse with a clear error until it is configured — local runs don't
    // need it). Read-only.
    const sessionId = url.searchParams.get('sessionId')
    const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
    if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
    const store = await readAutomations(project.path)
    let machine_id = null
    try {
      const { settings } = await readSettings(project.path)
      machine_id = settings.machine_id
    } catch { machine_id = null }
    // response-side enrichment (the store itself stays string-referenced):
    // each entry's files map to { file, lines, oversize } so the detail view
    // can show the oversize hint without fetching file contents, and the
    // process-memory run status lands as last_run — light on purpose (the
    // result payload is NOT here; the status column's click fetches it from
    // /api/automation/result)
    const automations = await Promise.all(store.automations.map(async (a) => {
      const lastRun = readRunStatus(project.path, a.key)
      return {
        ...a,
        ...(lastRun ? { last_run: lastRun } : {}),
        files: await Promise.all(a.files.map(async (f) => ({ file: f, ...(await commandFileMeta(project.path, f)) }))),
      }
    }))
    json(200, { ok: true, automations, warnings: store.warnings, machine_id })
    return
  }
  if (route === '/api/automation/result') {
    // The status column's detail fetch (phase-2): the PROCESS-MEMORY record
    // of one task's last run — the running marker, or the finished run with
    // its full result payload under `result`. Never a disk record: a host
    // restart answers 404 (the task list on disk is untouched). Read-only,
    // session-fenced like the list.
    const sessionId = url.searchParams.get('sessionId')
    const key = url.searchParams.get('key')
    const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
    if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
    const k = typeof key === 'string' ? key.trim() : ''
    if (!k) { json(400, { error: 'missing key (the automation index key)' }); return }
    const entry = readRunMemory(project.path, k)
    if (!entry) {
      json(404, { error: 'no run recorded for this automation (run status lives in process memory only — a host restart clears it)' })
      return
    }
    json(200, { ok: true, ...entry })
    return
  }
  if (route === '/api/check-params') {
    // Retired with the task concept (2026-11-19): per-session check params live
    // in sessions.json; this route only ever read the project-level file.
    json(404, { error: 'check-params route retired — check params are per-session now (GET /api/session-config carries fallback_params)' })
    return
  }

  // ---- tier 1: machines / assets ----
  if (route === '/api/machines') {
    json(200, { ok: true, ...(await remoteMachinesStatus(ctx.tools)) })
    return
  }
  if (route === '/api/assets') {
    // package copies + served routes; no workspace scan (the family workspace
    // root is retired — per-project copies live under each project's assets/)
    json(200, { ok: true, ...assetsStatus() })
    return
  }
  if (route === '/api/browse') {
    // One-level directory listing for the add-report dialog (its fallback
    // path since the 2026-11-26 system-first ruling — the primary file
    // access is the native file chooser at /api/pick-file); no path param =
    // start at the home dir (report paths are absolute local paths anyway).
    const r = await browseDir(url.searchParams.get('path'), os.homedir())
    if (r.error) { json(400, { error: r.error }); return }
    json(200, { ok: true, ...r })
    return
  }
  if (route === '/api/remote-browse') {
    // One remote directory level for the working-directory picker (settings
    // table, remote mode): directories only, through the dsh-ssh exec funnel.
    // The initial level walks the ladder: `start` (the client's staged draft
    // root — memory first), then the project's saved settings.remote_root,
    // then the machine's $HOME; an explicit `dir` (navigation) bypasses the
    // ladder and errors when unlistable.
    const sessionId = url.searchParams.get('sessionId')
    const machineId = url.searchParams.get('machineId')
    const dir = url.searchParams.get('dir')
    const start = url.searchParams.get('start')
    const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
    if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
    if (!machineId) { json(400, { error: 'missing machineId (a configured dsh-ssh host alias)' }); return }
    let remoteRoot
    try {
      const { settings } = await readSettings(project.path)
      remoteRoot = settings.remote_root
    } catch { remoteRoot = null }
    try {
      const r = await remoteBrowse(ctx, machineId, dir, remoteRoot, start)
      json(200, { ok: true, ...r })
    } catch (e) {
      const msg = String(e?.message ?? e)
      json(remoteErrorStatus(msg), { error: msg })
    }
    return
  }
  // ---- tier 2: project mapping + per-session config store ----
  if (route === '/api/project') {
    const mapped = sessionProject(ctx.workspaceRegistry, url.searchParams.get('sessionId'))
    // the AGENTS.md self-check facts ride along (D-003): the sidebar restores
    // its status display from the yaml block after a page reload — no global
    // "latest run" surface, the block is the per-project record. The
    // local-python presence fold (2026-11-30): the "local compute" row's
    // fallback verdict — python at the measured path is enough (fs check, no
    // interpreter run), null while nothing is measured.
    if (mapped.project?.path) {
      const facts = await parseFacts(mapped.project.path)
      if (facts) mapped.selfcheck_facts = { ...facts, fresh_min: await getFreshMin(), local_python: localPythonPresence(mapped.project.path) }
    }
    json(200, { ok: true, ...mapped })
    return
  }
  if (route === '/api/session-config') {
    // Per-session config (sessions.json): GET returns the whole map (the
    // sidebar hydrates its per-session entries from it), plus
    // - fallback_params: project-file∪built-in defaults — the greyed ghost
    //   values behind the check sub-view and the effective params for any
    //   session that has not confirmed its own table;
    // - fork: computed ONLY while the asking session has no entry yet (the
    //   client's first-seen flow splits copy-vs-empty on it; an existing entry
    //   is the tombstone that stops re-detection).
    const sessionId = url.searchParams.get('sessionId')
    const { project, reason } = sessionProject(ctx.workspaceRegistry, sessionId)
    if (!project) { json(404, { error: reason ?? 'no project for session' }); return }
    const store = await readSessionConfigs(project.path)
    let fallback_params
    try { ({ params: fallback_params } = await readCheckParams(project.path)) } catch { /* corrupt file -> defaults */ }
    let fork
    if (sessionId && !store.sessions[sessionId]) fork = isForkSession(sessionId)
    json(200, { ok: true, project, ...store, fallback_params, ...(fork !== undefined ? { fork } : {}) })
    return
  }
  if (route === '/api/report-stat') {
    // Change signal for the Dashboard auto-refresh poll: mtime + size of the
    // report document. The generator rewrites the HTML on
    // every run, so the document stat alone is a sufficient freshness token —
    // no body fetch. Resolution mirrors /dash (opaque ids, no secrets).
    const sessionId = url.searchParams.get('sessionId')
    const reportId = url.searchParams.get('reportId')
    if (!sessionId || !reportId) { json(400, { error: 'sessionId and reportId are required' }); return }
    const hit = await resolveReportFile(ctx.workspaceRegistry, sessionId, reportId, '')
    if (hit.error) { json(hit.code ?? 404, { error: hit.error }); return }
    const st = await fsp.stat(hit.abs).catch(() => null)
    if (!st || !st.isFile()) { json(404, { error: 'not found' }); return }
    json(200, { ok: true, mtime_ms: Math.round(st.mtimeMs), size: st.size })
    return
  }
  if (route === '/api/progress') {
    // Session tool cards (tool.call.toolview): live single-run progress while a
    // local sweep blocks its tool call. Read-only and workspace-fenced:
    // the card passes its sessionId (added to the toolview owner via the slot
    // register-inject hook) plus the run dir from the tool arguments it already
    // shows; progressFence resolves the session to its registered workspace and
    // keeps the run dir inside it.
    const fence = progressFence(ctx.workspaceRegistry, url.searchParams)
    if (fence.error) { json(fence.code, { error: fence.error }); return }
    if (!fence.runDir) { json(400, { error: 'runDir is required' }); return }
    json(200, { ok: true, ...progressPayload(fence.runDir) })
    return
  }
  if (route === '/api/progress-summary') {
    // Cross-batch aggregate over <project>/sweep/Round*/top ("3/5 batches done,
    // 120/360 sims, 240 pending"). Same workspace fence; the project root is
    // derived from a run dir or passed explicitly; local:false lets the client
    // omit the block quietly.
    const fence = progressFence(ctx.workspaceRegistry, url.searchParams)
    if (fence.error) { json(fence.code, { error: fence.error }); return }
    json(200, { ok: true, ...progressSummaryPayload({ runDir: fence.runDir, projectDir: fence.projectDir }) })
    return
  }
  if (route === '/api/progress-remote') {
    // Remote live progress for the batch_poll card (D-004): polls the batch's
    // own progress files on the remote host through the dsh-ssh exec funnel.
    // Same workspace fence as the local endpoints; the machine and remote dir
    // are resolved server-side from the run dir's .batch_job.json (written by
    // batch_submit) — the caller supplies nothing beyond the fenced runDir.
    // While the card's own batch_poll call is in flight, its callId param is
    // served from that call's published frames (core/pollframes.js via
    // progressRemote.js) — zero exec; a short single-flight cache keeps one
    // ssh exec per run dir per ~4 s however many cards poll otherwise;
    // failures answer 200 {unreachable} so the card keeps its last frame
    // instead of going blank.
    const fence = progressFence(ctx.workspaceRegistry, url.searchParams)
    if (fence.error) { json(fence.code, { error: fence.error }); return }
    if (!fence.runDir) { json(400, { error: 'runDir is required' }); return }
    // callId (optional): the card's own batch_poll call id — a store hit
    // answers from memory with zero exec (the fast path above).
    const callId = String(url.searchParams.get('callId') ?? '').trim()
    const payload = await progressRemotePayload(ctx, fence.runDir, callId)
    json(200, { ok: true, ...payload })
    return
  }
  if (route === '/api/dash-base') {
    // The report iframe's own origin (server/dashorigin.js): { origin, token }
    // for the client to compose <origin>/<token>/dash/<sessionId>/<reportId>/.
    // The token opens that listener and nothing else, and it reaches no one
    // but this same-origin read behind the web server's cookie auth. The
    // listener starts on first use. An https shell can embed a plain-http
    // frame only from a loopback bind (a potentially trustworthy origin);
    // any other https bind is mixed content, so say so instead of leaving a
    // blank frame.
    const loopback = /^(localhost|127\.0\.0\.1|::1|\[::1\])$/.test(String(ctx.webServer?.host ?? ''))
    if (ctx.webServer?.protocol === 'https:' && !loopback) {
      json(503, { error: 'the report viewer is unavailable on an https host bound to a non-loopback address (the viewer listener speaks plain http)' })
      return
    }
    const base = dashOrigin ? await dashOrigin.start() : { error: 'report viewer listener unavailable' }
    if (!base || base.error) { json(503, { error: base?.error ?? 'report viewer listener unavailable' }); return }
    json(200, { ok: true, origin: base.origin, token: base.token })
    return
  }
  if (route.startsWith('/dash/')) {
    // Retired on this origin: a sandboxed report document cannot load one
    // byte from the DSH origin (every request it makes is cross-site to the
    // web server's fence). The viewer lives on the plugin's own listener —
    // GET /api/dash-base — and the client composes that URL.
    json(404, { error: 'report documents are served from the plugin\'s own viewer origin (GET /api/dash-base for its origin and token)' })
    return
  }
  json(404, { error: `unknown route: ${route} (the console lives in the DSH client UI — see the "HarnessAMS" sidebar entry; the self-check/config funnel is POST /api/tool)` })
}
