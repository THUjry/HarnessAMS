// Generic remote batch tools: machine resolution, upload/submit/poll against
// a mocked @linxin666/dsh-ssh tool shell (structured values, no network, no SSH, no
// LSF required). The scheduler=ssh path is the detached launch mode (nohup, no bsub). The
// channel matrix follows the project's cluster_env: out-of-cluster (the
// default for bare temp dirs) keeps every operation over the mocked ssh shell;
// in-cluster tests plant a .harnessams project root with cluster_env=in-cluster
// and a mocked ctx.shell seam — bsub runs "locally" and transfers are plain
// local copies onto POSIX-shaped paths (drive-resolved on Windows). The
// worker-script upload tree comes from the project's
// workspace_config.json workspace.sim_scripts_dir; tests point
// HARNESSAMS_SIM_SCRIPTS_DIR at a self-built fixture, and the fencing remote root
// is an explicit remote_root argument (the per-project settings.remote_root),
// so nothing depends on the real
// SmartAnaSim checkout or any workspace file.
// The ssh_exec wrapping (timeout -s KILL) and the value shapes live in
// server.test.mjs; submit/ssh idempotency guards are asserted
// here against the generated commands.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { toolDefinitions } from '../src/index.js'
import { makeTool } from '../src/tool.js'
import { syncAgentsMd } from '../src/core/agentsmd.js'
import { buildSshCommand, buildSubmitCommand, nextSimDir, parsePollOutput, pluginAssets, pluginScripts, pollCommand, postSubmitCommand, scriptsRootWarning, simScriptsDir } from '../src/core/batch.js'
import { isUsableScriptsRoot, packagedScriptsCandidates, readSettingsAt } from '../src/core/settings.js'
import { resetBatchTurnBudgetForTest, setBatchTimingForTest } from '../src/tools/batch.js'
import { callTool } from '../src/channel/remote.js'
import {
  BG_SUBMIT_CONCURRENCY, cancelAllBatchWatchesForTest, clearLiveSubmit, getBatchWatch, getPollFrame,
  isLiveSubmit, markLiveSubmit, resetBgSubmitForTest, resetPollFramesForTest, withAliasSlot, withSubmitLock,
} from '../src/core/batchstate.js'
import { testsWorkspace } from './helpers.mjs'

process.env.HARNESSAMS_GLOBAL_STORE = path.join(testsWorkspace(), `hams-globalstore-batch-${process.pid}.json`)
const OLD_SIM_SCRIPTS = process.env.HARNESSAMS_SIM_SCRIPTS_DIR

// The wait_sec loops run on real seconds and 5 s / 1 s gaps; this file shrinks
// one wait_sec second to 60 ms and both gaps to 10 ms — the loops' logic does
// not depend on how long they are. Polls that wait on REAL async work (the
// detached local worker) ask for more wait_sec instead.
setBatchTimingForTest({ secMs: 60, waitGapMs: 10, bridgeGapMs: 10 })

function tmp(prefix) {
  return fs.mkdtempSync(path.join(testsWorkspace(), prefix))
}

function makeScriptsRoot() {
  const root = tmp('hams-scripts-')
  fs.mkdirSync(path.join(root, 'common'), { recursive: true })
  fs.mkdirSync(path.join(root, 'spectre'), { recursive: true })
  fs.mkdirSync(path.join(root, 'common', '__pycache__'), { recursive: true })
  fs.writeFileSync(path.join(root, 'common', 'common_sweep_engine.py'), '# engine\n')
  fs.writeFileSync(path.join(root, 'common', 'common_workspace.py'), '# workspace\n')
  fs.writeFileSync(path.join(root, 'common', '__pycache__', 'stale.pyc'), 'junk')
  fs.writeFileSync(path.join(root, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  return root
}

// Fixture worker tree for the whole file: deterministic upload manifest, no
// dependency on the sibling SmartAnaSim repo (this repo's tests must pass with
// that checkout absent).
const SCRIPTS_ROOT = makeScriptsRoot()
process.env.HARNESSAMS_SIM_SCRIPTS_DIR = SCRIPTS_ROOT

const REMOTE_ROOT = '/home/op/sim'

function restoreEnv() {
  if (OLD_SIM_SCRIPTS === undefined) process.env.HARNESSAMS_SIM_SCRIPTS_DIR = SCRIPTS_ROOT
  else process.env.HARNESSAMS_SIM_SCRIPTS_DIR = OLD_SIM_SCRIPTS
}

const HOSTS = [
  // proxyJump mirrors the real ssh_list shape (the field is schema-required
  // there): node1 carries a jump chain (the second hop), lab9 is a direct
  // jump-less entry — the second-hop policy tests lean on exactly that
  { alias: 'node1', host: '192.0.2.11', port: 22, user: 'op', auth: 'key', keyReady: true, proxyJump: ['login4'] },
  // a second registry alias — the registry is pure facts (roots are
  // per-project settings, not machine columns), it resolves like any other
  { alias: 'lab9', host: '192.0.2.99', port: 22, user: 'op', auth: 'key', keyReady: true, proxyJump: [] },
]

function pollValue({ meta = 2, total = 2, status = 'completed', bjobs = '777 RUN', errlog = '', points, succeeded = meta, failed = 0 } = {}) {
  const prog = status === null ? '' : JSON.stringify({
    status, total_points: total, completed: meta, succeeded, failed,
    simulator: 'spectre', compute_node: 'node3',
    ...(points ? { points } : {}),
  })
  const stdout = `__BJOB__\n${bjobs}\n__META__\n${meta}\n__DIRS__\n${meta}\n`
    + `__PROG__\n${prog}\n__ERR__\n${errlog}`
  return { success: true, exitCode: 0, timedOut: false, stdout, stderr: '', durationMs: 3 }
}

// A verdict line as a pattern: `<STAMP>` stands for this host's clock at the
// observation (ISO to the second with the local offset).
const verdictRe = (text) => new RegExp(`^${text.replace('<STAMP>', '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}[+-]\\d{2}:\\d{2}')}$`)

// A two-point sweep whose second point failed, as the worker records it.
const WRONG_POINTS = [
  { index: 0, point_name: '00', status: 'success', elapsed_sec: 1.5, params: { SW: 0 }, error: null },
  { index: 1, point_name: '01', status: 'failure', elapsed_sec: 300.0, params: { SW: 1 }, error: 'spectre exited 1' },
]
// The digest the poll parser keeps of an entry.
const digestOf = ({ elapsed_sec, ...entry }) => entry

// The terminal fetch side of a remote batch: the probe lists `probe` (null =
// a probe that fails, so nothing comes down) and every listed download lands
// — `progress` for sweep_progress.json, a startup-error line for errlog.txt.
function fetchRoute(progress, { probe = ['sweep_progress.json', 'errlog.txt'] } = {}) {
  return (view, reply, ok, a) => {
    // the poll command lists files too: only the probe is answered here
    const cmd = String(a.command)
    if (view.name === 'ssh_exec' && cmd.includes('ls -1') && !cmd.includes('__BJOB__')) {
      return reply(ok(probe
        ? { success: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: probe.join('\n') + '\n', stderr: '' }
        : { success: false, exitCode: 255, timedOut: false, durationMs: 1, stdout: '', stderr: 'connection lost' }))
    }
    if (view.name === 'ssh_download') {
      fs.writeFileSync(a.localPath, a.remotePath.endsWith('errlog.txt') ? '[t] template read failed\n' : JSON.stringify(progress))
      return reply(ok({ ok: true, bytes: 512 }))
    }
    return null
  }
}

const REMOTE_JOB = {
  machine_id: 'node1', remote_root: '/home/op/sim', remote_dir: '/home/op/sim/batch1', job_id: '777', total_points: 2,
  scheduler: 'lsf',
}

// The ssh_* tool shell mock: structured values per the installed dsh-ssh
// src/tools.ts (ssh_exec failures are values, not throws). Commands arrive
// already wrapped by execRemote (timeout -s KILL ... -- sh -c "..."); routing
// matches substrings inside the wrapper, exactly like the assertions below.
// Anchoring fixture: a registered workspace root the harness injects as
// the explicit `project` argument of every tool call — the tools resolve the
// project through the registry/session seam (no findProjectRoot walk-up).
// The bare default is the out-of-cluster defaults; tests with a planted
// root pass it as `project`.
function makeAnchoredProject(clusterEnv = 'out-of-cluster', extra = {}) {
  const root = tmp('hams-anchor-')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    settings: {
      cluster_env: clusterEnv, machine_id: null, remote_root: null,
      selfcheck_remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
      compute_script_local: 'python', compute_script_remote: 'python',
      ...extra,
    },
  }, null, 2))
  return root
}

function registryFor(project) {
  return { list: () => [{ id: 'ws-fixture', path: project, title: 'fixture' }] }
}

// The SmartAnaSim python resolver as the plugin publishes it: this host's
// python. A job registry rides the same optional-service channel.
const SAS_PYTHON = { pythonFallback: async () => ({ command: 'python' }) }
const serviceGet = (jobs) => (name) => {
  if (name === 'jobs') return jobs
  if (name === 'dshSmartAnaSim') return SAS_PYTHON
  return undefined
}

function makeCtx({ poll = {}, pollSeq = null, archive = null, failUpload = false, existing = 0, ls = '', post = '777 RUN\n__STARTED__\n', preCheck = {}, project = null, jobs = null, route = null } = {}) {
  const calls = []
  const listeners = []
  const ok = (value) => ({ isError: false, value })
  let seqIdx = 0 // pollSeq cursor: successive __BJOB__ polls shift through the
  // scripted states (last entry repeats) — the wait_sec loop re-polls
  const proj = project ?? makeAnchoredProject('out-of-cluster')
  return {
    calls,
    __fixtureProject: proj,
    // session/event subscribers (the turn clock in tools/batch.js)
    on: (name, cb) => { listeners.push([name, cb]); return () => {} },
    emitSession: (type, id) => {
      for (const [n, cb] of listeners) if (n === 'session/event') cb({ id }, { type, data: {} })
    },
    // a host job registry (the background-submit group): read through ctx.get,
    // the way the tool probes it
    get: serviceGet(jobs),
    workspaceRegistry: registryFor(proj),
    tools: {
      // spectre_pre_check: registered by default (a passing check); the
      // preCheck option drives the submit-gate tests
      get: (name) => ((['ssh_list', 'ssh_exec', 'ssh_upload', 'ssh_download'].includes(name)
        || (name === 'spectre_pre_check' && !preCheck.missing))
        ? { name } : undefined),
      execute: async (input) => {
        const call = input.calls[0]
        const view = { name: call.name, arguments: JSON.parse(call.arguments || '{}') }
        calls.push(view)
        const reply = (result) => ({ results: [{ callId: call.id, result }] })
        const a = view.arguments || {}
        // a test's own routing (a gate, a stateful remote) runs before the defaults
        if (route) {
          const custom = await route(view, reply, ok, a)
          if (custom) return custom
        }
        if (view.name === 'spectre_pre_check') {
          if (preCheck.fail) {
            return reply(ok({ ok: false, errors: ['format: missing simulator lang=spectre declaration'], warnings: [] }))
          }
          return reply(ok({ ok: true, errors: [], warnings: preCheck.warnings ?? [] }))
        }
        if (view.name === 'ssh_list') return reply(ok({ hosts: HOSTS }))
        if (view.name === 'ssh_upload') {
          if (failUpload) return reply(ok({ ok: false, error: 'upload denied' }))
          return reply(ok({ ok: true, transferredBytes: 12, files: 1 }))
        }
        if (view.name === 'ssh_download') {
          // terminal-poll auto-fetch: the light result files come with content
          if (a.remotePath.endsWith('sweep_progress.json')) {
            fs.writeFileSync(a.localPath, JSON.stringify({ status: 'completed', total_points: 2, completed: 2 }))
          } else if (a.remotePath.endsWith('errlog.txt')) {
            fs.writeFileSync(a.localPath, 'boom\n')
          }
          if (archive) fs.copyFileSync(archive, a.localPath)
          return reply(ok({ ok: true, bytes: 512 }))
        }
        assert.ok(HOSTS.some((h) => h.alias === a.alias), `${view.name}: ssh_* calls target a registry alias (got ${a.alias})`)
        const cmd = String(a.command || '')
        if (cmd.includes('__BJOB__')) {
          if (pollSeq) return reply(ok(pollValue(pollSeq[Math.min(seqIdx++, pollSeq.length - 1)])))
          return reply(ok(pollValue(poll)))
        }
        if (cmd.includes('sleep 1; bjobs')) return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: post, stderr: '', durationMs: 3 }))
        if (cmd.includes('bsub -q')) {
          return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: 'Job <777> is submitted to queue <normal>.\n', stderr: '', durationMs: 3 }))
        }
        if (cmd.includes('tar czf .batch_fetch.tgz')) return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: '512\n', stderr: '', durationMs: 3 }))
        if (cmd.includes('ls -1') && cmd.includes('sweep_progress.json')) {
          return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: 'sweep_progress.json\n', stderr: '', durationMs: 3 }))
        }
        if (cmd.includes('wc -l')) return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: `${existing}\n`, stderr: '', durationMs: 3 }))
        if (cmd.includes('ls -1') && cmd.includes('/home/op/sim')) return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: ls, stderr: '', durationMs: 3 }))
        if (cmd.includes('nohup sh -c') && cmd.includes('.hams_ssh_done')) {
          // scheduler=ssh launch: the detached block + the .worker_started readback
          return reply(ok({
            success: true, exitCode: 0, timedOut: false, durationMs: 5, stderr: '',
            stdout: '[hams] worker detached (stdout/stderr -> ssh_worker.log)\n__STARTED__\n'
              + '{"pid": 4242, "host": "node2", "started_at": "2026-01-01T00:00:00Z", "total_points": 2}\n',
          }))
        }
        return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 3 }))
      },
    },
  }
}

function makeRunDir({ template = 'template.scs', config, under } = {}) {
  const dir = under ? fs.mkdtempSync(path.join(under, 'hams-run-')) : tmp('hams-run-')
  fs.writeFileSync(path.join(dir, template), 'simulator lang=spectre\nparameters SW=@@SW@@\n')
  fs.writeFileSync(path.join(dir, 'sweep_config.json'), JSON.stringify(config || {
    netlist_template: 'template.scs',
    parameters: { SW: [0, 1] },
    sweep_mode: 'cross_product',
  }))
  return dir
}

// A planted project root whose workspace_config.json selects the working
// environment; run dirs created `under` it resolve their settings through the
// walk-up (readSettingsFor), exactly like a real project.
function makeProjectRoot(clusterEnv = 'in-cluster') {
  const root = tmp('hams-proj-')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    settings: {
      cluster_env: clusterEnv, machine_id: null, remote_root: null,
      remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
      compute_script_local: 'python', compute_script_remote: 'python',
    },
  }, null, 2))
  return root
}

// A mocked ctx.shell seam (the in-cluster local executor): records every
// command and answers the same probe shapes the ssh mock does. Any ssh tool
// call throws — in-cluster paths must never touch dsh-ssh.
function makeShellCtx({ existing = 0, poll = null, project = null, jobs = null } = {}) {
  const proj = project ?? makeAnchoredProject('in-cluster')
  const commands = []
  const okExec = (stdout) => ({
    exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 30_000,
    stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false },
  })
  return {
    commands,
    __fixtureProject: proj,
    get: serviceGet(jobs),
    workspaceRegistry: registryFor(proj),
    shell: {
      resolve: (req) => ({ onExpiry: 'kill', stdoutMaxBytes: 1 << 20, ...req, workdir: req.workdir || process.cwd() }),
      execute: async (spec) => {
        const cmd = String(spec.command)
        commands.push(cmd)
        let stdout = ''
        if (cmd.includes('__BJOB__')) stdout = poll ? pollValue(poll).stdout : '__BJOB__\n777 RUN\n__META__\n2\n__DIRS__\n2\n__PROG__\n'
        else if (cmd.includes('wc -l')) stdout = `${existing}\n`
        else if (cmd.includes('bsub -q')) stdout = 'Job <777> is submitted to queue <normal>.\n'
        else if (cmd.includes('sleep 1; bjobs')) stdout = '777 RUN\n__STARTED__\n'
        else if (cmd.includes('ls -1') && cmd.includes('sweep_progress.json')) stdout = 'sweep_progress.json\n'
        return {
          status: 'completed', exitCode: 0, signal: null, done: Promise.resolve(),
          readOutput: () => ({ delta: '', lossy: false }), kill: () => false,
          result: async () => okExec(stdout),
        }
      },
    },
    tools: {
      get: () => undefined,
      execute: async () => { throw new Error('in-cluster paths must not touch the ssh tools') },
    },
  }
}

// A POSIX-shaped "shared filesystem" root unique per call: on Windows Node
// resolves /x against the current drive, so the copies land on a real,
// cleanup-safe path either way.
function makeSharedRoot() {
  return `/hams_ic_${process.pid}_${Date.now()}`
}

// The fixture projects declare their scheduler explicitly; the batch tools'
// omitted `scheduler` argument now defaults to ssh, so the harness fills an
// omitted argument from the fixture project's settings (the way a model
// following the consistency gate's hint submits). The queue-chain tests keep
// testing the lsf chain; the omitted-argument fallback itself is exercised
// with fillScheduler: false.
function tool(ctx, name, { fillScheduler = true } = {}) {
  const def = toolDefinitions(ctx).find((d) => d.name === name)
  assert.ok(def, name)
  const t = makeTool(def)
  // inject the harness's anchored project as the explicit `project`
  // argument of every call (the session seam itself is covered in
  // server.test.mjs / selfcheck.test.mjs)
  const proj = ctx.__fixtureProject
  if (!proj) return t
  const run = t.execute
  t.execute = (args = {}, exec) => {
    const merged = { project: proj, ...args }
    if (fillScheduler && name === 'batch_submit' && merged.scheduler === undefined && merged.project) {
      merged.scheduler = readSettingsAt(merged.project).scheduler
    }
    return run(merged, exec)
  }
  return t
}

test('worker scripts root: env override resolves, bad values and pluginScripts layout', () => {
  assert.equal(simScriptsDir(), SCRIPTS_ROOT)

  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = path.join(SCRIPTS_ROOT, 'missing')
  assert.throws(() => simScriptsDir(), /HARNESSAMS_SIM_SCRIPTS_DIR is not a usable worker scripts root/)
  // an existing directory that lost the worker is just as unusable
  const noWorker = tmp('hams-noworker-')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = noWorker
  assert.throws(() => simScriptsDir(), /HARNESSAMS_SIM_SCRIPTS_DIR is not a usable worker scripts root/)
  fs.rmSync(noWorker, { recursive: true, force: true })
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = SCRIPTS_ROOT

  // Upload manifest: relative POSIX layout, __pycache__/.pyc skipped, sorted.
  const rels = pluginScripts(SCRIPTS_ROOT).map((s) => s.rel)
  assert.deepEqual(rels, [
    'common/common_sweep_engine.py',
    'common/common_workspace.py',
    'spectre/spectre_sweep_worker.py',
  ])
  for (const s of pluginScripts(SCRIPTS_ROOT)) {
    assert.equal(s.local, path.join(SCRIPTS_ROOT, ...s.rel.split('/')))
  }

  // The sibling assets bucket: snp_common resolves its numfallback
  // import at <scripts root>/../assets, so that is the one probe — absent in
  // the bare fixture, listed when planted next to a scripts root.
  assert.deepEqual(pluginAssets(SCRIPTS_ROOT), [], 'no sibling assets dir in the bare fixture')
  const base = tmp('hams-assets-')
  const aRoot = path.join(base, 'scripts')
  fs.mkdirSync(path.join(aRoot, 'spectre'), { recursive: true })
  fs.mkdirSync(path.join(base, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(base, 'assets', 'numfallback.py'), '# fallback\n')
  fs.writeFileSync(path.join(base, 'assets', 'notes.txt'), 'ignored\n')
  const assets = pluginAssets(aRoot)
  assert.deepEqual(assets.map((a) => a.rel), ['numfallback.py'])
  assert.equal(assets[0].local, path.join(base, 'assets', 'numfallback.py'))
})

const PACKAGED_ROOT = packagedScriptsCandidates().find(isUsableScriptsRoot)

test('worker scripts root: an unusable configured root stands in a usable packaged tree',
  { skip: PACKAGED_ROOT ? false : 'no packaged scripts tree in this checkout' }, () => {
    const prev = process.env.HARNESSAMS_SIM_SCRIPTS_DIR
    delete process.env.HARNESSAMS_SIM_SCRIPTS_DIR
    const dir = tmp('hams-stale-root-')
    try {
      const proj = path.join(dir, 'proj')
      fs.mkdirSync(path.join(proj, '.harnessams'), { recursive: true })
      const writeConfig = (root) => fs.writeFileSync(path.join(proj, '.harnessams', 'workspace_config.json'),
        JSON.stringify({
          version: 1,
          workspace: { sim_scripts_dir: root, trash_dir: '.harnessams/trash' },
          settings: {},
        }, null, 2), 'utf8')
      // the stale-layout shape: the configured path does not exist
      const missing = path.join(dir, 'old-layout', 'scripts')
      writeConfig(missing)
      assert.equal(simScriptsDir(proj), path.resolve(PACKAGED_ROOT))
      assert.match(scriptsRootWarning(proj), /using the packaged scripts tree/)
      // a leftover directory without the worker is not a scripts root either
      fs.mkdirSync(missing, { recursive: true })
      assert.equal(simScriptsDir(proj), path.resolve(PACKAGED_ROOT))
      assert.match(scriptsRootWarning(proj), /not a usable worker scripts root/)
    } finally {
      if (prev === undefined) delete process.env.HARNESSAMS_SIM_SCRIPTS_DIR
      else process.env.HARNESSAMS_SIM_SCRIPTS_DIR = prev
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

test('batch_submit resolves machine/root from the project settings and uploads the sibling assets bucket', async () => {
  const base = tmp('hams-fb-')
  const scriptsRoot = path.join(base, 'scripts')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.mkdirSync(path.join(base, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  fs.writeFileSync(path.join(base, 'assets', 'numfallback.py'), '# fallback\n')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const root = tmp('hams-proj-')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    settings: {
      cluster_env: 'out-of-cluster', machine_id: 'node1', remote_root: '/home/op/sim',
      remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
      compute_script_local: 'python', compute_script_remote: 'python',
    },
  }, null, 2))
  try {
    const run = makeRunDir({ under: root })
    const ctx = makeCtx({ project: root })
    // machine_id and remote_root deliberately omitted: both must resolve from
    // the project settings (the session-resolved project, injected by
    // the harness registry — no walk-up)
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.remote_dir, '/home/op/sim/batch1')
    const uploads = ctx.calls.filter((c) => c.name === 'ssh_upload')
      .map((c) => c.arguments.remotePath)
    assert.ok(uploads.includes('/home/op/sim/.harnessams/scripts/spectre/spectre_sweep_worker.py'),
      'worker uploaded from the configured scripts root')
    assert.ok(uploads.includes('/home/op/sim/.harnessams/assets/numfallback.py'),
      'the sibling assets bucket uploads beside the scripts root')
  } finally {
    restoreEnv()
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('batch_submit / batch_poll: a relative run_dir resolves against the project root', async () => {
  const root = makeAnchoredProject('out-of-cluster', { machine_id: 'node1', remote_root: '/home/op/sim' })
  try {
    const run = makeRunDir({ under: root })
    const rel = path.relative(root, run)
    assert.ok(!path.isAbsolute(rel), 'fixture run dir sits inside the project')
    const ctx = makeCtx({ project: root })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: rel, remote_dir: 'batch-rel', worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.ok(fs.existsSync(path.join(run, '.batch_job.json')), 'the job record landed in the project-relative run dir')
    // the built-in pre-check (a nested call without agent identity) receives the anchored dir
    const pre = ctx.calls.find((c) => c.name === 'spectre_pre_check')
    assert.ok(pre, 'the pre-check ran')
    assert.equal(pre.arguments.run_dir, run)
    const poll = await tool(ctx, 'batch_poll').execute({ run_dir: rel, wait_sec: 0 }, {})
    assert.equal(poll.ok, true, JSON.stringify(poll))
    assert.equal(poll.remote_dir, '/home/op/sim/batch-rel')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('batch_submit: a missing run_dir still reports the project-anchored path', async () => {
  const root = makeAnchoredProject('out-of-cluster', { machine_id: 'node1', remote_root: '/home/op/sim' })
  try {
    const ctx = makeCtx({ project: root })
    await assert.rejects(
      () => tool(ctx, 'batch_submit').execute({ run_dir: 'nowhere', remote_dir: 'batch-x', worker: 'spectre/spectre_sweep_worker.py' }, {}),
      (e) => String(e.message) === `directory does not exist: ${path.join(root, 'nowhere')}`,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// Read-side reconcile: a hand-edited AGENTS.md yaml row takes effect
// at the very next batch_submit read — no write in between; an illegal row
// keeps the stored value and warns into the submit result.
test('batch_submit overlays a hand-edited AGENTS.md block at READ time', async () => {
  const base = tmp('hams-ov-')
  const scriptsRoot = path.join(base, 'scripts')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const root = tmp('hams-proj-')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  const settings = {
    cluster_env: 'out-of-cluster', machine_id: 'node1', remote_root: '/home/op/sim',
    selfcheck_remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
    compute_script_local: 'python', compute_script_remote: 'python',
  }
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1, settings,
  }, null, 2))
  try {
    // a values sync marks the block (synced_at); the hand-edit then rewrites
    // the remote_root row to a different root
    await syncAgentsMd({}, { project: { path: root, title: 'P' }, settings })
    const file = path.join(root, 'AGENTS.md')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('  remote_root: "/home/op/sim"', '  remote_root: "/home/op/other"'))
    const run = makeRunDir({ under: root })
    const res = await tool(makeCtx({ project: root }), 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.remote_dir, '/home/op/other/batch1', 'the hand-edited remote_root won at read time')

    // an illegal row (a bare-name interpreter pin): the stored value stands and
    // the submit result carries the warning
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
      .replace('  remote_root: "/home/op/other"', '  remote_root: "/home/op/sim"')
      .replace('  remote_python: null', '  remote_python: "python3"'))
    const res2 = await tool(makeCtx({ project: root }), 'batch_submit').execute({
      run_dir: makeRunDir({ under: root }), remote_dir: 'batch2', worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res2.ok, true, JSON.stringify(res2))
    assert.match(res2.warnings.join('\n'), /remote_python .*not adopted/)
  } finally {
    restoreEnv()
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// PEND right after bsub is the expected state (queueing), not a
// failure — the submit result says queued with zero failure-shaped warnings.
test('batch_submit classifies a queued (PEND) job as expected — state queued, no warnings', async () => {
  const base = tmp('hams-pend-')
  const scriptsRoot = path.join(base, 'scripts')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const root = tmp('hams-proj-')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    settings: {
      cluster_env: 'out-of-cluster', machine_id: 'node1', remote_root: '/home/op/sim',
      remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
      compute_script_local: 'python', compute_script_remote: 'python',
    },
  }, null, 2))
  try {
    const run = makeRunDir({ under: root })
    const ctx = makeCtx({ project: root, post: '777 PEND\n' })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.state, 'queued')
    assert.deepEqual(res.warnings, [])
    assert.equal(res.job_id, '777')
  } finally {
    restoreEnv()
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// The post-submit check's shell status says whether the check RAN, never what
// it found: a queued job has no .worker_started yet, and that absence is read
// off the markers — so the command must not end on the marker probe (whose
// `test -f` is non-zero precisely in that normal case) and must still go
// non-zero on a lost run dir.
test('postSubmitCommand: a missing .worker_started is not a failed check; only a lost run dir is', () => {
  const cmd = postSubmitCommand('/home/op/sim/batch1', '777')
  assert.ok(cmd.startsWith('cd "/home/op/sim/batch1" || exit 9; sleep 1; bjobs -noheader -o \'jobid stat\' "777" 2>&1; '), cmd)
  assert.ok(cmd.endsWith('test -f errlog.txt && echo __ERRLOG__; test -f .worker_started && echo __STARTED__; true'), cmd)
  // nothing in the tail may leave the probe's status as the command status
  assert.ok(!cmd.includes('&& sleep 1'), cmd)
})

// The second-hop (ProxyJump) policy — a dsh-ssh entry without a jump chain
// still runs DIRECT (never blocked), and the submit says so only when the
// worker runs ON that host (scheduler=ssh). The queue submits (lsf) and the
// out-of-cluster local run both target a submit host, where the direct
// connection is the point of the schedule. An alias absent from the registry
// stays the hard up-front error (resolveMachine).
test('batch_submit second-hop policy: scheduler=ssh warns on a jump-less entry; queue and local runs stay silent', async () => {
  try {
    // scheduler=ssh runs the worker on the host: a jump-less entry is worth
    // saying out loud, and the detached launch still goes through
    const sshProj = makeAnchoredProject('out-of-cluster', {
      scheduler: 'ssh', machine_id: 'lab9', remote_root: '/home/op/sim',
    })
    const ctx = makeCtx({ project: sshProj })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir({ under: sshProj }), remote_dir: 'batch1', scheduler: 'ssh',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.state, 'running')
    assert.ok(res.warnings.some((w) => /no ProxyJump \(second hop\)/.test(String(w))), JSON.stringify(res.warnings))

    // a machine carrying a jump chain stays silent
    const res2 = await tool(makeCtx({ project: sshProj }), 'batch_submit').execute({
      run_dir: makeRunDir({ under: sshProj }), remote_dir: 'batch2', machine_id: 'node1',
      scheduler: 'ssh', worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res2.ok, true, JSON.stringify(res2))
    assert.ok(!res2.warnings.some((w) => /ProxyJump/.test(String(w))), JSON.stringify(res2.warnings))

    // scheduler=lsf submits THROUGH that host (upload + bsub), so the direct
    // connection is the definition of the schedule, not a missing second hop
    const lsfProj = makeAnchoredProject('out-of-cluster', {
      scheduler: 'lsf', machine_id: 'lab9', remote_root: '/home/op/sim',
    })
    const res3 = await tool(makeCtx({ project: lsfProj, post: '777 PEND\n' }), 'batch_submit').execute({
      run_dir: makeRunDir({ under: lsfProj }), remote_dir: 'batch3', worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res3.ok, true, JSON.stringify(res3))
    assert.equal(res3.state, 'queued')
    assert.ok(!res3.warnings.some((w) => /ProxyJump/.test(String(w))), JSON.stringify(res3.warnings))
  } finally {
    restoreEnv()
  }
})

// The session-level max-points-per-scan gate. A 222-point
// sweep_config against the calling session's limit of 100 rejects before any
// upload; raising the session field to 250 lets the same scan through.
test('batch_submit enforces the session max-points-per-scan gate', async () => {
  const base = tmp('hams-mp-')
  const scriptsRoot = path.join(base, 'scripts')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const root = tmp('hams-proj-')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    settings: {
      cluster_env: 'out-of-cluster', machine_id: 'node1', remote_root: '/home/op/sim',
      remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
      compute_script_local: 'python', compute_script_remote: 'python',
    },
  }, null, 2))
  const sessionsFile = path.join(root, '.harnessams', 'sessions.json')
  const writeSessions = (limit) => fs.writeFileSync(sessionsFile, JSON.stringify({
    version: 2,
    sessions: { 'sess-gate': { display: 'session', reports: [], max_points_per_scan: limit } },
  }, null, 2))
  try {
    const cpf = Array.from({ length: 111 }, (_, i) => String(i + 10)) // 111 x 2 = 222 points
    const run = makeRunDir({ under: root, config: {
      netlist_template: 'template.scs',
      parameters: { cpf, SW: [0, 1] },
      sweep_mode: 'cross_product',
    } })
    const exec = { agent: { id: 'sess-gate' } }
    writeSessions(100)
    const gateCtx = makeCtx({ project: root })
    await assert.rejects(tool(gateCtx, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', worker: 'spectre/spectre_sweep_worker.py',
    }, exec), /max points per scan: 222 > 100/)
    // the reject happens before anything is staged: no ssh call left the mock
    assert.equal(gateCtx.calls.length, 0)
    writeSessions(250)
    const res = await tool(makeCtx({ project: root }), 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', worker: 'spectre/spectre_sweep_worker.py',
    }, exec)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.state, 'running')
  } finally {
    restoreEnv()
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// The subagent anchoring policy (src/subagent.js). A delegated
// subagent's own id is never workspace-accounted; its effective id is the
// topmost user-visible ancestor, so the scan-size gate reads the USER session's
// limit and the nested pre-check call carries the USER session's confirmed
// table. The fixture drops makeCtx's explicit `project` injection and accounts
// only the ancestor session in the registry — the lineage walk is the only way
// through.
test('batch_submit anchors a subagent call on the ancestor session (gate + nested pre-check table)', async () => {
  const base = tmp('hams-sub-')
  const scriptsRoot = path.join(base, 'scripts')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const root = tmp('hams-proj-')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    settings: {
      cluster_env: 'out-of-cluster', machine_id: 'node1', remote_root: '/home/op/sim',
      remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
      compute_script_local: 'python', compute_script_remote: 'python',
    },
  }, null, 2))
  const sessionsFile = path.join(root, '.harnessams', 'sessions.json')
  const table = {
    rcl: { r: [0.1, 1e6], c: [1e-15, 1e-6], l: [1e-13, 1e-8] },
    mult: { nf: [1, 128], m: [1, 1000] }, nf_warn: 64, unit_check: false,
  }
  const writeSessions = (limit) => fs.writeFileSync(sessionsFile, JSON.stringify({
    version: 2,
    sessions: { 'sess-user': { display: 'session', reports: [], max_points_per_scan: limit, check_params: table } },
  }, null, 2))
  try {
    const cpf = Array.from({ length: 111 }, (_, i) => String(i + 10)) // 111 x 2 = 222 points
    const run = makeRunDir({ under: root, config: {
      netlist_template: 'template.scs',
      parameters: { cpf, SW: [0, 1] },
      sweep_mode: 'cross_product',
    } })
    // only the ANCESTOR is accounted; the child resolves through the walk
    const userAgent = { id: 'sess-user', session: { header: {} } }
    const ctx = makeCtx({ project: root })
    delete ctx.__fixtureProject // no explicit project injection
    ctx.workspaceRegistry = { list: () => [{ id: 'ws-fixture', path: root, title: 'fixture', sessionIds: ['sess-user'] }] }
    const agents = new Map([['sess-user', userAgent]])
    ctx.agents = { get: (id) => agents.get(id) }
    const exec = { agent: {
      id: 'sess-child',
      session: { header: { origin: 'subagent', parentSession: 'sess-user', isSeeded: true } },
    } }
    writeSessions(100)
    await assert.rejects(tool(ctx, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', worker: 'spectre/spectre_sweep_worker.py',
    }, exec), /max points per scan: 222 > 100/)
    assert.equal(ctx.calls.length, 0, 'the reject happens before anything is staged')
    // raise the user session's limit and submit through: the nested
    // spectre_pre_check call must carry the ANCESTOR session's table
    writeSessions(250)
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', worker: 'spectre/spectre_sweep_worker.py',
    }, exec)
    assert.equal(res.ok, true, JSON.stringify(res))
    const preCheck = ctx.calls.find((c) => c.name === 'spectre_pre_check')
    assert.ok(preCheck, 'the built-in gate ran')
    assert.deepEqual(preCheck.arguments.check_params, table)
  } finally {
    restoreEnv()
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('poll output parsing: job states and shell splices', () => {
  const parsed = parsePollOutput(pollValue({ meta: 2, total: 2 }).stdout, { total: 2 })
  assert.equal(parsed.state, 'completed')
  assert.equal(parsed.completed, 2)
  const empty = parsePollOutput(pollValue({ meta: 2, bjobs: 'No job found' }).stdout, { total: 2 })
  assert.equal(empty.state, 'completed')
  const running = parsePollOutput(pollValue({ meta: 1, total: 2, status: 'running' }).stdout, { total: 2 })
  assert.equal(running.state, 'running')

  // failure first: every failed point still writes a point_meta.json, so the
  // meta count alone used to report a fully failed sweep as completed
  const allFailed = parsePollOutput(
    pollValue({ meta: 3, total: 3, status: 'failed', bjobs: '777 EXIT' }).stdout, { total: 3 })
  assert.equal(allFailed.state, 'failed', JSON.stringify(allFailed))
  assert.equal(allFailed.failed, 0) // the parser keeps the worker's own counts
  // partial is terminal even after points landed (it used to lose to `running`)
  const partial = parsePollOutput(
    pollValue({ meta: 2, total: 3, status: 'running', bjobs: '777 DONE' }).stdout, { total: 3 })
  assert.equal(partial.state, 'partial', JSON.stringify(partial))
  // a queue that forgot the job id counts as finished only when the run left
  // a trace — a mistyped id with nothing on disk stays unknown
  const goneTrace = parsePollOutput(
    pollValue({ meta: 2, total: 3, status: 'running', bjobs: 'No job found' }).stdout, { total: 3 })
  assert.equal(goneTrace.state, 'partial', JSON.stringify(goneTrace))
  const goneBare = parsePollOutput(
    '__BJOB__\nNo job found\n__META__\n0\n__DIRS__\n0\n__PROG__\n__ERR__\n', { total: 3 })
  assert.equal(goneBare.state, 'unknown', JSON.stringify(goneBare))
  // a stale errlog from an overwrite replay must not override a green progress
  const staleErr = parsePollOutput(
    pollValue({ meta: 2, total: 2, status: 'completed', errlog: '[old] worker exited non-zero' }).stdout,
    { total: 2 })
  assert.equal(staleErr.state, 'completed', JSON.stringify(staleErr))
  // A progress file written WITHOUT a trailing newline
  // makes the shell splice `cat sweep_progress.json` straight into `echo __ERR__`
  // (`}__ERR__`). The section split must tolerate the missing boundary newline
  // — a spliced shape must parse, never silently degrade to null.
  const noNl = '__BJOB__\n777 RUN\n__META__\n1\n__DIRS__\n1\n__PROG__\n'
    + '{"status": "running", "total_points": 2, "completed": 1, "succeeded": 1, "failed": 0,'
    + ' "simulator": "fake", "compute_node": "node3"}__ERR__\n'
  const spliced = parsePollOutput(noNl, { total: 2 })
  assert.equal(spliced.succeeded, 1)
  assert.equal(spliced.compute_node, 'node3')
  assert.equal(spliced.errlog_tail, null)
})

test('submit/ssh commands carry the replay idempotency guards (and bsub -m)', () => {
  const submit = buildSubmitCommand({
    remoteDir: '/home/op/sim/batch1', python: 'python3',
    workerPath: '/root/.harnessams/scripts/spectre/spectre_sweep_worker.py', workerArgs: [],
  })
  // marker read-back (twice: fast path + inside the flock) + flock + write-on-success
  assert.ok((submit.match(/cat \.hams_submitted/g) ?? []).length >= 2, 'marker must be read back, not skipped')
  assert.ok(submit.includes('flock 9'), 'flock serializes concurrent first attempts')
  assert.ok(submit.includes('| tee .hams_submitted'), 'marker written with the bsub output')
  assert.ok(submit.includes('"$rc" -eq 0'), 'marker only written when bsub exits 0')
  assert.ok(!submit.includes('-m'), 'no host pin without lsf_node')

  // lsf_node pins the job (bsub -m "<node>"): single host or host list
  const pinned = buildSubmitCommand({
    remoteDir: '/home/op/sim/batch1', python: 'python3',
    workerPath: '/w/spectre_sweep_worker.py', workerArgs: [], node: 'node2',
  })
  assert.match(pinned, /-m "node2"/)
  const pinnedList = buildSubmitCommand({
    remoteDir: '/home/op/sim/batch1', python: 'python3',
    workerPath: '/w/spectre_sweep_worker.py', workerArgs: [], node: 'node2 node3',
  })
  assert.match(pinnedList, /-m "node2 node3"/)

  const ssh = buildSshCommand({
    remoteDir: '/home/op/sim/fore', python: 'python3',
    workerPath: '/root/.harnessams/scripts/spectre/spectre_sweep_worker.py', workerArgs: [],
  })
  assert.ok((ssh.match(/\.hams_ssh_done/g) ?? []).length >= 3, 'done marker checked twice + touched')
  assert.ok(ssh.includes('flock 9'), 'ssh also serializes replays behind a live run')
  assert.ok(ssh.includes('&& touch .hams_ssh_done'), 'marker written only on worker success')
  // a dead worker writes an errlog line: without it the poll has no terminal
  // signal for an ssh launch that never produced a point
  assert.match(ssh, />> errlog\.txt/, 'the ssh launch records a non-zero exit in errlog.txt')
  assert.ok(!submit.includes('rm -f .hams_submitted'), 'plain submit never clears markers')

  // overwrite=true: a finished batch re-runs — stale markers are
  // cleared under the lock, and the fresh markers carry a tag so a replay of
  // the SAME overwrite call still short-circuits instead of double-running
  const ow = buildSubmitCommand({
    remoteDir: '/home/op/sim/batch1', python: 'python3',
    workerPath: '/w/spectre_sweep_worker.py', workerArgs: [], overwrite: true,
  })
  assert.match(ow, /rm -f \.hams_submitted \.hams_ssh_done/, 'stale markers cleared')
  assert.match(ow, /grep -q "\^#hams-overwrite" \.hams_submitted/, 'a tagged fresh marker still short-circuits')
  assert.match(ow, /#hams-overwrite\\n' "\$out"/, 'the marker this run writes is tagged')

  const owSsh = buildSshCommand({
    remoteDir: '/home/op/sim/fore', python: 'python3',
    workerPath: '/w/spectre_sweep_worker.py', workerArgs: [], overwrite: true,
  })
  assert.match(owSsh, /rm -f \.hams_submitted \.hams_ssh_done/, 'ssh clears both markers too')
  assert.match(owSsh, /#hams-overwrite\\+n' > \.hams_ssh_done/, 'the done marker is tagged')
})

test('batch_submit uploads the worker scripts tree and run files, then records the job', async () => {
  const run = makeRunDir()
  try {
    const ctx = makeCtx()
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run,
      remote_dir: 'batch1',
      machine_id: 'node1',
      remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
      worker_args: ['--config', 'sweep_config.json', '--max-parallel', '2'],
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.job_id, '777')
    assert.equal(res.remote_dir, '/home/op/sim/batch1')
    assert.equal(res.state, 'running')

    const job = JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
    assert.equal(job.job_id, '777')
    assert.equal(job.total_points, 2)
    assert.equal(job.remote_dir, '/home/op/sim/batch1')

    // fixture tree = 3 scripts (common x2 + spectre worker) + 2 run files
    const uploads = ctx.calls.filter((c) => c.name === 'ssh_upload')
      .map((c) => c.arguments.remotePath)
    assert.ok(uploads.includes('/home/op/sim/.harnessams/scripts/spectre/spectre_sweep_worker.py'))
    assert.ok(uploads.includes('/home/op/sim/.harnessams/scripts/common/common_sweep_engine.py'))
    assert.ok(uploads.includes('/home/op/sim/batch1/template.scs'))
    assert.ok(uploads.includes('/home/op/sim/batch1/sweep_config.json'))
    assert.equal(uploads.length, 5, uploads.join('\n'))

    const bsub = ctx.calls.find((c) => c.name === 'ssh_exec'
      && String(c.arguments.command).includes('bsub -q'))
    assert.ok(bsub, 'bsub command sent')
    // execRemote wraps commands as `timeout … -- sh -c "<cmd>"` with the inner
    // double quotes escaped; flatten the escapes before asserting on the payload
    const flat = String(bsub.arguments.command).replace(/\\"/g, '"')
    assert.match(flat, /"--work-dir" "\/home\/op\/sim\/batch1"/)
    assert.match(flat, /spectre_sweep_worker\.py/)
    assert.match(flat, /\.hams_submitted/, 'LSF submit carries the marker guard')
  } finally {
    restoreEnv()
  }
})

test('batch_submit runs the SmartAnaSim netlist pre-check before staging', async () => {
  try {
    const run = makeRunDir()
    const ctx = makeCtx()
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, { agent: { id: 'session-aaaa1111-2222-3332-4444-555555555555' } })
    assert.equal(res.ok, true, JSON.stringify(res))
    // the check ran BEFORE any staging; the session has confirmed no table,
    // so nothing rides along and the engine runs on its built-in defaults
    const pre = ctx.calls.find((c) => c.name === 'spectre_pre_check')
    assert.ok(pre, 'the pre-check ran')
    assert.equal(pre.arguments.run_dir, run)
    assert.equal(pre.arguments.check_params, undefined)
    assert.ok(ctx.calls.findIndex((c) => c.name === 'spectre_pre_check')
      < ctx.calls.findIndex((c) => c.name === 'ssh_upload'), 'check precedes uploads')
    // pre-check warnings ride into the submit result
    const ctx2 = makeCtx({ preCheck: { warnings: ['params: swept parameter SW is never referenced by the circuit'] } })
    const res2 = await tool(ctx2, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch2', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.ok(res2.warnings.some((w) => String(w).includes('never referenced')),
      JSON.stringify(res2.warnings))
  } finally {
    restoreEnv()
  }
})

test('batch_submit fails closed on pre-check errors; no_pre_check waives, a missing tool warns', async () => {
  try {
    const run = makeRunDir()
    const base = {
      run_dir: run, machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }
    // errors -> the submit throws with the findings and the waiver hint,
    // before anything is staged
    const ctx = makeCtx({ preCheck: { fail: true } })
    await assert.rejects(() => tool(ctx, 'batch_submit').execute(
      { ...base, remote_dir: 'batch1' }, {}), (e) => {
      assert.match(String(e.message), /spectre pre-check failed/)
      assert.match(String(e.message), /no_pre_check: true/)
      assert.match(String(e.message), /simulator lang=spectre/)
      return true
    })
    assert.ok(!ctx.calls.some((c) => c.name === 'ssh_upload'), 'nothing staged after a failed pre-check')
    // no_pre_check: true skips the check entirely
    const ctx2 = makeCtx({ preCheck: { fail: true } })
    const res = await tool(ctx2, 'batch_submit').execute(
      { ...base, remote_dir: 'batch3', no_pre_check: true }, {})
    assert.equal(res.ok, true)
    assert.ok(!ctx2.calls.some((c) => c.name === 'spectre_pre_check'), 'the check is skipped')
    // a missing tool is fail-open: the submit proceeds with a warning
    const ctx3 = makeCtx({ preCheck: { missing: true } })
    const res3 = await tool(ctx3, 'batch_submit').execute(
      { ...base, remote_dir: 'batch4' }, {})
    assert.equal(res3.ok, true)
    assert.ok(res3.warnings.some((w) => String(w).includes('spectre_pre_check is not registered')),
      JSON.stringify(res3.warnings))
  } finally {
    restoreEnv()
  }
})

test('batch_submit rejects a worker outside the scripts root with guidance', async () => {
  try {
    const ctx = makeCtx()
    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: 'batch1', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/no_such_worker.py',
    }, {}), /worker script not found under the project sim_scripts_dir/)
    // A bare file name is a path-form slip, not a bad scripts root: the error
    // names the path the caller meant and does not send them to the config.
    let bare = null
    try {
      await tool(ctx, 'batch_submit').execute({
        run_dir: makeRunDir(), remote_dir: 'batch2', machine_id: 'node1', remote_root: '/home/op/sim',
        worker: 'spectre_sweep_worker.py',
      }, {})
    } catch (e) { bare = e }
    assert.ok(bare, 'a bare worker name is rejected')
    assert.match(String(bare.message), /did you mean "spectre\/spectre_sweep_worker\.py"/)
    assert.ok(!String(bare.message).includes('workspace_config.json'), String(bare.message))
  } finally {
    restoreEnv()
  }
})

test('batch_submit scheduler=ssh launches the worker detached on the target host (no bsub)', async () => {
  const run = makeRunDir()
  try {
    const ctx = makeCtx()
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run,
      remote_dir: 'fore',
      machine_id: 'node1',
      remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
      scheduler: 'ssh',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.scheduler, 'ssh')
    // a quick launch returns the non-terminal state — the mocked worker
    // reports its .worker_started marker, so the startup verification maps to running
    assert.equal(res.state, 'running')
    assert.match(res.output, /worker detached/)

    const job = JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
    assert.equal(job.scheduler, 'ssh')
    assert.equal(job.queue, null)
    assert.equal(job.cluster_env, 'out-of-cluster')
    assert.match(job.job_id, /^ssh-/)
    assert.equal(job.remote_dir, '/home/op/sim/fore')

    const launch = ctx.calls.find((c) => c.name === 'ssh_exec'
      && String(c.arguments.command).includes('spectre_sweep_worker.py'))
    assert.ok(launch, 'ssh worker command sent')
    const ssh = String(launch.arguments.command).replace(/\\+"/g, '"')
    assert.match(ssh, /"--work-dir" "\/home\/op\/sim\/fore"/)
    assert.ok(ssh.includes('.hams_ssh_done'), 'ssh run carries the done-marker guard')
    // the guarded block is backgrounded with every fd redirected
    // (survives the channel closing) and the foreground waits for the marker
    assert.ok(ssh.includes('nohup sh -c'), 'guarded block runs under nohup')
    assert.ok(ssh.includes('> ssh_worker.log 2>&1 < /dev/null &'), 'worker fds redirected away from the channel')
    assert.match(ssh, /while \[ \\?\$i -lt 20 \]/, 'bounded startup wait')
    assert.ok(ssh.includes('.worker_started'), 'startup wait watches the worker marker')
    assert.ok(ssh.includes('__STARTED__'), 'startup verification marker in the launch output')
    // the exec budget is launch-scale (60 s + execRemote's 90 s headroom), not a per-run deadline
    assert.equal(launch.arguments.timeoutMs, 150_000)
  } finally {
    restoreEnv()
  }
})

test('batch_submit scheduler=local out-of-cluster: the login-node run — detached over dsh-ssh, no queue, no second-hop warning', async () => {
  const run = makeRunDir()
  try {
    // lab9 is the jump-less registry entry: a direct connection is the point
    // of this schedule, so the submit carries no ProxyJump advisory
    const ctx = makeCtx()
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run,
      remote_dir: 'fore',
      machine_id: 'lab9',
      remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
      scheduler: 'local',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.scheduler, 'local')
    assert.equal(res.state, 'running')
    assert.ok(!res.warnings.some((w) => /ProxyJump/.test(String(w))), JSON.stringify(res.warnings))

    const job = JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
    assert.equal(job.scheduler, 'local')
    assert.equal(job.cluster_env, 'out-of-cluster')
    assert.equal(job.machine_id, 'lab9')
    assert.equal(job.queue, null)
    assert.match(job.job_id, /^local-/)
    assert.equal(job.remote_dir, '/home/op/sim/fore')

    // the launch is the ssh scheduler's detached guard block, sent to the
    // login node; nothing asks a queue and the staging crossed dsh-ssh
    const launch = ctx.calls.find((c) => c.name === 'ssh_exec'
      && String(c.arguments.command).includes('spectre_sweep_worker.py'))
    assert.ok(launch, 'worker command sent to the login node')
    assert.equal(launch.arguments.alias, 'lab9')
    const cmd = String(launch.arguments.command)
    assert.ok(cmd.includes('nohup sh -c') && cmd.includes('.hams_ssh_done'), 'the detached guard block')
    assert.ok(!ctx.calls.some((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes('bsub -q')), 'no bsub')
    assert.ok(ctx.calls.some((c) => c.name === 'ssh_upload'), 'the run dir and scripts uploaded over ssh')

    // the poll is a remote progress-file poll (no bjobs); a terminal state
    // fetches the light result set like every remote batch
    const poll = await tool(ctx, 'batch_poll').execute({ run_dir: run }, {})
    assert.equal(poll.ok, true, JSON.stringify(poll))
    assert.equal(poll.scheduler, 'local')
    assert.equal(poll.state, 'completed')
    assert.match(poll.verdict, verdictRe('All success at <STAMP>'))
    assert.ok(fs.existsSync(path.join(run, 'sweep_progress.json')), 'the light result file landed in run_dir')
    const pollCmd = ctx.calls.filter((c) => c.name === 'ssh_exec').map((c) => String(c.arguments.command))
      .find((c) => c.includes('__BJOB__'))
    assert.ok(pollCmd.includes('(scheduler=local)'), 'the progress-file variant names the scheduler')
    assert.ok(!pollCmd.includes('bjobs'), 'a login-node run has no queue job')
  } finally {
    restoreEnv()
  }
})

test('pollCommand: the login-node run reads the batch progress files, never bjobs', () => {
  const cmd = pollCommand({ remoteDir: '/home/op/sim/fore', jobId: 'local-1', scheduler: 'local' })
  assert.ok(cmd.includes('__BJOB__; echo "(scheduler=local)"'))
  assert.ok(!cmd.includes('bjobs'))
  assert.ok(cmd.includes('__META__') && cmd.includes('point_meta.json') && cmd.includes('sweep_progress.json'))
  // the parsed frame reads like an ssh one: no queue state to classify
  const frame = parsePollOutput('__BJOB__\n(scheduler=local)\n__META__\n2\n__DIRS__\n2\n__PROG__\n'
    + '{"status":"completed","total_points":2,"succeeded":2}\n__ERR__\n', { total: 2 })
  assert.equal(frame.state, 'completed')
  assert.equal(frame.job_state, 'unknown')
})

test('a model call whose scheduler mismatches the project setting is rejected up front', async () => {
  // the project fixture says lsf; a pipeline call id (not the internal
  // funnel's hams-sim- prefix) asking for scheduler=ssh fails BEFORE anything
  // is staged or uploaded — and the omitted scheduler defaults to ssh, so an
  // lsf-configured project catches the silent default through the same gate
  const run = makeRunDir()
  try {
    const ctx = makeCtx()
    await assert.rejects(tool(ctx, 'batch_submit', { fillScheduler: false }).execute({
      run_dir: run, remote_dir: 'fore', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py', scheduler: 'ssh',
    }, { callId: 'toolu-sched-mismatch', agent: { id: 'sess-sched' } }),
      /scheduler "ssh" does not match the project's scheduler setting "lsf"/)
    assert.equal(ctx.calls.length, 0, 'no ssh call left the mock')

    // the omitted scheduler resolves to ssh: an lsf-configured project rejects it
    // through the same gate before any remote call leaves
    await assert.rejects(tool(ctx, 'batch_submit', { fillScheduler: false }).execute({
      run_dir: makeRunDir(), remote_dir: 'fore', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, { callId: 'toolu-sched-omit', agent: { id: 'sess-sched2' } }),
      /scheduler "ssh" does not match the project's scheduler setting "lsf"/)
    assert.equal(ctx.calls.length, 0)

    // an ssh-configured project takes the omitted default as its own channel
    const sshRoot = makeAnchoredProject('out-of-cluster', {
      machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'ssh',
    })
    const ctx2 = makeCtx({ project: sshRoot })
    const res = await tool(ctx2, 'batch_submit', { fillScheduler: false }).execute({
      run_dir: makeRunDir({ under: sshRoot }), remote_dir: 'fore', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, { callId: 'toolu-sched-ssh', agent: { id: 'sess-sched3' } })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.scheduler, 'ssh')

    // a login-node project (scheduler=local) catches the silent ssh default
    // through the same gate; the explicit local call is the matching channel
    const localRoot = makeAnchoredProject('out-of-cluster', {
      machine_id: 'lab9', remote_root: '/home/op/sim', scheduler: 'local',
    })
    const ctx3 = makeCtx({ project: localRoot })
    await assert.rejects(tool(ctx3, 'batch_submit', { fillScheduler: false }).execute({
      run_dir: run, remote_dir: 'fore', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py', project: localRoot,
    }, { callId: 'toolu-sched-local', agent: { id: 'sess-sched4' } }),
      /scheduler "ssh" does not match the project's scheduler setting "local"/)
    assert.equal(ctx3.calls.length, 0, 'no ssh call left the mock')
  } finally {
    restoreEnv()
  }
})

test('the scheduler gate exempts the internal funnel (hams-sim- call ids) and call-id-less embeds', async () => {
  // the self-check's LSF->ssh fallback shape: an hams-sim- call id asking for
  // a scheduler the project did NOT configure passes the gate (the deliberate
  // fallback is the point); an embed-shaped exec without a call id passes too
  try {
    for (const exec of [{ callId: 'hams-sim-fallback', agent: { id: 'sess-fb' } }, {}]) {
      const ctx = makeCtx()
      const res = await tool(ctx, 'batch_submit').execute({
        run_dir: makeRunDir(), remote_dir: 'fore', machine_id: 'node1',
        remote_root: '/home/op/sim',
        worker: 'spectre/spectre_sweep_worker.py', scheduler: 'ssh',
      }, exec)
      assert.equal(res.ok, true, JSON.stringify(res))
      assert.equal(res.scheduler, 'ssh')
    }
  } finally {
    restoreEnv()
  }
})

test('scheduler=local: detached worker + local poll, zero ssh (in-cluster project)', async () => {
  // out-of-cluster with no machine configured: scheduler=local is now the
  // login-node run, so the submit fails for the MISSING HOST — never again on
  // "this host cannot run the worker" grounds
  await assert.rejects(() => tool(makeCtx(), 'batch_submit').execute({
    run_dir: makeRunDir(), worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local',
  }, {}), /no machine configured/)

  // a runnable fake worker under a private scripts root (the shared fixture
  // tree is a stub whose upload manifest is pinned by another test)
  const scriptsRoot = tmp('hams-local-')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), [
    'import json, os, sys',
    'wd = sys.argv[sys.argv.index("--work-dir") + 1]',
    'prog = {"status": "completed", "total_points": 2, "completed": 2, "succeeded": 2, "failed": 0,',
    '        "simulator": "spectre", "compute_node": "local", "points": [], "updated_at": "2026-11-23T00:00:00Z"}',
    'tmp = os.path.join(wd, "sweep_progress.json.tmp")',
    'with open(tmp, "w") as f: json.dump(prog, f)',
    'os.replace(tmp, os.path.join(wd, "sweep_progress.json"))',
  ].join('\n'))
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const proj = makeProjectRoot('in-cluster')
  const run = makeRunDir({ under: proj })
  try {
    const ctx = makeCtx({ project: proj })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run,
      worker: 'spectre/spectre_sweep_worker.py',
      scheduler: 'local',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.scheduler, 'local')
    assert.equal(res.state, 'running')
    assert.equal(typeof res.pid, 'number')
    // zero SSH hops — but the netlist pre-check did run as a tool call
    assert.equal(ctx.calls.filter((c) => c.name.startsWith('ssh_')).length, 0, 'local submit touches no ssh tool')
    assert.ok(ctx.calls.some((c) => c.name === 'spectre_pre_check'), 'the pre-check ran before the local spawn')

    const job = JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
    assert.equal(job.scheduler, 'local')
    assert.equal(job.total_points, 2)
    assert.ok(fs.existsSync(path.join(run, '.batch_local.out')))
    assert.ok(fs.existsSync(path.join(run, '.batch_local.err')))

    // wait_sec re-polls the local ladder until the worker's progress lands;
    // the detached worker is real async work, so its polls carry a real-time
    // budget (30 shortened seconds ≈ the original 1 s) at the short gap
    const poll = await tool(ctx, 'batch_poll').execute({ run_dir: run, wait_sec: 30 }, {})
    assert.equal(poll.ok, true)
    assert.equal(poll.scheduler, 'local')
    assert.equal(poll.state, 'completed')
    assert.equal(poll.completed, 2)
    // a local run pulls nothing: the verdict is read off the run directory's own files
    assert.match(poll.verdict, verdictRe('All success at <STAMP>'))
    assert.equal(poll.points, undefined)
    // the only recorded tool call is the submit-time pre-check; the poll
    // itself reads the run directory's own files — never an ssh hop
    assert.equal(ctx.calls.filter((c) => c.name.startsWith('ssh_')).length, 0, 'local poll reads files only')

    // a worker that dies at startup is a FAILED frame carrying its stderr — not
    // "running" until wait_sec runs out (a blocking poll must not burn its
    // whole window on a dead worker)
    const workerFile = path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py')
    fs.writeFileSync(workerFile, [
      'import sys',
      'print("fake worker: unrecognized arguments --nope", file=sys.stderr)',
      'sys.exit(3)',
    ].join('\n'))
    const crashRun = makeRunDir({ under: proj })
    await tool(ctx, 'batch_submit').execute({ run_dir: crashRun, worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local' }, {})
    const crashed = await tool(ctx, 'batch_poll').execute({ run_dir: crashRun, wait_sec: 30 }, {})
    assert.equal(crashed.state, 'failed')
    assert.equal(crashed.completed, 0)
    assert.match(crashed.errlog_tail, /unrecognized arguments --nope/)
    // the verdict names the spawn-level stderr file and has no entry to show:
    // the worker died before its first point
    assert.match(crashed.verdict, verdictRe('Wrong at <STAMP>: 0/2 success'))
    assert.equal(crashed.errlog, path.join(crashRun, '.batch_local.err'))
    assert.equal(crashed.points, undefined)

    // a worker that dies mid-run (its last tick still says running) is failed too
    fs.writeFileSync(workerFile, [
      'import json, os, sys',
      'wd = sys.argv[sys.argv.index("--work-dir") + 1]',
      'prog = {"status": "running", "total_points": 2, "completed": 1, "succeeded": 1, "failed": 0, "points": []}',
      'tmp = os.path.join(wd, "sweep_progress.json.tmp")',
      'with open(tmp, "w") as f: json.dump(prog, f)',
      'os.replace(tmp, os.path.join(wd, "sweep_progress.json"))',
    ].join('\n'))
    const midRun = makeRunDir({ under: proj })
    await tool(ctx, 'batch_submit').execute({ run_dir: midRun, worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local' }, {})
    const died = await tool(ctx, 'batch_poll').execute({ run_dir: midRun, wait_sec: 30 }, {})
    assert.equal(died.state, 'failed')
    assert.equal(died.completed, 1)
    assert.match(died.verdict, verdictRe('Wrong at <STAMP>: 1/2 success'))
    assert.equal(died.errlog, 'none')

    // sim_scripts_dir naming an existing directory IS the scripts root (the
    // documented override) and wins over the env/project default — a custom
    // worker tree runs as handed, not the stock worker
    const otherRoot = tmp('hams-local-root-')
    fs.mkdirSync(path.join(otherRoot, 'spectre'), { recursive: true })
    fs.writeFileSync(path.join(otherRoot, 'spectre', 'spectre_sweep_worker.py'), 'import sys; sys.exit(0)\n')
    const override = await tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir({ under: proj }), worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local', sim_scripts_dir: otherRoot,
    }, {})
    assert.equal(override.ok, true, JSON.stringify(override))
    const overrideJob = JSON.parse(fs.readFileSync(override.job_file, 'utf8'))
    assert.equal(overrideJob.worker, path.join(otherRoot, 'spectre', 'spectre_sweep_worker.py'))

    // no python on PATH: the submit rejects cleanly (an unlistened spawn 'error'
    // is an uncaught exception in the host) and leaves no job file to poll
    const savedPath = process.env.PATH
    process.env.PATH = tmp('hams-local-nopath-')
    try {
      const noPythonRun = makeRunDir({ under: proj })
      await assert.rejects(
        () => tool(ctx, 'batch_submit').execute({ run_dir: noPythonRun, worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local' }, {}),
        /cannot start the local worker/)
      assert.ok(!fs.existsSync(path.join(noPythonRun, '.batch_job.json')))
    } finally {
      process.env.PATH = savedPath
    }
    // no SmartAnaSim resolver and no pin: nothing spawns and no job file lands
    const bare = makeCtx({ project: proj })
    bare.get = undefined
    const noResolverRun = makeRunDir({ under: proj })
    await assert.rejects(
      () => tool(bare, 'batch_submit').execute({ run_dir: noResolverRun, worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local' }, {}),
      /cannot start the local worker: no python on this host/)
    assert.ok(!fs.existsSync(path.join(noResolverRun, '.batch_job.json')))
    assert.equal(ctx.calls.filter((c) => c.name.startsWith('ssh_')).length, 0, 'none of the local paths touches an ssh tool')
  } finally {
    restoreEnv()
  }
})

test('batch_poll reads the job file, reports completed, auto-fetches and breaks wait_sec at once', async () => {
  const run = makeRunDir()
  try {
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({
      machine_id: 'node1', remote_root: '/home/op/sim', remote_dir: '/home/op/sim/batch1', job_id: '777', total_points: 2,
      scheduler: 'lsf',
    }))
    const ctx = makeCtx({ poll: { meta: 2, total: 2 } })
    const res = await tool(ctx, 'batch_poll').execute({ run_dir: run, wait_sec: 30 }, {})
    assert.equal(res.ok, true)
    assert.equal(res.state, 'completed')
    assert.equal(res.completed, 2)
    assert.equal(res.job_id, '777')
    // terminal poll absorbed fetch: the light result files landed in run_dir —
    // and the result is the verdict, not the frame: the card's counts, one
    // line, and none of the per-frame extras
    assert.match(res.verdict, verdictRe('All success at <STAMP>'))
    assert.equal(res.succeeded, 2)
    assert.equal(res.compute_node, 'node3')
    for (const key of ['points', 'errlog', 'errlog_tail', 'output', 'fetched', 'fetched_note', 'dirs', 'progress_status']) {
      assert.equal(key in res, false, `${key} is not reported on a green frame`)
    }
    assert.ok(JSON.stringify(res, null, 2).length < 400, `a few hundred characters, not the frame (${JSON.stringify(res, null, 2).length})`)
    // the stamp is this host's clock at the observation
    const at = /at (\S+)$/.exec(res.verdict)[1]
    assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60_000, at)
    const prog = JSON.parse(fs.readFileSync(path.join(run, 'sweep_progress.json'), 'utf8'))
    assert.equal(prog.status, 'completed')
    // a terminal FIRST poll breaks the wait loop immediately: one poll
    assert.equal(res.scheduler, 'lsf')
    const polls = ctx.calls.filter((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes('__BJOB__'))
    assert.equal(polls.length, 1)
  } finally {
    restoreEnv()
  }
})

test('batch_poll wait_sec: re-polls through a running batch until it settles', async () => {
  const run = makeRunDir()
  try {
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({
      machine_id: 'node1', remote_root: '/home/op/sim', remote_dir: '/home/op/sim/batch1', job_id: '777', total_points: 2,
      scheduler: 'lsf',
    }))
    // first poll: 1/2 running; the ~10 s gap is clamped to the 1 s deadline,
    // so the second poll (scripted completed) runs ~1 s in and breaks the loop
    const ctx = makeCtx({ pollSeq: [
      { meta: 1, total: 2, status: 'running', bjobs: '777 RUN' },
      { meta: 2, total: 2 },
    ] })
    const res = await tool(ctx, 'batch_poll').execute({ run_dir: run, wait_sec: 1 }, {})
    assert.equal(res.ok, true)
    assert.equal(res.state, 'completed') // the LAST payload wins
    assert.equal(res.completed, 2)
    const polls = ctx.calls.filter((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes('__BJOB__'))
    assert.equal(polls.length, 2)
  } finally {
    restoreEnv()
  }
})

test('batch_poll wait_sec: deadline returns the last (non-terminal) payload', async () => {
  const run = makeRunDir()
  try {
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({
      machine_id: 'node1', remote_root: '/home/op/sim', remote_dir: '/home/op/sim/batch1', job_id: '777', total_points: 2,
      scheduler: 'lsf',
    }))
    const ctx = makeCtx({ pollSeq: [{ meta: 1, total: 2, status: 'running', bjobs: '777 RUN' }] })
    const res = await tool(ctx, 'batch_poll').execute({ run_dir: run, wait_sec: 1 }, {})
    assert.equal(res.ok, true)
    assert.equal(res.state, 'running') // never settled within the deadline
    assert.equal(res.completed, 1)
  } finally {
    restoreEnv()
  }
})

test('batch_poll verdict for in-flight and unknown frames: the state word and the counts only', async () => {
  const run = makeRunDir()
  const cases = [
    { state: 'running', poll: { meta: 1, total: 2, status: 'running' }, verdict: 'Running: 1/2 at <STAMP>' },
    { state: 'queued', poll: { meta: 0, status: null, bjobs: '777 PEND' }, verdict: 'Queued: 0/2 at <STAMP>' },
    { state: 'unknown', poll: { meta: 0, status: null, bjobs: 'odd output' }, verdict: 'Unknown at <STAMP>' },
  ]
  try {
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify(REMOTE_JOB))
    for (const c of cases) {
      const ctx = makeCtx({ poll: c.poll })
      const res = await tool(ctx, 'batch_poll').execute({ run_dir: run }, {})
      assert.equal(res.state, c.state, c.state)
      assert.match(res.verdict, verdictRe(c.verdict), c.state)
      for (const key of ['points', 'errlog', 'errlog_tail']) assert.equal(key in res, false, `${c.state}: ${key}`)
      // nothing is fetched outside a terminal state
      assert.equal(ctx.calls.filter((call) => call.name === 'ssh_download').length, 0, c.state)
    }
  } finally {
    restoreEnv()
  }
})

test('batch_poll reports a wrong frame with the first non-success point and where the errlog is', async () => {
  const failed = {
    status: 'failed', total_points: 2, completed: 2, succeeded: 1, failed: 1, compute_node: 'node3', points: WRONG_POINTS,
  }
  const partial = {
    status: 'completed', total_points: 2, completed: 2, succeeded: 1, failed: 0, compute_node: 'node3',
    points: [{ ...WRONG_POINTS[0] }, { ...WRONG_POINTS[1], status: 'partial', error: 'missing metrics: gm' }],
  }
  const cases = [
    // both files came down: the entry as the worker wrote it, a local path to read
    { name: 'errlog fetched', progress: failed, tail: '[t] template read failed', state: 'failed',
      entry: WRONG_POINTS[1], errlog: (run) => path.join(run, 'errlog.txt') },
    // the fetch brought nothing: the entry off the frame digest and the errlog
    // at its remote place — copies sitting in the run dir from an earlier poll
    // do not count
    { name: 'fetch failed', progress: failed, tail: '[t] template read failed', state: 'failed', probe: null, stale: true,
      entry: digestOf(WRONG_POINTS[1]), errlog: () => '/home/op/sim/batch1/errlog.txt' },
    // a point-level failure writes no errlog: its reason is in the entry
    { name: 'no errlog', progress: partial, tail: '', state: 'completed', probe: ['sweep_progress.json'],
      entry: partial.points[1], errlog: () => 'none' },
  ]
  try {
    for (const c of cases) {
      const run = makeRunDir()
      fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify(REMOTE_JOB))
      if (c.stale) {
        fs.writeFileSync(path.join(run, 'errlog.txt'), '[old]\n')
        fs.writeFileSync(path.join(run, 'sweep_progress.json'), JSON.stringify({ points: [] }))
      }
      const ctx = makeCtx({
        poll: {
          meta: 2, total: 2, status: c.progress.status, bjobs: c.tail ? '777 EXIT' : '777 DONE', errlog: c.tail,
          points: c.progress.points, succeeded: 1, failed: c.progress.failed,
        },
        route: fetchRoute(c.progress, { probe: c.probe }),
      })
      const res = await tool(ctx, 'batch_poll').execute({ run_dir: run }, {})
      assert.match(res.verdict, verdictRe('Wrong at <STAMP>: 1/2 success'), c.name)
      assert.deepEqual(res.points, [c.entry], c.name)
      assert.equal(res.errlog, c.errlog(run), c.name)
      assert.equal(res.errlog_tail ?? null, c.tail || null, c.name)
      assert.equal(res.state, c.state, c.name)
      assert.equal(res.failed, c.progress.failed, c.name)
    }
  } finally {
    restoreEnv()
  }
})

test('batch_poll publishes its frames to the in-flight store under exec.callId', async () => {
  const run = makeRunDir()
  try {
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({
      machine_id: 'node1', remote_root: '/home/op/sim', remote_dir: '/home/op/sim/batch1', job_id: '777', total_points: 3,
      scheduler: 'lsf',
    }))
    resetPollFramesForTest()
    // hold the FIRST poll reply so the call stays observably in flight
    let release
    const gate = new Promise((r) => { release = r })
    const ctx = makeCtx({ poll: { meta: 1, total: 3, status: 'running', bjobs: '777 RUN' } })
    const inner = ctx.tools.execute
    ctx.tools.execute = async (input) => {
      const reply = await inner(input)
      const c = input.calls[0]
      if (c.name === 'ssh_exec' && String(JSON.parse(c.arguments || '{}').command || '').includes('__BJOB__')) await gate
      return reply
    }
    const pending = tool(ctx, 'batch_poll').execute({ run_dir: run, wait_sec: 1 }, { callId: 'call-live-1' })
    // the 0/N seed exists the moment the call starts, before any reply
    await new Promise((r) => setTimeout(r, 25))
    const seed = getPollFrame('call-live-1')
    assert.ok(seed, 'the call seeds the store at dispatch')
    assert.equal(seed.frame.state, 'submitted')
    assert.equal(seed.frame.total, 3)
    release()
    // after the first tick the real frame replaces the seed while still in flight
    let ticked = null
    for (let i = 0; i < 40 && !(ticked && ticked.frame.state === 'running'); i++) {
      await new Promise((r) => setTimeout(r, 10))
      ticked = getPollFrame('call-live-1')
    }
    assert.ok(ticked && ticked.frame.state === 'running', 'the first tick overwrites the seed')
    assert.equal(ticked.frame.completed, 1)
    const res = await pending
    assert.equal(res.state, 'running') // deadline wins: never settled within wait_sec
    // settled → the finally removed the entry, so settled cards miss by design
    assert.equal(getPollFrame('call-live-1'), null)
  } finally {
    resetPollFramesForTest()
    restoreEnv()
  }
})

test('batch tools reject escaped paths and unresolvable machines', async () => {
  try {
    const ctx = makeCtx()
    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: 'batch1', machine_id: 'node1', remote_root: '/home/op/sim', worker: '../evil.py',
    }, {}), /unsafe relative path/)

    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: '../evil', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {}), /escapes the remote workspace/)

    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: 'batch1', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
      remote_scripts_dir: '/tmp/elsewhere', sync_scripts: true,
    }, {}), /remote_scripts_dir must be under the remote workspace/)

    // machine_id falls back to the project settings first; with
    // no configured machine either, the rejection comes from machine resolution
    // (the resolveMachine unit surface — ghost host, root-required, alias
    // resolution — lives in server.test.mjs)
    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: 'batch1',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {}), /no machine configured for this project/)
  } finally {
    restoreEnv()
  }
})

test('batch_submit enforces the template*.scs family convention (own name + declared match)', async () => {
  try {
    // declared-vs-uploaded mismatch is caught before anything is submitted
    const run = makeRunDir({
      template: 'template_thorough.scs',
      config: { netlist_template: 'template.scs', parameters: { SW: [0, 1] } },
    })
    const ctx = makeCtx()
    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: run, remote_dir: 'batch1', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {}), /netlist_template is "template\.scs" but the run directory holds "template_thorough\.scs"/)

    // declared + matching: the file uploads under its OWN name (no rename)
    const run2 = makeRunDir({
      template: 'template_thorough.scs',
      config: { netlist_template: 'template_thorough.scs', parameters: { SW: [0, 1] } },
    })
    await tool(ctx, 'batch_submit').execute({
      run_dir: run2, remote_dir: 'batch2', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    const uploads = ctx.calls.filter((c) => c.name === 'ssh_upload')
      .map((c) => c.arguments.remotePath)
    assert.ok(uploads.includes('/home/op/sim/batch2/template_thorough.scs'), uploads.join('\n'))
    assert.ok(!uploads.some((p) => p.endsWith('/batch2/template.scs')), uploads.join('\n'))
  } finally {
    restoreEnv()
  }
})

test('batch_submit auto-names the remote dir Sim<N>_<date>_batch<M> when remote_dir is omitted', async () => {
  try {
    const ctx = makeCtx({ ls: 'Sim0_20260805_batch1\nSim0_20260805_batch2\nSim1_20260806_batch1\nmisc\n' })
    const out = await tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir(), machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    // Sim1 is the highest index but dated yesterday -> new index, batch1; the
    // auto-name lands under <remote_root>/RawResults
    const today = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const stamp = `${today.getFullYear()}${pad(today.getMonth() + 1)}${pad(today.getDate())}`
    assert.equal(out.remote_dir, `/home/op/sim/RawResults/Sim2_${stamp}_batch1`, out.remote_dir)

    const ctx2 = makeCtx({ ls: `Sim2_${stamp}_batch1\n` }) // same index, today -> batch+1
    const out2 = await tool(ctx2, 'batch_submit').execute({
      run_dir: makeRunDir(), machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(out2.remote_dir, `/home/op/sim/RawResults/Sim2_${stamp}_batch2`, out2.remote_dir)

    // the auto-name path probes the remote root strictly, then lists the
    // RawResults base tolerantly (shq single-quotes paths; match parts)
    const lsCall = ctx2.calls.find((c) => {
      const cmd = String(c.arguments?.command || '')
      return cmd.includes('ls -1') && cmd.includes('/home/op/sim/RawResults')
    })
    assert.ok(lsCall, 'RawResults listing issued')
    assert.ok(String(lsCall.arguments?.command || '').includes('__NOROOT__'), 'root probe marker present')
  } finally {
    restoreEnv()
  }
})

test('batch_submit surfaces upload failures and refuses to clobber a batch', async () => {
  try {
    const ctx = makeCtx({ failUpload: true })
    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: 'batch1', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {}), /upload failed/)

    const clobberCtx = makeCtx({ existing: 3 })
    await assert.rejects(() => tool(clobberCtx, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: 'batch1', machine_id: 'node1', remote_root: '/home/op/sim',
      worker: 'spectre/spectre_sweep_worker.py',
    }, {}), /already holds 3 point_meta\.json/)
  } finally {
    restoreEnv()
  }
})

test('nextSimDir: Sim<N>_<date>_batch<M> naming rules', () => {
  // empty root -> Sim0 batch1
  assert.equal(nextSimDir([], '20261121'), 'Sim0_20261121_batch1')
  assert.equal(nextSimDir(['misc', 'Round1', 'sim0_x'], '20261121'), 'Sim0_20261121_batch1')
  // highest index dated today -> same index, batch+1 (not lexicographic: batch9 -> batch10)
  assert.equal(nextSimDir(['Sim2_20261121_batch9'], '20261121'), 'Sim2_20261121_batch10')
  // numeric index ordering beats lexicographic (Sim10 > Sim9, not the reverse)
  assert.equal(nextSimDir(['Sim9_20261120_batch1', 'Sim10_20261120_batch3'], '20261121'),
    'Sim11_20261121_batch1')
  // highest index dated another day -> new index, batch1
  assert.equal(nextSimDir(['Sim0_20260805_batch1', 'Sim0_20260805_batch2', 'Sim1_20260806_batch1'], '20261121'),
    'Sim2_20261121_batch1')
  // same highest index across days: its latest batch still governs
  assert.equal(nextSimDir(['Sim1_20260805_batch4', 'Sim1_20261120_batch2'], '20261121'),
    'Sim2_20261121_batch1')
})

test('in-cluster LSF: bsub through ctx.shell, transfers are local copies, no ssh', async () => {
  const proj = makeProjectRoot('in-cluster')
  const shared = makeSharedRoot()
  const localShared = path.resolve(shared)
  try {
    const ctx = makeShellCtx()
    const run = makeRunDir({ under: proj })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run,
      remote_dir: 'batch1',
      remote_root: shared,
      worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.job_id, '777')
    assert.equal(res.state, 'running')

    const job = JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
    assert.equal(job.scheduler, 'lsf')
    assert.equal(job.cluster_env, 'in-cluster')
    assert.equal(job.machine_id, null, 'in-cluster LSF needs no machine')

    // bsub ran through the local shell seam, without a host pin
    const bsub = ctx.commands.find((c) => c.includes('bsub -q'))
    assert.ok(bsub, 'local bsub command issued')
    assert.ok(!bsub.includes('-m '), 'no bsub -m without lsf_node')
    assert.ok(bsub.includes(`"--work-dir" "${shared}/batch1"`), bsub)

    // "transfers" landed as plain local copies on the shared root: run files
    // and the synced scripts tree (drive-resolved on Windows)
    assert.ok(fs.existsSync(path.join(localShared, 'batch1', 'template.scs')))
    assert.ok(fs.existsSync(path.join(localShared, 'batch1', 'sweep_config.json')))
    assert.ok(fs.existsSync(path.join(localShared, '.harnessams', 'scripts', 'spectre', 'spectre_sweep_worker.py')))
  } finally {
    fs.rmSync(localShared, { recursive: true, force: true })
    restoreEnv()
  }
})

test('lsf_node pins bsub -m and validates its token shape', async () => {
  const proj = makeProjectRoot('in-cluster')
  const shared = makeSharedRoot()
  const localShared = path.resolve(shared)
  try {
    const ctx = makeShellCtx()
    const run = makeRunDir({ under: proj })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run,
      remote_dir: 'batch1',
      remote_root: shared,
      worker: 'spectre/spectre_sweep_worker.py',
      lsf_node: 'node2',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    const bsub = ctx.commands.find((c) => c.includes('bsub -q'))
    assert.match(bsub, /-m "node2"/)
    const job = JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
    assert.equal(job.lsf_node, 'node2')

    // shell metacharacters are refused; the pin applies to lsf only
    await assert.rejects(() => tool(makeShellCtx(), 'batch_submit').execute({
      run_dir: makeRunDir({ under: proj }), remote_dir: 'b2', remote_root: shared,
      worker: 'spectre/spectre_sweep_worker.py', lsf_node: 'a;b',
    }, {}), /invalid lsf_node/)
    await assert.rejects(() => tool(makeCtx(), 'batch_submit').execute({
      run_dir: makeRunDir({ under: proj }), remote_dir: 'b3', remote_root: '/home/op/sim',
      machine_id: 'node1', worker: 'spectre/spectre_sweep_worker.py',
      scheduler: 'ssh', lsf_node: 'node2',
    }, {}), /lsf_node applies to scheduler="lsf" only/)
  } finally {
    fs.rmSync(localShared, { recursive: true, force: true })
    restoreEnv()
  }
})

test('in-cluster LSF poll: reads bjobs and fetches results locally', async () => {
  const proj = makeProjectRoot('in-cluster')
  const shared = makeSharedRoot()
  const localShared = path.resolve(shared)
  try {
    const run = makeRunDir({ under: proj })
    fs.mkdirSync(path.join(localShared, 'batch1'), { recursive: true })
    fs.writeFileSync(path.join(localShared, 'batch1', 'sweep_progress.json'),
      JSON.stringify({ status: 'completed', total_points: 2, completed: 2, succeeded: 2, failed: 0 }))
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({
      machine_id: null, remote_root: shared, remote_dir: shared + '/batch1', job_id: '777',
      scheduler: 'lsf', cluster_env: 'in-cluster', total_points: 2,
    }))
    const ctx = makeShellCtx({ poll: { meta: 2, total: 2 } })
    const res = await tool(ctx, 'batch_poll').execute({ run_dir: run }, {})
    assert.equal(res.ok, true)
    assert.equal(res.state, 'completed')
    assert.equal(res.completed, 2)
    assert.equal(res.scheduler, 'lsf')
    assert.ok(ctx.commands.some((c) => c.includes('bjobs')), 'bjobs ran through the local seam')
    // terminal auto-fetch = a plain local copy into the run dir; the result is the verdict
    assert.match(res.verdict, verdictRe('All success at <STAMP>'))
    assert.ok(fs.existsSync(path.join(run, 'sweep_progress.json')))
  } finally {
    fs.rmSync(localShared, { recursive: true, force: true })
    restoreEnv()
  }
})

test('in-cluster scheduler=ssh: exec over ssh, staging stays a local copy', async () => {
  const proj = makeProjectRoot('in-cluster')
  const shared = makeSharedRoot()
  const localShared = path.resolve(shared)
  try {
    const ctx = makeCtx({ project: proj })
    const run = makeRunDir({ under: proj })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: run,
      remote_dir: 'fore',
      machine_id: 'node1',
      remote_root: shared,
      worker: 'spectre/spectre_sweep_worker.py',
      scheduler: 'ssh',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.scheduler, 'ssh')
    assert.equal(res.state, 'running')

    const job = JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
    assert.equal(job.cluster_env, 'in-cluster')
    assert.equal(job.machine_id, 'node1')

    // the run crossed ssh (worker command), but NO sftp: staging was a local copy
    const sshCalls = ctx.calls.filter((c) => c.name === 'ssh_exec')
      .map((c) => String(c.arguments.command).replace(/\\"/g, '"'))
    assert.ok(sshCalls.some((c) => c.includes('spectre_sweep_worker.py') && c.includes('.hams_ssh_done')),
      'ssh worker command sent with the done-marker guard')
    assert.equal(ctx.calls.filter((c) => c.name === 'ssh_upload').length, 0, 'in-cluster ssh stages no sftp upload')
    assert.ok(fs.existsSync(path.join(localShared, 'fore', 'template.scs')), 'staging landed on the shared root')
  } finally {
    fs.rmSync(localShared, { recursive: true, force: true })
    restoreEnv()
  }
})

// ---- toolchain pins -----------------------------------------------------------
//
// The project settings carry absolute paths for the worker interpreter
// (remote_python) and the spectre executable (remote_spectre_cmd). Every
// scheduler resolves the interpreter the same way — a per-call remote_python
// (absolute only) > the pin > the bare default — and the spectre pin reaches
// the BUNDLED worker as --spectre-cmd, nothing else. Placeholder paths only.

const PIN_PY = '/opt/tools/python3/bin/python3'
const PIN_SPECTRE = '/opt/tools/spectre/bin/spectre'

function plantPins(root, pins) {
  const file = path.join(root, '.harnessams', 'workspace_config.json')
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  Object.assign(cfg.settings, pins)
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2))
}

// The command of the one ssh_exec call that carries `needle`, with execRemote's
// escaped double quotes flattened.
const flatCommand = (ctx, needle) => {
  const call = ctx.calls.find((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes(needle))
  assert.ok(call, `no ssh_exec command carrying ${needle}`)
  return String(call.arguments.command).replace(/\\+"/g, '"')
}

test('toolchain pins: remote_python / remote_spectre_cmd resolve from the project settings on every remote scheduler', async () => {
  const base = tmp('hams-pins-')
  const root = path.join(base, 'proj')
  fs.mkdirSync(path.join(root, '.harnessams'), { recursive: true })
  fs.writeFileSync(path.join(root, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    settings: {
      cluster_env: 'out-of-cluster', machine_id: 'node1', remote_root: '/home/op/sim',
      remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
      compute_script_local: 'python', compute_script_remote: 'python',
      remote_python: PIN_PY, remote_spectre_cmd: PIN_SPECTRE,
    },
  }, null, 2))
  const WORKER = 'spectre/spectre_sweep_worker.py'
  const submit = (ctx, extra) => tool(ctx, 'batch_submit').execute({ run_dir: makeRunDir({ under: root }), worker: WORKER, ...extra }, {})
  try {
    // LSF: machine_id / remote_root / remote_python / --spectre-cmd all omitted
    const ctx = makeCtx({ project: root })
    const res = await submit(ctx, { remote_dir: 'batch1', worker_args: ['--config', 'sweep_config.json'] })
    assert.equal(res.ok, true, JSON.stringify(res))
    const bsub = flatCommand(ctx, 'bsub -q')
    assert.ok(bsub.includes(`"${PIN_PY}" "/home/op/sim/.harnessams/scripts/spectre/spectre_sweep_worker.py" "--config" "sweep_config.json" `
      + `"--spectre-cmd" "${PIN_SPECTRE}" "--work-dir" "/home/op/sim/batch1"`), bsub)
    const job = JSON.parse(fs.readFileSync(res.job_file, 'utf8'))
    assert.equal(job.remote_python, PIN_PY, 'the job file records the interpreter that ran')
    assert.deepEqual(job.worker_args, ['--config', 'sweep_config.json', '--spectre-cmd', PIN_SPECTRE])

    // ssh scheduler: the same pair, detached launch
    const sshCtx = makeCtx({ project: root })
    const res2 = await submit(sshCtx, { remote_dir: 'fore', scheduler: 'ssh' })
    assert.equal(res2.ok, true, JSON.stringify(res2))
    const ssh = flatCommand(sshCtx, '.hams_ssh_done')
    assert.ok(ssh.includes(`"${PIN_PY}" "/home/op/sim/.harnessams/scripts/spectre/spectre_sweep_worker.py" "--spectre-cmd" "${PIN_SPECTRE}" `), ssh)

    // a per-call remote_python (an absolute path) wins over the pin
    const ctx3 = makeCtx({ project: root })
    await submit(ctx3, { remote_dir: 'batch3', remote_python: '/opt/tools/other/bin/python3' })
    const bsub3 = flatCommand(ctx3, 'bsub -q')
    assert.ok(bsub3.includes('"/opt/tools/other/bin/python3" '), bsub3)
    assert.ok(!bsub3.includes(PIN_PY), 'the pin is overridden')
    assert.ok(bsub3.includes(`"--spectre-cmd" "${PIN_SPECTRE}"`), 'the spectre pin still rides along')

    // a bare remote_python is refused BEFORE anything is staged — it resolves
    // to whatever tool python comes first on PATH (the full bare-name
    // validation surface lives in selfcheck's settings test)
    const ctx4 = makeCtx({ project: root })
    await assert.rejects(() => submit(ctx4, { remote_dir: 'batch4', remote_python: 'python3' }),
      /remote_python must be an ABSOLUTE path to the executable/)
    assert.equal(ctx4.calls.filter((c) => c.name === 'ssh_upload').length, 0, 'rejected before the uploads')

    // the spectre pin is the BUNDLED worker's contract only
    const ctx5 = makeCtx({ project: root })
    await submit(ctx5, { remote_dir: 'batch5', worker: 'common/common_sweep_engine.py' })
    assert.ok(!flatCommand(ctx5, 'bsub -q').includes('--spectre-cmd'), 'a custom worker keeps its own argument contract')
    // ... and a worker_args entry the caller wrote always wins
    const ctx6 = makeCtx({ project: root })
    await submit(ctx6, { remote_dir: 'batch6', worker_args: ['--spectre-cmd', '/opt/tools/legacy/bin/spectre'] })
    const own = flatCommand(ctx6, 'bsub -q')
    assert.equal(own.split('--spectre-cmd').length - 1, 1, 'exactly one --spectre-cmd')
    assert.ok(own.includes('"/opt/tools/legacy/bin/spectre"'))

    // an unpinned project: the bare defaults
    const ctx7 = makeCtx()
    await tool(ctx7, 'batch_submit').execute({
      run_dir: makeRunDir(), remote_dir: 'batch7', machine_id: 'node1', remote_root: '/home/op/sim', worker: WORKER,
    }, {})
    const plain = flatCommand(ctx7, 'bsub -q')
    assert.ok(plain.includes('"python3" "/home/op/sim/.harnessams/scripts/spectre/spectre_sweep_worker.py" "--work-dir" "/home/op/sim/batch7"'), plain)
    assert.ok(!plain.includes('--spectre-cmd'))
  } finally {
    restoreEnv()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('toolchain pins: in-cluster — the local bsub carries the pins, the local scheduler spawns the pinned interpreter', async () => {
  // a runnable fake worker under a private scripts root (the shared fixture
  // tree is a stub whose upload manifest is pinned by another test)
  const scriptsRoot = tmp('hams-pin-local-')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), 'import sys; sys.exit(0)\n')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const proj = makeProjectRoot('in-cluster')
  plantPins(proj, { remote_spectre_cmd: PIN_SPECTRE })
  const shared = makeSharedRoot()
  const localShared = path.resolve(shared)
  try {
    // local bsub through ctx.shell: the same resolution as the ssh schedulers
    const ctx = makeShellCtx({ project: proj })
    const res = await tool(ctx, 'batch_submit').execute({
      run_dir: makeRunDir({ under: proj }), remote_dir: 'batch1', remote_root: shared, worker: 'spectre/spectre_sweep_worker.py',
    }, {})
    assert.equal(res.ok, true, JSON.stringify(res))
    const bsub = ctx.commands.find((c) => c.includes('bsub -q'))
    assert.ok(bsub.includes('"python3" '), 'no interpreter pin → the bare default')
    assert.ok(bsub.includes(`"--spectre-cmd" "${PIN_SPECTRE}"`), bsub)

    // scheduler=local: the pinned spectre reaches the spawned worker, and the
    // interpreter is the host's bare python while remote_python is unpinned
    const run = makeRunDir({ under: proj })
    const local = await tool(ctx, 'batch_submit').execute({
      run_dir: run, worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local',
    }, {})
    assert.equal(local.ok, true, JSON.stringify(local))
    const job = JSON.parse(fs.readFileSync(local.job_file, 'utf8'))
    assert.equal(job.remote_python, 'python')
    assert.deepEqual(job.worker_args, ['--spectre-cmd', PIN_SPECTRE, '--work-dir', run])

    // a remote_python pin is what gets spawned: a path this host cannot run
    // fails the submit before any job file exists
    plantPins(proj, { remote_python: PIN_PY })
    const noRun = makeRunDir({ under: proj })
    await assert.rejects(() => tool(ctx, 'batch_submit').execute({
      run_dir: noRun, worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local',
    }, {}), /cannot start the local worker \(interpreter \/opt\/tools\/python3\/bin\/python3\)/)
    assert.ok(!fs.existsSync(path.join(noRun, '.batch_job.json')))
  } finally {
    fs.rmSync(localShared, { recursive: true, force: true })
    restoreEnv()
  }
})

// ---- abort contract -----------------------------------------------------------
//
// The session stop reaches the channels as the tool's exec.signal. callTool
// must settle AT ONCE even when the nested tool body never settles (dsh-ssh
// sftp has no abort path; the host pipeline likewise drains an aborted batch
// until its bodies settle), and the batch input must carry the signal down so
// exec-shaped calls get dsh-ssh's KILL + channel close.

test('abort contract: callTool races a never-settling nested call and reports the uncertainty', async () => {
  const ac = new AbortController()
  let nestedSignal = null
  const ctx = {
    tools: {
      get: () => ({ name: 'ssh_exec' }),
      execute: (input) => {
        nestedSignal = input.signal
        return new Promise(() => {}) // sftp-style body: ignores cancellation forever
      },
    },
  }
  const t0 = Date.now()
  const pending = callTool(ctx, 'ssh_exec', { alias: 'node1', command: 'x' }, { timeoutMs: 60_000, signal: ac.signal })
  setTimeout(() => ac.abort(), 50)
  const r = await pending
  const elapsed = Date.now() - t0
  assert.equal(r.isError, true)
  assert.match(r.text, /uncertain/i)
  assert.ok(elapsed < 2000, `settled in ${elapsed} ms — the race, not the budget`)
  assert.ok(nestedSignal && nestedSignal.aborted, 'the nested batch input carried and aborted the signal')
})

test('abort contract: an already-aborted signal returns without dispatching', async () => {
  let dispatched = false
  const ctx = {
    tools: {
      get: () => ({ name: 'ssh_exec' }),
      execute: () => { dispatched = true; return new Promise(() => {}) },
    },
  }
  const ac = new AbortController()
  ac.abort()
  const r = await callTool(ctx, 'ssh_exec', { alias: 'node1', command: 'x' }, { signal: ac.signal })
  assert.equal(r.isError, true)
  assert.match(r.text, /uncertain/i)
  assert.equal(dispatched, false)
})

test('batch_poll without a job record states the batch uncertainty', async () => {
  const run = makeRunDir()
  try {
    const ctx = makeCtx()
    await assert.rejects(
      () => tool(ctx, 'batch_poll').execute({ run_dir: run }, {}),
      (e) => /UNCERTAIN/.test(e.message)
        && /sweep_progress\.json/.test(e.message)
        && /job_id/.test(e.message),
    )
  } finally {
    restoreEnv()
  }
})

// ---- background submit --------------------------------------------------------
//
// A MODEL call's remote submit returns the host's typed job handle at once
// and runs the remote chain as a ctx.jobs task. The fake registry mirrors the
// installed contract: start() runs the starter synchronously and returns the
// id; { cancel, done } are the hooks the test drives.

const BG_EXEC = {
  callId: 'call-bg-1', rootCallId: 'call-bg-1',
  agent: { id: 'session-bg111111-2222-3333-4444-555555555555' },
}

const BG_SUBMIT_ARGS = {
  machine_id: 'node1', remote_root: '/home/op/sim', worker: 'spectre/spectre_sweep_worker.py',
}

function makeJobs() {
  const records = new Map()
  let seq = 0
  return {
    records,
    start(spec) {
      const id = `batch_submit-test${++seq}`
      const record = { id, spec, output: '', outcome: null }
      record.hooks = spec.run({
        id,
        append: (text) => { record.output += text },
        updateProgress: () => {},
      })
      records.set(id, record)
      return id
    },
    cancel(id, reason = 'test kill') {
      records.get(id).hooks.cancel(reason)
    },
    async settle(id) {
      const record = records.get(id)
      if (!record.outcome) record.outcome = await record.hooks.done
      return record.outcome
    },
  }
}

// A gate every remote call except the machine lookup and the pre-check waits
// on: the foreground must return while the remote side is still closed.
// `issued` counts the calls that reached the gate, `answered` the ones let
// through.
function remoteGate() {
  let open = false
  let release
  const closed = new Promise((r) => { release = r })
  const issued = []
  const answered = []
  return {
    issued,
    answered,
    route: async (view) => {
      if (['ssh_list', 'spectre_pre_check'].includes(view.name)) return null
      issued.push(view.name)
      await (open ? Promise.resolve() : closed)
      answered.push(view.name)
      return null
    },
    open: () => { open = true; release() },
  }
}

// Fails fast when a call that must return at once blocks instead.
function atMost(promise, ms, message) {
  let timer
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

const readJobFile = (run) => JSON.parse(fs.readFileSync(path.join(run, '.batch_job.json'), 'utf8'))
const todayStamp = () => {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}
const remotePolls = (ctx) => ctx.calls.filter((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes('__BJOB__'))
const bsubCalls = (ctx) => ctx.calls.filter((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes('bsub -q'))

test('background submit: a model call returns the handle at once; the task lands the three-state job file', async () => {
  try {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    resetPollFramesForTest()
    const jobs = makeJobs()
    const gate = remoteGate()
    const ctx = makeCtx({
      jobs, route: gate.route,
      preCheck: { warnings: ['params: swept parameter SW is never referenced by the circuit'] },
    })
    const run = makeRunDir()
    const res = await atMost(tool(ctx, 'batch_submit').execute({ run_dir: run, ...BG_SUBMIT_ARGS }, BG_EXEC),
      2000, 'the foreground blocked on the remote chain instead of returning the handle')
    // the typed handle, the foreground warnings riding along
    assert.equal(res.kind, 'background')
    assert.equal(res.jobId, 'batch_submit-test1')
    assert.equal(res.state, 'submitting')
    assert.equal(res.run_dir, run)
    assert.ok(res.warnings.some((w) => String(w).includes('never referenced')), 'pre-check warnings ride the handle')
    assert.match(res.hint, /batch_poll \{run_dir, wait_sec\}/)
    // returned while the remote side was still closed: the task is already
    // running (it may have issued its first call) but nothing was answered
    assert.equal(gate.answered.length, 0)
    assert.equal(jobs.records.get(res.jobId).outcome, null, 'the task is still in flight')
    assert.ok(gate.issued.every((n) => ['ssh_upload', 'ssh_exec'].includes(n)), gate.issued.join(','))
    // the provisional record: every launch-independent field, no dir, no job id
    const t0 = readJobFile(run)
    assert.equal(t0.state, 'submitting')
    assert.equal(t0.bg_job_id, res.jobId)
    assert.ok(t0.started_at)
    assert.equal(t0.job_id, undefined)
    assert.equal(t0.remote_dir, undefined)
    assert.equal(t0.scheduler, 'lsf')
    assert.equal(t0.machine_id, 'node1')
    assert.equal(t0.remote_python, 'python3')
    assert.equal(t0.total_points, 2)
    assert.equal(isLiveSubmit(run), true)
    // the registry saw the session as owner and the call as its tool call
    const spec = jobs.records.get(res.jobId).spec
    assert.equal(spec.kind, 'batch_submit')
    assert.equal(spec.owner, BG_EXEC.agent.id)
    assert.equal(spec.toolCall.callId, BG_EXEC.callId)
    assert.equal(spec.label, `hams-${path.basename(run)}`)
    // a snapshot poll on the provisional record: local reads only
    const snap = await tool(ctx, 'batch_poll').execute({ run_dir: run }, { callId: 'poll-snap' })
    assert.equal(snap.ok, true)
    assert.equal(snap.state, 'submitting')
    assert.equal(snap.total, 2)
    assert.equal(snap.bg_job_id, res.jobId)
    assert.match(snap.verdict, verdictRe('Submitting: 0/2 at <STAMP>'))
    assert.match(snap.hint, /no remote call was made/)
    assert.equal(remotePolls(ctx).length, 0, 'no remote poll while submitting')
    assert.equal(getPollFrame('poll-snap'), null, 'the bridge frame dies with the call')
    // release: scripts tree -> naming -> mkdir + probe -> run files -> bsub -> post-check
    gate.open()
    assert.deepEqual(await jobs.settle(res.jobId), { status: 'completed', detail: 'lsf job 777 running' })
    const t1 = readJobFile(run)
    assert.equal(t1.state, undefined, 'the complete record carries no state key')
    assert.equal(t1.job_id, '777')
    assert.equal(t1.remote_dir, `/home/op/sim/RawResults/Sim0_${todayStamp()}_batch1`)
    assert.equal(t1.bg_job_id, res.jobId)
    assert.ok(t1.submitted_at >= t0.started_at)
    assert.equal(t1.total_points, 2)
    assert.equal(isLiveSubmit(run), false, 'the live entry dies with the task')
    // order inside the task: the scripts tree uploads before the naming
    // listing; the probe exec places the dir first
    const firstUpload = ctx.calls.findIndex((c) => c.name === 'ssh_upload')
    const naming = ctx.calls.findIndex((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes('__NOROOT__'))
    assert.ok(firstUpload >= 0 && naming > firstUpload, 'scripts tree first, naming inside the critical section')
    const probe = ctx.calls.find((c) => c.name === 'ssh_exec' && String(c.arguments.command).includes('mkdir -p'))
    assert.ok(probe, 'the dir is placed with an explicit mkdir')
    assert.ok(String(probe.arguments.command).includes('wc -l'), 'placeholder and point_meta probe share one exec')
    const uploads = ctx.calls.filter((c) => c.name === 'ssh_upload').map((c) => c.arguments.remotePath)
    assert.ok(uploads.includes(`${t1.remote_dir}/template.scs`))
    assert.ok(uploads.includes('/home/op/sim/.harnessams/scripts/spectre/spectre_sweep_worker.py'))
    // the ring carries the milestones the completion notice inlines
    const ring = jobs.records.get(res.jobId).output
    assert.match(ring, /remote_dir \/home\/op\/sim\/RawResults\/Sim0_/)
    assert.match(ring, /run dir uploaded \(2 file\(s\)\)/)
    assert.match(ring, /bsub 777 running -> \/home\/op\/sim\/RawResults\//)
    // the next poll sees the remote truth, not a leftover provisional state
    const after = await tool(ctx, 'batch_poll').execute({ run_dir: run }, { callId: 'poll-after' })
    assert.equal(after.state, 'completed', JSON.stringify(after))
    assert.equal(after.job_id, '777')
    assert.equal(remotePolls(ctx).length, 1)
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    resetPollFramesForTest()
    restoreEnv()
  }
})

test('background submit: a foreground validation failure registers no job and leaves no job file', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const ctx = makeCtx({ jobs, preCheck: { fail: true } })
    const run = makeRunDir()
    await assert.rejects(() => tool(ctx, 'batch_submit').execute({ run_dir: run, ...BG_SUBMIT_ARGS }, BG_EXEC),
      /spectre pre-check failed/)
    assert.equal(jobs.records.size, 0)
    assert.ok(!fs.existsSync(path.join(run, '.batch_job.json')))
    // the scheduler gate and the worker check stop the same way, before the registry
    const gateCtx = makeCtx({ jobs })
    await assert.rejects(() => tool(gateCtx, 'batch_submit').execute(
      { run_dir: makeRunDir(), ...BG_SUBMIT_ARGS, scheduler: 'ssh' }, BG_EXEC),
    /does not match the project's scheduler setting/)
    const workerCtx = makeCtx({ jobs })
    await assert.rejects(() => tool(workerCtx, 'batch_submit').execute(
      { run_dir: makeRunDir(), ...BG_SUBMIT_ARGS, worker: 'spectre/no_such_worker.py' }, BG_EXEC),
    /worker script not found under the project sim_scripts_dir/)
    assert.equal(jobs.records.size, 0)
    // the registry's own preflight rejection surfaces as-is (host wording,
    // action item included), with nothing provisional left behind
    const limited = makeJobs()
    limited.start = () => {
      throw new Error('background job limit reached for this owner (limit: 10); use job_kill to stop an unneeded job, wait for it to finish, then retry')
    }
    const limCtx = makeCtx({ jobs: limited })
    const run3 = makeRunDir()
    await assert.rejects(() => tool(limCtx, 'batch_submit').execute({ run_dir: run3, ...BG_SUBMIT_ARGS }, BG_EXEC),
      /background job limit reached for this owner/)
    assert.ok(!fs.existsSync(path.join(run3, '.batch_job.json')))
    assert.equal(isLiveSubmit(run3), false)
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('bgsubmit live records: only the owning submit clears, and Windows casing is one key', () => {
  resetBgSubmitForTest()
  try {
    const run = path.join(testsWorkspace(), 'HamsLiveCase')
    markLiveSubmit(run, { bgJobId: 'job-a' })
    assert.equal(isLiveSubmit(run), true)
    // a different submit's finally must not clear this one
    clearLiveSubmit(run, 'job-b')
    assert.equal(isLiveSubmit(run), true)
    // the owner clears it
    clearLiveSubmit(run, 'job-a')
    assert.equal(isLiveSubmit(run), false)
    // casing: the same directory spelled differently is the same key
    markLiveSubmit(run, { bgJobId: 'job-c' })
    assert.equal(isLiveSubmit(run.toLowerCase()), true)
    clearLiveSubmit(run.toLowerCase(), 'job-c')
    assert.equal(isLiveSubmit(run), false)
  } finally {
    resetBgSubmitForTest()
  }
})

test('batch_poll wait_sec bridges a live submitting record with local reads, then flows into the remote poll', async () => {
  try {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    resetPollFramesForTest()
    const jobs = makeJobs()
    const gate = remoteGate()
    const ctx = makeCtx({ jobs, route: gate.route })
    const run = makeRunDir()
    const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, ...BG_SUBMIT_ARGS }, BG_EXEC)
    // a blocking poll on the provisional record: local file reads only...
    const t0 = Date.now()
    const poll = tool(ctx, 'batch_poll').execute({ run_dir: run, wait_sec: 100 }, { callId: 'poll-bridge' })
    // the bridge is up from dispatch and lasts as long as the record stays
    // provisional: the card reads the submitting frame, and no remote call has
    // gone out — observed once the frame exists, not after a fixed sleep
    for (let i = 0; i < 500 && getPollFrame('poll-bridge')?.frame.state !== 'submitting'; i++) {
      await new Promise((r) => setTimeout(r, 2))
    }
    assert.equal(getPollFrame('poll-bridge')?.frame.state, 'submitting', 'the card reads the submitting frame with zero exec')
    assert.equal(remotePolls(ctx).length, 0, 'no remote poll during the bridge')
    // ...until the record completes: the SAME call continues into the remote poll
    gate.open()
    await jobs.settle(res.jobId)
    const frame = await poll
    const elapsed = Date.now() - t0
    assert.equal(frame.state, 'completed', JSON.stringify(frame))
    assert.equal(frame.job_id, '777')
    assert.equal(frame.total, 2)
    assert.equal(remotePolls(ctx).length, 1, 'one remote poll after the bridge')
    assert.ok(elapsed < 8000, `bridged in ${elapsed} ms — the remaining budget, not a fresh wait_sec`)
    assert.equal(getPollFrame('poll-bridge'), null, 'the store entry dies with the call')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    resetPollFramesForTest()
    restoreEnv()
  }
})

test('batch_poll: a submit_failed record states the failing step; a submitting record with no live task is stale', async () => {
  const run = makeRunDir()
  try {
    resetBgSubmitForTest()
    const ctx = makeCtx()
    const file = path.join(run, '.batch_job.json')
    const base = { scheduler: 'lsf', machine_id: 'node1', remote_root: '/home/op/sim', total_points: 2 }
    fs.writeFileSync(file, JSON.stringify({
      ...base, state: 'submit_failed', step: 'upload', error: 'upload failed for template.scs: denied',
      bg_job_id: 'batch_submit-x',
    }))
    await assert.rejects(() => tool(ctx, 'batch_poll').execute({ run_dir: run }, {}),
      /batch submit failed at the upload step: upload failed for template\.scs: denied .*overwrite: true if the remote dir holds a partial batch/)
    // a bsub that was sent but reported no id: the text says to check bjobs first
    fs.writeFileSync(file, JSON.stringify({
      ...base, state: 'submit_failed', step: 'bsub', error: 'bsub did not report a job id: odd output',
    }))
    await assert.rejects(() => tool(ctx, 'batch_poll').execute({ run_dir: run }, {}),
      /WAS sent: check bjobs before re-submitting/)
    // a provisional record with no live task behind it (the host was
    // restarted mid-submit): stale at once, with the start time and the
    // re-verify guidance — never a "still staging" wait
    fs.writeFileSync(file, JSON.stringify({
      ...base, state: 'submitting', started_at: '2026-12-03T00:00:00.000Z', bg_job_id: 'batch_submit-y',
    }))
    const t0 = Date.now()
    await assert.rejects(() => tool(ctx, 'batch_poll').execute({ run_dir: run, wait_sec: 5 }, {}),
      /stale submitting record \(started_at 2026-12-03T00:00:00\.000Z, .*restarted mid-submit.*re-submit with overwrite: true/)
    assert.ok(Date.now() - t0 < 1000, 'a stale record does not burn the wait')
    assert.equal(ctx.calls.length, 0, 'a stale record costs no remote call')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background submit: a failure before the launch leaves a submit_failed record with its step', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const ctx = makeCtx({ jobs, failUpload: true })
    const run = makeRunDir()
    const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, ...BG_SUBMIT_ARGS }, BG_EXEC)
    const outcome = await jobs.settle(res.jobId)
    assert.equal(outcome.status, 'failed')
    assert.match(outcome.detail, /upload failed/)
    const job = readJobFile(run)
    assert.equal(job.state, 'submit_failed')
    assert.equal(job.step, 'scripts_upload')
    assert.match(job.error, /upload failed for common\/common_sweep_engine\.py: upload denied/)
    assert.equal(job.bg_job_id, res.jobId)
    assert.equal(job.job_id, undefined)
    assert.equal(job.started_at <= job.started_at, true)
    assert.equal(isLiveSubmit(run), false)
    assert.equal(bsubCalls(ctx).length, 0, 'a pre-launch failure never reaches bsub')
    // the next poll says what happened instead of the old "no job record" guess
    await assert.rejects(() => tool(ctx, 'batch_poll').execute({ run_dir: run }, {}),
      /batch submit failed at the scripts_upload step: upload failed for common\/common_sweep_engine\.py/)
    // the clobber probe is another pre-launch stop, recorded with its own step
    const clobberCtx = makeCtx({ jobs, existing: 3 })
    const run2 = makeRunDir()
    const res2 = await tool(clobberCtx, 'batch_submit').execute({ run_dir: run2, ...BG_SUBMIT_ARGS }, BG_EXEC)
    assert.equal((await jobs.settle(res2.jobId)).status, 'failed')
    const job2 = readJobFile(run2)
    assert.equal(job2.state, 'submit_failed')
    assert.equal(job2.step, 'probe')
    assert.match(job2.error, /already holds 3 point_meta\.json/)
    assert.equal(bsubCalls(clobberCtx).length, 0)
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background submit: a cancel before the launch stops the submit; once bsub is sent the launch runs to its record', async () => {
  try {
    resetBgSubmitForTest()
    // (a) cancelled while the run-dir files upload: nothing is submitted
    {
      const jobs = makeJobs()
      let parked
      const parkedP = new Promise((r) => { parked = r })
      let open = false
      let release
      const closed = new Promise((r) => { release = r })
      const ctx = makeCtx({
        jobs,
        route: async (view) => {
          if (view.name === 'ssh_upload' && String(view.arguments.remotePath).includes('/batch1/')) {
            parked()
            await (open ? Promise.resolve() : closed)
          }
          return null
        },
      })
      const run = makeRunDir()
      const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS }, BG_EXEC)
      await parkedP
      jobs.cancel(res.jobId, 'user killed')
      open = true
      release()
      const outcome = await jobs.settle(res.jobId)
      assert.equal(outcome.status, 'killed')
      assert.match(outcome.detail, /cancelled before the launch \(user killed\)/)
      const job = readJobFile(run)
      assert.equal(job.state, 'submit_failed')
      assert.equal(job.step, 'upload')
      assert.match(job.error, /cancelled before the launch \(user killed\) — nothing was submitted/)
      assert.equal(bsubCalls(ctx).length, 0, 'nothing was submitted')
      // a cancel is idempotent on the hook
      jobs.records.get(res.jobId).hooks.cancel('again')
    }
    // (b) cancelled while bsub is in flight: the launch ignores the signal
    // and the complete record lands — a sent bsub never becomes an orphan
    {
      const jobs = makeJobs()
      let parked
      const parkedP = new Promise((r) => { parked = r })
      let open = false
      let release
      const closed = new Promise((r) => { release = r })
      const ctx = makeCtx({
        jobs,
        route: async (view) => {
          if (view.name === 'ssh_exec' && String(view.arguments.command).includes('bsub -q')) {
            parked()
            await (open ? Promise.resolve() : closed)
          }
          return null
        },
      })
      const run = makeRunDir()
      const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, remote_dir: 'batch2', ...BG_SUBMIT_ARGS }, BG_EXEC)
      await parkedP
      jobs.cancel(res.jobId, 'user killed')
      open = true
      release()
      const outcome = await jobs.settle(res.jobId)
      assert.equal(outcome.status, 'completed')
      const job = readJobFile(run)
      assert.equal(job.state, undefined)
      assert.equal(job.job_id, '777')
      assert.equal(job.bg_job_id, res.jobId)
    }
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background submit: concurrent submits name distinct dirs (each dir is placed before the next listing)', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const placed = []
    // a stateful remote: the naming listing answers whatever the mkdir
    // placeholders have placed so far
    const ctx = makeCtx({
      jobs,
      route: async (view, reply, ok) => {
        const cmd = String(view.arguments?.command || '')
        if (cmd.includes('mkdir -p')) {
          const m = /mkdir -p \\"(.+?)\\"/.exec(cmd)
          assert.ok(m, cmd)
          await new Promise((r) => setTimeout(r, 5))
          placed.push(path.posix.basename(m[1]))
          return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: '0\n', stderr: '', durationMs: 3 }))
        }
        if (cmd.includes('__NOROOT__')) {
          return reply(ok({ success: true, exitCode: 0, timedOut: false, stdout: `${placed.join('\n')}\n`, stderr: '', durationMs: 3 }))
        }
        return null
      },
    })
    const runs = [makeRunDir(), makeRunDir(), makeRunDir()]
    const handles = []
    for (const run of runs) {
      handles.push(await tool(ctx, 'batch_submit').execute(
        { run_dir: run, ...BG_SUBMIT_ARGS }, { ...BG_EXEC, callId: `call-${handles.length}` }))
    }
    await Promise.all(handles.map((h) => jobs.settle(h.jobId)))
    const dirs = runs.map((run) => readJobFile(run).remote_dir)
    assert.equal(new Set(dirs).size, 3, dirs.join('\n'))
    const stamp = todayStamp()
    assert.deepEqual([...dirs].map((d) => path.posix.basename(d)).sort(),
      [`Sim0_${stamp}_batch1`, `Sim0_${stamp}_batch2`, `Sim0_${stamp}_batch3`])
    for (const run of runs) assert.equal(readJobFile(run).job_id, '777')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('bgsubmit: the submit lock is FIFO and exclusive; the alias slots cap concurrency; a cancelled waiter never runs', async () => {
  resetBgSubmitForTest()
  try {
    // lock: three holders on one key never overlap, arrival order preserved
    const order = []
    let inside = 0
    const hold = (tag) => withSubmitLock('/root', async () => {
      inside += 1
      assert.equal(inside, 1, 'one holder at a time')
      order.push(tag)
      await new Promise((r) => setTimeout(r, 5))
      inside -= 1
    })
    await Promise.all([hold('a'), hold('b'), hold('c')])
    assert.deepEqual(order, ['a', 'b', 'c'])
    // a different key does not wait on a busy one
    let free
    const busy = new Promise((r) => { free = r })
    const holder = withSubmitLock('/k', () => busy)
    const other = await withSubmitLock('/other', () => 'ran')
    assert.equal(other, 'ran')
    // a cancelled lock waiter releases its turn for the next one
    const ac = new AbortController()
    const waiter = withSubmitLock('/k', () => assert.fail('a cancelled lock waiter must not run'), ac.signal)
    let thirdRan = false
    const third = withSubmitLock('/k', async () => { thirdRan = true })
    ac.abort('test kill')
    await assert.rejects(() => waiter, /cancelled while queued: test kill/)
    free()
    await holder
    await third
    assert.equal(thirdRan, true)
    // an already-aborted task never enters
    await assert.rejects(() => withAliasSlot('node1', () => assert.fail('must not run'), AbortSignal.abort('pre')),
      /cancelled while queued: pre/)
    // slots: six tasks on one alias, at most BG_SUBMIT_CONCURRENCY at once
    let active = 0
    let peak = 0
    const task = (alias) => withAliasSlot(alias, async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active -= 1
    })
    await Promise.all(Array.from({ length: 6 }, () => task('node1')))
    assert.equal(peak, BG_SUBMIT_CONCURRENCY)
    // an alias-less task is not limited
    peak = 0
    await Promise.all(Array.from({ length: 6 }, () => task(null)))
    assert.equal(peak, 6)
    // a cancelled slot waiter leaves the queue without taking a slot
    let releaseHolders
    const holding = new Promise((r) => { releaseHolders = r })
    const holders = Array.from({ length: BG_SUBMIT_CONCURRENCY }, () => withAliasSlot('node1', () => holding))
    await new Promise((r) => setImmediate(r))
    const ac2 = new AbortController()
    const queued = withAliasSlot('node1', () => assert.fail('a cancelled slot waiter must not run'), ac2.signal)
    ac2.abort('test kill')
    await assert.rejects(() => queued, /cancelled while queued: test kill/)
    releaseHolders()
    await Promise.all(holders)
    // the pool is clean again: the full capacity is back
    peak = 0
    await Promise.all(Array.from({ length: 6 }, () => task('node1')))
    assert.equal(peak, BG_SUBMIT_CONCURRENCY)
  } finally {
    resetBgSubmitForTest()
  }
})

test('background submit: the hams-sim- funnel and a registry-less host stay inline; ssh and in-cluster run the same task', async () => {
  const shared = makeSharedRoot()
  const localShared = path.resolve(shared)
  try {
    resetBgSubmitForTest()
    // the internal funnel: foreground result, no job registered
    const jobs = makeJobs()
    const ctx = makeCtx({ jobs })
    const run = makeRunDir()
    const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS },
      { callId: 'hams-sim-abc', agent: BG_EXEC.agent })
    assert.equal(res.kind, undefined)
    assert.equal(res.ok, true)
    assert.equal(res.job_id, '777')
    assert.equal(jobs.records.size, 0, 'the funnel never registers a job')
    assert.equal(readJobFile(run).job_id, '777')
    // ctx.get present, jobs service absent: inline too
    const bare = makeCtx()
    bare.get = () => undefined
    const res2 = await tool(bare, 'batch_submit').execute({ run_dir: makeRunDir(), remote_dir: 'batch2', ...BG_SUBMIT_ARGS }, BG_EXEC)
    assert.equal(res2.ok, true)
    assert.equal(res2.kind, undefined)
    // scheduler=ssh through the task
    const sshJobs = makeJobs()
    const sshProj = makeAnchoredProject('out-of-cluster', { scheduler: 'ssh', machine_id: 'node1', remote_root: '/home/op/sim' })
    const sctx = makeCtx({ jobs: sshJobs, project: sshProj })
    const srun = makeRunDir()
    const sres = await tool(sctx, 'batch_submit').execute(
      { run_dir: srun, remote_dir: 'fore', ...BG_SUBMIT_ARGS, scheduler: 'ssh' }, BG_EXEC)
    assert.equal(sres.kind, 'background')
    assert.equal((await sshJobs.settle(sres.jobId)).status, 'completed')
    const sjob = readJobFile(srun)
    assert.equal(sjob.scheduler, 'ssh')
    assert.match(sjob.job_id, /^ssh-\d+$/)
    assert.match(sshJobs.records.get(sres.jobId).output, /worker ssh-\d+ running -> \/home\/op\/sim\/fore/)
    // the out-of-cluster login-node run (scheduler=local) rides the same task
    const localJobs = makeJobs()
    const localProj = makeAnchoredProject('out-of-cluster', { scheduler: 'local', machine_id: 'lab9', remote_root: '/home/op/sim' })
    const lctx = makeCtx({ jobs: localJobs, project: localProj })
    const lrun = makeRunDir()
    const lres = await tool(lctx, 'batch_submit').execute(
      { run_dir: lrun, remote_dir: 'fore', ...BG_SUBMIT_ARGS, scheduler: 'local' }, BG_EXEC)
    assert.equal(lres.kind, 'background')
    assert.equal((await localJobs.settle(lres.jobId)).status, 'completed')
    const ljob = readJobFile(lrun)
    assert.equal(ljob.scheduler, 'local')
    assert.equal(ljob.cluster_env, 'out-of-cluster')
    assert.match(ljob.job_id, /^local-\d+$/)
    assert.match(localJobs.records.get(lres.jobId).output, /worker local-\d+ running -> \/home\/op\/sim\/fore/)
    // in-cluster LSF: the same task over the local shell seam (no alias, no slot)
    const icJobs = makeJobs()
    const icctx = makeShellCtx({ jobs: icJobs })
    const icrun = makeRunDir()
    const icres = await tool(icctx, 'batch_submit').execute(
      { run_dir: icrun, remote_dir: 'batch1', remote_root: shared, worker: 'spectre/spectre_sweep_worker.py' }, BG_EXEC)
    assert.equal(icres.kind, 'background')
    assert.equal((await icJobs.settle(icres.jobId)).status, 'completed')
    const icjob = readJobFile(icrun)
    assert.equal(icjob.job_id, '777')
    assert.equal(icjob.cluster_env, 'in-cluster')
    assert.equal(icjob.machine_id, null)
    assert.ok(fs.existsSync(path.join(localShared, 'batch1', 'template.scs')))
    assert.ok(icctx.commands.some((c) => c.includes('mkdir -p')), 'the dir is placed before the probe')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    fs.rmSync(localShared, { recursive: true, force: true })
    restoreEnv()
  }
})

// ---- background watcher -------------------------------------------------------
//
// Every model-initiated submit on a host with a job registry starts a second
// ctx.jobs task that reads the batch until it settles and reports the verdict
// in batch_poll's own result shape; batch_poll then waits on it instead of
// reading the remote side itself.

// Wraps a mock ctx so every recorded call keeps the abort signal it carried.
// The channel always hands down a composite that aborts with the caller's
// own signal: a read made by a poll running under `probe.signal` aborts with
// it, a watcher's read (the watcher owns a different controller) does not.
function withSignals(ctx) {
  const signals = []
  const execute = ctx.tools.execute
  ctx.tools.execute = (input) => {
    signals.push(input.signal ?? null)
    return execute(input)
  }
  return { signals }
}

// The remote poll reads recorded since call index `from`.
const bjobReadsFrom = (ctx, signals, from = 0) => ctx.calls
  .map((c, i) => ({ i, name: c.name, cmd: String(c.arguments?.command || ''), signal: signals[i] }))
  .filter((c) => c.i >= from && c.name === 'ssh_exec' && c.cmd.includes('__BJOB__'))

// A remote that answers every poll with the frame `getFrame` returns.
const scriptedRemote = (getFrame) => ({
  route: async (view, reply, ok) => (view.name === 'ssh_exec' && String(view.arguments.command).includes('__BJOB__'))
    ? reply(ok(getFrame())) : null,
})

const RUNNING_ONE = pollValue({ meta: 1, status: 'running', succeeded: 1, bjobs: '777 RUN' })

// Settles a background submit and returns its watcher (waited for until its
// first frame lands — the tick is real async work).
async function submitAndWatch(ctx, args) {
  const res = await tool(ctx, 'batch_submit').execute(args, BG_EXEC)
  const jobs = ctx.get('jobs')
  assert.equal((await jobs.settle(res.jobId)).status, 'completed')
  const watch = getBatchWatch(args.run_dir)
  assert.ok(watch, 'the watcher is registered behind the complete record')
  for (let i = 0; i < 500 && !watch.frame && !watch.settled; i++) await new Promise((r) => setTimeout(r, 2))
  return { res, watch, record: jobs.records.get(watch.id) }
}

test('background watcher: reports the verdict in batch_poll shape; a poll while it runs makes no request of its own', async () => {
  try {
    resetBgSubmitForTest()
    resetPollFramesForTest()
    const jobs = makeJobs()
    let frame = RUNNING_ONE
    const ctx = makeCtx({ jobs, ...scriptedRemote(() => frame) })
    const { signals } = withSignals(ctx)
    const run = makeRunDir()
    const { res, watch, record } = await submitAndWatch(ctx, { run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS })
    assert.ok(!watch.settled, 'the watcher is live')
    assert.equal(record.spec.kind, 'batch_watch')
    assert.equal(record.spec.owner, BG_EXEC.agent.id)
    assert.equal(record.spec.toolCall.callId, BG_EXEC.callId)
    assert.equal(record.spec.label, 'batch1 (777)')
    assert.match(jobs.records.get(res.jobId).output,
      new RegExp(`watching 777: background job ${watch.id} reports the verdict`))
    assert.equal(watch.frame.state, 'running')
    // a blocking poll waits on the watcher: the latest frame comes back, and
    // the call made no remote read of its own — none of the reads made while
    // it ran abort with the poll's own signal
    const from = ctx.calls.length
    const probe = new AbortController()
    const out = await tool(ctx, 'batch_poll').execute(
      { run_dir: run, wait_sec: 1 }, { callId: 'poll-watch', signal: probe.signal })
    assert.equal(out.state, 'running')
    assert.equal(out.completed, 1)
    assert.match(out.verdict, verdictRe('Running: 1/2 at <STAMP>'))
    assert.match(out.hint, /no further poll needed/)
    assert.equal(getPollFrame('poll-watch'), null, 'the store entry dies with the call')
    const reads = bjobReadsFrom(ctx, signals, from)
    assert.ok(reads.length >= 2, 'the watcher keeps reading')
    probe.abort('probe')
    assert.ok(reads.every((c) => !c.signal.aborted), 'every remote read was the watcher\'s')
    // the batch settles: the notice carries batch_poll's own result
    frame = pollValue({})
    const outcome = await jobs.settle(watch.id)
    assert.equal(outcome.status, 'completed')
    assert.match(outcome.detail, /^All success at /)
    assert.equal(getBatchWatch(run), watch, 'a green batch keeps its single watch')
    const payload = JSON.parse(record.output)
    assert.equal(payload.state, 'completed')
    assert.equal(payload.job_id, '777')
    assert.equal(payload.remote_dir, '/home/op/sim/batch1')
    assert.equal(payload.verdict, outcome.detail)
    assert.equal('hint' in payload, false)
    // the terminal verdict stays cached: a later poll replays it with no remote read
    const readsBefore = bjobReadsFrom(ctx, signals).length
    const again = await tool(ctx, 'batch_poll').execute({ run_dir: run }, {})
    assert.equal(again.verdict, payload.verdict)
    assert.equal(again.state, 'completed')
    assert.equal(bjobReadsFrom(ctx, signals).length, readsBefore)
    // override arguments name another target: they keep a poll of their own
    const fromOwn = ctx.calls.length
    const ownProbe = new AbortController()
    const own = await tool(ctx, 'batch_poll').execute(
      { run_dir: run, remote_dir: '/home/op/sim/batch1' }, { signal: ownProbe.signal })
    assert.equal(own.verdict, payload.verdict)
    const ownReads = bjobReadsFrom(ctx, signals, fromOwn)
    assert.equal(ownReads.length, 1)
    ownProbe.abort('probe')
    assert.equal(ownReads[0].signal.aborted, true, 'that read was the poll\'s own')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    resetPollFramesForTest()
    restoreEnv()
  }
})

test('background watcher: the 20-minute window ends as completed — the job runs on and the model decides', async () => {
  setBatchTimingForTest({ watchCapMs: 80 })
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const ctx = makeCtx({ jobs, ...scriptedRemote(() => RUNNING_ONE) })
    const { signals } = withSignals(ctx)
    const run = makeRunDir()
    const { watch, record } = await submitAndWatch(ctx, { run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS })
    const outcome = await jobs.settle(watch.id)
    // not a failure, and not a verdict on the batch: the window simply ended
    assert.equal(outcome.status, 'completed')
    assert.match(outcome.detail, /^watch window over after 1200 s: Running: 1\/2 at \S+ — the job keeps running$/)
    const payload = JSON.parse(record.output)
    assert.equal(payload.state, 'running')
    assert.match(payload.hint, /1200-second watch window is over and the job keeps running/)
    assert.match(payload.hint, /batch_poll \{run_dir, wait_sec\} or stop it as you judge \(ssh_exec: bkill 777\)/)
    // a batch still running leaves nothing cached: the next poll reads it itself
    assert.equal(getBatchWatch(run), null)
    const from = ctx.calls.length
    const probe = new AbortController()
    const own = await tool(ctx, 'batch_poll').execute({ run_dir: run }, { signal: probe.signal })
    assert.match(own.verdict, verdictRe('Running: 1/2 at <STAMP>'))
    assert.equal(own.hint, undefined)
    const ownReads = bjobReadsFrom(ctx, signals, from)
    assert.equal(ownReads.length, 1)
    probe.abort('probe')
    assert.equal(ownReads[0].signal.aborted, true, 'that read was the poll\'s own')
    // a detached launch has no job id to bkill: the hint names the worker instead
    const sshJobs = makeJobs()
    const sshProj = makeAnchoredProject('out-of-cluster', { scheduler: 'ssh', machine_id: 'node1', remote_root: '/home/op/sim' })
    const sctx = makeCtx({ jobs: sshJobs, project: sshProj, ...scriptedRemote(() => RUNNING_ONE) })
    const srun = makeRunDir()
    const { watch: swatch, record: srecord } = await submitAndWatch(sctx,
      { run_dir: srun, remote_dir: 'fore', ...BG_SUBMIT_ARGS, scheduler: 'ssh' })
    assert.equal((await sshJobs.settle(swatch.id)).status, 'completed')
    const spayload = JSON.parse(srecord.output)
    assert.match(spayload.hint, /kill the worker, its pid is in \/home\/op\/sim\/fore\/\.worker_started/)
  } finally {
    setBatchTimingForTest({ watchCapMs: 20 * 60_000 })
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background watcher: three failed checks end the watch as failed and leave the batch alone', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const ctx = makeCtx({
      jobs,
      route: async (view, reply, ok) => (view.name === 'ssh_exec' && String(view.arguments.command).includes('__BJOB__'))
        ? reply(ok({ success: false, exitCode: 255, timedOut: false, stdout: '', stderr: 'connection lost', durationMs: 1 }))
        : null,
    })
    const run = makeRunDir()
    const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS }, BG_EXEC)
    assert.equal((await jobs.settle(res.jobId)).status, 'completed')
    const watch = getBatchWatch(run)
    assert.ok(watch)
    const outcome = await jobs.settle(watch.id)
    assert.equal(outcome.status, 'failed')
    assert.match(outcome.detail, /^watch lost after 3 failed checks: poll failed: connection lost — the job is unaffected; /)
    assert.match(jobs.records.get(watch.id).output, /watch lost after 3 failed checks/)
    assert.equal(getBatchWatch(run), null, 'a lost watch leaves nothing to reuse')
    assert.equal(remotePolls(ctx).length, 3)
    // the poll that follows reads the batch itself and reports its own error
    await assert.rejects(() => tool(ctx, 'batch_poll').execute({ run_dir: run }, {}), /poll failed: connection lost/)
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background watcher: a registry that refuses the watcher leaves the submit intact and the poll plain', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const realStart = jobs.start
    jobs.start = (spec) => {
      if (spec.kind === 'batch_watch') throw new Error('background job limit reached for this owner (limit: 10)')
      return realStart(spec)
    }
    const ctx = makeCtx({ jobs })
    const run = makeRunDir()
    const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS }, BG_EXEC)
    assert.equal((await jobs.settle(res.jobId)).status, 'completed')
    assert.match(jobs.records.get(res.jobId).output,
      /no background watcher \(the job registry refused it\) — monitor with batch_poll/)
    assert.equal(getBatchWatch(run), null)
    const after = await tool(ctx, 'batch_poll').execute({ run_dir: run }, {})
    assert.equal(after.state, 'completed')
    assert.equal(remotePolls(ctx).length, 1, 'the poll reads the batch itself')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background submit: the marker warning hands the next report to the watcher; the funnel keeps the poll hint', async () => {
  try {
    resetBgSubmitForTest()
    // RUN without .worker_started: the launch-time marker race
    const jobs = makeJobs()
    const ctx = makeCtx({ jobs, post: '777 RUN\n' })
    const run = makeRunDir()
    const res = await tool(ctx, 'batch_submit').execute({ run_dir: run, ...BG_SUBMIT_ARGS }, BG_EXEC)
    assert.equal((await jobs.settle(res.jobId)).status, 'completed')
    const out = jobs.records.get(res.jobId).output
    assert.match(out, /\.worker_started marker is not there yet — the watcher reports either way/, out)
    assert.ok(!out.includes('poll to confirm'), 'a watcher is armed: the notice must not send the model to batch_poll')
    // no registry behind a funnel call: no watcher, so the warning keeps the
    // poll instruction it can honour
    const funnel = await tool(makeCtx({ post: '777 RUN\n' }), 'batch_submit')
      .execute({ run_dir: makeRunDir(), ...BG_SUBMIT_ARGS }, {})
    assert.ok(funnel.warnings.some((w) => /— poll to confirm$/.test(String(w))), JSON.stringify(funnel.warnings))
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('batch_poll foreground budget: a blocking call past the turn budget fails; force_wait and snapshots stay open', async () => {
  resetBatchTurnBudgetForTest()
  setBatchTimingForTest({ turnBudgetMs: 30 })
  const run = makeRunDir()
  try {
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify(REMOTE_JOB))
    const ctx = makeCtx({ poll: { meta: 2, total: 2 } })
    const poll = tool(ctx, 'batch_poll')
    const exec = { agent: { id: 'session-budget' } }
    // the turn clock rides the host's session/event stream
    ctx.emitSession('turn/start', 'session-budget')
    await new Promise((r) => setTimeout(r, 80))
    await assert.rejects(
      () => poll.execute({ run_dir: run, wait_sec: 1 }, exec),
      (e) => /foreground poll budget exceeded/.test(e.message)
        && /force_wait: true/.test(e.message) && /wait_sec: 0/.test(e.message))
    // the escape hatches stay open in the same over-budget turn
    assert.equal((await poll.execute({ run_dir: run, wait_sec: 1, force_wait: true }, exec)).state, 'completed')
    assert.equal((await poll.execute({ run_dir: run, wait_sec: 0 }, exec)).state, 'completed')
    // an unknown turn start (a session this plugin never saw) fails open
    assert.equal((await poll.execute({ run_dir: run, wait_sec: 1 }, { agent: { id: 'session-unknown' } })).state, 'completed')
    // a new turn restarts the clock
    ctx.emitSession('turn/start', 'session-budget')
    assert.equal((await poll.execute({ run_dir: run, wait_sec: 1 }, exec)).state, 'completed')
  } finally {
    setBatchTimingForTest({ turnBudgetMs: 20 * 60_000 })
    resetBatchTurnBudgetForTest()
    restoreEnv()
  }
})

test('background watcher: a first failed point settles the watch early; a successor reports the terminal verdict', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const frames = [
      pollValue({ meta: 1, total: 2, status: 'running', succeeded: 0, failed: 1 }),
      pollValue({ meta: 2, total: 2, status: 'failed', succeeded: 1, failed: 1 }),
    ]
    let idx = 0
    const ctx = makeCtx({ jobs, ...scriptedRemote(() => frames[Math.min(idx++, frames.length - 1)]) })
    const run = makeRunDir()
    const { watch, record } = await submitAndWatch(ctx, { run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS })
    // the first-failure segment settles on the current frame in poll shape
    const first = await jobs.settle(watch.id)
    assert.equal(first.status, 'completed')
    assert.match(first.detail, /^first failure at 1\/2 — the batch keeps running$/)
    const payload = JSON.parse(record.output)
    assert.equal(payload.state, 'running')
    assert.equal(payload.failed, 1)
    assert.equal(payload.job_id, '777')
    // the successor watch holds the run directory and reports the verdict
    const successor = getBatchWatch(run)
    assert.ok(successor && successor.id !== watch.id, 'a successor watcher holds the run directory')
    const verdict = await jobs.settle(successor.id)
    assert.equal(verdict.status, 'completed')
    assert.match(verdict.detail, /^Wrong at \S+: 1\/2 success$/)
    assert.equal(getBatchWatch(run), successor, 'the terminal verdict stays cached')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background watcher: a refused successor watch leaves a poll-for-the-verdict note', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const realStart = jobs.start
    let watches = 0
    jobs.start = (spec) => {
      if (spec.kind === 'batch_watch' && ++watches > 1) throw new Error('background job limit reached for this owner (limit: 10)')
      return realStart(spec)
    }
    const frame = pollValue({ meta: 1, total: 2, status: 'running', succeeded: 0, failed: 1 })
    const ctx = makeCtx({ jobs, ...scriptedRemote(() => frame) })
    const run = makeRunDir()
    const { watch } = await submitAndWatch(ctx, { run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS })
    const outcome = await jobs.settle(watch.id)
    assert.equal(outcome.status, 'completed')
    assert.match(outcome.detail, /^first failure at 1\/2 — the batch keeps running; poll for the verdict$/)
    assert.equal(getBatchWatch(run), null, 'no successor was registered')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('background watcher: a new submit into the same run directory supersedes the watcher and its cached verdict', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    let frame = RUNNING_ONE
    const ctx = makeCtx({ jobs, ...scriptedRemote(() => frame) })
    const run = makeRunDir()
    const first = await submitAndWatch(ctx, { run_dir: run, remote_dir: 'batch1', ...BG_SUBMIT_ARGS })
    // the second submit cancels the live watcher the moment its task starts
    const second = await submitAndWatch(ctx, { run_dir: run, remote_dir: 'batch2', ...BG_SUBMIT_ARGS, overwrite: true })
    const firstOutcome = await jobs.settle(first.watch.id)
    assert.equal(firstOutcome.status, 'killed')
    assert.equal(firstOutcome.detail, 'superseded by a newer submit for this run directory')
    assert.match(jobs.records.get(first.watch.id).output,
      /watcher cancelled \(superseded by a newer submit for this run directory\) — it reports nothing about the batch/)
    assert.notEqual(second.watch, first.watch)
    assert.equal(path.posix.basename(second.watch.remoteDir), 'batch2')
    // the settled half: a cached terminal verdict is dropped the same way
    frame = pollValue({})
    assert.equal((await jobs.settle(second.watch.id)).status, 'completed')
    assert.equal(getBatchWatch(run), second.watch, 'the terminal verdict stays cached')
    const third = await tool(ctx, 'batch_submit').execute(
      { run_dir: run, remote_dir: 'batch3', ...BG_SUBMIT_ARGS, overwrite: true }, BG_EXEC)
    assert.equal(getBatchWatch(run), null, 'the cache dies with the new submit, before any new frame exists')
    assert.equal((await jobs.settle(third.jobId)).status, 'completed')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('scheduler=local (in-cluster): a model call gets the same watcher, and a stale frame never survives the respawn', async () => {
  // a worker that exits at once: with the previous run's progress file swept
  // before the spawn, the batch reads as the failed startup it is
  const scriptsRoot = tmp('hams-local-')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), 'import sys; sys.exit(0)\n')
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot
  const proj = makeProjectRoot('in-cluster')
  const run = makeRunDir({ under: proj })
  try {
    resetBgSubmitForTest()
    fs.writeFileSync(path.join(run, 'sweep_progress.json'),
      JSON.stringify({ status: 'completed', total_points: 2, completed: 2, succeeded: 2, failed: 0 }))
    fs.writeFileSync(path.join(run, 'errlog.txt'), 'stale\n')
    const jobs = makeJobs()
    const ctx = makeCtx({ project: proj, jobs })
    const res = await tool(ctx, 'batch_submit').execute(
      { run_dir: run, worker: 'spectre/spectre_sweep_worker.py', scheduler: 'local' }, BG_EXEC)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.match(res.hint, new RegExp(`background job ${getBatchWatch(run).id} watches this batch and reports the verdict`))
    assert.equal(fs.existsSync(path.join(run, 'sweep_progress.json')), false, 'the stale frame is gone before the spawn')
    assert.equal(fs.existsSync(path.join(run, 'errlog.txt')), false)
    const watch = getBatchWatch(run)
    const outcome = await jobs.settle(watch.id)
    assert.equal(outcome.status, 'completed')
    assert.match(outcome.detail, /^Wrong at \S+: 0\/2 success$/)
    const payload = JSON.parse(jobs.records.get(watch.id).output)
    assert.equal(payload.scheduler, 'local')
    assert.equal(payload.run_dir, run)
    const again = await tool(ctx, 'batch_poll').execute({ run_dir: run }, {})
    assert.equal(again.verdict, payload.verdict)
    assert.equal(ctx.calls.filter((c) => c.name.startsWith('ssh_')).length, 0, 'zero ssh')
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('batch_poll: a batch that failed before its first point adds its startup log tail', async () => {
  const run = makeRunDir()
  const failedAtStart = { meta: 0, total: 2, status: 'failed', succeeded: 0, failed: 2, bjobs: '777 EXIT', errlog: '' }
  // the startup-log read (the poll's own command tails errlog.txt too)
  const STARTUP_TAIL = /tail -n 5 \S*(bsub\.err|ssh_worker\.log)/
  const tailRoute = (tails) => async (view, reply, ok) => {
    const cmd = String(view.arguments?.command || '')
    if (STARTUP_TAIL.test(cmd)) {
      tails.push(cmd)
      return reply(ok({
        success: true, exitCode: 0, timedOut: false, stderr: '', durationMs: 1,
        stdout: 'usage: spectre_sweep_worker.py [-h] ...\nspectre_sweep_worker.py: error: unrecognized arguments: --bogus\n',
      }))
    }
    return null
  }
  try {
    // LSF: the job's stderr file explains the death
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({ ...REMOTE_JOB, scheduler: 'lsf' }))
    const lsfTails = []
    const lsf = await tool(makeCtx({ poll: failedAtStart, route: tailRoute(lsfTails) }), 'batch_poll')
      .execute({ run_dir: run }, {})
    assert.equal(lsf.state, 'failed')
    assert.match(lsf.verdict, verdictRe('Wrong at <STAMP>: 0/2 success'))
    assert.equal(lsf.errlog, 'none')
    assert.equal(lsf.startup_log, '/home/op/sim/batch1/bsub.err')
    assert.equal(lsf.startup_log_tail, 'usage: spectre_sweep_worker.py [-h] ...\nspectre_sweep_worker.py: error: unrecognized arguments: --bogus')
    assert.equal(lsfTails.length, 1)
    assert.ok(lsfTails[0].includes('bsub.err') && !lsfTails[0].includes('ssh_worker.log'))
    // a detached launch: its own log
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({ ...REMOTE_JOB, scheduler: 'ssh' }))
    const sshTails = []
    const ssh = await tool(makeCtx({ poll: failedAtStart, route: tailRoute(sshTails) }), 'batch_poll')
      .execute({ run_dir: run }, {})
    assert.equal(ssh.startup_log, '/home/op/sim/batch1/ssh_worker.log')
    assert.ok(ssh.startup_log_tail.startsWith('usage: spectre_sweep_worker.py'))
    assert.equal(sshTails.length, 1)
    assert.ok(sshTails[0].includes('ssh_worker.log'))
    // a batch that landed points explains itself through them: no startup log read
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({ ...REMOTE_JOB, scheduler: 'lsf' }))
    const none = []
    const partial = await tool(makeCtx({
      poll: { ...failedAtStart, meta: 1, status: 'failed', succeeded: 1, failed: 1 }, route: tailRoute(none),
    }), 'batch_poll').execute({ run_dir: run }, {})
    assert.equal(partial.state, 'failed')
    assert.equal('startup_log_tail' in partial, false)
    assert.equal(none.length, 0)
    // a log that cannot be read adds nothing
    fs.writeFileSync(path.join(run, '.batch_job.json'), JSON.stringify({ ...REMOTE_JOB, scheduler: 'lsf' }))
    const blind = await tool(makeCtx({
      poll: failedAtStart,
      route: async (view, reply, ok) => (STARTUP_TAIL.test(String(view.arguments?.command || '')))
        ? reply(ok({ success: false, exitCode: 9, timedOut: false, stdout: '', stderr: 'lost dir' })) : null,
    }), 'batch_poll').execute({ run_dir: run }, {})
    assert.equal(blind.state, 'failed')
    assert.equal('startup_log_tail' in blind, false)
  } finally {
    restoreEnv()
  }
})

test('scripts sync marker: the tree uploads once per (machine, remote scripts root) until it changes', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const ctx = makeCtx({ jobs })
    const scriptUploads = () => ctx.calls
      .filter((c) => c.name === 'ssh_upload' && String(c.arguments.remotePath).includes('/.harnessams/'))
      .map((c) => c.arguments.remotePath)
    const treeCount = pluginScripts().length + pluginAssets().length
    assert.ok(treeCount >= 3, 'the fixture tree has scripts')
    const submit = async (extra) => {
      const runDir = extra.run_dir ?? makeRunDir()
      const res = await tool(ctx, 'batch_submit').execute({ run_dir: runDir, ...BG_SUBMIT_ARGS, ...extra }, BG_EXEC)
      assert.equal((await jobs.settle(res.jobId)).status, 'completed')
      return { runDir, ring: jobs.records.get(res.jobId).output }
    }
    // (a) the first submit uploads the whole tree and records it
    const key = 'node1|/home/op/sim/.harnessams/scripts'
    const a = await submit({ remote_dir: 'batch1' })
    assert.match(a.ring, new RegExp(`^scripts uploaded \\(${treeCount} file\\(s\\)\\)`), a.ring)
    const markerFile = path.join(ctx.__fixtureProject, '.harnessams', 'scripts_synced.json')
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    assert.deepEqual(Object.keys(marker), [key])
    assert.equal(marker[key].files, treeCount)
    assert.match(marker[key].fingerprint, /^[0-9a-f]{40}$/)
    assert.ok(Date.now() - Date.parse(marker[key].at) < 60_000)
    assert.equal(scriptUploads().length, treeCount)
    // (b) the next submit finds the marker and leaves the remote tree alone
    const b = await submit({ remote_dir: 'batch2' })
    assert.ok(b.ring.includes(`scripts already synced (${key})`), b.ring)
    assert.ok(!b.ring.includes('scripts uploaded'), b.ring)
    assert.equal(scriptUploads().length, treeCount)
    assert.equal(readJobFile(b.runDir).scripts_dir, '/home/op/sim/.harnessams/scripts')
    // (c) sync_scripts: true forces the upload
    const c = await submit({ remote_dir: 'batch3', sync_scripts: true })
    assert.match(c.ring, /scripts uploaded/)
    assert.equal(scriptUploads().length, 2 * treeCount)
    // (d) sync_scripts: false never stages the tree and says nothing about it
    const d = await submit({ remote_dir: 'batch4', sync_scripts: false })
    assert.ok(!d.ring.includes('scripts'), d.ring)
    assert.equal(scriptUploads().length, 2 * treeCount)
    // (e) a different local tree digests differently and uploads again; so does an edit to it
    const root2 = makeScriptsRoot()
    const root2Count = pluginScripts(root2).length + pluginAssets(root2).length
    const e = await submit({ remote_dir: 'batch5', sim_scripts_dir: root2 })
    assert.match(e.ring, /scripts uploaded/)
    assert.equal(scriptUploads().length, 2 * treeCount + root2Count)
    const skipped = await submit({ remote_dir: 'batch6', sim_scripts_dir: root2 })
    assert.ok(skipped.ring.includes('scripts already synced'), skipped.ring)
    fs.writeFileSync(path.join(root2, 'spectre', 'spectre_sweep_worker.py'), '# worker\n# edited\n')
    const g = await submit({ remote_dir: 'batch7', sim_scripts_dir: root2 })
    assert.match(g.ring, /scripts uploaded/)
    assert.equal(scriptUploads().length, 2 * treeCount + 2 * root2Count)
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('scripts sync marker: two concurrent submits stage the tree once — the second finds the marker inside the lock', async () => {
  try {
    resetBgSubmitForTest()
    const jobs = makeJobs()
    const ctx = makeCtx({ jobs })
    const treeCount = pluginScripts().length + pluginAssets().length
    const handles = []
    for (const dir of ['batch1', 'batch2']) {
      handles.push(await tool(ctx, 'batch_submit').execute(
        { run_dir: makeRunDir(), remote_dir: dir, ...BG_SUBMIT_ARGS }, { ...BG_EXEC, callId: `call-${dir}` }))
    }
    for (const h of handles) assert.equal((await jobs.settle(h.jobId)).status, 'completed')
    const rings = handles.map((h) => jobs.records.get(h.jobId).output)
    assert.equal(rings.filter((r) => r.includes('scripts uploaded')).length, 1, rings.join('\n'))
    assert.equal(rings.filter((r) => r.includes('scripts already synced')).length, 1, rings.join('\n'))
    const scriptUploads = ctx.calls
      .filter((c) => c.name === 'ssh_upload' && String(c.arguments.remotePath).includes('/.harnessams/'))
    assert.equal(scriptUploads.length, treeCount)
    const marker = JSON.parse(fs.readFileSync(
      path.join(ctx.__fixtureProject, '.harnessams', 'scripts_synced.json'), 'utf8'))
    assert.equal(marker['node1|/home/op/sim/.harnessams/scripts'].files, treeCount)
  } finally {
    resetBgSubmitForTest()
    cancelAllBatchWatchesForTest()
    restoreEnv()
  }
})

test('a real launch clears the previous run state first; a replay leaves the finished run untouched', async () => {
  const { clearStaleRunState, collectRunFiles } = await import('../src/core/batch.js')
  const CLEAN = 'rm -f sweep_progress.json errlog.txt .worker_started;'
  const CLEAN_OVER = 'rm -f sweep_progress.json errlog.txt .worker_started */point_meta.json;'
  const base = { remoteDir: '/r/b', queue: 'normal', jobName: 'hams', node: null, python: 'python3', workerPath: '/s/w.py', workerArgs: [] }
  // LSF: after the in-lock replay check (a replay still finds the finished
  // run), before bsub
  for (const [overwrite, clean] of [[false, CLEAN], [true, CLEAN_OVER]]) {
    const cmd = buildSubmitCommand({ ...base, overwrite })
    assert.ok(cmd.includes(clean), cmd)
    assert.ok(cmd.indexOf(clean) > cmd.indexOf('flock 9;'), 'inside the lock')
    assert.ok(cmd.indexOf(clean) < cmd.indexOf('out=$(bsub'), 'before the launch')
    assert.equal(cmd.includes('*/point_meta.json'), overwrite)
  }
  const lsf = buildSubmitCommand({ ...base, overwrite: false })
  assert.ok(lsf.indexOf(CLEAN) > lsf.indexOf('if [ -f .hams_submitted ]; then cat .hams_submitted; exit 0; fi;'),
    'a replay of the same call short-circuits before anything is cleared')
  // the detached launch: the same position inside the guarded block
  for (const [overwrite, clean] of [[false, CLEAN], [true, CLEAN_OVER]]) {
    const cmd = buildSshCommand({ ...base, overwrite })
    assert.ok(cmd.includes(clean), cmd)
    assert.ok(cmd.indexOf(clean) > cmd.indexOf('flock 9;'), 'inside the lock')
    assert.ok(cmd.indexOf(clean) < cmd.indexOf('/s/w.py'), 'before the worker')
    assert.equal(cmd.includes('*/point_meta.json'), overwrite)
  }
  // the local twin
  const dir = makeRunDir()
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  put('sweep_progress.json', '{"status":"completed"}')
  put('errlog.txt', 'stale\n')
  put('.worker_started', '{}')
  put('00/point_meta.json', '{"status":"success"}')
  put('01/point_meta.json', '{"status":"failure"}')
  put('00/netlist.scs', 'x')
  clearStaleRunState(dir)
  for (const gone of ['sweep_progress.json', 'errlog.txt', '.worker_started']) {
    assert.equal(fs.existsSync(path.join(dir, gone)), false, gone)
  }
  assert.equal(fs.existsSync(path.join(dir, '00', 'point_meta.json')), true, 'point receipts stay without overwrite')
  clearStaleRunState(dir, { overwrite: true })
  for (const gone of ['00/point_meta.json', '01/point_meta.json']) {
    assert.equal(fs.existsSync(path.join(dir, gone)), false, gone)
  }
  assert.equal(fs.existsSync(path.join(dir, '00', 'netlist.scs')), true, 'only the receipts go')
  assert.equal(fs.existsSync(path.join(dir, 'sweep_config.json')), true)
  clearStaleRunState(tmp('hams-empty-')) // an empty directory is fine
  // the files a terminal poll pulled back are never staged as inputs
  put('sweep_progress.json', '{"status":"completed"}')
  put('errlog.txt', 'stale\n')
  const names = collectRunFiles(dir).map((f) => f.name).sort()
  assert.deepEqual(names, ['sweep_config.json', 'template.scs'])
  // an explicit list is the caller's own call
  assert.deepEqual(collectRunFiles(dir, ['errlog.txt']).map((f) => f.name), ['errlog.txt'])
})
