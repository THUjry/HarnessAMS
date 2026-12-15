// Generic batch tools: the unified submit contract — every scheduler is a
// QUICK LAUNCH (stage the run dir, start the worker, verify startup, record
// the job file, return a non-terminal state) and all monitoring goes through
// batch_poll. Only the launch internals differ: LSF wraps the worker in bsub
// (bjobs verifies it), scheduler=ssh launches the guarded worker detached
// over ssh (nohup + markers + flock; the .worker_started marker verifies it),
// scheduler=local is the scheduler-less run — in-cluster a detached spawn on
// THIS host (batch_poll then reads the run directory's own files),
// out-of-cluster the same detached launch as ssh, straight on the login node
// (the remote single machine: no queue, no second hop). Which forms those are
// is the six-form table cluster_env × scheduler (core/settings.js
// SCHEDULE_FORMS). Scheduler semantics
// follow the project's working environment (cluster_env): out-of-cluster
// every remote operation crosses dsh-ssh; in-cluster bsub runs on THIS host
// (the official ctx.shell seam) and file "transfers" are local copies on the
// shared filesystem — scheduler=ssh still executes over ssh, on any other
// node. Nothing in this file names a simulator; a Spectre run is just a
// worker choice, and the worker tree comes from the workspace
// sim_scripts_dir (see ../batch.js).
//
// Scheduler consistency gate: a MODEL call's remote scheduler (ssh/lsf) must
// equal the project's settings.scheduler — the mismatched channel does not
// run in the configured environment. The gate is model-facing only (the
// pipeline's call id, not the hams-sim- internal funnel — the self-check's
// deliberate LSF->ssh fallback rides it).
//
// Abort contract (§3.7): every remote/local channel call here carries the
// turn's exec.signal (the session stop button), so an aborted call settles
// at once — but an ALREADY LAUNCHED worker is deliberately left alone
// (detached spawn/nohup'd block; markers + flock make re-runs idempotent).
// An aborted submit therefore means the remote state is uncertain; the tool
// descriptions tell the model how to re-verify before re-submitting.
// (covered by tests/batch.test.mjs — the scheduler matrix, wait_sec and abort
// groups)
//
// Background submit: a MODEL call's remote submit (scheduler lsf/ssh, and the
// out-of-cluster local login-node run) returns the host's typed job handle at once and runs staging, naming, the launch
// and the post-submit check as a ctx.jobs task — the host serializes one
// tool step's calls, so this is the only way independent submits overlap.
// The foreground keeps every LOCAL check (gates, pre-check, machine, worker
// and upload plan); the job file goes down in a provisional `submitting`
// state inside the jobs starter and is overwritten with the complete record
// (or a terminal `submit_failed` one) when the task settles. batch_poll
// bridges the provisional state with local file reads only. Every other
// caller — the hams-sim- funnel, the in-cluster scheduler=local, a host
// without a job registry — runs the same chain inline, unchanged. The task owns its
// cancellation signal: before the launch a cancel stops the submit, after
// it the launch runs to its record (a sent bsub never becomes an orphan).
// (covered by tests/batch.test.mjs — the background submit group)
//
// Background watcher: every model-initiated submit on a host with a job
// registry starts a second ctx.jobs task as soon as its job record is
// complete — the remote submit inside its own job body, the in-cluster
// local one after the spawn. The watcher reads the batch every WAIT_GAP_MS
// and its completion notice carries the verdict in batch_poll's own result
// shape, so the model keeps working and waits for it. A batch that fails a
// point while it keeps running hands itself over: the first watcher settles
// on that first failure and a successor watch reports the terminal verdict
// (two notices, both plain job settlements). batch_poll is the foreground
// wait: with a live watcher it waits on that watcher and makes no remote
// request of its own; without one (a host restart, override arguments, the
// funnel's inline submits) it polls by itself as before. A blocking poll is
// budgeted to the CURRENT turn (POLL_TURN_BUDGET_MIN): once the turn is
// older, the call fails and tells the model to wrap up — the watcher's
// notice resumes the work in a fresh turn. (covered by tests/batch.test.mjs —
// the background watcher and foreground budget groups)
//
// Cluster toolchain pins (§7.1): the project settings name the executables
// this channel launches on the cluster side by ABSOLUTE path —
// settings.remote_python (the worker interpreter) and settings.remote_spectre_cmd
// (the spectre executable the bundled worker drives). null = unpinned, the
// bare defaults apply. The pins bind every scheduler the same way, so the
// self-check (which enters through batch_submit) verifies exactly the pair a
// session later runs with.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { hostPython, NO_HOST_PYTHON, resolveDir } from '../channel/py.js'
import { callTool, resolveMachine, shq, buildChannel } from '../channel/remote.js'
import { readJsonTolerant } from '../lib/io.js'
import { defaultRemoteScriptsDir, remoteJoin, resolveRemoteDir, sanitizeRel } from '../lib/remotepath.js'
import { readRunProgress, totalFromConfig } from '../core/progress_files.js'
import { setPollFrame, deletePollFrame } from '../core/pollframes.js'
import {
  BgSubmitCancelled, clearLiveSubmit, isLiveSubmit, markLiveSubmit, withAliasSlot, withSubmitLock,
} from '../core/bgsubmit.js'
import { configPath, normalizePin, scheduleFormOf } from '../core/settings.js'
import { overlaySettingsAt } from '../core/reconcile.js'
import { anchorToolPath, resolveProjectTool } from '../core/project.js'
import { effectiveSessionId } from '../subagent.js'
import {
  DEFAULT_REMOTE_PYTHON, TERMINAL_POLL_STATES, buildSshCommand, buildSubmitCommand,
  classifyBjobsState, clearStaleRunState, collectRunFiles,
  nextSimDir, parseJobId, parsePollOutput, pluginAssets, pluginScripts,
  pollCommand, postSubmitCommand, readJob, scriptsRootWarning,
  startupLogName, startupTailCommand, submitScriptsRoot, templateUploadPlan, writeJob,
} from '../core/batch.js'
import { markScriptsSynced, scriptsSyncKey, scriptsSynced, scriptsTreeFingerprint } from '../core/scriptSync.js'
import { clearBatchWatch, getBatchWatch, registerBatchWatch, supersedeBatchWatch } from '../core/batchwatch.js'
import { readTimingConfig, readTimingConfigSync } from '../core/globalstore.js'
import limits from '../limits.js'

// The fixed light-result set a terminal poll pulls straight down (2026-11-23:
// poll absorbed fetch — no includes, no archive; raw psf/sp data stays remote
// by design, deep analysis runs on the host that holds it).
const AUTO_FETCH_FILES = ['sweep_progress.json', 'errlog.txt']

// run_dir against the calling session's project root: an absolute path passes
// through, a relative one joins the project (never the host process cwd); with
// no resolvable project the argument resolves exactly as before, so the
// project error still surfaces from the anchoring block below.
function runDirOf(ctx, exec, args) {
  const anchored = anchorToolPath(ctx.workspaceRegistry, effectiveSessionId(ctx, exec?.agent), args.project, args.run_dir)
  return resolveDir(anchored ?? args.run_dir)
}

// Runtime timing (all values sourced from ~/.dsh/harnessams.json timing.*_sec,
// converted to ms at the boundary; the defaults mirror globalstore.js). The
// re-poll gap shared by batch_poll's wait_sec loop and the background watcher
// (§4.1). watchCapMs is the background watcher's window: it retires with the
// latest counts when it ends, and the job itself runs on.
const TIMING_DEFAULTS = {
  waitGapMs: 5_000, bridgeGapMs: 1_000, secMs: 1000,
  watchCapMs: 1_200_000, turnBudgetMs: 1_200_000, tickBudgetMs: 30_000,
  waitSecCapSec: 600,
}
const timing = { ...TIMING_DEFAULTS, watchCapSec: 1200, turnBudgetSec: 1200 }
const testTimingOverrides = new Set()

export function setBatchTimingForTest(t = {}) {
  for (const k of Object.keys(TIMING_DEFAULTS)) {
    if (Number.isFinite(t[k]) && t[k] > 0) {
      timing[k] = t[k]
      testTimingOverrides.add(k)
    }
  }
}

// Apply the timing section from the global store (seconds -> ms). Values a
// test overrode stay untouched, so the seams hold across refreshes.
function applyTimingConfig(cfg) {
  const mapping = {
    waitGapMs: cfg.poll_gap_sec * 1000,
    bridgeGapMs: cfg.bridge_gap_sec * 1000,
    watchCapMs: cfg.watch_cap_sec * 1000,
    turnBudgetMs: cfg.poll_turn_budget_sec * 1000,
    tickBudgetMs: cfg.tick_budget_sec * 1000,
    waitSecCapSec: cfg.wait_sec_cap_sec,
  }
  for (const [k, v] of Object.entries(mapping)) {
    if (!testTimingOverrides.has(k) && Number.isFinite(v) && v > 0) timing[k] = v
  }
  timing.watchCapSec = cfg.watch_cap_sec
  timing.turnBudgetSec = cfg.poll_turn_budget_sec
}

export function loadBatchTimingSync() {
  applyTimingConfig(readTimingConfigSync())
}

export async function refreshBatchTiming() {
  applyTimingConfig(await readTimingConfig())
}

// Abortable gap for the wait loops (§3.7): sleeps up to `ms`, but wakes the
// moment `signal` aborts so the tool call settles at once when the session
// stop fires mid-wait (an aborted poll is read-only — nothing to clean up;
// an aborted submit's guidance lives in the tool description).
function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (!signal) { setTimeout(resolve, ms); return }
    if (signal.aborted) { resolve(); return }
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(t); resolve() }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// The wait_sec loop shared by the local and remote poll branches (§4.1):
// re-tick every poll gap until a terminal state or the deadline, the LAST
// frame winning; a §3.7 abort wakes the gaps at once (polling is read-only —
// nothing to clean up). `waitSec` 0 keeps the single-snapshot contract.
// `gapMs` overrides the cadence for ticks that cost no remote call.
async function pollUntilTerminal({ waitSec, signal, isTerminal, tick, gapMs = timing.waitGapMs }) {
  const deadline = Date.now() + waitSec * timing.secMs
  let frame
  for (;;) {
    frame = await tick()
    if (!waitSec || isTerminal(frame)) break
    const remain = deadline - Date.now()
    if (remain <= 0) break
    await sleepAbortable(Math.min(gapMs, remain), signal)
    if (signal?.aborted) break
  }
  return frame
}

// A watcher gives up on a batch it could not read this many checks running.
const WATCH_MAX_FAILED_CHECKS = limits.watch_max_failed_checks

// The configured watch window in whole seconds (the notice text and the tool
// descriptions carry it; the timer uses timing.watchCapMs).
const watchCapSec = () => timing.watchCapSec


// Turn starts, by session id: `batchTools` subscribes to the host's
// session/event stream once (the dsh-tool-jobs precedent) and notes every
// turn/start, so batch_poll can measure the age of the CURRENT turn. A
// session this plugin never saw a turn/start for (a plain tool embed, a
// session loaded mid-turn) has no entry and the budget fails open.
const turnStarts = new Map()

function noteTurnStart(session, event) {
  if (event?.type !== 'turn/start') return
  const id = session?.id
  if (typeof id === 'string' && id) turnStarts.set(id, Date.now())
}

// Test seam: reset the recorded turn starts between cases.
export function resetBatchTurnBudgetForTest() { turnStarts.clear() }

// The session-level scan-size ceiling (§4.1): the calling session's
// "Max points per scan" field, defaulting to 100. Fail-open — a missing
// session entry or an unreadable store never blocks a submit. `projectPath`
// is the session-resolved project root (§2.1: no walk-up from run_dir).
const DEFAULT_MAX_POINTS_PER_SCAN = limits.default_max_points_per_scan

async function maxPointsPerScan(projectPath, sessionId) {
  try {
    if (!sessionId) return DEFAULT_MAX_POINTS_PER_SCAN
    if (!projectPath) return DEFAULT_MAX_POINTS_PER_SCAN
    const { readSessionConfigs } = await import('../core/project.js')
    const store = await readSessionConfigs(projectPath)
    const v = store.sessions?.[sessionId]?.max_points_per_scan
    return Number.isInteger(v) && v > 0 ? v : DEFAULT_MAX_POINTS_PER_SCAN
  } catch {
    return DEFAULT_MAX_POINTS_PER_SCAN
  }
}

// The calling session's confirmed check table (its sessions.json entry) —
// what the submit-side pre-check takes as its `check_params` argument. A
// session that has not confirmed one yields undefined: the engine then runs
// on its built-in defaults. Fail-open like the scan-size ceiling above;
// `projectPath` is the session-resolved project root.
async function sessionCheckParams(projectPath, sessionId) {
  try {
    if (!sessionId || !projectPath) return undefined
    const { readSessionConfigs } = await import('../core/project.js')
    const store = await readSessionConfigs(projectPath)
    const table = store.sessions?.[sessionId]?.check_params
    return table && typeof table === 'object' ? table : undefined
  } catch {
    return undefined
  }
}

// The suite's own Spectre worker (ships with SmartAnaSim): the only worker
// the remote_spectre_cmd pin is passed to — custom workers keep their own
// argument contract.
const BUNDLED_SPECTRE_WORKER = 'spectre/spectre_sweep_worker.py'

// The interpreter that runs one worker: a per-call remote_python (which must
// be an absolute path too — a bare name resolves through whatever PATH the
// shell startup chain left behind, the 2026-11-24 incident) > the project's
// remote_python pin > the `fallback` (python3 remote; on this host the python
// the SmartAnaSim plugin resolves — never a bare name of our own).
function resolvePython(argValue, settings, fallback) {
  if (argValue != null && argValue !== '') {
    const p = normalizePin(String(argValue), 'remote_python')
    if (p.error) throw new Error(p.error)
    return p.value
  }
  return settings.remote_python || fallback
}

// The pinned spectre reaches the BUNDLED worker as `--spectre-cmd` (its own
// argument contract); a worker_args entry the caller wrote always wins.
function withSpectrePin(workerRel, workerArgs, settings) {
  const args = (workerArgs || []).map(String)
  if (!workerRel || workerRel !== BUNDLED_SPECTRE_WORKER || !settings.remote_spectre_cmd) return args
  if (args.some((a) => a === '--spectre-cmd' || a.startsWith('--spectre-cmd='))) return args
  return [...args, '--spectre-cmd', settings.remote_spectre_cmd]
}

function underRoot(root, candidate) {
  return candidate === root || candidate.startsWith(root + '/')
}

// A worker name is scripts-root relative (`spectre/spectre_sweep_worker.py`
// for the bundled one), so a bare file name misses even when the tree is
// right. On a miss, look the base name up inside the tree: naming the path the
// caller meant is actionable, while pointing at sim_scripts_dir is not.
function suggestWorkerRel(root, rawWorker) {
  const base = path.posix.basename(String(rawWorker).replace(/\\/g, '/'))
  if (!base || base === '.' || base === '..') return null
  const skip = new Set(['node_modules', '.git', '__pycache__'])
  const queue = ['']
  let budget = 4000
  while (queue.length && budget-- > 0) {
    const rel = queue.shift()
    let entries
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) queue.push(childRel)
      } else if (entry.isFile() && entry.name === base) {
        return childRel
      }
    }
  }
  return null
}

// One wording for both launch paths: keep the miss on record, then either name
// the path found in the tree (bare-name slip) or question the root itself.
function missingWorkerMessage(rel, root, rawWorker, fixScriptsRoot) {
  const head = `worker script not found under the project sim_scripts_dir: ${rel}`
  const suggestion = suggestWorkerRel(root, rawWorker)
  return suggestion
    ? `${head} — a worker name is relative to that root; did you mean "${suggestion}"?`
    : `${head} (${fixScriptsRoot})`
}

// scheduler=local, in-cluster: spawn the worker on THIS host detached (stdio to
// .batch_local.out/.err inside the run directory), record the same job file,
// and return immediately — the model then batch_poll's the run directory
// (wait_sec for the blocking wait; the session card live-updates off the same
// files). The worker carries its own global budget, so a forgotten run still
// terminates by itself. The same toolchain pins as the remote schedulers
// (§7.1) apply here: the pinned interpreter spawns the worker, the pinned
// spectre rides as --spectre-cmd for the bundled worker. (Out-of-cluster,
// scheduler=local is the login-node run and takes the remote chain below.)
async function submitLocal(args, runDir, settings, projectPath, signal, pythonFallback) {
  // §3.7: abort before the spawn cancels the launch; once spawned the
  // worker is a detached orphan by design (same ruling as the ssh nohup
  // launch) — the job file still lands so a later poll can attach.
  if (signal?.aborted) throw new Error('aborted before the local worker was spawned')
  const rawWorker = String(args.worker)
  if (rawWorker.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawWorker)) {
    throw new Error('scheduler=local needs a scripts-root-relative worker (e.g. "spectre/spectre_sweep_worker.py"), not an absolute path')
  }
  const rel = sanitizeRel(rawWorker)
  const scriptsRoot = submitScriptsRoot(args.sim_scripts_dir, projectPath)
  const workerAbs = path.join(scriptsRoot, ...rel.split('/'))
  if (!fs.existsSync(workerAbs)) {
    throw new Error(missingWorkerMessage(rel, scriptsRoot, rawWorker,
      'set workspace.sim_scripts_dir in the project\'s .harnessams/workspace_config.json '
      + 'to the SmartAnaSim scripts directory, or pass sim_scripts_dir'))
  }
  // Pre-flight the same template/config contract the remote uploader checks —
  // nothing is uploaded, but a bad run directory should fail before a worker
  // process ever starts.
  let sweepConfig = null
  try { sweepConfig = JSON.parse(fs.readFileSync(path.join(runDir, 'sweep_config.json'), 'utf8')) } catch { sweepConfig = null }
  templateUploadPlan(runDir, collectRunFiles(runDir, args.files), sweepConfig)

  const python = resolvePython(args.remote_python, settings, pythonFallback)
  if (!python) throw new Error(`cannot start the local worker: ${NO_HOST_PYTHON}`)
  const workerArgs = withSpectrePin(rel, args.worker_args, settings)
  if (!workerArgs.includes('--work-dir')) workerArgs.push('--work-dir', runDir)
  // A re-run into this directory opens on its own state: the previous run's
  // progress file, errlog and start marker go first — its point receipts too
  // under overwrite — the same clean slate the remote launches run.
  clearStaleRunState(runDir, { overwrite: args.overwrite === true })
  const out = fs.openSync(path.join(runDir, '.batch_local.out'), 'a')
  const err = fs.openSync(path.join(runDir, '.batch_local.err'), 'a')
  let child
  try {
    child = spawn(python, [workerAbs, ...workerArgs], {
      cwd: runDir,
      detached: true,
      stdio: ['ignore', out, err],
      env: { ...process.env, PYTHONUTF8: '1' },
      windowsHide: true,
    })
  } finally {
    fs.closeSync(out)
    fs.closeSync(err)
  }
  // A process that cannot even be spawned (no python on PATH) reports through
  // an asynchronous 'error' event — without a listener that event is an
  // uncaught exception in the host. Settle it here and fail the submit before
  // any job file exists for a poll to read.
  const spawnError = await new Promise((resolve) => {
    child.once('error', resolve)
    child.once('spawn', () => resolve(null))
  })
  if (spawnError) throw new Error(`cannot start the local worker (interpreter ${python}): ${spawnError.message}`)
  child.unref()
  const job = {
    machine_id: null,
    machine_name: null,
    remote_root: null,
    remote_dir: null,
    scripts_dir: null,
    worker: workerAbs,
    worker_args: workerArgs,
    job_id: `local-${Date.now()}`,
    queue: null,
    remote_python: python,
    scheduler: 'local',
    pid: child.pid ?? null,
    submitted_at: new Date().toISOString(),
    total_points: totalFromConfig(runDir),
  }
  writeJob(runDir, job)
  return {
    ok: true,
    job_id: job.job_id,
    state: 'running',
    scheduler: 'local',
    run_dir: runDir,
    pid: job.pid,
    warnings: [],
    job_file: path.join(runDir, '.batch_job.json'),
    output: '',
  }
}

// ---- the model-facing poll result (§4.1) ----
//
// batch_poll answers with ONE verdict line: a green 32-point sweep's point
// list runs to ~7k characters and its only news is "32 succeeded", and every
// later step of the session re-reads it — so the per-point detail is not
// repeated into the model's context. The result stays a JSON object because
// the session progress card parses it (client cardResultOf): the card's
// fields ride along, and a wrong frame adds what explains it — the first
// non-success point and a path to the errlog. The full per-point records are
// read from the run directory's sweep_progress.json.

// The frame fields the progress card reads off the result; no other field of
// a poll frame reaches the model (the card's live frames keep their own
// per-point digest, core/pollframes.js).
const POLL_RESULT_FIELDS = ['state', 'job_state', 'total', 'completed', 'succeeded', 'failed', 'pending',
  'simulator', 'compute_node', 'updated_at']

// Poll states that are still in flight: everything but the terminal set and
// `unknown`.
const RUNNING_POLL_STATES = new Set(['submitting', 'queued', 'running', 'pending'])

// The verdict line of a frame — the first rule that matches wins, a frame
// matching none is `Unknown at <time>`. `<time>` is this host's clock at the
// observation: the progress file's updated_at is the executing node's clock,
// and two machines' clocks do not testify for each other.
const POLL_VERDICT_RULES = [
  { when: (f) => f.total > 0 && f.succeeded === f.total, line: (f, at) => `All success at ${at}` },
  // any other settled frame: the counts first, the explaining entry and the
  // errlog path follow in the result
  { when: (f) => TERMINAL_POLL_STATES.has(f.state), wrong: true,
    line: (f, at) => `Wrong at ${at}: ${f.succeeded}/${f.total ?? '?'} success` },
  { when: (f) => RUNNING_POLL_STATES.has(f.state),
    line: (f, at) => `${f.state[0].toUpperCase()}${f.state.slice(1)}: ${f.completed}/${f.total ?? '?'} at ${at}` },
]

// This host's clock, ISO to the second with the local offset.
function localStamp(d = new Date()) {
  const p2 = (n) => String(n).padStart(2, '0')
  const offset = -d.getTimezoneOffset()
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
    + `T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
    + `${offset < 0 ? '-' : '+'}${p2(Math.trunc(Math.abs(offset) / 60))}:${p2(Math.abs(offset) % 60)}`
}

function pickFields(frame, keys) {
  return Object.fromEntries(keys.filter((k) => frame[k] !== undefined).map((k) => [k, frame[k]]))
}

// The verdict of one frame, plus — on a wrong frame only — what explains it:
// `points` holds the first non-success point (omitted when the frame carries
// none, e.g. a worker that died before its first point), `errlog` is a path
// the model can read or 'none' (a point-level failure keeps its reason in the
// entry's error field and writes no errlog), and `errlog_tail` is the tail
// the card shows in its warn block.
function verdictOf(frame, { first = null, errlog = 'none' } = {}) {
  const at = localStamp()
  const rule = POLL_VERDICT_RULES.find((r) => r.when(frame))
  const verdict = rule ? rule.line(frame, at) : `Unknown at ${at}`
  if (!rule?.wrong) return { verdict }
  return {
    verdict,
    ...(first ? { points: [first] } : {}),
    errlog,
    ...(frame.errlog_tail ? { errlog_tail: frame.errlog_tail } : {}),
  }
}

// The first point not recorded as a plain `success` — the worker's other
// words (partial / failure / timeout / error), or the pending point a dead
// worker left behind. Null when there is none.
function firstWrong(points) {
  return (Array.isArray(points) ? points : [])
    .find((p) => p && typeof p === 'object' && p.status !== 'success') ?? null
}

// The worker's own points[] out of a local sweep_progress.json, null when the
// file is absent or unreadable.
function localProgressPoints(runDir) {
  const points = readJsonTolerant(path.join(runDir, 'sweep_progress.json'))?.points
  return Array.isArray(points) ? points : null
}

// One local poll frame from the run directory's own files (the shared ladder
// in progress_files.js). No ssh: local runs write everything into run_dir.
// The ladder also knows whether the local worker is still alive — a dead one
// is a FAILED frame (startup death / mid-run), so a blocking wait never
// spends wait_sec on a corpse. The frame carries the worker's points[] as
// written and the file its errlog tail came from; both feed the wrong-frame
// detail of the result (verdictOf) and neither reaches the model whole.
function localPollFrame(runDir) {
  const p = readRunProgress(runDir)
  if (!p.local) {
    return { state: 'unknown', job_state: 'local', completed: 0, total: null, points: null }
  }
  const state = p.status === 'completed' ? 'completed'
    : p.status === 'failed' ? 'failed'
      : p.source === 'config' ? 'pending' : 'running'
  // Failure detail: the worker's own errlog.txt (its startup-error classes),
  // else — on a failed frame — the spawn-level stderr .batch_local.err (bad
  // arguments, a missing import, a traceback), so a dead worker explains
  // itself in the payload instead of leaving "running" behind.
  const tail = (file) => {
    try {
      return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-5).join('\n') || null
    } catch { return null /* not written yet */ }
  }
  const errlog = [path.join(runDir, 'errlog.txt')]
    .concat(state === 'failed' ? [path.join(runDir, '.batch_local.err')] : [])
    .map((file) => ({ file, tail: tail(file) }))
    .find((e) => e.tail) ?? null
  return {
    state,
    job_state: 'local',
    completed: p.completed,
    total: p.total,
    succeeded: p.succeeded,
    failed: p.failed,
    pending: p.pending,
    simulator: p.simulator,
    compute_node: p.compute_node,
    updated_at: p.updated_at,
    errlog_tail: errlog ? errlog.tail : null,
    errlog_file: errlog ? errlog.file : null,
    points: localProgressPoints(runDir),
  }
}

// ---- what one poll reads, and the background watcher ----
//
// pollTargetOf resolves, once per job record, where a poll reads: the run
// directory itself (in-cluster scheduler=local) or the remote batch dir. The
// tool's own wait loop and the background watcher both run it — `tick`
// yields one frame, `settle` turns a frame into the model-facing result (a
// terminal frame pulls the light files down and explains a wrong one).
async function pollTargetOf({
  ctx, args = {}, job, settings, runDir, jobId, scheduler, signal = null, warnings = [],
}) {
  if (scheduler === 'local' && job?.cluster_env !== 'out-of-cluster') {
    // In-cluster local submission: the run directory IS the truth — read the
    // shared ladder (sweep_progress.json -> .worker_started ->
    // .batch_job.json -> sweep_config.json), no ssh.
    // (An out-of-cluster scheduler=local job — the login-node run — is a
    // remote batch like ssh: it takes the remote target below.)
    return {
      chain: 'local', scheduler: 'local', remoteDir: null,
      tick: () => localPollFrame(runDir),
      settle: async (frame) => ({
        ok: true,
        ...verdictOf(frame, { first: firstWrong(frame.points), errlog: frame.errlog_file ?? 'none' }),
        job_id: jobId,
        run_dir: runDir,
        scheduler: 'local',
        ...pickFields(frame, POLL_RESULT_FIELDS),
        ...(warnings.length ? { warnings } : {}),
      }),
    }
  }
  // Remote-side channel mirrors the submit matrix: an in-cluster LSF job
  // (no machine in the job file) polls locally — bjobs and the progress
  // files live on this host's shared filesystem; everything else polls
  // over ssh on the job's machine — the detached launches (ssh, and the
  // out-of-cluster local run) read the progress files there. cluster_env
  // falls back to the session-project settings (AGENTS.md-overlaid, §2.3).
  const inCluster = (job?.cluster_env ?? settings.cluster_env) === 'in-cluster'
  const sshExec = scheduler !== 'lsf' || !inCluster
  let target
  if (!sshExec) {
    const root = String(args.remote_root || job?.remote_root || '').trim().replace(/\\/g, '/')
    if (!root || !root.startsWith('/')) {
      throw new Error('remote_root is required (the absolute shared-filesystem root — pass it or re-submit so the job file records it)')
    }
    target = { alias: null, remoteRoot: root }
  } else {
    const machineId = args.machine_id || job?.machine_id || undefined
    target = await resolveMachine(ctx, machineId, args.remote_root || job?.remote_root)
  }
  const channel = buildChannel(ctx, { alias: target.alias, inCluster, signal })
  const remoteDir = resolveRemoteDir(target.remoteRoot, args.remote_dir || job?.remote_dir)
  const command = pollCommand({ remoteDir, jobId, scheduler })
  return {
    chain: 'remote', scheduler, remoteDir,
    tick: async () => {
      const r = await channel.exec(command, { timeoutMs: 30_000 })
      if (!r.ok) throw new Error(`poll failed: ${(r.stderr || r.stdout || r.text).slice(0, 800)}`)
      return parsePollOutput(r.stdout, { total: job?.total_points })
    },
    settle: (frame) => remoteSettle({ channel, runDir, remoteDir, jobId, scheduler, frame, warnings }),
  }
}

// The terminal half of a remote poll — absorb the old fetch: pull the light
// result files straight down per file (existence probed once, no archive).
// The probe must tolerate MISSING files: ls exits 2 when any listed name
// is absent (errlog.txt only exists on a failed run — the green-run norm),
// and that nonzero exit used to skip the whole fetch, so sweep_progress.json
// never landed locally on a clean run. The trailing true keeps the exit code
// 0; stdout still lists only what exists.
async function fetchLightFiles(channel, remoteDir, runDir) {
  const fetched = []
  const probe = await channel.exec(
    `cd ${shq(remoteDir)} && ls -1 ${AUTO_FETCH_FILES.map(shq).join(' ')} 2>/dev/null; true`,
    { timeoutMs: 30_000 })
  if (!probe.ok) return fetched
  for (const name of String(probe.stdout || '').split(/\r?\n/).map((s) => s.trim())) {
    if (!AUTO_FETCH_FILES.includes(name)) continue
    const dl = await channel.download(remoteJoin(remoteDir, name), path.join(runDir, name))
    if (dl.ok) fetched.push(name)
  }
  return fetched
}

// The tail of the startup log of a batch that failed before its first
// point. errlog.txt holds the worker's own startup-error classes; a worker
// that died before it could write one (a broken import, bad arguments)
// explains itself only in the LSF job's stderr or the detached launch's log
// — the in-cluster local poll reads .batch_local.err for the same reason.
// Best-effort: a log that cannot be read adds nothing.
async function startupTail(channel, remoteDir, scheduler) {
  const name = startupLogName(scheduler)
  try {
    const r = await channel.exec(startupTailCommand(remoteDir, name), { timeoutMs: 30_000 })
    if (!r.ok) return null
    const tail = String(r.stdout ?? '').trim().slice(-600)
    return tail ? { name, tail } : null
  } catch {
    return null
  }
}

// The model-facing result of one remote frame — the shape batch_poll and
// the watcher's completion notice share.
async function remoteSettle({ channel, runDir, remoteDir, jobId, scheduler, frame, warnings }) {
  const terminal = TERMINAL_POLL_STATES.has(frame.state)
  const fetched = terminal ? await fetchLightFiles(channel, remoteDir, runDir) : []
  // The explaining entry of a wrong frame: off the pulled-down progress
  // file (the entry as the worker wrote it), else off the frame digest.
  const first = (fetched.includes('sweep_progress.json') ? firstWrong(localProgressPoints(runDir)) : null)
    ?? firstWrong(frame.points)
  // A pulled-down errlog is a local path to hand over; one the fetch
  // did not bring names its remote place; no errlog at all is 'none'.
  const errlog = fetched.includes('errlog.txt') ? path.join(runDir, 'errlog.txt')
    : frame.errlog_tail ? remoteJoin(remoteDir, 'errlog.txt') : 'none'
  // A batch that failed before its first point adds its startup log's tail.
  const startup = terminal && frame.state === 'failed' && frame.completed === 0
    ? await startupTail(channel, remoteDir, scheduler)
    : null
  return {
    ok: true,
    ...verdictOf(frame, { first, errlog }),
    job_id: jobId,
    remote_dir: remoteDir,
    scheduler,
    ...pickFields(frame, POLL_RESULT_FIELDS),
    ...(startup ? { startup_log: remoteJoin(remoteDir, startup.name), startup_log_tail: startup.tail } : {}),
    ...(warnings.length ? { warnings } : {}),
  }
}

// The watcher's job body (see the header note). Its output ring holds
// exactly one payload — the settled one — because the completion notice
// inlines the ring (up to 2048 bytes); the live counts ride the progress
// line. Every settle is a statement about the WATCH, never about the job:
// `completed` for a verdict and for the end of the window alike, `failed`
// only when the watcher itself lost the batch.
//
// `reportFirstFailure` splits a failing batch into two notices: this watch
// settles on the first failed point while the batch keeps running (the
// current frame in poll shape — no file pull), and a successor watch, started
// after this one leaves its registry slot, reports the terminal verdict. A
// green batch keeps its single notice.
async function runBatchWatch({
  ctx, jobs, exec, handle, signal, watch, runDir, job, settings, reportFirstFailure = false,
}) {
  let target
  try {
    target = await pollTargetOf({
      ctx, job, settings, runDir, jobId: job.job_id, scheduler: job.scheduler, signal,
    })
  } catch (e) {
    const detail = `watch lost: ${String(e?.message ?? e)} — the job is unaffected; batch_poll or ssh_exec to verify`
    handle.append(`${detail}\n`)
    return { status: 'failed', detail }
  }
  const startedAt = Date.now()
  let failedChecks = 0
  for (;;) {
    let frame
    try {
      frame = await target.tick()
      failedChecks = 0
    } catch (e) {
      failedChecks += 1
      if (failedChecks < WATCH_MAX_FAILED_CHECKS) {
        await sleepAbortable(timing.waitGapMs, signal)
        if (signal.aborted) break
        continue
      }
      const detail = `watch lost after ${failedChecks} failed checks: ${String(e?.message ?? e)} `
        + '— the job is unaffected; batch_poll or ssh_exec to verify'
      handle.append(`${detail}\n`)
      return { status: 'failed', detail }
    }
    watch.frame = frame
    handle.updateProgress(`${frame.state}: ${frame.completed}/${frame.total ?? '?'}`)
    if (TERMINAL_POLL_STATES.has(frame.state)) {
      watch.result = await target.settle(frame)
      handle.append(`${JSON.stringify(watch.result, null, 2)}\n`)
      return { status: 'completed', detail: watch.result.verdict }
    }
    if (reportFirstFailure && frame.state === 'running' && Number(frame.failed) > 0
      && !signal.aborted && getBatchWatch(runDir) === watch) {
      // The first failed point of a batch that keeps running: settle this
      // watch on the current frame (the poll shape, no file pull), leave the
      // registry slot BEFORE the successor registers (registerBatchWatch
      // would otherwise cancel its own predecessor), then hand over. A
      // successor the registry refuses (owner limit) leaves the batch to
      // batch_poll — the notice says so. Ownership is re-checked here: a
      // watcher superseded mid-tick (a newer submit took the run directory)
      // must never hand over — its successor would cancel that submit's own
      // watcher.
      watch.result = await target.settle(frame)
      clearBatchWatch(runDir, watch)
      const successor = startBatchWatch({
        ctx, jobs, exec, runDir, job, settings, reportFirstFailure: false,
      })
      handle.append(`${JSON.stringify(watch.result, null, 2)}\n`)
      const detail = `first failure at ${frame.completed}/${frame.total ?? '?'} — the batch keeps running`
        + (successor ? '' : '; poll for the verdict')
      return { status: 'completed', detail }
    }
    const left = timing.watchCapMs - (Date.now() - startedAt)
    if (left <= 0) {
      // The window is over and the batch is still running: not a failure
      // and not a verdict on the job. Whether to keep waiting or to stop it
      // is the model's call, so the notice says so and names both handles.
      const stop = job.scheduler === 'lsf'
        ? `ssh_exec: bkill ${job.job_id}`
        : `ssh_exec: kill the worker, its pid is in ${job.remote_dir}/.worker_started`
      watch.result = {
        ...await target.settle(frame),
        hint: `the ${watchCapSec()}-second watch window is over and the job keeps running — `
          + `keep waiting with batch_poll {run_dir, wait_sec} or stop it as you judge (${stop})`,
      }
      handle.append(`${JSON.stringify(watch.result, null, 2)}\n`)
      return {
        status: 'completed',
        detail: `watch window over after ${watchCapSec()} s: ${watch.result.verdict} — the job keeps running`,
      }
    }
    await sleepAbortable(Math.min(timing.waitGapMs, left), signal)
    if (signal.aborted) break
  }
  // cancelled: a newer submit took the run directory, or the job was killed
  const reason = String(signal.reason ?? 'watcher cancelled')
  handle.append(`watcher cancelled (${reason}) — it reports nothing about the batch\n`)
  return { status: 'killed', detail: reason }
}

// Start the watcher of one submitted batch: a ctx.jobs task owned like the
// submit itself (same owner, same tool call). Returns the watcher, or null
// when the registry refused it (owner limit, owner gone) — the batch runs on
// and batch_poll monitors the plain way. `reportFirstFailure` marks the
// submission's own watcher (see runBatchWatch); its successor reports only
// the terminal verdict.
function startBatchWatch({ ctx, jobs, exec, runDir, job, settings, reportFirstFailure = false }) {
  const watch = {
    id: null, jobId: job.job_id, remoteDir: job.remote_dir ?? null,
    frame: null, settled: false, result: null, done: null,
    cancel: () => {},
  }
  try {
    watch.id = jobs.start({
      kind: 'batch_watch',
      label: `${path.basename(job.remote_dir || runDir)} (${job.job_id})`,
      ...(exec?.agent?.id ? { owner: exec.agent.id } : {}),
      toolCall: { callId: exec.callId, rootCallId: exec?.rootCallId },
      run(handle) {
        const controller = new AbortController()
        watch.cancel = (reason) => {
          if (!controller.signal.aborted) controller.abort(reason || 'background job killed')
        }
        // committed here, synchronously with the job: a poll that reads the
        // complete job record always finds the watcher right behind it
        registerBatchWatch(runDir, watch)
        const done = runBatchWatch({
          ctx, jobs, exec, handle, signal: controller.signal, watch, runDir, job, settings,
          reportFirstFailure,
        }).then((outcome) => {
          watch.outcome = outcome
          return outcome
        }).catch((e) => ({
          status: 'failed',
          detail: `watch lost: ${String(e?.message ?? e)} — the job is unaffected`,
        }))
        watch.done = done.finally(() => {
          watch.settled = true
          // a terminal verdict stays cached for the polls that follow (the
          // batch cannot change until a new submit supersedes it); everything
          // else — the end of the window, a lost or cancelled watch — leaves
          // nothing for a poll to reuse
          if (!watch.result || !TERMINAL_POLL_STATES.has(watch.result.state)) {
            clearBatchWatch(runDir, watch)
          }
        })
        return { cancel: (reason) => watch.cancel(reason), done: watch.done }
      },
    })
    return watch
  } catch {
    // the registry refused it: nothing runs under this watcher
    clearBatchWatch(runDir, watch)
    watch.cancel('the job registry refused the watcher')
    return null
  }
}

// batch_poll while the submit's watcher is live (or settled on a terminal
// verdict): the call waits on the watcher — no remote request of its own.
// The watcher's latest frame is re-published under this call's id for the
// card; a terminal frame is handed out in its explained form; a watcher that
// was lost, cancelled, or retired at the end of its window yields null, so
// the caller polls by itself.
async function waitOnWatch(watch, { waitSec, signal, callId, runDir, job }) {
  const deadline = Date.now() + waitSec * timing.secMs
  const seed = {
    state: 'submitted', job_state: 'submitted',
    total: Number(job?.total_points) || totalFromConfig(runDir) || 0,
    completed: 0, succeeded: 0, failed: 0,
  }
  const publish = (frame) => { if (callId) setPollFrame(callId, runDir, frame) }
  try {
    publish(watch.frame ?? seed)
    // A snapshot still reads the batch once: until the watcher's first frame
    // lands the wait goes on whatever wait_sec says, bounded by one check's
    // own budget — then the caller polls by itself.
    const firstFrameBy = Date.now() + timing.tickBudgetMs
    for (;;) {
      if (watch.settled) return watch.result
      // a frame that just turned terminal gets its explained form: the
      // watcher's own settle is already running
      if (watch.frame && TERMINAL_POLL_STATES.has(watch.frame.state) && !signal?.aborted) {
        publish(watch.frame)
        await watch.done
        return watch.result
      }
      const remain = deadline - Date.now()
      if (signal?.aborted || (remain <= 0 && watch.frame)) break
      if (!watch.frame && Date.now() >= firstFrameBy) break
      const gap = remain > 0 ? Math.min(remain, timing.bridgeGapMs) : timing.bridgeGapMs
      await Promise.race([watch.done ?? new Promise(() => {}), sleepAbortable(gap, signal)])
      if (watch.frame) publish(watch.frame)
    }
    if (!watch.frame) return null
    const frame = watch.frame
    return {
      ok: true,
      ...verdictOf(frame),
      job_id: watch.jobId,
      ...(watch.remoteDir ? { remote_dir: watch.remoteDir } : { run_dir: runDir }),
      scheduler: job?.scheduler,
      ...pickFields(frame, POLL_RESULT_FIELDS),
      hint: 'the background watcher keeps monitoring this batch and reports the verdict when it '
        + 'settles — no further poll needed',
    }
  } finally {
    // the store entry dies with the call: settled cards fall back to the
    // endpoint's own poll
    if (callId) deletePollFrame(callId)
  }
}

// ---- remote submit chain: the segments the inline and background paths share ----
//
// Both compose the SAME helpers below — the command strings and error texts
// are the contract — only the order differs: the inline path names the batch
// dir first, the background task stages the scripts tree first, inside the
// naming critical section (core/bgsubmit.js), and places the dir with an
// explicit mkdir so the next submit's listing already sees it.

// The host job registry through ctx.get — the one cordis channel that reads
// a service WITHOUT an inject declaration (a static inject would leave this
// plugin PENDING in compositions without jobs). null on a host without one:
// such a host runs every submit inline.
function jobsRegistry(ctx) {
  try {
    const jobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : null
    return jobs && typeof jobs.start === 'function' ? jobs : null
  } catch { /* undeclared-read proxies / hand-rolled embeds: no registry here */ }
  return null
}

// All-local resolution once the machine is known: nothing here touches the
// remote side, so both paths run it in the foreground and a wrong scripts
// root, a missing worker or a template/config mismatch fails before anything
// is staged.
function planRemoteSubmit(args, runDir, projectPath, target, settings, remotePython) {
  // sync_scripts, three states: false never stages the tree, true stages it
  // now whatever the sync marker says, omitted stages it once per (machine,
  // remote scripts root) until the local tree changes (core/scriptSync.js).
  const syncMode = args.sync_scripts === false ? 'off'
    : args.sync_scripts === true ? 'force' : 'auto'
  const rawScripts = args.remote_scripts_dir
    || defaultRemoteScriptsDir(target.remoteRoot)
  const scriptsRoot = rawScripts.startsWith('/') ? rawScripts.replace(/\/+$/, '')
    : resolveRemoteDir(target.remoteRoot, rawScripts)
  if (syncMode !== 'off' && !underRoot(target.remoteRoot, scriptsRoot)) {
    throw new Error(`remote_scripts_dir must be under the remote workspace when syncing scripts: ${scriptsRoot}`)
  }

  let remoteWorker
  let workerRel = null
  const workerRaw = String(args.worker)
  if (workerRaw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(workerRaw)) {
    remoteWorker = workerRaw.replace(/\\/g, '/')
  } else {
    workerRel = sanitizeRel(workerRaw)
    // Project-anchored like the upload root below: resolving a relative
    // workspace.sim_scripts_dir against runDir went looking in the run tree.
    const localWorkerRoot = submitScriptsRoot(args.sim_scripts_dir, projectPath)
    const localWorker = path.join(localWorkerRoot, ...workerRel.split('/'))
    if (!fs.existsSync(localWorker)) {
      throw new Error(missingWorkerMessage(workerRel, localWorkerRoot, workerRaw,
        `fix workspace.sim_scripts_dir in ${configPath(path.resolve(projectPath))} — hand-edit it, the `
        + 'Overview settings table and the harnessams_selfcheck settings argument cannot write the workspace '
        + 'section — or pass sim_scripts_dir'))
    }
    remoteWorker = remoteJoin(scriptsRoot, workerRel)
  }
  const workerArgs = withSpectrePin(workerRel, args.worker_args, settings)

  const sweepConfig = readJsonTolerant(path.join(runDir, 'sweep_config.json'))
  const files = templateUploadPlan(runDir,
    collectRunFiles(runDir, args.files), sweepConfig)
  const scriptsRootLocal = syncMode === 'off' ? null : submitScriptsRoot(args.sim_scripts_dir, projectPath)
  return {
    syncMode,
    scriptsRoot,
    scriptsRootLocal,
    // the sync marker's home, key and the digest of the local tree as it stands now
    projectPath,
    syncKey: scriptsSyncKey(target.alias, scriptsRoot),
    fingerprint: scriptsRootLocal ? scriptsTreeFingerprint(scriptsRootLocal) : null,
    remoteWorker,
    workerArgs,
    remotePython,
    files,
    queue: args.queue || 'normal',
    jobName: args.job_name || `hams-${path.basename(runDir)}`,
  }
}

// Auto Sim<N>_<YYYYMMDD>_batch<M> under <remote_root>/RawResults (§4.2,
// 2026-11-21): list once and pick the next free name per the convention. The
// root itself is probed strictly; a missing RawResults/ subdir is fine (empty
// list -> Sim0_..._batch1, uploads create it); the point_meta probe still
// guards collisions.
async function autoNameRemoteDir(channel, target) {
  const rawBase = `${target.remoteRoot.replace(/\/+$/, '')}/RawResults`
  const ls = await channel.exec(
    `ls -1d ${shq(target.remoteRoot)} >/dev/null 2>&1 || echo __NOROOT__; `
    + `ls -1 ${shq(rawBase)} 2>/dev/null || true`, { timeoutMs: 30_000 })
  if (!ls.ok || String(ls.stdout ?? '').includes('__NOROOT__')) {
    throw new Error(`remote_root listing failed (cannot auto-name the batch dir): `
      + `${(ls.stderr || ls.stdout || ls.text || '').slice(0, 300)}`)
  }
  const now = new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}`
  return resolveRemoteDir(rawBase,
    nextSimDir(String(ls.stdout ?? '').split(/\r?\n/), today))
}

// The point_meta probe decides the overwrite question (a dir that already ran
// needs overwrite=true). With `mkdir` the same exec first places the dir: the
// background path names inside a critical section, and the next submit's
// listing must already see the name.
async function probeExisting(channel, remoteDir, { overwrite = false, mkdir = false } = {}) {
  const probe = await channel.exec(
    `${mkdir ? `mkdir -p ${shq(remoteDir)} && ` : ''}ls -1 ${shq(remoteDir)}/*/point_meta.json 2>/dev/null | wc -l`,
    { timeoutMs: 30_000 })
  const existing = Number(String(probe.stdout ?? '').trim()) || 0
  if (existing > 0 && !overwrite) {
    throw new Error(`remote_dir already holds ${existing} point_meta.json file(s): ${remoteDir} `
      + '(pass overwrite=true only if replacing that batch is intended)')
  }
}

// The worker scripts tree plus the sibling assets bucket: one unit so any
// worker and its shared modules resolve remotely. The assets land at
// <scripts root>/../assets so snp_common's here.parents[1]/assets resolution
// finds them. Staged per the plan's sync mode (planRemoteSubmit): `auto`
// skips the upload when the project's sync marker already holds this key with
// the local tree's current digest, and a complete successful upload records
// it. Returns { staged, skipped } — staged is the file count.
async function uploadScriptsAndAssets(channel, plan, target, { projectPath }) {
  if (plan.syncMode === 'off') return { staged: 0, skipped: false }
  if (plan.syncMode === 'auto' && scriptsSynced(projectPath, plan.syncKey, plan.fingerprint)) {
    return { staged: 0, skipped: true }
  }
  let count = 0
  for (const script of pluginScripts(plan.scriptsRootLocal)) {
    const remote = remoteJoin(plan.scriptsRoot, script.rel)
    const up = await channel.upload(script.local, remote)
    if (!up.ok) throw new Error(`upload failed for ${script.rel}: ${up.text}`)
    count += 1
  }
  for (const asset of pluginAssets(plan.scriptsRootLocal)) {
    const remote = remoteJoin(plan.scriptsRoot, '..', 'assets', asset.rel)
    if (!underRoot(target.remoteRoot, remote)) {
      throw new Error(`assets upload escapes the remote workspace: ${remote}`)
    }
    const up = await channel.upload(asset.local, remote)
    if (!up.ok) throw new Error(`upload failed for assets/${asset.rel}: ${up.text}`)
    count += 1
  }
  // best-effort: a marker that fails to write only costs one more upload
  await markScriptsSynced(projectPath, plan.syncKey, { files: count, fingerprint: plan.fingerprint })
    .catch(() => {})
  return { staged: count, skipped: false }
}

// The job's milestone line for one staging pass ('' when the tree is not
// staged at all).
function stagedLine(staged, plan) {
  if (plan.syncMode === 'off') return ''
  return staged.skipped
    ? `scripts already synced (${plan.syncKey})\n`
    : `scripts uploaded (${staged.staged} file(s))\n`
}

async function uploadRunFiles(channel, files, remoteDir) {
  for (const file of files) {
    const name = file.uploadName || file.name
    const up = await channel.upload(file.local, remoteJoin(remoteDir, name))
    if (!up.ok) throw new Error(`upload failed for ${name}: ${up.text}`)
  }
}

// scheduler=ssh and the out-of-cluster scheduler=local: the detached launch
// (buildSshCommand waits ~20 s for the worker's .worker_started marker, so
// the exec budget is launch-scale).
async function launchSshWorker(channel, { plan, remoteDir, remotePython, overwrite }) {
  const command = buildSshCommand({
    remoteDir,
    python: remotePython,
    workerPath: plan.remoteWorker,
    workerArgs: plan.workerArgs,
    overwrite,
  })
  const ran = await channel.exec(command, { timeoutMs: 60_000 })
  if (!ran.ok) {
    throw new Error(`ssh launch failed (exit ${ran.exitCode}): `
      + `${(ran.stderr || ran.stdout || ran.text || '').slice(0, 1200)}`)
  }
  return ran
}

// Launch-verification mapping: a done-marker replay short-circuits in the
// foreground (already completed); __STARTED__ = the worker's own
// .worker_started marker was read back (running); anything else = detached
// but unconfirmed (submitted + a warning — a slow NFS start or a replay
// queued behind a running flock; poll decides). The job id is named after the
// scheduler that launched (ssh-… / local-…).
function sshLaunchOutcome(ran, scheduler = 'ssh') {
  const jobId = `${scheduler}-${Date.now()}`
  const launchOut = (ran.stdout || '').trim()
  const replayDone = launchOut.includes('already completed')
  const started = launchOut.includes('__STARTED__')
  const warnings = []
  if (!started && !replayDone) {
    warnings.push('worker detached but the .worker_started marker was not seen within the launch window '
      + '(slow start or a replay queued behind a running batch) — poll to confirm')
  }
  return {
    jobId,
    state: replayDone ? 'completed' : started ? 'running' : 'submitted',
    warnings,
    output: launchOut.slice(0, 2000),
  }
}

// LSF: bsub, the job id off its stdout, then the post-submit bjobs + marker
// check. A post-check that cannot run is a warning, never a failure — the
// job exists by then. Errors carry the step they hit (submitStep) for the
// background body's failed record.
async function launchLsfJob(channel, { plan, remoteDir, remotePython, overwrite, node }) {
  const command = buildSubmitCommand({
    remoteDir,
    queue: plan.queue,
    jobName: plan.jobName,
    node,
    python: remotePython,
    workerPath: plan.remoteWorker,
    workerArgs: plan.workerArgs,
    overwrite,
  })
  const submitted = await channel.exec(command, { timeoutMs: 90_000 })
  if (!submitted.ok) {
    const err = new Error(`bsub submission failed (exit ${submitted.exitCode}): `
      + `${(submitted.stderr || submitted.stdout || '').slice(0, 1200)}`)
    err.submitStep = 'launch'
    throw err
  }
  const jobId = parseJobId(submitted.stdout)
  if (!jobId) {
    // the command WAS sent: the job may exist
    const err = new Error('bsub did not report a job id: ' + (submitted.stdout || '').slice(0, 800))
    err.submitStep = 'bsub'
    throw err
  }

  const warnings = []
  const post = await channel.exec(postSubmitCommand(remoteDir, jobId),
    { timeoutMs: 30_000 })
  // PEND right after bsub is the expected state, not a failure: the
  // bjobs block decides which "no marker yet" cases are worth a word.
  const jobState = classifyBjobsState(post.stdout || '')
  if (!post.ok) {
    // A lost run dir exits 9 with no output; a deadline or a dropped
    // connection leaves no exit code worth quoting — name what happened.
    const detail = (post.stderr || post.text || '').trim()
      || (post.timedOut ? 'timed out' : `exit ${post.exitCode}`)
    warnings.push(`post-submit check could not run: ${detail.slice(0, 300)}`)
  }
  if (post.stdout.includes('__ERRLOG__')) {
    warnings.push('remote errlog.txt exists — the worker failed to start (use batch_poll for details)')
  }
  if (jobState === 'failed') {
    warnings.push('the job is already EXIT/ZOMBI per bjobs — poll for details')
  }
  if (!post.stdout.includes('__STARTED__') && jobState !== 'queued') {
    if (jobState === 'running') {
      warnings.push('job is RUN but the .worker_started marker is not there yet — poll to confirm')
    } else if (jobState === 'done') {
      warnings.push('job already finished (DONE) before verification — poll to fetch')
    } else if (jobState !== 'failed' && post.ok) {
      warnings.push('job state unknown after submit — poll to confirm')
    }
  }
  return {
    jobId,
    state: post.stdout.includes('__STARTED__') ? 'running'
      : jobState === 'queued' ? 'queued'
      : jobState === 'failed' ? 'failed'
      : 'submitted',
    warnings,
    output: (submitted.stdout || '').trim().slice(0, 2000),
  }
}

// The job record every remote scheduler writes (lsf, ssh, and the
// out-of-cluster local run). Without a `launch` it holds
// every field the launch does not supply: the provisional `submitting`
// record of a background submit, or its terminal `submit_failed` form with
// `failed` = { step, error }. With one it is the complete record plus the
// background job id for the trace.
function remoteJobRecord({
  scheduler, args, target, plan, remoteDir, launch, inCluster, runDir, bgJobId, failed,
}) {
  const lsf = scheduler === 'lsf'
  return {
    machine_id: args.machine_id || target.machine?.id || null,
    machine_name: target.machine?.name || null,
    remote_root: target.remoteRoot,
    ...(launch ? { remote_dir: remoteDir } : {}),
    scripts_dir: plan.scriptsRoot,
    worker: plan.remoteWorker,
    worker_args: plan.workerArgs,
    ...(launch ? { job_id: launch.jobId } : {}),
    queue: lsf ? plan.queue : null,
    remote_python: plan.remotePython,
    scheduler,
    cluster_env: inCluster ? 'in-cluster' : 'out-of-cluster',
    ...(lsf ? { lsf_node: args.lsf_node != null ? String(args.lsf_node) : null } : {}),
    ...(launch ? { submitted_at: new Date().toISOString() } : {}),
    total_points: totalFromConfig(runDir),
    ...(bgJobId ? { bg_job_id: bgJobId } : {}),
    ...(launch ? {} : { state: failed ? 'submit_failed' : 'submitting', ...(failed || {}), started_at: new Date().toISOString() }),
  }
}

// The background submit (see the header note). start() runs `run`
// synchronously and commits the job right after it returns, and a preflight
// rejection (owner limit, missing controller) never reaches `run` — so the
// provisional job file written INSIDE the starter can never outlive a
// rejected submit, and the body launched from there can never race that
// write. `owner` is the session id (exec.agent.id); the body runs on its own
// AbortController because exec.signal does not reach a published job; `done`
// never rejects. Milestones go to the job's output ring: the completion
// notice inlines it, so the job id reaches the model without a job_output
// call.
function startBackgroundSubmit({
  ctx, jobs, args, exec, runDir, plan, target, scheduler, inCluster, remotePython, settings, warnings,
}) {
  const jobId = jobs.start({
    kind: 'batch_submit',
    label: plan.jobName,
    ...(exec?.agent?.id ? { owner: exec.agent.id } : {}),
    toolCall: { callId: exec.callId, rootCallId: exec?.rootCallId },
    run(handle) {
      const controller = new AbortController()
      // a watcher of an earlier run on this run directory must not report
      // that run's verdict as this submit's
      supersedeBatchWatch(runDir)
      writeJob(runDir, remoteJobRecord({
        scheduler, args, target, plan, inCluster, runDir, bgJobId: handle.id,
      }))
      markLiveSubmit(runDir, { bgJobId: handle.id })
      const done = runBackgroundSubmit({
        ctx, jobs, exec, settings, handle, signal: controller.signal,
        args, runDir, plan, target, scheduler, inCluster, remotePython,
      }).finally(() => clearLiveSubmit(runDir, handle.id))
      return {
        cancel: (reason) => {
          if (!controller.signal.aborted) controller.abort(reason || 'background job killed')
        },
        done,
      }
    },
  })
  return {
    kind: 'background',
    jobId,
    state: 'submitting',
    run_dir: runDir,
    warnings,
    hint: 'staging and the launch run as a background job; its notice names the watcher that then '
      + `reports the batch verdict (${watchCapSec()} s window; a first failure is reported as soon as it `
      + 'appears, then the final verdict) — keep working and wait for it; '
      + 'batch_poll {run_dir, wait_sec} only to wait in the foreground',
  }
}

// The launch builders cannot see whether a watcher came up (the job record is
// written and the watch armed only after the launch returns), so their "poll
// to confirm" tails are re-rendered where the notice is assembled: with a
// watcher armed the next report is the watcher's, not a poll of the model's.
// The inline funnel result carries the builder text unchanged (no registry
// there, so no watcher to point at).
const POLL_TAIL = ' — poll to confirm'
const WATCH_TAIL = ' — the watcher reports either way'
function noticeWarnings(warnings, watch) {
  if (!watch) return warnings
  return warnings.map((w) => (w.endsWith(POLL_TAIL) ? w.slice(0, -POLL_TAIL.length) + WATCH_TAIL : w))
}

// The background body: alias slot -> naming critical section (scripts tree,
// name, mkdir + probe) -> run-dir upload -> launch -> complete record ->
// the batch's watcher. A failure before the launch leaves a `submit_failed`
// record with its step; after the launch the task ignores its signal and
// runs to the record.
async function runBackgroundSubmit({
  ctx, jobs, exec, settings, handle, signal, args, runDir, plan, target, scheduler, inCluster, remotePython,
}) {
  // The two detached launches (ssh, and out-of-cluster local on the login
  // node) share the launch; only lsf asks a queue.
  const detached = scheduler !== 'lsf'
  const channel = buildChannel(ctx, { alias: target.alias, inCluster, signal })
  const overwrite = args.overwrite === true
  const node = args.lsf_node != null ? String(args.lsf_node) : null
  let step = 'scripts_upload'
  let remoteDir = null
  let launchSent = false
  try {
    await withAliasSlot(target.alias, () => withSubmitLock(target.remoteRoot, async () => {
      // inside the critical section on purpose: a second submit queued on
      // the lock finds the sync marker the first one wrote and leaves the
      // remote tree alone while the first submit's worker imports it
      const staged = await uploadScriptsAndAssets(channel, plan, target, { projectPath: plan.projectPath })
      handle.append(stagedLine(staged, plan))
      step = 'name'
      remoteDir = args.remote_dir
        ? resolveRemoteDir(target.remoteRoot, args.remote_dir)
        : await autoNameRemoteDir(channel, target)
      handle.append(`remote_dir ${remoteDir}\n`)
      step = 'probe'
      await probeExisting(channel, remoteDir, { overwrite, mkdir: true })
    }, signal), signal)
    step = 'upload'
    await uploadRunFiles(channel, plan.files, remoteDir)
    handle.append(`run dir uploaded (${plan.files.length} file(s))\n`)
    // Cancel window: everything above is idempotent staging, so a cancel here
    // simply stops (nothing was launched). From the launch on the task
    // ignores its signal on a signal-less channel: a sent bsub must end in a
    // complete job record, never in an orphan without a file (the §3.7
    // launched-jobs rule).
    if (signal.aborted) throw new BgSubmitCancelled(signal.reason)
    step = 'launch'
    launchSent = true
    const launchChannel = buildChannel(ctx, { alias: target.alias, inCluster, signal: null })
    const launch = detached
      ? sshLaunchOutcome(await launchSshWorker(launchChannel, { plan, remoteDir, remotePython, overwrite }), scheduler)
      : await launchLsfJob(launchChannel, { plan, remoteDir, remotePython, overwrite, node })
    const record = remoteJobRecord({
      scheduler, args, target, plan, remoteDir, launch, inCluster, runDir, bgJobId: handle.id,
    })
    writeJob(runDir, record)
    // The watcher starts the moment the record is complete — no await between
    // the two — so a poll that reads the record finds the watcher behind it.
    const watch = startBatchWatch({ ctx, jobs, exec, runDir, job: record, settings, reportFirstFailure: true })
    handle.append(`${detached ? 'worker' : 'bsub'} ${launch.jobId} ${launch.state} -> ${remoteDir}\n`)
    for (const w of noticeWarnings(launch.warnings, watch)) handle.append(`warning: ${w}\n`)
    handle.append(watch
      ? `watching ${launch.jobId}: background job ${watch.id} reports the verdict when the batch settles `
        + `(${watchCapSec()} s window; a first failure is reported at once)\n`
      : 'no background watcher (the job registry refused it) — monitor with batch_poll\n')
    return { status: 'completed', detail: `${scheduler} job ${launch.jobId} ${launch.state}` }
  } catch (e) {
    const cancelled = !launchSent && (signal.aborted || e instanceof BgSubmitCancelled)
    const failedStep = e?.submitStep ?? (launchSent ? 'launch' : step)
    const error = cancelled
      ? `cancelled before the launch (${signal.reason}) — nothing was submitted`
      : String(e?.message ?? e)
    try {
      writeJob(runDir, remoteJobRecord({
        scheduler, args, target, plan, remoteDir, inCluster, runDir, bgJobId: handle.id,
        failed: { step: failedStep, error },
      }))
    } catch { /* the run dir went unwritable: the job ring still says it */ }
    handle.append(`submit failed at the ${failedStep} step: ${error}\n`)
    return {
      status: cancelled ? 'killed' : 'failed',
      detail: `submit failed at the ${failedStep} step: ${error}`,
    }
  }
}

// The terminal job-file states a background submit leaves behind (see
// remoteJobRecord): the model-facing texts of batch_poll.
function submitFailedText(job) {
  const step = job.step ?? 'unknown'
  const base = `batch submit failed at the ${step} step: ${job.error ?? 'no detail'} `
    + `(recorded in <run_dir>/.batch_job.json${job.bg_job_id ? `, background job ${job.bg_job_id}` : ''})`
  if (step === 'bsub') {
    return `${base} — the bsub command WAS sent: check bjobs before re-submitting, `
      + 'then pass overwrite: true if a partial batch sits in the remote dir'
  }
  return `${base} — fix the cause and re-submit (overwrite: true if the remote dir holds a partial batch)`
}

function staleSubmittingText(job) {
  return `stale submitting record (started_at ${job.started_at ?? 'unknown'}, no live background submit — `
    + 'the host was restarted mid-submit): the batch may or may not have been staged or launched — '
    + 'verify the remote state first (ssh_exec: list <remote_root>/RawResults and the intended dir for '
    + 'point_meta.json / sweep_progress.json), then re-submit with overwrite: true if a partial batch is there'
}

export function batchTools(ctx) {
  // The turn clock (see turnStarts): the host emits every committed session
  // event; only turn/start matters here. A bare ctx (tests, embeds) without
  // an event bus simply keeps no timing and the budget fails open.
  if (typeof ctx?.on === 'function') ctx.on('session/event', noteTurnStart)
  return [
    {
      name: 'batch_submit',
      description: 'Submit a batch: stages the run dir + scripts, starts the worker, verifies startup, '
        + 'writes .batch_job.json, returns non-terminal. A background watcher reports the verdict '
        + `(${watchCapSec()} s window; a first failed point is reported at once, then the final `
        + 'verdict): wait for its notice; batch_poll is the foreground wait. '
        + 'Scheduler semantics: the batch-sweep skill. '
        + 'Replay-safe (flock + markers; overwrite waives). Grid shaping: ONE sweep '
        + 'level per run (extra dimensions become batch points); scans above the session\'s '
        + 'Max points per scan (default 100) are rejected — split into batches. ABORT: a launched worker '
        + 'keeps running; an aborted submit leaves the remote state UNCERTAIN — re-verify before resubmitting.',
      parameters: {
        run_dir: { type: 'string', required: true, description: 'Local run dir (template + sweep_config.json)' },
        remote_dir: { type: 'string', description: 'Remote batch dir (auto-named if omitted)' },
        remote_root: { type: 'string', description: 'Fence for remote_dir (default: project value)' },
        worker: { type: 'string', required: true, description: 'Worker script (scripts-relative or absolute)' },
        worker_args: { type: 'array', items: { type: 'string' }, description: 'Worker args (spectre-cmd pin appended if absent)' },
        machine_id: { type: 'string', description: 'dsh-ssh alias (default: project machine)' },
        remote_python: { type: 'string', description: 'Interpreter, ABSOLUTE path only (default: project pin)' },
        remote_scripts_dir: { type: 'string', description: 'Default <remote_root>/.harnessams/scripts' },
        sim_scripts_dir: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        queue: { type: 'string' },
        scheduler: { type: 'string', enum: ['lsf', 'ssh', 'local'],
          description: 'lsf (default) = bsub; ssh = detached nohup; local = this host (in-cluster) or the login node' },
        lsf_node: { type: 'string', description: 'bsub -m host or host list' },
        job_name: { type: 'string' },
        sync_scripts: {
          type: 'boolean',
          description: 'false = never upload the scripts tree, true = upload now, '
            + 'omitted = once per remote root until it changes',
        },
        overwrite: { type: 'boolean', description: 'Re-run a dir with existing results' },
        no_pre_check: { type: 'boolean', description: 'Skip the netlist pre-check (after a reviewed failure)' },
        project: { type: 'string', description: 'Workspace override (default: this session)' },
      },
      async execute(args, exec) {
        await refreshBatchTiming()
        const runDir = runDirOf(ctx, exec, args)
        // §3.7: the turn's abort signal (set by the host before the body
        // runs; fires when the session stop is pressed). It rides EVERY
        // channel call below (exec/upload/download), settling the call at
        // once — an already-launched worker is deliberately left alone.
        const turnSignal = exec?.signal ?? null
        // §2.1 project anchoring: the calling session (or an explicit `project`
        // argument) — NOT a path walk-up from run_dir — decides which project's
        // config this submission resolves. The AGENTS.md yaml block overlays at
        // this READ (reconcile at read AND write, user ruling 2026-11-25): a
        // hand-edited row takes effect immediately; an invalid row keeps the
        // json value and surfaces as a warning riding the result. A subagent
        // caller anchors on its topmost user-visible ancestor (src/subagent.js).
        const sid = effectiveSessionId(ctx, exec?.agent)
        const p = resolveProjectTool(ctx.workspaceRegistry, sid, args.project)
        if (p.error) throw new Error(p.error)
        const projectPath = p.project.path
        const { settings, warnings: overlayWarnings } = overlaySettingsAt(projectPath)
        // Session scan-size gate (§4.1): reads sweep_config.json and rejects
        // an oversized grid before anything is staged or uploaded. Splits the
        // scan into multiple Sim batches instead of one mega-run.
        const totalScanPoints = totalFromConfig(runDir)
        if (totalScanPoints > 0) {
          const limit = await maxPointsPerScan(projectPath, sid)
          if (totalScanPoints > limit) {
            throw new Error(`scan exceeds the session's max points per scan: ${totalScanPoints} > ${limit}`
              + ' — split the parameter grid into multiple batches (auto Sim naming)'
              + " or raise the session's Max points per scan field")
          }
        }
        const scheduler = args.scheduler === 'ssh' ? 'ssh' : args.scheduler === 'local' ? 'local' : 'lsf'
        // Scheduler consistency (2026-12-01 user rule): a MODEL call's remote
        // scheduler must equal the project's settings.scheduler — a mismatched
        // channel does not run in the configured environment (the project
        // picked lsf, a scheduler=ssh call strands the worker). Model-facing
        // only: the internal funnel's hams-sim- call ids (the self-check's
        // deliberate LSF->ssh fallback) and call-id-less embeds skip the gate
        // — the same caller split local_exec established.
        const modelCall = typeof exec?.callId === 'string' && !exec.callId.startsWith('hams-sim-')
        if (scheduler !== 'local' && modelCall && scheduler !== settings.scheduler) {
          throw new Error(`scheduler "${scheduler}" does not match the project's scheduler setting "${settings.scheduler}" — `
            + `submit with scheduler="${settings.scheduler}", or change the project's scheduler row `
            + '(the settings table, or the harnessams_selfcheck settings argument)')
        }
        // Netlist pre-check (§5.3): the SmartAnaSim spectre_pre_check tool
        // validates the hand-written run directory before anything is staged —
        // the check families and the parameter merge live there (pure JS, so
        // this path needs no local python). Fail-closed on errors (fix the
        // netlist, or consciously re-submit with no_pre_check: true), fail-open
        // when the tool is not registered, warnings ride along into the result.
        // (covered by tests/batch.test.mjs — the pre-check gate group; the engine
        // itself by tests/precheck.test.mjs in the SmartAnaSim repo)
        const preCheckWarnings = [...overlayWarnings]
        // A configured scripts root that no longer carries the worker resolves
        // to a packaged sibling (settings.resolveScriptsSourceInfo) — name the
        // stand-in in the result rather than switching roots silently.
        const scriptsWarning = scriptsRootWarning(projectPath, args.sim_scripts_dir)
        if (scriptsWarning) preCheckWarnings.push(scriptsWarning)
        if (args.no_pre_check !== true) {
          if (!ctx.tools?.get?.('spectre_pre_check')) {
            preCheckWarnings.push('spectre_pre_check is not registered — netlist content checks skipped '
              + '(install/enable the SmartAnaSim plugin)')
          } else {
            // the anchored absolute dir: the nested call carries no agent id,
            // so the pre-check tool cannot anchor a relative path itself, and
            // it reads no store: the session's confirmed table rides along as
            // the engine's `check_params` argument
            const preArgs = { run_dir: runDir }
            const confirmed = await sessionCheckParams(projectPath, sid)
            if (confirmed) preArgs.check_params = confirmed
            const pre = await callTool(ctx, 'spectre_pre_check', preArgs, { timeoutMs: 30_000, signal: turnSignal })
            if (pre.isError || pre.value?.ok === false) {
              const detail = (Array.isArray(pre.value?.errors) && pre.value.errors.length
                ? pre.value.errors : [pre.text || 'no details']).map(String).join('\n')
              throw new Error('spectre pre-check failed — fix the netlist, or re-submit with '
                + 'no_pre_check: true to waive it after review:\n' + detail)
            }
            preCheckWarnings.push(...(Array.isArray(pre.value?.warnings) ? pre.value.warnings.map(String) : []))
          }
        }
        // Channel matrix (§4.1): the project's cluster_env picks the semantics.
        // Out-of-cluster every remote operation crosses dsh-ssh; in-cluster
        // bsub runs on THIS host (the official ctx.shell seam) and "transfers"
        // are local copies on the shared filesystem — scheduler=ssh still
        // executes over ssh, on any other node.
        const inCluster = settings.cluster_env === 'in-cluster'
        // The working form (cluster_env × scheduler — the six-form table in
        // core/settings.js) decides where the worker runs: only in-cluster
        // scheduler=local is a detached process on THIS host. Out-of-cluster,
        // scheduler=local is the login-node run — it takes the remote chain
        // below like every other remote schedule.
        if (scheduleFormOf(settings.cluster_env, scheduler)?.chain === 'local') {
          // the same watcher as the remote submits: a model call on a host
          // with a job registry gets one right after the job file lands
          const jobs = modelCall ? jobsRegistry(ctx) : null
          supersedeBatchWatch(runDir)
          // the project pin outranks the SmartAnaSim-resolved python; a
          // per-call remote_python outranks both inside submitLocal
          const local = await submitLocal(args, runDir, settings, projectPath, turnSignal, await hostPython(ctx, settings.remote_python))
          local.warnings = [...preCheckWarnings, ...(local.warnings || [])]
          const record = jobs ? readJob(runDir) : null
          const watch = record?.job_id
            ? startBatchWatch({ ctx, jobs, exec, runDir, job: record, settings, reportFirstFailure: true })
            : null
          if (watch) {
            local.hint = `background job ${watch.id} watches this batch and reports the verdict when it `
              + `settles (${watchCapSec()} s window; a first failure is reported at once) — wait for its notice; `
              + 'batch_poll only to wait in the foreground'
          }
          return local
        }
        // Toolchain pins (§7.1): resolved and validated BEFORE anything is
        // staged — a bare remote_python fails here, not after the uploads.
        const remotePython = resolvePython(args.remote_python, settings, DEFAULT_REMOTE_PYTHON)
        if (args.lsf_node != null && scheduler !== 'lsf') {
          throw new Error('lsf_node applies to scheduler="lsf" only')
        }
        if (args.lsf_node != null && !/^[A-Za-z0-9][A-Za-z0-9._-]*( [A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(String(args.lsf_node))) {
          throw new Error(`invalid lsf_node ${JSON.stringify(args.lsf_node)} (a host name or a space-separated host list — it is passed to bsub -m)`)
        }
        const remoteRootArg = args.remote_root || settings.remote_root || undefined
        // The two detached launches (ssh, and out-of-cluster local on the
        // login node) share the channel and the launch; only lsf asks a queue.
        const detached = scheduler !== 'lsf'
        const sshExec = detached || !inCluster
        let target
        if (!sshExec) {
          // in-cluster LSF: no ssh hop, no machine — bsub runs right here
          const root = typeof remoteRootArg === 'string' ? remoteRootArg.trim().replace(/\\/g, '/') : ''
          if (!root || !root.startsWith('/')) {
            throw new Error('remote_root is required (the absolute shared-filesystem root that fences remote_dir '
              + '— the project\'s settings.remote_root)')
          }
          target = { machine: null, alias: null, remoteRoot: root }
        } else {
          target = await resolveMachine(ctx, args.machine_id || settings.machine_id, remoteRootArg)
        }
        // §3.7: turnSignal rides every channel call — exec-shaped calls get
        // the dsh-ssh KILL+close path (or the ctx.shell kill in-cluster) plus
        // the callTool race; transfers get the race (sftp has no abort path —
        // the orphaned upload is harmless, re-staging is idempotent).
        const channel = buildChannel(ctx, { alias: target.alias, inCluster, signal: turnSignal })
        if (detached && scheduler !== 'local'
          && Array.isArray(target.machine?.proxyJump) && target.machine.proxyJump.length === 0) {
          // The second hop matters only when the worker runs ON that host
          // (scheduler=ssh): a compute node reachable only through a login
          // host would burn the connect budget on a direct connection, so the
          // submit result says which way it is going. Never blocks — an alias
          // absent from the registry is the only hard error (resolveMachine).
          // The queue submits (lsf) and the out-of-cluster local run both
          // target a submit host by definition (they bsub / launch there), so
          // a direct connection is the point, not a gap.
          preCheckWarnings.push(`machine_id ${target.machine.id} has no ProxyJump (second hop) configured in dsh-ssh — `
            + 'running a direct connection; add the jump chain in the dsh-ssh panel if this host is not directly reachable')
        }
        // Everything from here down is LOCAL once the machine is known (the
        // scripts root, the worker, the upload plan), so both paths run it in
        // the foreground: a wrong root or a template/config mismatch fails
        // before anything is staged.
        const plan = planRemoteSubmit(args, runDir, projectPath, target, settings, remotePython)
        // A watcher of an earlier run on this run directory must not report
        // that run's verdict as this submit's — whichever path launches.
        supersedeBatchWatch(runDir)
        // A MODEL call hands the remote chain to a background job and returns
        // at once; the funnel, and any host without a job registry, run the
        // same chain inline below.
        const jobs = modelCall ? jobsRegistry(ctx) : null
        if (jobs) {
          return startBackgroundSubmit({
            ctx, jobs, args, exec, runDir, plan, target, scheduler, inCluster, remotePython, settings,
            warnings: preCheckWarnings,
          })
        }
        const remoteDir = args.remote_dir
          ? resolveRemoteDir(target.remoteRoot, args.remote_dir)
          : await autoNameRemoteDir(channel, target)
        await probeExisting(channel, remoteDir, { overwrite: args.overwrite })
        await uploadScriptsAndAssets(channel, plan, target, { projectPath })
        await uploadRunFiles(channel, plan.files, remoteDir)
        const launch = detached
          ? sshLaunchOutcome(await launchSshWorker(channel, {
            plan, remoteDir, remotePython, overwrite: args.overwrite === true,
          }), scheduler)
          : await launchLsfJob(channel, {
            plan, remoteDir, remotePython, overwrite: args.overwrite === true,
            node: args.lsf_node != null ? String(args.lsf_node) : null,
          })
        writeJob(runDir, remoteJobRecord({ scheduler, args, target, plan, remoteDir, launch, inCluster, runDir }))
        return {
          ok: true,
          job_id: launch.jobId,
          state: launch.state,
          // a detached launch (ssh / login-node local) names its scheduler; the lsf one never did
          ...(detached ? { scheduler } : {}),
          remote_dir: remoteDir,
          scripts_dir: plan.scriptsRoot,
          warnings: [...preCheckWarnings, ...launch.warnings],
          job_file: path.join(runDir, '.batch_job.json'),
          output: launch.output,
        }
      },
    },
    {
      name: 'batch_poll',
      description: 'Wait for a batch in the FOREGROUND: call it only when nothing else is left to do — every '
        + 'submit already runs a background watcher that reports the verdict when the batch settles '
        + `(${watchCapSec()} s window; a batch with a failed point reports that first failure at once, then the final `
        + 'verdict), so do other work and wait for that notice instead of polling. A blocking call '
        + `(wait_sec > 0) is budgeted to the current turn: once the turn is ${timing.turnBudgetSec} s old it fails and `
        + 'tells you to end the turn — the watcher notice resumes the work; force_wait: true blocks '
        + 'anyway, and wait_sec: 0 (snapshot) is always allowed. Returns one '
        + 'verdict line (all success, or n/N success with the first non-success point and the errlog path) '
        + 'plus the point counts; the per-point detail is in the run directory\'s sweep_progress.json '
        + '(auto-fetched at a terminal state, with errlog.txt when there is one; until then both sit only in '
        + 'the batch dir on the executing host: ssh_exec). Raw psf/sp data stays on the executing side by '
        + 'design. Machine, dir and job id default to <run_dir>/.batch_job.json. '
        + 'An aborted SUBMIT may leave no job file — the remote state is UNCERTAIN, verify with ssh_exec '
        + 'before concluding. Analysis recipe: the batch-sweep skill.',
      parameters: {
        run_dir: { type: 'string', required: true, description: 'Local run dir holding .batch_job.json (relative = project root)' },
        machine_id: { type: 'string', description: 'Host alias override' },
        remote_root: { type: 'string', description: 'Remote root override' },
        remote_dir: { type: 'string', description: 'Remote dir override' },
        job_id: { type: 'string', description: 'Job id override' },
        scheduler: { type: 'string', enum: ['lsf', 'ssh', 'local'], description: 'lsf (default) = bjobs; ssh / out-of-cluster local = progress files; in-cluster local = run dir files' },
        wait_sec: { type: 'integer', description: `Blocking wait seconds, re-poll ~${Math.round(timing.waitGapMs / 1000)} s apart (cap ${timing.waitSecCapSec}); 0 = snapshot` },
        force_wait: { type: 'boolean', description: `Block even past the turn's ${timing.turnBudgetSec} s poll budget (default: a blocking call fails once the turn is older)` },
        project: { type: 'string', description: 'Workspace override (default: calling session)' },
      },
      async execute(args, exec) {
        await refreshBatchTiming()
        const runDir = runDirOf(ctx, exec, args)
        // §3.7: the turn's abort signal — rides every channel call and wakes
        // the wait_sec gaps, so the session stop settles a blocking poll at
        // once (polling is read-only: an aborted poll leaves nothing behind).
        const turnSignal = exec?.signal ?? null
        // §2.1 anchoring: the calling session's project (or an explicit
        // `project` argument) — no walk-up from run_dir; a subagent caller
        // resolves to its topmost user-visible ancestor (src/subagent.js). The
        // AGENTS.md yaml overlay applies to the cluster_env fallback below;
        // invalid rows keep the json value and warn into the result.
        const sid = effectiveSessionId(ctx, exec?.agent)
        const p = resolveProjectTool(ctx.workspaceRegistry, sid, args.project)
        if (p.error) throw new Error(p.error)
        const { settings, warnings: overlayWarnings } = overlaySettingsAt(p.project.path)
        let job = readJob(runDir)
        // wait_sec (§4.1): 0 keeps the single-snapshot contract; a positive
        // value re-polls every WAIT_GAP_MS until a terminal state or the
        // deadline, returning the LAST payload (shape unchanged). The blocking
        // call is the window where the session card live-updates: the card
        // polls this call's published frames (core/pollframes.js) at its 5 s
        // client cadence, so the tick gap IS the card's freshness.
        let waitSec = Math.max(0, Math.min(Number(args.wait_sec) || 0, timing.waitSecCapSec))
        // Foreground budget (the POLL_TURN_BUDGET_MIN note): a blocking call
        // may not START once the current turn is older than the budget — the
        // turn should wrap up and the watcher's notice opens a fresh one.
        // Snapshots never count, `force_wait: true` is the escape hatch, and
        // an unknown turn start (no turn/start seen for this session: a plain
        // tool embed, a session loaded mid-turn) fails open.
        if (waitSec > 0 && args.force_wait !== true) {
          const turnStart = sid !== null ? turnStarts.get(sid) : undefined
          if (turnStart !== undefined && Date.now() - turnStart > timing.turnBudgetMs) {
            const ageSec = Math.floor((Date.now() - turnStart) / 1000)
            const budgetSec = timing.turnBudgetSec
            throw new Error(`foreground poll budget exceeded: this turn started ${ageSec} s ago `
              + `(budget ${budgetSec} s) — write the next step into your plan and end the turn; `
              + 'the background watcher\'s notice resumes the work. Pass wait_sec: 0 for a snapshot, '
              + 'or force_wait: true to block anyway')
          }
        }
        // A background submit's job file starts in a provisional `submitting`
        // state and ends in the complete record or a terminal
        // `submit_failed` one (see remoteJobRecord). The failed form states
        // its reason here. The provisional form is bridged with LOCAL file
        // reads only — nothing remote can work before the record carries a
        // dir and a job id — and a `wait_sec` wait flows straight into the
        // remote polling below on the remaining budget once the record
        // completes. A provisional record with no live submit behind it means
        // the host was restarted mid-submit: stale, never "still staging".
        if (job?.state === 'submit_failed') throw new Error(submitFailedText(job))
        if (job?.state === 'submitting') {
          if (!isLiveSubmit(runDir)) throw new Error(staleSubmittingText(job))
          const total = Number(job.total_points) || totalFromConfig(runDir) || 0
          const bridgedAt = Date.now()
          const bridgeCallId = exec?.callId ?? null
          try {
            // the card's zero-exec frame while the bridge ticks
            if (bridgeCallId) {
              setPollFrame(bridgeCallId, runDir, {
                state: 'submitting', job_state: 'submitting', total, completed: 0, succeeded: 0, failed: 0,
              })
            }
            job = await pollUntilTerminal({
              waitSec, signal: turnSignal, gapMs: timing.bridgeGapMs,
              isTerminal: (j) => j?.state !== 'submitting',
              tick: () => readJob(runDir) ?? job,
            })
          } finally {
            // the bridge frame dies with this block; the remote poll below
            // re-seeds the store under the same call id
            if (bridgeCallId) deletePollFrame(bridgeCallId)
          }
          if (job.state === 'submit_failed') throw new Error(submitFailedText(job))
          if (job.state === 'submitting') {
            const frame = {
              state: 'submitting', job_state: 'submitting', total, completed: 0, succeeded: 0, failed: 0, pending: total,
            }
            return {
              ok: true,
              ...verdictOf(frame),
              bg_job_id: job.bg_job_id ?? null,
              run_dir: runDir,
              ...frame,
              hint: 'the background submit is still staging — no remote call was made; re-poll with wait_sec '
                + '(local file reads only) or read its milestones with job_output',
            }
          }
          waitSec = Math.max(0, waitSec - (Date.now() - bridgedAt) / timing.secMs)
        }
        const jobId = args.job_id || job?.job_id
        if (!jobId) throw new Error('no job record: <run_dir>/.batch_job.json is absent and no job_id was passed '
          + '— the batch state is UNCERTAIN (the submit may have been aborted before the job file was written, '
          + 'or this run dir was never submitted from this machine). Verify the remote state directly first '
          + '(ssh_exec the run dir: cat sweep_progress.json / .worker_started / .hams_ssh_done, tail errlog.txt), '
          + 'or pass job_id')
        if (!/^[\w.-]+$/.test(jobId)) throw new Error(`invalid job_id ${JSON.stringify(jobId)} (word/dot/dash only — it is joined into local paths)`)
        const scheduler = args.scheduler || job?.scheduler || 'lsf'
        // The submit's watcher is already reading this batch: wait on it and
        // make no remote request of our own. Override arguments name another
        // target than the record does, so they keep a poll of their own; so
        // does a watcher that was lost or cancelled.
        const overrides = Boolean(
          args.machine_id || args.remote_root || args.remote_dir || args.scheduler || args.job_id)
        const watch = overrides ? null : getBatchWatch(runDir)
        if (watch && watch.jobId === jobId) {
          const watched = await waitOnWatch(watch, {
            waitSec, signal: turnSignal, callId: exec?.callId ?? null, runDir, job,
          })
          if (watched) return watched
        }
        // §4.1 shared source: while this call ticks, the session card polls
        // /api/progress-remote with this call's exec.callId and is served the
        // frames published below straight from memory (core/pollframes.js) —
        // one poller, every reader. The entry lives exactly as long as the
        // call (the finally deletes it whatever the outcome), so a settled or
        // replayed card misses and falls back to the endpoint's own poll; a
        // host that hands down no callId skips the store entirely — same
        // fallback, the feature degrades without a trace. (An in-cluster
        // local run publishes nothing: its card reads the run directory.)
        const localChain = scheduler === 'local' && job?.cluster_env !== 'out-of-cluster'
        const callId = localChain ? null : exec?.callId ?? null
        try {
          if (callId) {
            // Seed at dispatch, before the first tick: the 0/N submitted frame
            // off the job record (the job-file ladder's own total source), so
            // the card's first fetch — milliseconds in — already hits memory.
            setPollFrame(callId, runDir, {
              state: 'submitted', job_state: 'submitted',
              total: Number(job?.total_points) || totalFromConfig(runDir) || 0,
              completed: 0, succeeded: 0, failed: 0,
            })
          }
          // §3.7: turnSignal rides the poll execs and the terminal fetch —
          // read-only calls, so an abort settles at once and leaves nothing.
          const target = await pollTargetOf({
            ctx, args, job, settings, runDir, jobId, scheduler, signal: turnSignal, warnings: overlayWarnings,
          })
          const frame = await pollUntilTerminal({
            waitSec, signal: turnSignal,
            isTerminal: (f) => TERMINAL_POLL_STATES.has(f.state),
            tick: async () => {
              const fresh = await target.tick()
              // publish the fresh frame for the card's zero-exec reads
              if (callId) setPollFrame(callId, runDir, fresh)
              return fresh
            },
          })
          return await target.settle(frame)
        } finally {
          // the store entry dies with the call: settled cards fall back to
          // the endpoint's own poll
          if (callId) deletePollFrame(callId)
        }
      },
    },
  ]
}
