// Project self-check tests (settings + orchestrator + verify assets + client
// contracts). Run: bare `node --test` from the repo root.
//
// The flows call startSelfcheck() DIRECTLY with a temp project (runs live under
// <project>/.harnessams/selfcheck) and drive a
// mock ctx.tools shell that:
//   - answers ssh_* (@linxin666/dsh-ssh) with scripted structured values —
//     every ssh_exec command (wrapped in `timeout -s KILL ... sh -c "…"`) is
//     recorded flattened for the payload assertions (the wrapper-shape
//     contract itself lives in server.test.mjs's execRemote regex test);
//   - runs the REAL batch_* tools (makeTool(toolDefinitions(ctx))) so submit/
//     poll logic is exercised for real against the mocked remote; the
//     in-cluster local chain's submissions (scheduler=local, no remote root)
//     are intercepted to lay down the worker's output + job file, which the
//     REAL batch_poll local branch then reads (the out-of-cluster login-node
//     run carries machine/root and rides the real tool against the ssh mock);
//   - fakes the SmartAnaSim boundary at assemble only (real bundled gen
//     script); parsing is script-face — the parse step runs
//     the fixture parser written into the dummy scripts root, which emits the
//     analytic psf CSVs the real parser would produce;
//   - leaves the verify step REAL (python via runPython / js via import), so
//     the compute channels are tested with actual numbers.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { apply, toolDefinitions } from '../src/index.js'
import { makeTool } from '../src/tool.js'
import { defaultSettings, readSettings, readConfig, validateSettings, writeSettings, configPath, healFromGlobalMemory, initProjectStorage, declarePlotlyUrl, defaultSimScriptsDir, chooseScriptsRoot, isUsableScriptsRoot, packagedScriptsCandidates, resolveScriptsSourceInfo, SCHEDULE_FORMS, scheduleForm, scheduleFormOf } from '../src/core/settings.js'
import { startSelfcheck, stopSelfcheck, getSelfcheck, buildSelfcheckPrompt, buildSelfcheckAnalyzePrompt, analyzeSelfcheck, GOLDEN_DIR, autoPinToolchain, healProjectScriptsAt, setSelfcheckTimingForTest } from '../src/core/selfcheck.js'
import { localPythonPresence } from '../src/core/checks.js'
import { getNodePins, getLocalFacts, readGlobalStore, setFreshMin, updateNodePins, updateLocalFacts } from '../src/core/globalstore.js'
import { reconcileSettings, overlaySettingsAt } from '../src/core/reconcile.js'
import { agentsMdPath, syncAgentsMd } from '../src/core/agentsmd.js'
import { writeSessionConfig } from '../src/core/project.js'
import { runSelfcheckAction } from '../src/tools/selfcheck.js'
import { verifyRun, siValue } from '../src/scripts/selfcheck/selfcheck_verify.mjs'
import { callRoute, getReq, clientSrc, assertDictKeys } from './helpers.mjs'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// isolate the plugin-global store — tests must never touch the real
// ~/.dsh/harnessams.json (node memory, freshness window). Per-test overrides
// point at their own tmp file for isolation between suites.
process.env.HARNESSAMS_GLOBAL_STORE = path.join(os.tmpdir(), 'hams-globalstore-selfcheck-' + process.pid + '.json')

// The poll and worker-start-gate loops run at the production cadence (5 s /
// 2 s); the suite shrinks both to a few milliseconds — the loops' logic does
// not depend on how long the gaps are.
setSelfcheckTimingForTest({ pollMs: 15, gateMs: 15 })

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const rwExecCommands = []
function guardShell(cmd) {
  // cmd arrives wrapped by execRemote (timeout -s KILL … sh -c "<cmd>") —
  // record it flattened for the payload assertions (the wrapper-shape
  // contract itself lives in server.test.mjs's execRemote regex test).
  rwExecCommands.push(String(cmd).replace(/\\"/g, '"'))
}

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'hams-selfcheck-'))
}

const R_VALS = ['1k', '2k', '5k']
const C_VALS = ['1n', '2n', '5n']
const SI = { k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 }
function si(text) {
  const low = String(text).toLowerCase()
  for (const [suf, factor] of Object.entries(SI)) {
    if (low.endsWith(suf)) return Number(low.slice(0, -suf.length)) * factor
  }
  return Number(low)
}
function freqGrid() {
  const n = Math.round(Math.log10(1e8 / 1e3) * 50) + 1
  return Array.from({ length: n }, (_, i) => 1e3 * 10 ** (i / 50))
}
function analytic(topo, freq, r, c) {
  const fc = 1 / (2 * Math.PI * r * c)
  const x = freq / fc
  return topo === 'lpf' ? [1 / (1 + x * x), -x / (1 + x * x)] : [x * x / (1 + x * x), x / (1 + x * x)]
}
function pointRC(index) {
  return [si(R_VALS[Math.floor(index / 3)]), si(C_VALS[index % 3]),
    R_VALS[Math.floor(index / 3)], C_VALS[index % 3]]
}

// Write a run-dir-shaped fixture: 9 point dirs with point_meta.json + psf CSVs
// in exactly the layout spectre_psf_parse.py --format csv produces.
async function writeVerifyFixture(dir, topo, { corrupt = false } = {}) {
  await fsp.mkdir(path.join(dir, 'psf'), { recursive: true })
  for (let i = 0; i < 9; i++) {
    const name = String(i).padStart(2, '0')
    const [r, c, rs, cs] = pointRC(i)
    await fsp.mkdir(path.join(dir, name), { recursive: true })
    await fsp.writeFile(path.join(dir, name, 'point_meta.json'),
      JSON.stringify({ point_index: i, point_name: name, simulator: 'spectre',
        params: { r_val: rs, c_val: cs }, status: 'success' }, null, 2) + '\n', 'utf8')
    const rows = ['point,signal,index,sweep_value,re,im']
    freqGrid().forEach((f, idx) => {
      let [re, im] = analytic(topo, f, r, c)
      if (corrupt && i === 3 && idx === 10) { re *= 1.05; im *= 1.05 }
      rows.push(`${name},ac_freq,${idx},,${f},`)
      rows.push(`${name},ac_vout,${idx},,${re},${im}`)
    })
    await fsp.writeFile(path.join(dir, 'psf', `${name}_psf.csv`), rows.join('\n') + '\n', 'utf8')
  }
}

function remoteVerifyJson(topo) {
  return {
    ok: true, topo, tolerance: 0.01, failed_points: 0, max_rel_err: 6.5e-7,
    points: Array.from({ length: 9 }, (_, i) => ({
      point: String(i).padStart(2, '0'), max_rel_err: 6.5e-7, pass: true,
    })),
  }
}

// A poll output the real batch_poll parser accepts as "completed".
function pollText() {
  return '__BJOB__\n4242 DONE node5\n__META__\n9\n__DIRS__\n9\n__PROG__\n'
    + JSON.stringify({ status: 'completed', total_points: 9, succeeded: 9, failed: 0 })
    + '\n__ERR__\n'
}

// ---------------------------------------------------------------------------
// The mock ctx (tools shell + sessions + sessionController + registry)
// ---------------------------------------------------------------------------

function makeHarness({ scenario = {} }) {
  const execLog = []
  const uploads = []
  const downloads = []
  const localCommands = []
  const scCalls = { create: [], prompt: [], rename: [] }
  let hangResolve = null
  let pollCalls = 0
  let hangUsed = false
  let gateProbes = 0
  let probes = 0

  const ctx = {} // filled below (toolDefinitions(ctx) needs ctx first for closures)
  const batchTools = new Map()
  for (const def of toolDefinitions(ctx)) {
    if (def.name.startsWith('batch_')) batchTools.set(def.name, makeTool(def))
  }

  let hangStarted = false
  const spectre = {
    // The SmartAnaSim netlist gate, mocked light (this repo's tests must pass
    // with the sibling SmartAnaSim checkout absent — the real engine lives
    // there): the staging contract (template.scs + sweep_config.json present
    // in run_dir) is the smoke. The gen step itself runs the REAL gen script
    // directly (no spectre_assemble tool call).
    spectre_pre_check: async (args) => {
      const dir = path.resolve(args.run_dir)
      const have = fs.existsSync(path.join(dir, 'template.scs'))
        && fs.existsSync(path.join(dir, 'sweep_config.json'))
      return {
        ok: have,
        errors: have ? [] : ['input: template file not found: template.scs'],
        warnings: [], template: 'template.scs', params_source: 'builtin', checks: [],
      }
    },
  }

  // ssh_exec behavior script: commands arrive wrapped by execRemote; routing
  // matches substrings inside the wrapper and answers with structured values.
  // `record`=false serves the ctx.shell mock (same routing, no rw_* recording:
  // a raw local command must not pollute the wrapper-shaped assertion log).
  async function sshExec(command, { record = true } = {}) {
    if (record) guardShell(command)
    if (command.includes('bsub -q')) {
      if (scenario.lsfSubmitFail) return { success: false, exitCode: 1, timedOut: false, stdout: '', stderr: 'bsub: queue not available\n', durationMs: 3 }
      return { success: true, exitCode: 0, timedOut: false, stdout: 'Job <4242> is submitted to queue <normal>\n', stderr: '', durationMs: 3 }
    }
    if (command.includes('spectre_sweep_worker.py')) {
      if (scenario.sshRunFail) return { success: false, exitCode: 2, timedOut: false, stdout: '', stderr: 'worker crashed\n', durationMs: 3 }
      return { success: true, exitCode: 0, timedOut: false, stdout: '[sweep] done: 9 success / 0 partial / 0 failed\n', stderr: '', durationMs: 3 }
    }
    if (command.includes('__BJOB__')) {
      if (scenario.pollFail) return { success: false, exitCode: 255, timedOut: false, stdout: 'bjobs: rejected\n', stderr: '', durationMs: 3 }
      pollCalls += 1
      // scripted incomplete rounds: exercise the pollStep live-progress text
      if (scenario.pollRounds && pollCalls < scenario.pollRounds) {
        return { success: true, exitCode: 0, timedOut: false, stdout: '__BJOB__\n4242 RUN node5\n__META__\n3\n__DIRS__\n3\n__PROG__\n'
          + JSON.stringify({ status: 'running', total_points: 9, succeeded: 3, failed: 0, completed: 3 })
          + '\n__ERR__\n', stderr: '', durationMs: 3 }
      }
      if (scenario.hangPoll && !hangUsed) {
        hangUsed = true
        hangStarted = true
        await new Promise((res) => { hangResolve = res })
      }
      return { success: true, exitCode: 0, timedOut: false, stdout: pollText(), stderr: '', durationMs: 3 }
    }
    if (command.includes('bkill ')) {
      return { success: true, exitCode: 0, timedOut: false, stdout: 'Job <4242> is being terminated\n', stderr: '', durationMs: 3 }
    }
    if (command.includes('test -f errlog.txt')) {
      return { success: true, exitCode: 0, timedOut: false, stdout: '__STARTED__\n', stderr: '', durationMs: 3 }
    }
    if (command.includes('test -f') && command.includes('.hams_ssh_done')) {
      // the self-check's 2 s worker-start gate (scheduler=ssh chains): script
      // the not-yet rounds (exit 1 — "file absent", not a failure), the
      // dead-channel shape (no exit code at all), or the pass-through
      probes += 1
      if (scenario.onGateProbe) await scenario.onGateProbe(probes)
      if (scenario.gateChannelFail) {
        return { success: false, exitCode: null, timedOut: false, stdout: '', stderr: 'channel gone', durationMs: 1 }
      }
      gateProbes += 1
      if (scenario.gateProbes && gateProbes <= scenario.gateProbes) {
        return { success: true, exitCode: 1, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
      }
      return { success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
    }
    if (command.includes('spectre_psf_parse.py')) {
      if (scenario.remoteVerifyFail) return { success: false, exitCode: 1, timedOut: false, stdout: '', stderr: 'remote python exploded\n', durationMs: 3 }
      const topo = /--topo (lpf|hpf)/.exec(command)?.[1] ?? 'lpf'
      return { success: true, exitCode: 0, timedOut: false, stdout: `[selfcheck] ${JSON.stringify(remoteVerifyJson(topo))}\n`, stderr: '', durationMs: 3 }
    }
    if (command.includes('wc -l')) return { success: true, exitCode: 0, timedOut: false, stdout: '0\n', stderr: '', durationMs: 3 }
    // the terminal-fetch probe lists sweep_progress.json (errlog.txt only
    // exists on failures — the green-run norm).
    // Match WITHOUT the quotes: execRemote wraps commands in sh -c "…", so
    // the inner double quotes reach here backslash-escaped.
    if (command.includes('ls -1') && command.includes('sweep_progress.json')) {
      return { success: true, exitCode: 0, timedOut: false, stdout: 'sweep_progress.json\n', stderr: '', durationMs: 3 }
    }
    return { success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 3 }
  }

  // The official ctx.shell seam (in-cluster local execution): routes
  // the SAME command script as sshExec — but as the raw command, no
  // `timeout -s KILL` wrapper — and, because the "remote" side is this host's
  // filesystem, physically lays down the artifacts the transfers then copy:
  // the parse branch writes the worker's psf output into the run dir, the poll
  // branch writes sweep_progress.json.
  async function shellExec(command) {
    localCommands.push(String(command))
    const dirOf = (re) => re.exec(String(command))?.[1]
    if (command.includes('spectre_psf_parse.py')) {
      const dir = dirOf(/cd "([^"]+)" &&/)
      const topo = dirOf(/--topo (lpf|hpf)/) ?? 'lpf'
      if (dir) await writeVerifyFixture(dir, topo)
      const v = await sshExec(command, { record: false })
      return { ...v, stdout: `[selfcheck] ${JSON.stringify(remoteVerifyJson(topo))}\n` }
    }
    if (command.includes('__BJOB__')) {
      const dir = dirOf(/cd "([^"]+)" \|\| exit/)
      if (dir) {
        await fsp.mkdir(dir, { recursive: true })
        await fsp.writeFile(path.posix.join(dir, 'sweep_progress.json'),
          JSON.stringify({ status: 'completed', total_points: 9, succeeded: 9, failed: 0 }) + '\n', 'utf8')
      }
    }
    return sshExec(command, { record: false })
  }

  async function sshDownload(args) {
    downloads.push(args)
    const remote = String(args.remotePath)
    const local = path.resolve(args.localPath)
    await fsp.mkdir(path.dirname(local), { recursive: true })
    if (remote.endsWith('.tgz')) {
      await fsp.writeFile(local, Buffer.from('not-a-real-tgz')) // forces the per-file fallback
      return { ok: true, bytes: 16 }
    }
    const topo = /\/(lpf|hpf)(_|\b)/.exec(remote)?.[1] ?? 'lpf'
    if (remote.endsWith('point_meta.json')) {
      const index = Number(path.basename(path.dirname(remote)))
      const [, , rs, cs] = pointRC(index)
      await fsp.writeFile(local, JSON.stringify({ point_index: index,
        point_name: String(index).padStart(2, '0'), simulator: 'spectre',
        params: { r_val: rs, c_val: cs }, status: 'success' }) + '\n', 'utf8')
    } else if (remote.endsWith('_psf.csv')) {
      const index = Number(path.basename(remote).slice(0, 2))
      const [r, c] = pointRC(index)
      const rows = ['point,signal,index,sweep_value,re,im']
      freqGrid().forEach((f, idx) => {
        const [re, im] = analytic(topo, f, r, c)
        rows.push(`${String(index).padStart(2, '0')},ac_freq,${idx},,${f},`)
        rows.push(`${String(index).padStart(2, '0')},ac_vout,${idx},,${re},${im}`)
      })
      await fsp.writeFile(local, rows.join('\n') + '\n', 'utf8')
    } else if (remote.endsWith('sweep_progress.json')) {
      // the worker's telemetry rides along when the scenario
      // opts in — the auto-pin flow test reads it back through the fetch
      const prog = { status: 'completed', total_points: 9, succeeded: 9 }
      if (scenario.telemetry) prog.toolchain = { python: PIN_PY, spectre: PIN_SPECTRE, node: 'node5' }
      await fsp.writeFile(local, JSON.stringify(prog) + '\n', 'utf8')
    } else {
      await fsp.writeFile(local, '', 'utf8')
    }
    return { ok: true, bytes: 128 }
  }

  const HOSTS = [
    { alias: 'node1', host: '192.0.2.10', port: 22, user: 'op', auth: 'key', keyReady: true },
    // mock-only alias: present in the registry, absent from remote_machines
    { alias: 'lab9', host: '192.0.2.90', port: 22, user: 'op', auth: 'key', keyReady: true },
  ]
  const tools = {
    register: () => {},
    get: (name) => {
      if (name.startsWith('ssh_')) return { name }
      if (batchTools.has(name)) return batchTools.get(name)
      if (spectre[name]) return { name }
      return undefined
    },
    execute: async (input) => {
      // ToolBatchInput (dsh-tools 0.2.2-rc.x): record the unwrapped single call so
      // execLog assertions keep reading {name, arguments(object)}; id/signal ride
      // along from the call/batch for the contract pin below.
      const call = input.calls[0]
      const view = { id: call.id, name: call.name,
        arguments: JSON.parse(call.arguments || '{}'), signal: input.signal }
      execLog.push(view)
      const reply = (result) => ({ results: [{ callId: call.id, result }] })
      const name = view.name
      const args = view.arguments ?? {}
      if (name === 'ssh_list') {
        return reply({ isError: false, value: { hosts: HOSTS } })
      }
      if (name === 'ssh_exec') {
        const v = await sshExec(args.command)
        return reply({ isError: false, value: v })
      }
      if (name === 'ssh_upload') {
        uploads.push({ localPath: args.localPath, remotePath: args.remotePath })
        return reply({ isError: false, value: { ok: true, transferredBytes: 128, files: 1 } })
      }
      if (name === 'ssh_download') {
        return reply({ isError: false, value: await sshDownload(args) })
      }
      if (spectre[name]) {
        try {
          const result = await spectre[name](args)
          // content[] is the live dsh-tools result shape; the batch branch below
          // keeps the value:{text} form so resultText's both branches are
          // exercised within this suite
          return reply({ isError: false, content: [{ type: 'text', text: JSON.stringify(result) }] })
        } catch (e) {
          return reply({ isError: true, value: { text: String(e?.message ?? e) } })
        }
      }
      // the in-cluster local chain's submit carries no remote root; the
      // out-of-cluster login-node run (scheduler=local WITH machine/root)
      // rides the real batch tool against the ssh mock, like ssh and lsf
      if (name === 'batch_submit' && args.scheduler === 'local' && !args.remote_root) {
        // the re-entry hang point for a local submit — one-shot, like the
        // poll hang: a second local submit later in the chain must not hang
        if (scenario.hangTool === 'batch_submit' && !hangUsed) {
          hangUsed = true
          hangStarted = true
          await new Promise((res) => { hangResolve = res })
        }
        // local submissions never leave this host: lay down the worker's
        // output + job file exactly as the real tool's detached run would, so
        // the REAL batch_poll local branch reads them — the ssh mock stays idle
        const runDir = path.resolve(args.run_dir)
        const topo = path.basename(runDir)
        fs.cpSync(path.join(GOLDEN_DIR, topo), runDir, { recursive: true })
        fs.writeFileSync(path.join(runDir, 'sweep_progress.json'),
          JSON.stringify({ work_dir: runDir, status: 'completed', total_points: 9,
            completed: 9, succeeded: 9, failed: 0, running: 0, points: [] }) + '\n', 'utf8')
        fs.writeFileSync(path.join(runDir, '.batch_job.json'),
          JSON.stringify({ scheduler: 'local', job_id: 'local-test', pid: null,
            worker: 'spectre/spectre_sweep_worker.py',
            submitted_at: new Date().toISOString(), total_points: 9 }) + '\n', 'utf8')
        return reply({ isError: false, value: { text: JSON.stringify({
          ok: true, job_id: 'local-test', state: 'running', scheduler: 'local', run_dir: runDir }) } })
      }
      if (batchTools.has(name)) {
        try {
          const result = await batchTools.get(name).execute(args, {})
          return reply({ isError: false, value: { text: JSON.stringify(result) } })
        } catch (e) {
          return reply({ isError: true, value: { text: String(e?.message ?? e) } })
        }
      }
      return reply({ isError: true, value: { text: `${name} is not registered` } })
    },
  }

  const disposers = []
  Object.assign(ctx, {
    // host shape: an effect's return value is its disposer; collect them so a
    // teardown/remount is drivable from a test
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    // host shape: duplicate (kind, path) throws; the return value is the
    // disposer removing the route
    webServer: {
      routes: new Map(),
      register(route) {
        if (this.routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
        this.routes.set(route.path, route)
        return () => { this.routes.delete(route.path) }
      },
    },
    tools,
    shell: {
      resolve: (req) => ({ onExpiry: 'kill', stdoutMaxBytes: 1 << 20, ...req,
        workdir: req.workdir || process.cwd(), timeoutMs: req.timeoutMs ?? 40_000 }),
      execute: async (spec) => {
        const v = await shellExec(String(spec.command))
        return {
          status: 'completed', exitCode: v.exitCode ?? 0, signal: null, done: Promise.resolve(),
          readOutput: () => ({ delta: '', lossy: false }), kill: () => false,
          result: async () => ({ exitCode: v.exitCode ?? 0, signal: null, timedOut: !!v.timedOut, aborted: false,
            timeoutMs: spec.timeoutMs, stdout: { text: String(v.stdout ?? ''), truncated: false },
            stderr: { text: String(v.stderr ?? ''), truncated: false } }),
        }
      },
    },
    workspaceRegistry: { list: () => [] },
    get: (n) => {
      if (n === 'sessionController') {
        return {
          create: async ({ workspaceId }) => { scCalls.create.push(workspaceId); return { sessionId: 'diag-' + (scCalls.create.length) } },
          prompt: async (req, signal) => { scCalls.prompt.push(req); signal?.throwIfAborted?.() },
          rename: async ({ sessionId, title }) => { scCalls.rename.push({ sessionId, title }) },
        }
      }
      // the SmartAnaSim python resolver as the plugin publishes it: this host's python
      if (n === 'dshSmartAnaSim') return { pythonFallback: async () => ({ command: 'python' }) }
      return undefined
    },
    __execLog: execLog,
    __uploads: uploads,
    __downloads: downloads,
    __localCommands: localCommands,
    __scCalls: scCalls,
    __disposers: disposers,
    __waitHang: async () => { while (!hangStarted) await new Promise((r) => setTimeout(r, 10)) },
    __resolveHang: () => { const r = hangResolve; hangResolve = null; r?.() },
  })
  return ctx
}

async function waitDone(runId, projectPath, timeoutMs = 60_000) {
  const t0 = Date.now()
  for (;;) {
    const run = getSelfcheck(runId, projectPath)
    if (run?.status === 'done') return run
    if (Date.now() - t0 > timeoutMs) {
      throw new Error('run did not finish; steps: ' + JSON.stringify(run?.steps?.map((s) => [s.item, s.ok])))
    }
    await new Promise((r) => setTimeout(r, 30))
  }
}

async function waitStatus(runId, projectPath, status, timeoutMs = 60_000) {
  const t0 = Date.now()
  for (;;) {
    const run = getSelfcheck(runId, projectPath)
    if (run?.status === status) return run
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`run did not reach status=${status}; now=${run?.status}; steps: `
        + JSON.stringify(run?.steps?.map((s) => [s.item, s.ok, s.result])))
    }
    await new Promise((r) => setTimeout(r, 30))
  }
}

async function waitDiagnoses(runId, projectPath, count, timeoutMs = 15_000) {
  const t0 = Date.now()
  for (;;) {
    const run = getSelfcheck(runId, projectPath)
    if ((run?.diagnoses ?? []).length >= count) return run
    if (Date.now() - t0 > timeoutMs) throw new Error(`expected ${count} diagnoses, got ${JSON.stringify(run?.diagnoses)}`)
    await new Promise((r) => setTimeout(r, 30))
  }
}

// The finalize-side artifact cleanup is fire-and-forget — poll briefly for the
// expected end state instead of asserting synchronously.
async function waitArtifactsGone(runDir, timeoutMs = 5_000) {
  const t0 = Date.now()
  for (;;) {
    const left = fs.readdirSync(runDir).filter((n) => !n.startsWith('selfcheck_run.json'))
    if (!left.length) return left
    if (Date.now() - t0 > timeoutMs) return left
    await new Promise((r) => setTimeout(r, 20))
  }
}

// Wait for a condition instead of sleeping a fixed beat: a fixed sleep bets
// on the machine's speed, a bounded poll checks the fact itself. Returns the
// condition's truthy value, or null when the deadline passes first.
// The finalize tail (reconcile -> pin -> local-facts probe -> yaml sync) runs
// behind the run's verdict; under a loaded parallel suite its python probe can
// take seconds, so the poll budget is generous on purpose (2026-12-03 review:
// the 10 s budget flaked ~1 run in 4 on the yaml-sync assertion).
async function until(cond, { timeoutMs = 30_000, stepMs = 10 } = {}) {
  const t0 = Date.now()
  for (;;) {
    const v = await cond()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) return null
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

let sessionSeq = 0

// Windows rm races the fire-and-forget persist chain — retry a few beats.
async function rmRetry(target) {
  for (let i = 0; i < 10; i++) {
    try { await fsp.rm(target, { recursive: true, force: true }); return } catch { await new Promise((r) => setTimeout(r, 100)) }
  }
  await fsp.rm(target, { recursive: true, force: true }).catch(() => {})
}

async function startFlow({ scenario = {}, settings = {} }) {
  const tmp = await tmpDir()
  const projectPath = path.join(tmp, 'project')
  await fsp.mkdir(projectPath, { recursive: true })
  // worker scripts root for the batch tools (dummy tree; upload is mocked).
  // The parser entry is FUNCTIONAL: the self-check's parse step runs it
  // directly (script-face), and it emits exactly the
  // analytic psf CSVs + psf_index.json the real SmartAnaSim parser would.
  const scriptsRoot = path.join(tmp, 'scripts')
  fs.mkdirSync(path.join(scriptsRoot, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_sweep_worker.py'), '# dummy worker\n')
  fs.writeFileSync(path.join(scriptsRoot, 'spectre', 'spectre_psf_parse.py'), [
    'import json, math, os, sys',
    'wd = sys.argv[sys.argv.index("--work-dir") + 1]',
    'R = ["1k", "2k", "5k"]; C = ["1n", "2n", "5n"]',
    'def si(t):',
    '    t = t.lower()',
    '    for suf, fac in [("k", 1e3), ("m", 1e-3), ("u", 1e-6), ("n", 1e-9), ("p", 1e-12), ("f", 1e-15)]:',
    '        if t.endswith(suf): return float(t[:-len(suf)]) * fac',
    '    return float(t)',
    'n = round(math.log10(1e8 / 1e3) * 50) + 1',
    'freqs = [1e3 * 10 ** (i / 50) for i in range(n)]',
    'topo = os.path.basename(os.path.normpath(wd))',
    'os.makedirs(os.path.join(wd, "psf"), exist_ok=True)',
    'index = {"work_dir": wd, "points": [], "errors": []}',
    'for i in range(9):',
    '    name = "%02d" % i',
    '    r = si(R[i // 3]); c = si(C[i % 3])',
    '    fc = 1 / (2 * math.pi * r * c)',
    '    rows = ["point,signal,index,sweep_value,re,im"]',
    '    for idx, f in enumerate(freqs):',
    '        x = f / fc',
    '        re, im = (1 / (1 + x * x), -x / (1 + x * x)) if topo == "lpf" else (x * x / (1 + x * x), x / (1 + x * x))',
    '        rows.append("%s,ac_freq,%d,,%s," % (name, idx, f))',
    '        rows.append("%s,ac_vout,%d,,%s,%s" % (name, idx, re, im))',
    '    with open(os.path.join(wd, "psf", name + "_psf.csv"), "w") as fh:',
    '        fh.write("\\n".join(rows) + "\\n")',
    '    os.makedirs(os.path.join(wd, name), exist_ok=True)',
    '    with open(os.path.join(wd, name, "point_meta.json"), "w") as fh:',
    '        json.dump({"point_index": i, "point_name": name, "simulator": "spectre",',
    '                   "params": {"r_val": R[i // 3], "c_val": C[i % 3]}, "status": "success"}, fh)',
    '    index["points"].append({"point": name, "signals": ["ac_freq", "ac_vout"]})',
    'with open(os.path.join(wd, "psf", "psf_index.json"), "w") as fh:',
    '    json.dump(index, fh)',
    'print("[psf] 9/9 point(s) parsed")',
  ].join('\n') + '\n')
  const prevScripts = process.env.HARNESSAMS_SIM_SCRIPTS_DIR
  process.env.HARNESSAMS_SIM_SCRIPTS_DIR = scriptsRoot

  const ctx = makeHarness({ scenario })
  const sessionId = 'sess-' + (++sessionSeq) // unique: a leaked running run must never 409 the next test
  const merged = { ...defaultSettings(), ...settings }
  await writeSettings(projectPath, merged)

  ctx.workspaceRegistry.list = () => [
    { id: 'ws-local', path: projectPath, title: 'Local project', sessionIds: [sessionId] },
  ]
  const start = await startSelfcheck(ctx, {
    sessionId,
    project: { id: 'ws-local', path: projectPath, title: 'Local project' },
    lang: 'en',
  })
  const restoreAll = () => {
    if (prevScripts === undefined) delete process.env.HARNESSAMS_SIM_SCRIPTS_DIR
    else process.env.HARNESSAMS_SIM_SCRIPTS_DIR = prevScripts
  }
  return { ctx, start, tmp, projectPath, restoreAll, sessionId }
}

// ---------------------------------------------------------------------------
// 1) settings
// ---------------------------------------------------------------------------

// toolchain pins — placeholder paths (the fixture gate: no real cluster paths)
const PIN_PY = '/opt/tools/python3/bin/python3'
const PIN_SPECTRE = '/opt/tools/spectre/bin/spectre'

test('settings: defaults, validation, persistence, workspace section', async () => {
  assert.deepEqual(defaultSettings(), {
    cluster_env: 'out-of-cluster', machine_id: null, remote_root: null,
    selfcheck_remote_dir: '.harnessams/selfcheck', selfcheck_end_action: 'session',
    scheduler: 'lsf', simulator: 'spectre', compute_script_local: 'python', compute_script_remote: 'python',
    remote_python: null, remote_spectre_cmd: null,
    local_python_version: null, local_python_path: null, local_python_numpy: null, remote_python_numpy: null,
  })
  // python facts: the numpy tri-states are enum-or-null; the loose string
  // facts are string-or-null with a length and control-character gate (a valid
  // base: the bare defaults lack the machine and root their form requires)
  const factsBase = { ...defaultSettings(), cluster_env: 'in-cluster', scheduler: 'local' }
  for (const k of ['local_python_numpy', 'remote_python_numpy']) {
    assert.equal(validateSettings({ ...factsBase, [k]: null }).settings[k], null)
    for (const v of ['yes', 'no', 'fallback']) {
      assert.equal(validateSettings({ ...factsBase, [k]: v }).settings[k], v)
    }
    assert.match(validateSettings({ ...factsBase, [k]: 'maybe' }).error, new RegExp(`${k} must be one of`))
  }
  const facts = validateSettings({ ...factsBase, local_python_version: '3.14.0', local_python_path: 'C:\\Python314\\python.exe' })
  assert.ok(!facts.error, facts.error)
  assert.equal(facts.settings.local_python_path, 'C:\\Python314\\python.exe', 'Windows paths are legal for the local facts')
  assert.match(validateSettings({ ...factsBase, local_python_version: 'x'.repeat(401) }).error, /local_python_version too long/)
  assert.match(validateSettings({ ...factsBase, local_python_path: 'a\nb' }).error, /control characters/)
  // plotly fields: NOT default-materialized — the
  // report chain runs off the package route; the project-copy declaration
  // (plotly_url) enters the file only after a successful seed-on-open copy
  // (declarePlotlyUrl), plotly_asset stays hand-edit only. A fresh read has
  // no plotly keys.
  const cfgDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hams-cfg-'))
  try {
    const { config: cfg } = await readConfig(cfgDir)
    assert.equal(cfg.workspace.trash_dir, '.harnessams/trash')
    assert.equal(cfg.workspace.plotly_url, undefined, 'plotly_url is not default-filled')
    assert.equal(cfg.workspace.plotly_asset, undefined, 'plotly_asset is not default-filled')
  } finally {
    await rmRetry(cfgDir)
  }
  // valid full object round-trips
  const v = validateSettings({ ...defaultSettings(), machine_id: 'm1',
    remote_root: '/home/op/sim', selfcheck_remote_dir: '/abs/path', scheduler: 'ssh', compute_script_remote: 'js' })
  assert.ok(!v.error, v.error)
  assert.equal(v.settings.compute_script_remote, 'js')
  // toolchain pins: an absolute path to the executable file, or null.
  // (positive cases need a valid base: the form that needs neither machine
  // nor root)
  const ok = { ...defaultSettings(), cluster_env: 'in-cluster', scheduler: 'local' }
  const pinned = validateSettings({ ...ok, remote_python: PIN_PY, remote_spectre_cmd: PIN_SPECTRE })
  assert.ok(!pinned.error, pinned.error)
  assert.equal(pinned.settings.remote_python, PIN_PY)
  assert.equal(pinned.settings.remote_spectre_cmd, PIN_SPECTRE)
  assert.equal(validateSettings({ ...ok, remote_python: '' }).settings.remote_python, null, 'empty = unpinned')
  assert.equal(validateSettings({ ...ok }).settings.remote_spectre_cmd, null, 'an omitted key = unpinned')
  assert.equal(validateSettings({ ...ok, remote_python: '/opt/tools/python3\\bin\\python3' }).settings.remote_python,
    '/opt/tools/python3/bin/python3', 'backslashes normalize to the POSIX form')
  // bare names are refused with guidance, both keys
  assert.match(validateSettings({ ...defaultSettings(), remote_python: 'python3' }).error, /remote_python must be an ABSOLUTE path to the executable/)
  assert.match(validateSettings({ ...defaultSettings(), remote_spectre_cmd: 'python3' }).error, /remote_spectre_cmd must be an ABSOLUTE path/)
  // the value is joined into a remote command line: no spaces, no shell characters, a file not a directory
  assert.match(validateSettings({ ...defaultSettings(), remote_python: '/opt/my python/bin/python3' }).error, /remote_python must name the executable file/)
  assert.match(validateSettings({ ...defaultSettings(), remote_spectre_cmd: '/opt/tools/bin/spectre;id' }).error, /must name the executable file/)
  assert.match(validateSettings({ ...defaultSettings(), remote_python: '/opt/$(whoami)/python3' }).error, /must name the executable file/)
  assert.match(validateSettings({ ...defaultSettings(), remote_python: '/opt/tools/bin/' }).error, /must name the executable file/)
  assert.match(validateSettings({ ...defaultSettings(), remote_spectre_cmd: '/a/../b/spectre' }).error, /remote_spectre_cmd must not contain/)
  assert.match(validateSettings({ ...defaultSettings(), remote_python: '/' + 'a'.repeat(400) }).error, /too long/)
  assert.match(validateSettings({ ...defaultSettings(), remote_python: 42 }).error, /absolute path to the executable, or null/)
  // a payload that omits every pin key (the established partial usage) is legal
  const partial = validateSettings({ cluster_env: 'out-of-cluster', machine_id: 'node1', remote_root: '/home/op/sim',
    selfcheck_remote_dir: '.harnessams/selfcheck', selfcheck_end_action: 'session', scheduler: 'ssh', simulator: 'spectre', compute_script_local: 'python', compute_script_remote: 'python' })
  assert.ok(!partial.error, partial.error)
  assert.equal(partial.settings.remote_python, null)
  assert.equal(partial.settings.remote_spectre_cmd, null)
  // enum guards
  assert.match(validateSettings({ ...defaultSettings(), simulator: 'ngspice' }).error, /simulator must be one of/)
  assert.match(validateSettings({ ...defaultSettings(), scheduler: 'none' }).error, /scheduler must be one of/)
  assert.match(validateSettings({ ...defaultSettings(), cluster_env: 'cluster' }).error, /cluster_env must be one of/)
  assert.match(validateSettings({ ...defaultSettings(), selfcheck_end_action: 'copy' }).error, /selfcheck_end_action must be one of/)
  // the six working forms (cluster_env × scheduler) are ONE table: which
  // chain runs and which prerequisites the settings need
  assert.deepEqual(SCHEDULE_FORMS, {
    'in-cluster': {
      local: { chain: 'local', machine: false, root: false },
      ssh: { chain: 'remote', machine: true, root: true },
      lsf: { chain: 'remote', machine: false, root: true },
    },
    'out-of-cluster': {
      local: { chain: 'remote', machine: true, root: true },
      ssh: { chain: 'remote', machine: true, root: true },
      lsf: { chain: 'remote', machine: true, root: true },
    },
  })
  assert.equal(scheduleForm(defaultSettings()).chain, 'remote', 'the defaults are the out-of-cluster lsf form')
  assert.equal(scheduleForm({ ...defaultSettings(), cluster_env: 'nope' }), null)
  assert.equal(scheduleFormOf('in-cluster', 'local').chain, 'local')
  assert.equal(scheduleFormOf('in-cluster', 'slurm'), null)
  const cell = (cluster_env, scheduler, extra = {}) =>
    validateSettings({ ...defaultSettings(), cluster_env, scheduler, ...extra })
  // in-cluster local: the worker runs on THIS host — neither a machine nor a root
  assert.ok(!cell('in-cluster', 'local').error)
  assert.ok(!cell('in-cluster', 'local', { simulator: 'none' }).error)
  // in-cluster lsf: bsub on this host — a root only
  assert.ok(!cell('in-cluster', 'lsf', { remote_root: '/home/op/sim' }).error)
  assert.match(cell('in-cluster', 'lsf').error, /remote_root is required for cluster_env=in-cluster \+ scheduler=lsf/)
  // in-cluster ssh: another node — a machine and a root
  assert.ok(!cell('in-cluster', 'ssh', { machine_id: 'm1', remote_root: '/home/op/sim' }).error)
  assert.match(cell('in-cluster', 'ssh', { remote_root: '/home/op/sim' }).error,
    /machine_id is required for cluster_env=in-cluster \+ scheduler=ssh/)
  assert.match(cell('in-cluster', 'ssh').error, /machine_id is required/)
  // every out-of-cluster form (the login-node local run included) — a machine and a root
  for (const scheduler of ['local', 'ssh', 'lsf']) {
    assert.ok(!cell('out-of-cluster', scheduler, { machine_id: 'm1', remote_root: '/home/op/sim' }).error, scheduler)
    assert.match(cell('out-of-cluster', scheduler).error,
      new RegExp(`machine_id is required for cluster_env=out-of-cluster \\+ scheduler=${scheduler}`))
    assert.match(cell('out-of-cluster', scheduler, { machine_id: 'm1' }).error,
      new RegExp(`remote_root is required for cluster_env=out-of-cluster \\+ scheduler=${scheduler}`))
  }
  assert.match(validateSettings({ ...defaultSettings(), selfcheck_remote_dir: 'a/../b' }).error, /must not contain/)
  assert.match(validateSettings({ ...defaultSettings(), remote_root: 'rel/path' }).error, /absolute remote path/)
  assert.match(validateSettings({ ...defaultSettings(), remote_root: '/a/../b' }).error, /must not contain/)

  const tmp = await tmpDir()
  const missing = await readSettings(tmp)
  assert.deepEqual(missing.settings, defaultSettings()) // missing file = the defaults (out-of-cluster lsf)
  await writeSettings(tmp, v.settings)
  const raw = JSON.parse(await fsp.readFile(configPath(tmp), 'utf8'))
  // fresh file: single config carries the workspace section; the
  // package-path-first policy — the scripts root stays the
  // PACKAGED SmartAnaSim sibling, no project-local copy is staged at creation
  assert.equal(raw.version, 1)
  assert.equal(raw.workspace.sim_scripts_dir, defaultSimScriptsDir())
  assert.ok(!fs.existsSync(path.join(tmp, '.harnessams', 'scripts')), 'no project-local scripts copy is staged')
  assert.equal(raw.workspace.trash_dir, '.harnessams/trash')
  assert.equal(raw.workspace.plotly_url, undefined, 'fresh file carries no plotly_url declaration')
  assert.equal(raw.workspace.plotly_asset, undefined, 'fresh file carries no plotly_asset override')
  const back = await readSettings(tmp)
  assert.equal(back.settings.machine_id, 'm1')
  assert.equal(back.settings.remote_root, '/home/op/sim')
  assert.equal(back.settings.compute_script_remote, 'js')
  // read-modify-write keeps a hand-edited workspace section intact (the plotly
  // keys are known-but-optional: present values survive, absent stay absent)
  raw.workspace.plotly_asset = 'C:/custom/plotly.min.js'
  raw.workspace.plotly_url = 'shared/plotly.min.js'
  await fsp.writeFile(configPath(tmp), JSON.stringify(raw, null, 2), 'utf8')
  await writeSettings(tmp, { ...v.settings, machine_id: 'm2' })
  const raw2 = JSON.parse(await fsp.readFile(configPath(tmp), 'utf8'))
  assert.equal(raw2.workspace.plotly_asset, 'C:/custom/plotly.min.js')
  assert.equal(raw2.workspace.plotly_url, 'shared/plotly.min.js')
  assert.equal(raw2.settings.machine_id, 'm2')
  // the this-host form keeps remote fields stored (unused, never cleared)
  const local = validateSettings({ ...v.settings, scheduler: 'local', cluster_env: 'in-cluster' })
  assert.ok(!local.error, local.error)
  assert.equal(local.settings.machine_id, 'm1')
  // hand-edited junk falls back per-key instead of breaking the Overview
  await fsp.writeFile(configPath(tmp), '{"settings":{"scheduler":"bogus","machine_id":"x","report_figs":true}}', 'utf8')
  const dirty = await readSettings(tmp)
  assert.equal(dirty.settings.scheduler, 'lsf')
  assert.equal(dirty.settings.machine_id, 'x')
  // unknown scheduler values (incl. "direct"/"none") fall back to
  // the default — no migration, no compat table
  await fsp.writeFile(configPath(tmp), '{"settings":{"scheduler":"none"}}', 'utf8')
  assert.equal((await readSettings(tmp)).settings.scheduler, 'lsf')
  await fsp.writeFile(configPath(tmp), '{"settings":{"scheduler":"direct"}}', 'utf8')
  assert.equal((await readSettings(tmp)).settings.scheduler, 'lsf')
  // a hand-edited invalid pin (a bare name) reads as UNPINNED — the
  // worker then runs under the bare default, never under junk; a valid pin
  // beside it survives
  await fsp.writeFile(configPath(tmp), JSON.stringify({ settings: { remote_python: 'python3', remote_spectre_cmd: PIN_SPECTRE } }), 'utf8')
  const halfPinned = (await readSettings(tmp)).settings
  assert.equal(halfPinned.remote_python, null)
  assert.equal(halfPinned.remote_spectre_cmd, PIN_SPECTRE)
  // and a validated write persists both pins
  await writeSettings(tmp, pinned.settings)
  const storedPins = (await readSettings(tmp)).settings
  assert.equal(storedPins.remote_python, PIN_PY)
  assert.equal(storedPins.remote_spectre_cmd, PIN_SPECTRE)
  // a legacy remote_dir key migrates on read (no rewrite
  // forced — the next validated write persists the new key)
  await fsp.writeFile(configPath(tmp), JSON.stringify({ settings: { remote_dir: '.harnessams/legacycheck' } }), 'utf8')
  const legacy = (await readSettings(tmp)).settings
  assert.equal(legacy.selfcheck_remote_dir, '.harnessams/legacycheck')
  assert.ok(!('remote_dir' in legacy), 'the legacy key does not surface as a setting')
  assert.equal(legacy.scheduler, 'lsf', 'the rest stays at defaults')
})

test('settings: declarePlotlyUrl adds the declaration surgically (seed-on-open policy)', async () => {
  const ws = await tmpDir()
  try {
    // missing file -> the minimal config carrying only the declaration
    const r1 = await declarePlotlyUrl(ws)
    assert.equal(r1.added, true)
    const raw1 = JSON.parse(await fsp.readFile(configPath(ws), 'utf8'))
    assert.equal(raw1.version, 1)
    assert.equal(raw1.workspace.plotly_url, '.harnessams/assets/plotly.min.js')
    assert.deepEqual(raw1.settings, {})

    // already declared -> untouched
    const r2 = await declarePlotlyUrl(ws)
    assert.equal(r2.added, false)
    assert.match(r2.reason, /already declared/)

    // surgical write: a blank value counts as undeclared; unknown keys and
    // the settings section round-trip verbatim
    await fsp.writeFile(configPath(ws), JSON.stringify({
      version: 1,
      workspace: { trash_dir: '.harnessams/trash', note: 'keep-me', plotly_url: '   ' },
      settings: { machine_id: 'm1' },
      extra: true,
    }, null, 2), 'utf8')
    const r3 = await declarePlotlyUrl(ws)
    assert.equal(r3.added, true, 'a blank value reads as undeclared')
    const raw3 = JSON.parse(await fsp.readFile(configPath(ws), 'utf8'))
    assert.equal(raw3.workspace.plotly_url, '.harnessams/assets/plotly.min.js')
    assert.equal(raw3.workspace.note, 'keep-me', 'unknown workspace keys survive the surgical write')
    assert.equal(raw3.workspace.trash_dir, '.harnessams/trash')
    assert.equal(raw3.settings.machine_id, 'm1')
    assert.equal(raw3.extra, true, 'unknown top-level keys survive too')

    // a present custom value is never touched
    await fsp.writeFile(configPath(ws), JSON.stringify({
      version: 1, workspace: { plotly_url: 'https://cdn.plot.ly/plotly-3.0.1.min.js' }, settings: {},
    }, null, 2), 'utf8')
    const r4 = await declarePlotlyUrl(ws)
    assert.equal(r4.added, false)
    const raw4 = JSON.parse(await fsp.readFile(configPath(ws), 'utf8'))
    assert.equal(raw4.workspace.plotly_url, 'https://cdn.plot.ly/plotly-3.0.1.min.js')
  } finally {
    await rmRetry(ws)
  }
})

// ---------------------------------------------------------------------------
// 2) gen script + golden grid consistency
// ---------------------------------------------------------------------------

test('gen script emits the 3x3 tb for both topos (grid matches golden)', async () => {
  const tmp = await tmpDir()
  const out = path.join(tmp, 'out')
  const gen = path.join(REPO, 'src', 'selfcheck', 'script', 'analysis', 'gen_selfcheck_rc.py')
  const { stdout } = await execFileAsync('python', [gen, '--out', out], { timeout: 60_000 })
  assert.match(stdout, /9 points per topology/)
  for (const topo of ['lpf', 'hpf']) {
    const tpl = await fsp.readFile(path.join(out, topo, 'template.scs'), 'utf8')
    assert.match(tpl, /^simulator lang=spectre$/m)
    assert.doesNotMatch(tpl, /^\./m) // no SPICE dot directives (.ac/.tran/…)
    assert.match(tpl, /vsource dc=0 mag=1/)
    assert.match(tpl, /save vout/)
    assert.match(tpl, /ac ac start=1k stop=100M dec=50/)
    assert.match(tpl, /@@r_val@@/)
    assert.match(tpl, /@@c_val@@/)
    if (topo === 'lpf') assert.match(tpl, /R1 \(vin vout\) resistor/) // series R first = LPF
    else assert.match(tpl, /C1 \(vin vout\) capacitor/) // series C first = HPF
    const cfg = JSON.parse(await fsp.readFile(path.join(out, topo, 'sweep_config.json'), 'utf8'))
    assert.deepEqual(cfg.parameters, { r_val: ['1k', '2k', '5k'], c_val: ['1n', '2n', '5n'] })
    assert.equal(cfg.netlist_template, 'template.scs')
    // golden point metas cover the exact same 3x3 grid
    for (let i = 0; i < 9; i++) {
      const meta = JSON.parse(await fsp.readFile(
        path.join(GOLDEN_DIR, topo, String(i).padStart(2, '0'), 'point_meta.json'), 'utf8'))
      const rIdx = Math.floor(i / 3)
      assert.deepEqual(meta.params, { r_val: cfg.parameters.r_val[rIdx], c_val: cfg.parameters.c_val[i % 3] })
    }
  }
})

// ---------------------------------------------------------------------------
// 3) golden byte-stability
// ---------------------------------------------------------------------------

test('golden dataset regenerates byte-identically', async () => {
  const tmp = await tmpDir()
  await execFileAsync('python', [path.join(REPO, 'tests', 'golden_gen.py'), '--out', tmp], { timeout: 60_000 })
  async function compare(a, b) {
    const sa = await fsp.stat(a)
    const sb = await fsp.stat(b)
    if (sa.isDirectory()) {
      const ea = (await fsp.readdir(a)).sort()
      const eb = (await fsp.readdir(b)).sort()
      assert.deepEqual(ea, eb, `dir listing differs: ${a}`)
      for (const n of ea) await compare(path.join(a, n), path.join(b, n))
    } else {
      assert.deepEqual(await fsp.readFile(a), await fsp.readFile(b), `file differs: ${a}`)
    }
  }
  await compare(tmp, GOLDEN_DIR)
})

// ---------------------------------------------------------------------------
// 4) golden through the REAL SmartAnaSim parser (when the sibling repo exists)
// ---------------------------------------------------------------------------

test('golden parses with the real spectre_psf_parse.py and verifies clean', async (t) => {
  const parser = path.resolve(REPO, '..', 'HarnessAMS-SmartAnaSim', 'scripts', 'spectre', 'spectre_psf_parse.py')
  if (!fs.existsSync(parser)) return t.skip('sibling SmartAnaSim repo not present')
  const tmp = await tmpDir()
  for (const topo of ['lpf', 'hpf']) {
    const run = path.join(tmp, topo)
    fs.cpSync(path.join(GOLDEN_DIR, topo), run, { recursive: true })
    const { stdout } = await execFileAsync('python', [parser, '--work-dir', run, '--format', 'csv'], { timeout: 60_000 })
    assert.match(stdout, new RegExp(`9/9 point\\(s\\) parsed`))
    const index = JSON.parse(await fsp.readFile(path.join(run, 'psf', 'psf_index.json'), 'utf8'))
    assert.deepEqual(index.points[0].signals.sort(), ['ac_freq', 'ac_vout'])
    const py = await execFileAsync('python',
      [path.join(REPO, 'src', 'scripts', 'selfcheck', 'selfcheck_verify.py'), '--run-dir', run, '--topo', topo])
    const pyJson = JSON.parse(py.stdout.split(/\r?\n/).filter((l) => l.startsWith('[selfcheck] ')).pop().slice(12))
    assert.equal(pyJson.ok, true)
    assert.equal(pyJson.points.length, 9)
    const js = verifyRun(run, topo)
    assert.equal(js.ok, true)
    assert.ok(Math.abs(js.max_rel_err - pyJson.max_rel_err) < 1e-9)
  }
})

// ---------------------------------------------------------------------------
// 5) verify channels: python CLI / node CLI / in-process agree; drift fails
// ---------------------------------------------------------------------------

test('verify: three channels agree; a >1% drift fails', async () => {
  const good = await tmpDir()
  await writeVerifyFixture(good, 'lpf')
  const js = verifyRun(good, 'lpf')
  assert.equal(js.ok, true)
  assert.equal(js.points.length, 9)
  assert.ok(js.max_rel_err < 1e-9)

  const py = await execFileAsync('python',
    [path.join(REPO, 'src', 'scripts', 'selfcheck', 'selfcheck_verify.py'), '--run-dir', good, '--topo', 'lpf'])
  const pyJson = JSON.parse(py.stdout.split(/\r?\n/).filter((l) => l.startsWith('[selfcheck] ')).pop().slice(12))
  const node = await execFileAsync(process.execPath,
    [path.join(REPO, 'src', 'scripts', 'selfcheck', 'selfcheck_verify.mjs'), '--run-dir', good, '--topo', 'lpf'])
  const nodeJson = JSON.parse(node.stdout.split(/\r?\n/).filter((l) => l.startsWith('[selfcheck] ')).pop().slice(12))
  // worst_freq_hz is noise-driven when every error sits at 1e-16 (the analytic
  // fixture) — normalize it away below the noise floor before comparing.
  const round = (j) => ({ ...j, points: j.points.map((p) => ({ ...p,
    max_rel_err: Math.round(p.max_rel_err * 1e12), fc_hz: Math.round(p.fc_hz * 1e6),
    worst_freq_hz: p.max_rel_err < 1e-12 ? null : Math.round(p.worst_freq_hz * 1e6) })),
    max_rel_err: Math.round(j.max_rel_err * 1e12) })
  assert.deepEqual(round(pyJson), round(js))
  assert.deepEqual(round(nodeJson), round(js))

  const bad = await tmpDir()
  await writeVerifyFixture(bad, 'hpf', { corrupt: true })
  const badJs = verifyRun(bad, 'hpf')
  assert.equal(badJs.ok, false)
  assert.equal(badJs.failed_points, 1)
  assert.equal(badJs.points[3].pass, false)
  // usage error → exit 2
  const rc = await execFileAsync('python',
    [path.join(REPO, 'src', 'scripts', 'selfcheck', 'selfcheck_verify.py'), '--run-dir', path.join(bad, 'nope'), '--topo', 'lpf'])
    .then(() => 0, (e) => e.code)
  assert.equal(rc, 2)
})

// ---------------------------------------------------------------------------
// 6) routes: project-settings + selfcheck guards
// ---------------------------------------------------------------------------

const driveRoute = (routes, req) => callRoute(routes[0].handler, req)

test('routes: the mount effect hands up the register disposer so a remount re-registers', async () => {
  const ctx = makeHarness({})
  await apply(ctx)
  assert.ok(ctx.webServer.routes.has('/harnessams'), 'the mount is in the route table')
  for (const dispose of ctx.__disposers) dispose()
  assert.equal(ctx.webServer.routes.has('/harnessams'), false, 'teardown removes the route')
  // a stranded route would make this second mount throw "duplicate prefix route"
  await apply(ctx)
  assert.ok(ctx.webServer.routes.has('/harnessams'), 'the remount lands')
})

test('routes: GET project-settings defaults + the /api/tool funnel + guards', async () => {
  const tmp = await tmpDir()
  const projectPath = path.join(tmp, 'proj')
  await fsp.mkdir(projectPath, { recursive: true })
  const ctx = makeHarness({})
  ctx.workspaceRegistry.list = () => [{ id: 'ws1', path: projectPath, title: 'P', sessionIds: ['s1'] }]
  const routes = []
  ctx.webServer.register = (r) => { routes.push(r); return () => {} }
  await apply(ctx)

  const ok = await driveRoute(routes, getReq('/harnessams/api/project-settings?sessionId=s1'))
  assert.equal(ok.code, 200)
  assert.deepEqual(ok.body.settings, defaultSettings()) // defaults: the out-of-cluster lsf form

  // settings ride the tool funnel (the table's confirm button): written, then
  // AGENTS.md synced in the same action
  const put = await driveRoute(routes, {
    method: 'POST', url: '/harnessams/api/tool', headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({
        sessionId: 's1', action: 'save_agentsmd',
        settings: { ...defaultSettings(), machine_id: 'm1', remote_root: '/home/op/sim' },
      }))
    },
  })
  assert.equal(put.code, 200, JSON.stringify(put.body))
  assert.ok(put.body.path.endsWith('AGENTS.md'))
  assert.equal((await readSettings(projectPath)).settings.machine_id, 'm1')
  assert.equal((await readSettings(projectPath)).settings.scheduler, 'lsf')

  // a PARTIAL settings payload merges over the STORED settings — an
  // agent pins one value without echoing the whole table, and every untouched
  // key keeps its stored value
  const post = (settings) => driveRoute(routes, {
    method: 'POST', url: '/harnessams/api/tool', headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ sessionId: 's1', action: 'save_agentsmd', settings })) },
  })
  const partial = await post({ remote_python: PIN_PY, remote_spectre_cmd: PIN_SPECTRE })
  assert.equal(partial.code, 200, JSON.stringify(partial.body))
  const merged = (await readSettings(projectPath)).settings
  assert.equal(merged.remote_python, PIN_PY)
  assert.equal(merged.remote_spectre_cmd, PIN_SPECTRE)
  assert.equal(merged.machine_id, 'm1', 'untouched keys keep their stored values')
  assert.ok((await fsp.readFile(path.join(projectPath, 'AGENTS.md'), 'utf8')).includes(`  remote_python: "${PIN_PY}"`),
    'the merged pin reached the AGENTS.md yaml through the same action')
  // clearing one pin is a partial write too
  const cleared = await post({ remote_spectre_cmd: null })
  assert.equal(cleared.code, 200, JSON.stringify(cleared.body))
  assert.equal((await readSettings(projectPath)).settings.remote_spectre_cmd, null)
  assert.equal((await readSettings(projectPath)).settings.remote_python, PIN_PY)
  // a bad pin is refused whole: nothing is written
  const barePin = await post({ remote_python: 'python3' })
  assert.equal(barePin.code, 400)
  assert.match(String(barePin.body.error), /remote_python must be an ABSOLUTE path/)
  assert.equal((await readSettings(projectPath)).settings.remote_python, PIN_PY, 'the stored pin is untouched')
  // a non-object payload is refused, not silently spread into the merge
  const notObject = await post('python3')
  assert.equal(notObject.code, 400)
  assert.equal((await readSettings(projectPath)).settings.remote_python, PIN_PY)

  const badPut = await driveRoute(routes, {
    method: 'POST', url: '/harnessams/api/tool', headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ sessionId: 's1', action: 'save_agentsmd', settings: { scheduler: 'nope' } })) },
  })
  assert.equal(badPut.code, 400)
  assert.match(String(badPut.body.error), /scheduler must be one of/)

  const noSession = await driveRoute(routes, getReq('/harnessams/api/project-settings?sessionId=zzz'))
  assert.equal(noSession.code, 404)

  // guard coverage lives elsewhere per surface: the run_id pinning fence is
  // the tool-actions test's cross-project 404, the unknown-action error is
  // the tool-surface test's bogus action, and a ghost session 404s above
})

test('routes: /api/selfcheck/analyze — the phase prompt from the run record; copy-only, fenced', async () => {
  const tmp = await tmpDir()
  const projectPath = path.join(tmp, 'proj')
  await fsp.mkdir(projectPath, { recursive: true })
  const ctx = makeHarness({})
  ctx.workspaceRegistry.list = () => [{ id: 'ws1', path: projectPath, title: 'P', sessionIds: ['s1'] }]
  const routes = []
  ctx.webServer.register = (r) => { routes.push(r); return () => {} }
  await apply(ctx)
  // run records on disk (the client's live run may be long gone — the disk
  // record serves action=status and the analyze route alike)
  const mkRun = (id, status, summary, steps) => {
    const runDir = path.join(projectPath, '.harnessams', 'selfcheck', id)
    fs.mkdirSync(runDir, { recursive: true })
    fs.writeFileSync(path.join(runDir, 'selfcheck_run.json'), JSON.stringify({
      id, status, startedAt: '2026-11-30T00:00:00.000Z', finishedAt: '2026-11-30T00:01:00.000Z',
      runDir, projectPath,
      scope: { mode: 'remote', cluster_env: 'out-of-cluster', simulator: 'none', scheduler: null,
        compute_local: 'python', compute_remote: 'python', machine: { id: 'node1', name: 'node1' } },
      steps, summary, diagnoses: [],
    }))
    return id
  }
  const good = mkRun('rc_good', 'done', { local: true, remote: 'ok', ok: true }, [
    { section: 'remote', item: 'golden upload (ssh_upload)', settingColumn: 'machine', ok: true, result: '37 files uploaded', detail: '', warn: null, ms: 120, skipReason: null },
  ])
  const bad = mkRun('rc_bad', 'done', { local: true, remote: 'failed', ok: false }, [
    { section: 'remote', item: 'golden upload (ssh_upload)', settingColumn: 'machine', ok: false, result: 'upload failed (2)', detail: 'boom', warn: null, ms: 90, skipReason: null },
  ])
  const live = mkRun('rc_live', 'running', null, [
    { section: 'remote', item: 'golden upload (ssh_upload)', settingColumn: 'machine', ok: true, result: '37 files uploaded', detail: '', warn: null, ms: 120, skipReason: null },
    { section: 'remote', item: 'remote parse + verify (python)', settingColumn: 'compute_remote', ok: null, result: '', detail: '', warn: null, ms: null, skipReason: null },
  ])
  const post = (payload) => driveRoute(routes, {
    method: 'POST', url: '/harnessams/api/selfcheck/analyze', headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(payload)) },
  })
  // summary phase: finished run recap
  const sum = await post({ sessionId: 's1', run_id: good, lang: 'zh' })
  assert.equal(sum.code, 200, JSON.stringify(sum.body))
  assert.equal(sum.body.status, 'prompt')
  assert.equal(sum.body.phase, 'summary')
  assert.match(sum.body.prompt, /has finished/)
  assert.match(sum.body.prompt, /rc_good/)
  assert.match(sum.body.prompt, /Steps, verbatim:/)
  assert.match(sum.body.prompt, /Answer in Chinese\./)
  // debug phase = the failed run's own diagnosis prompt, verbatim
  const dbg = await post({ sessionId: 's1', run_id: bad })
  assert.equal(dbg.code, 200)
  assert.equal(dbg.body.phase, 'debug')
  assert.match(dbg.body.prompt, /project self-check reported problems/)
  assert.match(dbg.body.prompt, /Failed steps/)
  assert.match(dbg.body.prompt, /upload failed/)
  assert.match(dbg.body.prompt, /Answer in English\./)
  // progress phase: steps so far + the stuck-vs-normal instruction
  const prog = await post({ sessionId: 's1', run_id: live })
  assert.equal(prog.code, 200)
  assert.equal(prog.body.phase, 'progress')
  assert.match(prog.body.prompt, /IN PROGRESS/)
  assert.match(prog.body.prompt, /Steps so far, verbatim:/)
  assert.match(prog.body.prompt, /30-minute global budget/)
  // guards: no run yet (no run_id, no synced facts), unknown run, ghost session, cross-site
  const noRun = await post({ sessionId: 's1' })
  assert.equal(noRun.code, 404)
  assert.match(String(noRun.body.error), /no self-check run yet/)
  const unknown = await post({ sessionId: 's1', run_id: 'rc_nope' })
  assert.equal(unknown.code, 404)
  const ghost = await post({ sessionId: 'ghost', run_id: good })
  assert.equal(ghost.code, 404)
  const cross = await driveRoute(routes, {
    method: 'POST', url: '/harnessams/api/selfcheck/analyze', headers: { 'sec-fetch-site': 'cross-site' },
    async *[Symbol.asyncIterator]() { yield Buffer.from('{}') },
  })
  assert.equal(cross.code, 403)
})

// ---------------------------------------------------------------------------
// plugin-global store + pin heal + auto-pin + project init
// ---------------------------------------------------------------------------

test('globalstore + heal: node memory, remembered clears stick, heal prefills only nulls', async () => {
  const tmp = await tmpDir()
  const prevStore = process.env.HARNESSAMS_GLOBAL_STORE
  process.env.HARNESSAMS_GLOBAL_STORE = path.join(tmp, 'global.json')
  try {
    // display defaults, corrupt file = defaults (fail-open), set round-trips
    assert.equal((await readGlobalStore()).display.selfcheck_fresh_min, 30)
    await fsp.writeFile(process.env.HARNESSAMS_GLOBAL_STORE, '{junk', 'utf8')
    assert.equal((await readGlobalStore()).display.selfcheck_fresh_min, 30)
    assert.ok((await setFreshMin(60)).ok)
    assert.equal((await readGlobalStore()).display.selfcheck_fresh_min, 60)
    assert.match(String((await setFreshMin(0)).error), /1\.\.1440/)

    // node memory: write, a pin write states the full pair, both-null removes
    await updateNodePins('nodeX', { remote_python: PIN_PY, remote_spectre_cmd: PIN_SPECTRE })
    let mem = await getNodePins('nodeX')
    assert.equal(mem.remote_python, PIN_PY)
    await updateNodePins('nodeX', { remote_python: PIN_PY }) // spectre not stated: unpinned
    mem = await getNodePins('nodeX')
    assert.equal(mem.remote_spectre_cmd, null)
    await updateNodePins('nodeX', { remote_python: null, remote_spectre_cmd: null })
    assert.equal(await getNodePins('nodeX'), null, 'both-null removes the entry')
    assert.equal(await getNodePins('ghost'), null)

    // heal: null pins adopt what the node memory holds; a remembered CLEAR
    // (null in the memory) never refills — only a later green run re-measures
    const ws = path.join(tmp, 'proj-heal')
    await writeSettings(ws, { ...defaultSettings(), machine_id: 'nodeY', remote_root: '/home/op/sim' })
    await updateNodePins('nodeY', { remote_python: PIN_PY })
    const r1 = await healFromGlobalMemory(ws)
    assert.deepEqual(r1.healed, ['remote_python'])
    let healed = (await readSettings(ws)).settings
    assert.equal(healed.remote_python, PIN_PY)
    assert.equal(healed.remote_spectre_cmd, null, 'nothing remembered for spectre -> stays null')
    await writeSettings(ws, { ...defaultSettings(), machine_id: 'nodeZ', remote_root: '/home/op/sim', remote_python: PIN_PY })
    await updateNodePins('nodeZ', { remote_python: PIN_PY, remote_spectre_cmd: null })
    assert.ok(!(await healFromGlobalMemory(ws)).healed, 'the memory itself says unpinned: no refill')
    assert.equal((await readSettings(ws)).settings.remote_spectre_cmd, null)
    // this-host project (in-cluster scheduler=local): no machine to look up,
    // nothing remote heals
    const ws2 = path.join(tmp, 'proj-local')
    await writeSettings(ws2, { ...defaultSettings(), cluster_env: 'in-cluster', scheduler: 'local' })
    assert.ok(!(await healFromGlobalMemory(ws2)).healed)
  } finally {
    if (prevStore === undefined) delete process.env.HARNESSAMS_GLOBAL_STORE
    else process.env.HARNESSAMS_GLOBAL_STORE = prevStore
    await fsp.rm(tmp, { recursive: true, force: true })
  }
})

test('project init (package-path-first): init stages nothing and flips nothing; the config gap still heals; explicit values kept', async () => {
  const tmp = await tmpDir()
  const ws = path.join(tmp, 'proj-init')
  await fsp.mkdir(ws, { recursive: true })
  try {
    // a session-config write creates .harnessams + the AGENTS.md template
    // WITHOUT a workspace_config.json — the asymmetry this init hook exists
    // to heal (the config lands; no scripts staging rides along)
    await writeSessionConfig(ws, 's1', {})
    assert.ok(fs.existsSync(path.join(ws, 'AGENTS.md')))
    assert.ok(!fs.existsSync(path.join(ws, '.harnessams', 'scripts')), 'not staged by the session write')

    const r1 = await initProjectStorage(ws)
    assert.deepEqual(r1, { fresh: false })
    assert.ok(!fs.existsSync(path.join(ws, '.harnessams', 'scripts')), 'init stages no scripts either')
    let raw = JSON.parse(await fsp.readFile(configPath(ws), 'utf8'))
    assert.equal(raw.workspace.sim_scripts_dir, defaultSimScriptsDir(), 'the packaged default is the root')

    // idempotent: a page-reload init neither stages nor rewrites
    const r2 = await initProjectStorage(ws)
    assert.deepEqual(r2, { fresh: false })
    raw = JSON.parse(await fsp.readFile(configPath(ws), 'utf8'))
    assert.equal(raw.workspace.sim_scripts_dir, defaultSimScriptsDir())

    // a hand-edited explicit sim_scripts_dir is kept verbatim (legacy contract)
    raw.workspace.sim_scripts_dir = 'C:/custom/scripts'
    await fsp.writeFile(configPath(ws), JSON.stringify(raw, null, 2), 'utf8')
    const r3 = await initProjectStorage(ws)
    assert.deepEqual(r3, { fresh: false })
    raw = JSON.parse(await fsp.readFile(configPath(ws), 'utf8'))
    assert.equal(raw.workspace.sim_scripts_dir, 'C:/custom/scripts')
  } finally { await fsp.rm(tmp, { recursive: true, force: true }) }
})

test('worker scripts root: the worker file decides usability; an unusable configured root takes a usable packaged candidate', async () => {
  const tmp = await tmpDir()
  const prevScripts = process.env.HARNESSAMS_SIM_SCRIPTS_DIR
  delete process.env.HARNESSAMS_SIM_SCRIPTS_DIR
  const plantWorker = (root) => {
    fs.mkdirSync(path.join(root, 'spectre'), { recursive: true })
    fs.writeFileSync(path.join(root, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  }
  try {
    const configured = path.join(tmp, 'configured')
    const packagedA = path.join(tmp, 'pkg-a', 'scripts')
    const packagedB = path.join(tmp, 'pkg-b', 'scripts')
    fs.mkdirSync(configured, { recursive: true })
    // a bare directory (the stale-layout leftover shape) is not a scripts root
    assert.equal(isUsableScriptsRoot(configured), false)
    assert.deepEqual(chooseScriptsRoot(configured, []), { root: configured, fallback: false })
    // the first usable packaged candidate stands in for the unusable config
    plantWorker(packagedA)
    assert.equal(isUsableScriptsRoot(packagedA), true)
    assert.deepEqual(chooseScriptsRoot(configured, [packagedA, packagedB]), { root: packagedA, fallback: true })
    // a usable configured root wins (no fallback), even with a package around
    plantWorker(configured)
    assert.deepEqual(chooseScriptsRoot(configured, [packagedA]), { root: configured, fallback: false })
    // a missing configured root still takes the first usable candidate
    assert.deepEqual(chooseScriptsRoot(path.join(tmp, 'missing'), [packagedA]), { root: packagedA, fallback: true })
    // an explicit env root is absolute: no standby root swaps it out
    process.env.HARNESSAMS_SIM_SCRIPTS_DIR = configured
    assert.deepEqual(resolveScriptsSourceInfo(tmp), {
      root: configured, configured, fallback: false, source: 'env',
    })
  } finally {
    if (prevScripts === undefined) delete process.env.HARNESSAMS_SIM_SCRIPTS_DIR
    else process.env.HARNESSAMS_SIM_SCRIPTS_DIR = prevScripts
    await fsp.rm(tmp, { recursive: true, force: true })
  }
})

test('worker scripts root: the packaged sibling sits at each layout\'s own depth', async () => {
  const tmp = await tmpDir()
  const plantWorker = (root) => {
    fs.mkdirSync(path.join(root, 'spectre'), { recursive: true })
    fs.writeFileSync(path.join(root, 'spectre', 'spectre_sweep_worker.py'), '# worker\n')
  }
  try {
    // installed layout: <profile>/node_modules/dsh-harnessams — the sibling
    // package is ONE level up, not two
    const instPkg = path.join(tmp, 'profile', 'node_modules', 'dsh-harnessams')
    fs.mkdirSync(instPkg, { recursive: true })
    const instSibling = path.join(tmp, 'profile', 'node_modules', 'dsh-harnessams-smart-ana-sim', 'scripts')
    plantWorker(instSibling)
    const instCandidates = packagedScriptsCandidates(instPkg)
    assert.equal(path.resolve(instCandidates[0]), path.resolve(instSibling))
    assert.equal(isUsableScriptsRoot(instCandidates[0]), true, 'the installed shape probes node_modules, not its parent')

    // dev checkout: <repo>/HarnessAMS/src — the sibling repo is TWO levels up
    const devPkg = path.join(tmp, 'repo', 'HarnessAMS', 'src')
    fs.mkdirSync(devPkg, { recursive: true })
    const devSibling = path.join(tmp, 'repo', 'HarnessAMS-SmartAnaSim', 'scripts')
    plantWorker(devSibling)
    const devCandidates = packagedScriptsCandidates(devPkg)
    assert.equal(path.resolve(devCandidates[0]), path.resolve(devSibling))
    assert.equal(isUsableScriptsRoot(devCandidates[0]), true)

    // the wrong-depth probe stays a non-root even next to a real one
    assert.equal(isUsableScriptsRoot(path.join(tmp, 'profile', 'HarnessAMS-SmartAnaSim', 'scripts')), false)
  } finally { await fsp.rm(tmp, { recursive: true, force: true }) }
})

test('autoPin: a green run pins the MEASURED toolchain and remembers the node', async () => {
  const tmp = await tmpDir()
  const prevStore = process.env.HARNESSAMS_GLOBAL_STORE
  process.env.HARNESSAMS_GLOBAL_STORE = path.join(tmp, 'pin-global.json')
  try {
    const ws = path.join(tmp, 'proj-pin')
    await writeSettings(ws, { ...defaultSettings(), machine_id: 'nodeA', remote_root: '/home/op/sim' })
    const run = {
      summary: { ok: true },
      _priv: {
        settings: (await readSettings(ws)).settings,
        project: { path: ws },
        machine: { id: 'nodeA', name: 'nodeA' },
        toolchainTelemetry: { python: PIN_PY, spectre: PIN_SPECTRE, node: 'compute-a' },
      },
    }
    await autoPinToolchain(run)
    assert.equal(run.summary.toolchain_pinned, true)
    const pinned = (await readSettings(ws)).settings
    assert.equal(pinned.remote_python, PIN_PY)
    assert.equal(pinned.remote_spectre_cmd, PIN_SPECTRE)
    const mem = await getNodePins('nodeA')
    assert.equal(mem.remote_python, PIN_PY)
    assert.equal(mem.remote_spectre_cmd, PIN_SPECTRE)

    // in-cluster LSF (no machine): the memory keys by the telemetry hostname
    await writeSettings(ws, { ...defaultSettings(), cluster_env: 'in-cluster', remote_root: '/home/op/sim' })
    const run2 = {
      summary: { ok: true },
      _priv: {
        settings: (await readSettings(ws)).settings,
        project: { path: ws },
        machine: null,
        toolchainTelemetry: { python: PIN_PY, spectre: null, node: 'compute-b' },
      },
    }
    await autoPinToolchain(run2)
    assert.equal(run2.summary.toolchain_pinned, true)
    assert.equal((await getNodePins('compute-b')).remote_python, PIN_PY)

    // no telemetry (an older worker / simulator=none): honest nulls, nothing written
    await writeSettings(ws, { ...defaultSettings(), cluster_env: 'in-cluster', scheduler: 'local' })
    const run3 = {
      summary: { ok: true },
      _priv: { settings: (await readSettings(ws)).settings, project: { path: ws }, machine: null },
    }
    await autoPinToolchain(run3)
    assert.equal(run3.summary.toolchain_pinned, false)
    assert.equal((await readSettings(ws)).settings.remote_python, null)
    // a failed run never pins
    const run4 = { summary: { ok: false }, _priv: { ...run._priv, toolchainTelemetry: { python: PIN_PY, spectre: PIN_SPECTRE } } }
    await autoPinToolchain(run4)
    assert.equal(run4.summary.toolchain_pinned, false)
  } finally {
    if (prevStore === undefined) delete process.env.HARNESSAMS_GLOBAL_STORE
    else process.env.HARNESSAMS_GLOBAL_STORE = prevStore
    await fsp.rm(tmp, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// AGENTS.md reconcile (write + read), the python-fact families
// ---------------------------------------------------------------------------

test('reconcile: a SYNCED block adopts legal hand-edits; illegal rows warn (agent) or block (user); unsynced templates never adopt', async () => {
  const tmp = await tmpDir()
  const ws = path.join(tmp, 'proj-rec')
  try {
    const base = { ...defaultSettings(), machine_id: 'node1', remote_root: '/home/op/sim' }
    await writeSettings(ws, base)
    // the values sync marks the block (synced_at becomes a timestamp)
    await syncAgentsMd({}, { project: { path: ws, title: 'P' }, settings: base })

    // a legal hand-edit: flip the yaml scheduler row
    const file = agentsMdPath(ws)
    const md = await fsp.readFile(file, 'utf8')
    await fsp.writeFile(file, md.replace('  scheduler: "lsf"', '  scheduler: "ssh"'), 'utf8')
    const rec = await reconcileSettings(ws)
    assert.deepEqual(rec.adopted, ['scheduler'])
    assert.equal((await readSettings(ws)).settings.scheduler, 'ssh', 'the hand-edit landed in the json')
    assert.equal(rec.warnings.length, 0)

    // an illegal hand-edit: a bare-name interpreter pin
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf8')).replace('  remote_python: null', '  remote_python: "python3"'), 'utf8')
    const recA = await reconcileSettings(ws)
    assert.match(recA.warnings.join('\n'), /remote_python .*not adopted/, 'agent callers get a warning')
    assert.equal((await readSettings(ws)).settings.remote_python, null, 'the illegal row is not adopted')
    const recU = await reconcileSettings(ws, { source: 'user' })
    assert.equal(recU.code, 400, 'user callers get the save BLOCKED')
    assert.match(recU.error, /refuses to adopt/)

    // the read-side overlay (batch tools): a legal row wins, the illegal row
    // keeps the json value and warns
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf8')).replace('  simulator: "spectre"', '  simulator: "none"'), 'utf8')
    const ov = overlaySettingsAt(ws)
    assert.equal(ov.settings.simulator, 'none', 'a legal overlay wins at read time')
    assert.equal(ov.settings.remote_python, null)
    assert.match(ov.warnings.join('\n'), /remote_python .*not adopted/)

    // null/absent rows never CLEAR a stored value (omission is rendering)
    await fsp.writeFile(file, (await fsp.readFile(file, 'utf8')).replace('  scheduler: "ssh"\n', ''), 'utf8')
    await reconcileSettings(ws)
    assert.equal((await readSettings(ws)).settings.scheduler, 'ssh', 'a deleted row does not clear the value')

    // a hand-edit whose ADOPTED SET breaks the working-form rule is refused as
    // one combined problem: an in-cluster lsf project (root, no machine) whose
    // yaml cluster_env row is flipped to out-of-cluster lands on a form that
    // needs a machine it does not have — the json keeps in-cluster (user
    // blocked, agent warned) and the read-side overlay keeps it too
    const formSettings = { ...defaultSettings(), cluster_env: 'in-cluster', remote_root: '/home/op/sim' }
    const wsForm = path.join(tmp, 'proj-form')
    await writeSettings(wsForm, formSettings)
    await syncAgentsMd({}, { project: { path: wsForm, title: 'P' }, settings: formSettings })
    const formFile = agentsMdPath(wsForm)
    await fsp.writeFile(formFile, (await fsp.readFile(formFile, 'utf8')).replace('  cluster_env: "in-cluster"', '  cluster_env: "out-of-cluster"'), 'utf8')
    const recForm = await reconcileSettings(wsForm)
    assert.match(recForm.warnings.join('\n'), /break a settings rule as a set/, 'the form-breaking hand-edit is refused as a set')
    assert.match(recForm.warnings.join('\n'), /machine_id is required/)
    assert.equal((await readSettings(wsForm)).settings.cluster_env, 'in-cluster', 'the json keeps its value')
    assert.equal((await reconcileSettings(wsForm, { source: 'user' })).code, 400, 'user callers get the save BLOCKED')
    const ovForm = overlaySettingsAt(wsForm)
    assert.equal(ovForm.settings.cluster_env, 'in-cluster', 'the overlay keeps it at read time')

    // an UNSYNCED template (first fill, synced_at empty) never adopts: after a
    // second settings write the template still carries the FIRST values —
    // those are placeholders, not hand-edits
    const ws2 = path.join(tmp, 'proj-tpl')
    await writeSettings(ws2, { ...defaultSettings(), cluster_env: 'in-cluster', scheduler: 'ssh' })
    await writeSettings(ws2, { ...defaultSettings(), cluster_env: 'in-cluster', scheduler: 'lsf' })
    const rec3 = await reconcileSettings(ws2)
    assert.equal(rec3.adopted, undefined, 'an unsynced template never adopts')
    assert.equal((await readSettings(ws2)).settings.scheduler, 'lsf')
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true })
  }
})

test('python facts: local memory prefills init and heals NULLs only; the numpy telemetry lands with the pins', async () => {
  const tmp = await tmpDir()
  const prevStore = process.env.HARNESSAMS_GLOBAL_STORE
  process.env.HARNESSAMS_GLOBAL_STORE = path.join(tmp, 'facts-global.json')
  try {
    // the host-scoped local memory: version, path, and the numpy tri-state
    await updateLocalFacts({ local_python_version: '3.14.0', local_python_path: 'C:/Python314/python.exe', local_python_numpy: 'fallback' })
    assert.equal((await getLocalFacts()).local_python_numpy, 'fallback')

    // init fresh: the remembered facts prefill the settings AND the template
    // (fill at establishment — the node rows render from process, always)
    const ws = path.join(tmp, 'proj-init-facts')
    await initProjectStorage(ws)
    assert.equal((await readSettings(ws)).settings.local_python_version, '3.14.0')
    assert.equal((await readSettings(ws)).settings.local_python_numpy, 'fallback')
    const tpl = await fsp.readFile(agentsMdPath(ws), 'utf8')
    assert.ok(tpl.includes(`  local_node_version: "${process.version}"`), 'node rows filled at establishment (process facts)')
    assert.ok(tpl.includes('  local_python_version: "3.14.0"'))
    assert.ok(tpl.includes('  local_python_numpy: "fallback"'))
    assert.ok(tpl.includes('  remote_python_numpy: null'), 'the remote tri-state renders null until measured')

    // heal: NULL fields only — node memory carries remote_python_numpy,
    // a non-null local value is never overwritten by the memory
    await updateNodePins('nodeQ', { remote_python: PIN_PY, remote_python_numpy: 'no' })
    const cur = (await readSettings(ws)).settings
    await writeSettings(ws, { ...cur, machine_id: 'nodeQ', remote_root: '/home/op/sim', local_python_numpy: 'yes' })
    const healed = await healFromGlobalMemory(ws)
    assert.ok(healed.healed.includes('remote_python_numpy'), 'the node-scoped tri-state heals')
    assert.ok(healed.healed.includes('remote_spectre_cmd') === false, 'nothing remembered for spectre')
    assert.ok(!healed.healed.includes('local_python_numpy'), 'a non-null local value never refills')
    assert.equal((await readSettings(ws)).settings.remote_python_numpy, 'no')
    assert.equal((await readSettings(ws)).settings.local_python_numpy, 'yes', 'local wins over the memory')

    // autoPin: the worker's numpy telemetry lands with the pins
    const run = {
      summary: { ok: true },
      _priv: {
        settings: (await readSettings(ws)).settings,
        project: { path: ws },
        machine: { id: 'nodeQ', name: 'nodeQ' },
        toolchainTelemetry: { python: PIN_PY, spectre: PIN_SPECTRE, node: 'nodeQ', numpy: 'yes' },
      },
    }
    await autoPinToolchain(run)
    assert.equal(run.summary.toolchain_pinned, true)
    assert.equal((await readSettings(ws)).settings.remote_python_numpy, 'yes')
    const mem = await getNodePins('nodeQ')
    assert.equal(mem.remote_python_numpy, 'yes', 'node memory carries the tri-state')
  } finally {
    if (prevStore === undefined) delete process.env.HARNESSAMS_GLOBAL_STORE
    else process.env.HARNESSAMS_GLOBAL_STORE = prevStore
    await fsp.rm(tmp, { recursive: true, force: true })
  }
})

test('routes: project-init + global-config + project facts', async () => {
  const tmp = await tmpDir()
  const projectPath = path.join(tmp, 'proj')
  await fsp.mkdir(projectPath, { recursive: true })
  const prevStore = process.env.HARNESSAMS_GLOBAL_STORE
  process.env.HARNESSAMS_GLOBAL_STORE = path.join(tmp, 'routes-global.json')
  try {
    const ctx = makeHarness({})
    ctx.workspaceRegistry.list = () => [{ id: 'ws1', path: projectPath, title: 'P', sessionIds: ['s1'] }]
    const routes = []
    ctx.webServer.register = (r) => { routes.push(r); return () => {} }
    await apply(ctx)
    const postInit = () => driveRoute(routes, {
      method: 'POST', url: '/harnessams/api/project-init', headers: {},
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ sessionId: 's1' })) },
    })
    // sidebar-open init: fresh store + template + config in one call — and
    // no script staging (package-path-first: the
    // packaged SmartAnaSim sibling is the scripts root)
    const init = await postInit()
    assert.equal(init.code, 200, JSON.stringify(init.body))
    assert.equal(init.body.fresh, true)
    assert.ok(fs.existsSync(path.join(projectPath, '.harnessams')), 'the store dir lands')
    assert.ok(fs.existsSync(path.join(projectPath, 'AGENTS.md')), 'the template lands')
    assert.ok(fs.existsSync(path.join(projectPath, '.harnessams', 'trash')), 'the trash folder ships with a fresh project')
    assert.ok(!fs.existsSync(path.join(projectPath, '.harnessams', 'scripts')), 'no project-local scripts copy is staged')
    assert.equal(init.body.healed.length, 0, 'no node memory yet: nothing to prefill')
    // a page-reload init is a quiet idempotent no-op
    const init2 = await postInit()
    assert.equal(init2.code, 200)
    assert.equal(init2.body.fresh, false)
    // the seeded demo copy follows the client language riding the body: a
    // zh-UI sidebar gets zh task names; the body-less call above seeded en
    const projectZh = path.join(tmp, 'proj-zh')
    await fsp.mkdir(projectZh, { recursive: true })
    const enStore = JSON.parse(fs.readFileSync(path.join(projectPath, '.harnessams', 'automation.json'), 'utf8'))
    assert.deepEqual(enStore.automations.map((a) => a.name), ['List project trash', 'Empty project trash'])
    ctx.workspaceRegistry.list = () => [
      { id: 'ws1', path: projectPath, title: 'P', sessionIds: ['s1'] },
      { id: 'ws2', path: projectZh, title: 'P2', sessionIds: ['s2'] },
    ]
    const initZh = await driveRoute(routes, {
      method: 'POST', url: '/harnessams/api/project-init', headers: {},
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ sessionId: 's2', lang: 'zh' })) },
    })
    assert.equal(initZh.code, 200, JSON.stringify(initZh.body))
    assert.equal(initZh.body.automation_seeded, true)
    const zhStore = JSON.parse(fs.readFileSync(path.join(projectZh, '.harnessams', 'automation.json'), 'utf8'))
    assert.deepEqual(zhStore.automations.map((a) => a.name), ['\u5217\u51FA\u56DE\u6536\u7AD9', '\u6E05\u7A7A\u5783\u573E\u6876'])

    // global-config: the freshness window round-trips; junk is refused
    const putCfg = (body) => driveRoute(routes, {
      method: 'PUT', url: '/harnessams/api/global-config', headers: {},
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    })
    const put = await putCfg({ selfcheck_fresh_min: 45 })
    assert.equal(put.code, 200)
    assert.equal(put.body.selfcheck_fresh_min, 45)
    assert.equal((await putCfg({ selfcheck_fresh_min: 0 })).code, 400)

    // the info route carries the display section; the project route carries
    // the AGENTS.md facts (template block: never-run nulls + the window)
    const info = await driveRoute(routes, getReq('/harnessams/api/info'))
    assert.equal(info.body.display.selfcheck_fresh_min, 45)
    const proj = await driveRoute(routes, getReq('/harnessams/api/project?sessionId=s1'))
    assert.ok(proj.body.selfcheck_facts, 'the facts ride the project route')
    assert.equal(proj.body.selfcheck_facts.fresh_min, 45)
    assert.equal(proj.body.selfcheck_facts.last_selfcheck_overall, null)
    // the local-python presence fold (the local-compute row's fallback
    // verdict): unmeasured → null; a measured path that exists → true
    assert.equal(proj.body.selfcheck_facts.local_python.exists, null, 'unmeasured local python folds as null')
    await writeSettings(projectPath, { ...(await readSettings(projectPath)).settings, local_python_path: process.execPath, local_python_version: '3.14.0' })
    const proj2 = await driveRoute(routes, getReq('/harnessams/api/project?sessionId=s1'))
    assert.equal(proj2.body.selfcheck_facts.local_python.exists, true, 'a measured path that exists reports present')
    assert.equal(proj2.body.selfcheck_facts.local_python.version, '3.14.0')
    // session fence still applies
    const badInit = await driveRoute(routes, {
      method: 'POST', url: '/harnessams/api/project-init', headers: {},
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ sessionId: 'ghost' })) },
    })
    assert.equal(badInit.code, 404)
  } finally {
    if (prevStore === undefined) delete process.env.HARNESSAMS_GLOBAL_STORE
    else process.env.HARNESSAMS_GLOBAL_STORE = prevStore
    await fsp.rm(tmp, { recursive: true, force: true })
  }
})

test('tool actions: env returns facts+checks; run/status round-trip; project resolution via session', async () => {
  const tmp = await tmpDir()
  const projectPath = path.join(tmp, 'proj')
  await fsp.mkdir(projectPath, { recursive: true })
  await writeSettings(projectPath, { ...defaultSettings(), cluster_env: 'in-cluster', scheduler: 'local', simulator: 'none' })
  const ctx = makeHarness({})
  ctx.workspaceRegistry.list = () => [{ id: 'ws1', path: projectPath, title: 'P', sessionIds: ['s1'] }]
  const project = { id: 'ws1', path: projectPath, title: 'P' }

  const env = await runSelfcheckAction(ctx, { sessionId: 's1', project, action: 'env' })
  assert.ok(env.ok)
  assert.ok(env.facts.node.version.startsWith('v'))
  assert.ok(env.checks.some((r) => r.item === 'Node'))
  assert.ok(env.checks.some((r) => /Disk capacity/.test(r.item)))

  const started = await runSelfcheckAction(ctx, { sessionId: 's1', project, action: 'run', lang: 'en' })
  assert.ok(started.ok, started.error)
  const run = await waitDone(started.run_id, projectPath)
  assert.equal(run.summary.ok, true)
  const status = await runSelfcheckAction(ctx, { sessionId: 's1', project, action: 'status', runId: started.run_id })
  assert.ok(status.ok)
  assert.equal(status.run.id, started.run_id)
  // cross-project fence: another project's store never answers
  const other = await tmpDir()
  const miss = await runSelfcheckAction(ctx, { sessionId: 's1', project: { id: 'w2', path: other, title: 'O' }, action: 'status', runId: started.run_id })
  assert.equal(miss.code, 404)
})

// ---------------------------------------------------------------------------
// 7) flows
// ---------------------------------------------------------------------------

test('flow: simulator=spectre + local (in-cluster scheduler=local: the worker runs on this host)', async () => {
  // the working form picks the chain: in-cluster scheduler=local is the one
  // form that runs everything on THIS host
  const f = await startFlow({ settings: { cluster_env: 'in-cluster', scheduler: 'local' } })
  try {
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.equal(run.summary.ok, true)
    assert.equal(run.scope.mode, 'local', 'the chain follows cluster_env × scheduler')
    assert.equal(run.scope.scheduler, 'local')
    assert.equal(run.summary.remote, 'skipped')
    const byCol = {}
    for (const s of run.steps) byCol[s.item] = s
    assert.equal(byCol['Tool registration check'].ok, true)
    assert.equal(byCol['gen_selfcheck_rc.py (RC tb)'].ok, true)
    // the local chain's submit/poll steps report on the scheduler column (the
    // row that selects this form), not on a mode row
    assert.ok(run.steps.filter((s) => /batch_submit local/.test(s.item)).every((s) => s.settingColumn === 'scheduler'))
    assert.equal(byCol['batch_submit local LPF (9 pts)'].ok, true)
    assert.equal(byCol['batch_submit local HPF (9 pts)'].ok, true)
    assert.equal(byCol['spectre_psf_parse.py (LPF+HPF)'].ok, true)
    assert.equal(byCol['pointwise verify (python, LPF+HPF)'].ok, true)
    assert.match(byCol['pointwise verify (python, LPF+HPF)'].result, /9 pts/)
    // the gen step is a direct spawn from the package install location:
    // a green run cleans its artifacts (only selfcheck_run.json
    // survives) and the project never sees a script/ folder, so the
    // netlist-contract check reads the PACKAGE gen script's template — @@P@@
    // on the parameters statement only, the circuit by name, SI-suffixed
    // numbers (no scientific notation anywhere in the emitted netlist)
    assert.ok(!fs.existsSync(path.join(f.projectPath, 'script')), 'no project script/ folder')
    const genPath = path.join(REPO, 'src', 'selfcheck', 'script', 'analysis', 'gen_selfcheck_rc.py')
    assert.ok(fs.existsSync(genPath), 'the package carries the gen script')
    const genSrc = fs.readFileSync(genPath, 'utf8')
    assert.match(genSrc, /parameters r_val=@@r_val@@ c_val=@@c_val@@/)
    assert.match(genSrc, /resistor r=r_val/)
    assert.ok(!genSrc.includes('r=@@r_val@@'), 'the circuit body carries no placeholders')
    assert.ok(!genSrc.includes('%.0e'), 'the ac line is a literal SI-suffixed pair, not %.0e formatting')
    // local chain: submit + poll both went through the tool shell, and not a
    // single ssh_* call happened
    assert.ok(f.ctx.__execLog.some((x) => x.name === 'batch_submit' && x.arguments.scheduler === 'local'))
    assert.ok(f.ctx.__execLog.some((x) => x.name === 'batch_poll'))
    assert.equal(f.ctx.__execLog.filter((x) => x.name.startsWith('ssh_')).length, 0)
    // run record survives under the project's .harnessams/selfcheck; a CLEAN
    // run's artifacts are deleted at finalize
    assert.ok(run.runDir.includes(path.join('.harnessams', 'selfcheck')), run.runDir)
    assert.ok(fs.existsSync(path.join(run.runDir, 'selfcheck_run.json')))
    const left = await waitArtifactsGone(run.runDir)
    assert.deepEqual(left, [], 'clean run must leave only selfcheck_run.json: ' + left.join(', '))
  } finally { f.restoreAll() }
})

test('flow: inject end-action — the failed steps\' prompt goes into the session that started the run', async () => {
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'lsf',
      compute_script_remote: 'js', selfcheck_end_action: 'inject' },
    scenario: { lsfSubmitFail: true },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    await waitDone(f.start.runId, f.projectPath)
    const run = await waitDiagnoses(f.start.runId, f.projectPath, 1)
    // no session is created; the prompt is delivered into the STARTING session
    assert.equal(f.ctx.__scCalls.create.length, 0)
    assert.equal(f.ctx.__scCalls.rename.length, 0)
    assert.equal(f.ctx.__scCalls.prompt.length, 1)
    assert.equal(f.ctx.__scCalls.prompt[0].sessionId, f.sessionId)
    assert.match(f.ctx.__scCalls.prompt[0].content[0].text, /project self-check/)
    assert.match(f.ctx.__scCalls.prompt[0].content[0].text, /scheduler=lsf/)
    const d = run.diagnoses[0]
    assert.equal(d.status, 'injected')
    assert.equal(d.sessionId, f.sessionId)
    assert.equal(d.error, null)
    assert.equal(run.summary.ok, true, 'the ssh fallback still settles the run green')
  } finally { f.restoreAll() }
})

test('flow: spectre + remote — LSF fails → diagnosis + fallback(ssh) passes; failed-run evidence kept then cleaned by the next run', async () => {
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'lsf', compute_script_remote: 'js' },
    scenario: { lsfSubmitFail: true },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    await waitDone(f.start.runId, f.projectPath)
    const run = await waitDiagnoses(f.start.runId, f.projectPath, 1)
    assert.equal(run.summary.remote, 'ok-via-fallback')
    assert.equal(run.summary.ok, true)

    // scheduler column: primary failed, fallback passed with a warn note
    const schedSteps = run.steps.filter((s) => s.settingColumn === 'scheduler')
    assert.equal(schedSteps.length, 4) // submit+poll × (lsf, direct fallback)
    assert.ok(schedSteps[0].ok === false)
    assert.ok(schedSteps.some((s) => s.warn && /fallback/.test(s.warn)))
    const compRemote = run.steps.filter((s) => s.settingColumn === 'compute_remote')
    assert.ok(compRemote.every((s) => s.ok === true))

    // diagnosis #1 fired for the scheduler cluster before the fallback
    assert.equal(f.ctx.__scCalls.create.length, 1)
    const prompt = f.ctx.__scCalls.prompt[0].content[0].text
    assert.match(prompt, /project self-check/)
    assert.match(prompt, /scheduler=lsf/)
    assert.match(prompt, /batch_submit/)
    assert.match(prompt, /Answer in English\./)
    assert.equal(f.ctx.__scCalls.rename[0].title, 'HarnessAMS diagnosis: selfcheck @ node1')

    // every ssh_exec command targeted the alias through the exec wrapper
    const execs = f.ctx.__execLog.filter((x) => x.name === 'ssh_exec')
    assert.ok(execs.length > 0)
    for (const e of execs) {
      assert.equal(e.arguments.alias, 'node1') // zero gating: alias only
      assert.match(e.arguments.command, /^timeout -s KILL \d+s sh -c /) // guaranteed-kill wrapper
      assert.ok(e.id && e.signal instanceof AbortSignal) // batch call id + batch signal
    }
    // remote compute chose node for the js channel
    const verifyCmd = rwExecCommands.find((c) => c.includes('selfcheck_verify.mjs'))
    assert.ok(verifyCmd, 'remote js verify command missing: ' + JSON.stringify(rwExecCommands))
    assert.match(verifyCmd, /selfcheck_verify\.mjs --run-dir \. --topo (lpf|hpf)/)

    // R4 cross-check ran the local python verify on fetched artifacts
    assert.ok(f.ctx.__downloads.some((d) => /_psf\.csv$/.test(d.remotePath)))

    // diagnosed run keeps its evidence (the diagnosis session inspects runDir)
    await new Promise((r) => setTimeout(r, 200))
    assert.ok(fs.existsSync(path.join(run.runDir, 'remote')), 'diagnosed run keeps artifacts')
    // the NEXT run's start cleans historical evidence
    const prevRunDir = run.runDir
    const second = await startSelfcheck(f.ctx, {
      sessionId: f.sessionId,
      project: { id: 'ws-local', path: f.projectPath, title: 'Local project' },
      lang: 'en',
    })
    assert.ok(second.runId, second.error)
    await waitDone(second.runId, f.projectPath)
    assert.ok(!fs.existsSync(path.join(prevRunDir, 'remote')), 'next run cleans historical evidence')
    assert.ok(fs.existsSync(path.join(prevRunDir, 'selfcheck_run.json')), 'run record always survives')
  } finally { f.restoreAll() }
})

test('flow: spectre + remote — scheduler=ssh fails → verdict fails (nothing forgives a primary failure)', async () => {
  // With scheduler=ssh there is no fallback, and finalize must not forgive
  // primary-attempt failures unconditionally — a broken ssh submit would
  // otherwise still report remote:'ok' / summary.ok:true.
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'ssh' },
    scenario: { sshRunFail: true },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    await waitDone(f.start.runId, f.projectPath)
    const run = await waitDiagnoses(f.start.runId, f.projectPath, 1)
    assert.equal(run.summary.remote, 'failed')
    assert.equal(run.summary.ok, false)
    assert.equal(run.summary.fallback, undefined)
    const schedSteps = run.steps.filter((s) => s.settingColumn === 'scheduler')
    assert.equal(schedSteps.length, 2) // submit+poll only — no fallback attempt exists
    assert.ok(schedSteps.every((s) => s.ok === false))
  } finally { f.restoreAll() }
})

test('flow: spectre + remote in-cluster LSF — local bsub via ctx.shell, zero ssh, local-copy transfers', async () => {
  // No machine_id at all: in-cluster LSF is the only channel. The shared root
  // is drive-resolved on Windows, unique per run and cleaned up after.
  const shared = `/hams_sc_ic_${process.pid}_${Date.now()}`
  const localShared = path.resolve(shared)
  const f = await startFlow({
    settings: { cluster_env: 'in-cluster', machine_id: null, remote_root: shared, scheduler: 'lsf' },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.equal(run.summary.ok, true, JSON.stringify(run.steps.map((s) => [s.item, s.ok, s.result, s.detail])))
    assert.equal(run.summary.remote, 'ok')
    // zero dsh-ssh usage: bsub/bjobs/parse all went through the ctx.shell seam
    assert.equal(f.ctx.__execLog.filter((x) => x.name.startsWith('ssh_')).length, 0)
    assert.equal(f.ctx.__uploads.length, 0, 'in-cluster transfers are local copies, not sftp uploads')
    assert.ok(f.ctx.__localCommands.some((c) => c.includes('bsub -q')), 'bsub ran locally')
    assert.ok(f.ctx.__localCommands.some((c) => c.includes('bjobs')), 'bjobs polled locally')
    assert.ok(f.ctx.__localCommands.some((c) => c.includes('spectre_psf_parse.py')), 'parse+verify ran locally')
    // staging physically landed on the shared root (plain local copies; a clean
    // run's staging under the project is deleted at finalize, so the shared
    // tree is the durable witness)
    assert.ok(fs.existsSync(path.join(localShared, '.harnessams', 'selfcheck')), 'shared run tree exists')
    // the settings-validation row says so
    const c2 = run.steps.find((s) => s.item === 'Settings validation')
    assert.match(c2.result, /local bsub on this host/, c2.result)
  } finally {
    f.restoreAll()
    await rmRetry(f.tmp)
    fs.rmSync(localShared, { recursive: true, force: true })
  }
})

test('flow: spectre + remote — the toolchain pins drive the submit AND the remote parse', async () => {
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'lsf',
      remote_python: PIN_PY, remote_spectre_cmd: PIN_SPECTRE },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.equal(run.summary.ok, true, JSON.stringify(run.steps.map((s) => [s.item, s.ok, s.result, s.detail])))
    // the settings-validation row records the exact pair this run used
    const c2 = run.steps.find((s) => s.item === 'Settings validation')
    assert.ok(c2.detail.includes(`toolchain python=${PIN_PY}, spectre=${PIN_SPECTRE}`), c2.detail)
    assert.ok(!c2.detail.includes('unpinned'), c2.detail)
    // the self-check passed NO interpreter of its own: batch_submit resolved
    // both pins from the project settings
    const submit = f.ctx.__execLog.find((x) => x.name === 'batch_submit')
    assert.equal(submit.arguments.remote_python, undefined)
    assert.equal(submit.arguments.worker_args, undefined)
    const flat = (x) => String(x.arguments.command).replace(/\\"/g, '"')
    const bsubs = f.ctx.__execLog.filter((x) => x.name === 'ssh_exec' && String(x.arguments.command).includes('bsub -q'))
    assert.equal(bsubs.length, 2, 'lpf + hpf')
    for (const b of bsubs) {
      assert.ok(flat(b).includes(`"${PIN_PY}" "/home/op/sim/.harnessams/scripts/spectre/spectre_sweep_worker.py"`), flat(b))
      assert.ok(flat(b).includes('"--spectre-cmd" "' + PIN_SPECTRE + '"'), flat(b))
    }
    // remote parse + verify ran under the pinned interpreter, end to end
    const verifies = f.ctx.__execLog.filter((x) => x.name === 'ssh_exec' && String(x.arguments.command).includes('spectre_psf_parse.py'))
    assert.equal(verifies.length, 2)
    for (const v of verifies) {
      assert.ok(flat(v).includes(`"${PIN_PY}" "/home/op/sim/.harnessams/scripts/spectre/spectre_psf_parse.py"`), flat(v))
      assert.ok(flat(v).includes(`"${PIN_PY}" ./selfcheck_verify.py`), flat(v))
    }
  } finally { f.restoreAll(); await rmRetry(f.tmp) }
})

test('flow: none + remote — upload, remote compute (python), download + js cross-check', async () => {
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', simulator: 'none', compute_script_local: 'js' },
  })
  try {
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.equal(run.summary.ok, true, JSON.stringify(run.steps.map((s) => [s.item, s.ok, s.result])))
    const uploads = f.ctx.__uploads
    // per topo: every golden file + 2 verify scripts + 1 parser (counted from the
    // shipped golden tree, so adding a point to the dataset does not desync this)
    const countFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true })
      .reduce((n, e) => n + (e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1), 0)
    const expected = ['lpf', 'hpf']
      .reduce((n, topo) => n + countFiles(path.join(GOLDEN_DIR, topo)) + 3, 0)
    assert.equal(uploads.length, expected,
      `expected ${expected} uploads (golden files + verify scripts + parser per topo)`)
    const PREFIX = '/home/op/sim/.harnessams/selfcheck/rc_'
    assert.ok(uploads.every((u) => u.remotePath.startsWith(PREFIX)),
      'unexpected upload paths: ' + JSON.stringify(uploads.filter((u) => !u.remotePath.startsWith(PREFIX)).map((u) => u.remotePath)))
    assert.ok(uploads.some((u) => u.remotePath.endsWith('/spectre_psf_parse.py')))
    // remote verify command used python for compute_script_remote=python (the
    // list is shared across the file's flows: the LAST match is this run's)
    const verifyCmd = rwExecCommands.findLast((c) => c.includes('selfcheck_verify.py'))
    assert.ok(verifyCmd)
    assert.match(verifyCmd, /spectre_psf_parse\.py --work-dir \. --format csv/)
    // downloads: 9 CSVs per topo
    assert.equal(f.ctx.__downloads.filter((d) => /_psf\.csv$/.test(d.remotePath)).length, 18)
    const cross = run.steps.find((s) => /artifact download/.test(s.item))
    assert.equal(cross.ok, true)
    assert.match(cross.result, /local js/)
  } finally { f.restoreAll() }
})

test('flow: a green remote run auto-pins the measured toolchain and remembers the node', async () => {
  // The scenario opts the downloaded sweep_progress.json into carrying the
  // worker telemetry (the measurement the real worker records); a green run
  // must pin both paths into the project settings AND the plugin-global node
  // memory BEFORE the AGENTS.md finalize sync renders the yaml — the block
  // then carries no null pins.
  const f = await startFlow({ scenario: { telemetry: true }, settings: REMOTE_LSF })
  try {
    await waitDone(f.start.runId, f.projectPath)
    // the auto-pin + AGENTS.md sync are finalize's ASYNC tail: status flips to
    // 'done' first, the pins land milliseconds later — poll the view for them
    const pinnedRun = (await until(() => {
      const view = getSelfcheck(f.start.runId, f.projectPath)
      return view?.summary.toolchain_pinned === true ? view : null
    })) ?? getSelfcheck(f.start.runId, f.projectPath)
    assert.equal(pinnedRun.summary.ok, true)
    assert.equal(pinnedRun.summary.toolchain_pinned, true, 'the measured toolchain must pin at finalize')
    const pinned = (await readSettings(f.projectPath)).settings
    assert.equal(pinned.remote_python, PIN_PY)
    assert.equal(pinned.remote_spectre_cmd, PIN_SPECTRE)
    // the node memory lands AFTER the toolchain_pinned flag flips (the
    // finalize tail's own order) — poll it, same discipline as the flag
    const mem = await until(() => getNodePins('node1'))
    assert.ok(mem, 'the node memory must land at finalize')
    assert.equal(mem.remote_python, PIN_PY)
    assert.equal(mem.remote_spectre_cmd, PIN_SPECTRE)
    // the yaml sync is the tail's tail — it lands after the pins; poll for it
    const md = await until(async () => {
      const text = await fsp.readFile(path.join(f.projectPath, 'AGENTS.md'), 'utf8').catch(() => '')
      return text.includes(`  remote_python: "${PIN_PY}"`) ? text : null
    })
    assert.ok(md?.includes(`  remote_python: "${PIN_PY}"`), 'the auto-pinned interpreter reaches the yaml')
    assert.ok(md.includes(`  remote_spectre_cmd: "${PIN_SPECTRE}"`), 'the auto-pinned spectre reaches the yaml')
  } finally {
    await updateNodePins('node1', {}).catch(() => {}) // keep the suite store clean for later flows
    f.restoreAll()
  }
})

// ---------------------------------------------------------------------------
// 8) start guards + re-entry
// ---------------------------------------------------------------------------

test('start guards: unknown machine / missing remote root', async () => {
  const f1 = await startFlow({ settings: { machine_id: 'nope', remote_root: '/home/op/sim' } })
  try {
    assert.equal(f1.start.code, 404)
    assert.match(f1.start.error, /no such dsh-ssh host: nope/)
  } finally { f1.restoreAll() }

  // a remote-chain form without a remote_root in the project config -> 409
  const tmp = await tmpDir()
  const projectPath = path.join(tmp, 'project')
  await fsp.mkdir(projectPath, { recursive: true })
  const ctx = makeHarness({})
  await writeSettings(projectPath, { ...defaultSettings(), machine_id: 'lab9' })
  const r = await startSelfcheck(ctx, {
    sessionId: 's1', project: { id: 'ws-local', path: projectPath, title: 'P' }, lang: 'en',
  })
  assert.equal(r.code, 409)
  assert.match(r.error, /remote_root is required for cluster_env=out-of-cluster \+ scheduler=lsf/)
})

test('re-entry: a second start while running gets 409', async () => {
  const f = await startFlow({ scenario: { hangTool: 'batch_submit' }, settings: { cluster_env: 'in-cluster', scheduler: 'local' } })
  try {
    assert.ok(f.start.runId)
    const second = await startSelfcheck(f.ctx, {
      sessionId: f.sessionId,
      project: { id: 'ws-local', path: f.projectPath, title: 'P' },
      lang: 'en',
    })
    assert.equal(second.code, 409)
    assert.match(second.error, /already running/)
    await f.ctx.__waitHang()
    f.ctx.__resolveHang()
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.equal(run.status, 'done')
  } finally { f.restoreAll() }
})

// ---------------------------------------------------------------------------
// 9) prompt builder + client static contract
// ---------------------------------------------------------------------------

test('buildSelfcheckPrompt: english body, artifacts pointer, answer-language line', () => {
  const p = buildSelfcheckPrompt({
    scope: { mode: 'remote', simulator: 'none', scheduler: null, compute_local: 'js', compute_remote: 'python' },
    runDir: 'C:/ws/selfcheck/rc_x',
    machine: { id: 'node1', name: 'node1', host: '192.0.2.10', port: 22, username: 'op' },
    remotePath: '/home/op/sim', projectTitle: 'P',
    failed: [{ section: 'remote', item: 'golden upload', ok: false, ms: 5, result: 'upload failed', detail: 'x'.repeat(3000) }],
    lang: 'zh',
  })
  assert.match(p, /diagnostic agent of the HarnessAMS workbench/)
  assert.match(p, /mode=remote env=n\/a simulator=none/)
  assert.match(p, /Run artifacts: C:\/ws\/selfcheck\/rc_x/)
  assert.match(p, /Remote root: \/home\/op\/sim/)
  assert.match(p, /dsh-ssh alias "node1"/)
  assert.ok(p.length < 6000) // sanitize caps held
  assert.match(p, /Answer in Chinese\./)
})

test('buildSelfcheckAnalyzePrompt: debug reuses the diagnosis prompt verbatim; progress/summary shapes', (t) => {
  // both builders stamp the build time: pin the clock so "verbatim" compares
  // the words, not two wall-clock milliseconds
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T00:00:30.000Z') })
  const failed = [{ section: 'remote', item: 'remote parse + verify (python)', ok: false, ms: 42, result: 'no [selfcheck] marker', detail: '', warn: null }]
  const scope = { mode: 'remote', cluster_env: 'out-of-cluster', simulator: 'none', scheduler: null,
    compute_local: 'python', compute_remote: 'python', machine: { id: 'node1', name: 'node1' } }
  const run = { id: 'rc_x', status: 'done', startedAt: '2026-11-30T00:00:00.000Z', finishedAt: '2026-11-30T00:01:00.000Z',
    runDir: 'C:/ws/selfcheck/rc_x', projectPath: 'C:/ws', scope, steps: failed, summary: { ok: false }, diagnoses: [] }
  // debug phase = exactly what a failed run itself delivers (inject/session)
  const debug = buildSelfcheckAnalyzePrompt({ run, phase: 'debug', remoteRoot: '/home/op/sim', projectTitle: 'T', lang: 'zh' })
  assert.equal(debug, buildSelfcheckPrompt({ scope, runDir: run.runDir, machine: scope.machine, remotePath: '/home/op/sim', projectTitle: 'T', failed, lang: 'zh' }))
  const prog = buildSelfcheckAnalyzePrompt({ run: { ...run, status: 'running', summary: null }, phase: 'progress', remoteRoot: null, projectTitle: null, lang: 'en' })
  assert.match(prog, /IN PROGRESS/)
  assert.match(prog, /Machine: node1/)
  assert.match(prog, /30-minute global budget/)
  assert.match(prog, /Answer in English\./)
  const sum = buildSelfcheckAnalyzePrompt({ run: { ...run, summary: { ok: true, local: true, remote: 'ok' } }, phase: 'summary', remoteRoot: null, projectTitle: null, lang: 'en' })
  assert.match(sum, /has finished/)
  assert.match(sum, /ok: true/)
  assert.match(sum, /Answer in English\./)
})

test('localPythonPresence: measured-path existence, fail-open unmeasured', async () => {
  const tmp = await tmpDir()
  try {
    const projectPath = path.join(tmp, 'proj')
    await fsp.mkdir(projectPath, { recursive: true })
    assert.equal(localPythonPresence(projectPath).exists, null, 'fresh project: nothing measured')
    await writeSettings(projectPath, { ...defaultSettings(), local_python_path: process.execPath, local_python_version: '3.14.0' })
    const hit = localPythonPresence(projectPath)
    assert.equal(hit.exists, true)
    assert.equal(hit.version, '3.14.0')
    assert.equal(hit.path, process.execPath)
    await writeSettings(projectPath, { ...defaultSettings(), local_python_path: path.join(tmp, 'gone', 'python.exe') })
    assert.equal(localPythonPresence(projectPath).exists, false, 'a vanished path reports missing')
    assert.equal(localPythonPresence(path.join(tmp, 'noproj')).exists, null, 'no config: unmeasured, never throws')
  } finally { await fsp.rm(tmp, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// 10) persist serialization: concurrent fire-and-forget persistRun calls must
// never interleave into a corrupted concatenated document — the per-run
// persist chain is the guard under test
// ---------------------------------------------------------------------------

test('persist serialization: status file stays valid JSON through a run and matches the final verdict', async () => {
  const serverSrc = await fsp.readFile(path.join(REPO, 'src', 'core', 'selfcheck.js'), 'utf8')
  assert.ok(serverSrc.includes('run._persistChain'), 'persists must serialize through a per-run chain')
  const f = await startFlow({ settings: { cluster_env: 'in-cluster', scheduler: 'local', simulator: 'none' } })
  try {
    assert.ok(f.start.runId, f.start.error)
    const file = path.join(f.projectPath, '.harnessams', 'selfcheck', f.start.runId, 'selfcheck_run.json')
    let corrupt = null
    // hammer the status file while the orchestrator writes it: every published
    // snapshot must parse as a complete JSON document (tmp+rename is the only
    // publish path, and the per-run chain keeps two writes from interleaving)
    const t0 = Date.now()
    while (Date.now() - t0 < 30_000) {
      const live = getSelfcheck(f.start.runId, f.projectPath)
      if (live?.status === 'done') break
      let raw
      try { raw = fs.readFileSync(file) } catch { /* not published yet */ }
      if (raw) {
        try { JSON.parse(raw.toString('utf8')) } catch (e) { corrupt = corrupt ?? e }
      }
      await new Promise((r) => setTimeout(r, 2))
    }
    // let the final queued write land, then the file must equal the verdict
    const disk = await until(() => {
      let raw
      try { raw = fs.readFileSync(file) } catch { return null /* not published yet */ }
      try {
        const doc = JSON.parse(raw.toString('utf8'))
        return doc.status === 'done' ? doc : null
      } catch (e) { corrupt = corrupt ?? e; return null }
    })
    assert.equal(disk?.status, 'done')
    assert.equal(disk.summary.ok, true)
    assert.ifError(corrupt)
  } finally { f.restoreAll() }
})

test('client static contract: keys bilingual, tool funnel wired, staged table, poll', async () => {
  const src = await clientSrc()
  assertDictKeys(src, [
    'pset.title', 'pset.rootLabel', 'pset.dirLocalHint', 'pset.dirRemoteRel',
    'pset.colMachine', 'pset.colSched',
    'pset.colSim', 'pset.colCompLocal', 'pset.colCompRemote',
    'pset.sched.lsf', 'pset.sched.ssh', 'pset.sched.local', 'pset.sched.localHost', 'pset.sim.spectre', 'pset.sim.none', 'pset.comp.python',
    'pset.comp.js', 'pset.noMachine', 'pset.saveFailed', 'pset.unsaved', 'pset.confirmBtn',
    'pset.stagedHint',
    'selfchk.desc', 'selfchk.run', 'selfchk.running', 'selfchk.startFailed',
    'selfchk.stop', 'selfchk.stopping', 'selfchk.stopped', 'selfchk.stopFailed',
    'selfchk.scopeLocal', 'selfchk.scopeRemote', 'selfchk.noneYet', 'selfchk.skipped',
    'selfchk.summaryOk', 'selfchk.summaryFallback', 'selfchk.summaryFail', 'selfchk.diagDone', 'selfchk.diagFail',
    'selfchk.copyPrompt', 'selfchk.copyHint', 'selfchk.promptCopied', 'selfchk.copyFailed',
    'selfchk.pyOk', 'selfchk.pyMissing',
  ])
  // the browser half mirrors the server's six-form table with the two row
  // visibility predicates (it cannot import core/settings.js): the local chain
  // is exactly in-cluster scheduler=local, every other form is remote
  assert.ok(src.includes("const remoteChain = (s) => !(s.cluster_env === 'in-cluster' && s.scheduler === 'local')"),
    'remote-chain predicate mirrors the six-form table')
  assert.ok(src.includes("const needsMachine = (s) => s.cluster_env !== 'in-cluster' || s.scheduler === 'ssh'"),
    'machine-targeting predicate mirrors the six-form table')
  assert.ok(!src.includes("id: 'run_mode'"), 'no mode row: the working form is cluster_env × scheduler')
  assert.ok(src.includes("API + '/tool'"), 'all buttons ride the single /api/tool funnel')
  assert.ok(src.includes('const callToolRoute ='), 'tool funnel helper')
  assert.ok(src.includes("action: 'status', run_id: runId"), 'poll via action=status')
  assert.ok(src.includes("action: 'run'"), 'self-check start via action=run')
  assert.ok(src.includes("action: 'stop'"), 'stop button via action=stop')
  assert.ok(src.includes("action: 'env'"), 'local env listing via action=env')
  assert.ok(src.includes("action: 'save_agentsmd'"), 'save/confirm via action=save_agentsmd')
  // the failure-behavior select stages into the draft (committed by the
  // launch/save buttons, locked while running); the copy button rides its own
  // analyze route; the local-compute row falls back to python-at-path
  assert.ok(src.includes("updateSetting('selfcheck_end_action'"), 'the end-action select stages the settings key into the draft')
  assert.ok(!src.includes('commitEndAction') && !src.includes('endErr') && !src.includes('selfchk.endSaveFailed'),
    'no immediate end-action commit — nothing saves on the change itself')
  assert.ok(src.includes('disabled: !sessionId || running'), 'the end-action select locks while a run is in flight')
  assert.ok(src.includes("API + '/selfcheck/analyze'"), 'the copy-progress-prompt button posts the self-check analyze route')
  assert.ok(src.includes('function localPythonCell('), 'the local-compute row presence fallback helper')
  // the check-all auto-save is gated on the run id this click started (the
  // stale-'done' race fired a spurious save error mid-run)
  assert.ok(src.includes('setCheckAllRunId') && src.includes('run?.id !== checkAllRunId'), 'the auto-save effect gates on this click\'s run id')
  assert.ok(src.includes('function ProjectSelfcheck('))
  assert.ok(src.includes('function SettingsTable('))
  assert.ok(src.includes('function SelfcheckSteps('))
  // the self-check status is one line right under the end-behavior row (the
  // step-detail table follows it, so a tall run never buries the verdict) and
  // the buttons' feedback notes sit above that row, never below the step
  // table; the running state has its own line; the project-init body carries
  // the UI language for the seeded demo copy
  const iFeedback = src.indexOf("startError && h('div', { className: 'hams-err' }")
  const iEnd = src.indexOf("tr('selfchk.endAction')")
  const iStatus = src.indexOf('h(SelfcheckStatusLine, { run, facts, nowMs,')
  const iSteps = src.indexOf('h(SelfcheckSteps, { run }),')
  assert.ok(iFeedback >= 0 && iFeedback < iEnd && iEnd < iStatus && iStatus < iSteps,
    'order: feedback notes, end-behavior row, status line, step table')
  assert.ok(src.includes('function SelfcheckStatusLine(') && src.includes("if (run?.status === 'running') return h('div', { className: 'hams-warn' }"),
    'the running state renders its own status line')
  assert.ok(src.includes('body: JSON.stringify({ sessionId, lang: effectiveLang() }),'), 'project-init carries the UI language')
  assert.ok(src.includes('SETTING_COLS'), 'row config drives the transposed three-column table (name / value / verdict)')
  assert.ok(src.includes('h(ProjectSelfcheck, { sessionId, info: checksInfo, projectPath, facts: project.selfcheck_facts ?? null })'),
    'mounted in the Overview tab with the AGENTS.md facts')
  assert.ok(src.includes('selfcheck_facts: r.selfcheck_facts ?? null'),
    'the route returns facts as a SIBLING of project — the client folds them onto the project object before the cached shape')
  assert.ok(src.includes('function fmtLocalTime('), 'timestamps render in the SYSTEM timezone')
  assert.ok(!src.includes('slice(0, 19).replace'), 'no raw UTC slice for displayed times')
  assert.ok(src.includes('disabled: (!dirty && hasOwn) || saving'),
    'an unconfirmed session can confirm the effective defaults without editing first')
  assert.match(src, /,\s*3_000\s*\)/, '3s poll while running')
  assert.match(src, /,\s*1_000\s*\)/, '1s settings poll follows tool-side config writes')
  assert.ok(src.includes("'local'"), 'local dir display branch')
  // staged table: PER-ROW out-of-sync marker (only the edited row goes red)
  assert.ok(src.includes('const rowDirty = !!settings'), 'per-row dirty computation')
  assert.ok(src.includes("JSON.stringify(draft[c.id] ?? null) !== JSON.stringify(settings[c.id] ?? null)"),
    'row dirty = that row\'s draft vs saved value')
  assert.ok(src.includes("JSON.stringify(draft) !== JSON.stringify(settings)"), 'global dirty still gates pendingSettings')
  // 1:1:2 columns + dropdowns fill their cell
  assert.ok(src.includes("width: '25%'"), 'colgroup narrow columns')
  assert.ok(src.includes("width: '50%'"), 'colgroup double-width verdict column')
  assert.ok(src.includes('.hams-settable .hams-select { width: 100%; }'), 'selects fill the cell')
  // merged remote-root row: browse-only
  assert.ok(src.includes("updateSetting('remote_root', dir)"), 'browse pick writes remote_root')
  // stop button + cancelled summary line
  assert.ok(src.includes("tr('selfchk.stop')"), 'stop button label')
  assert.ok(src.includes("run?.status === 'cancelled'"), 'cancelled summary line')
  // in-flight step rows render a distinct marker
  assert.ok(src.includes('const inFlight = s.ms == null && s.ok === undefined && !s.skipReason'), 'in-flight step marker')
  // auto-pick: the machine row only renders for a machine-targeting form, so a
  // staged edit INTO such a form picks a machine when none is set — and only
  // then (a deliberately cleared row keeps its red mark)
  assert.ok(src.includes("!needsMachine(prev) && needsMachine(next)"),
    'the auto-pick fires only when the edit enters a machine-targeting form')
  assert.ok(src.includes('next.machine_id = machines[0].id'), 'auto-pick assigns machines[0].id')
  // working-environment switch: confirm dialog gates the write
  assert.ok(src.includes('const [envDialog, setEnvDialog]'), 'pending-switch state exists')
  assert.ok(src.includes('const commitEnv = async (next)'), 'confirm handler commits the switch')
  assert.ok(src.includes("action: 'save_agentsmd', lang: effectiveLang(), settings: { cluster_env: next }"),
    'the switch rides the single write funnel with a ONE-KEY payload (a full base would clobber server-side adoptions)')
  assert.ok(src.includes('ENV_SWITCH_LOCKED'), 'the env switch is locked (in-cluster work temporarily shelved)')
  assert.ok(src.includes('const pendingSettings = () => {'),
    'pendingSettings computes a dirty DIFF, not a full draft (server-side adoptions survive UI saves)')
  assert.ok(src.includes("tr('envc.ok')") && src.includes("tr('common.cancel')"), 'confirm/cancel labels')
})

// ---------------------------------------------------------------------------
// stop action: mid-run cancel, bkill, cancelled finalize
// ---------------------------------------------------------------------------

const REMOTE_LSF = { machine_id: 'node1', remote_root: '/home/op/sim',
  remote_dir: '.harnessams/selfcheck', scheduler: 'lsf', simulator: 'spectre',
  compute_script_local: 'python', compute_script_remote: 'python' }

test('selfcheck stop: cancelled finalize, bkill both LSF jobs, evidence kept, no AGENTS.md sync', async () => {
  const flow = await startFlow({ scenario: { hangPoll: true }, settings: REMOTE_LSF })
  try {
    assert.ok(flow.start.runId, 'run started')
    await flow.ctx.__waitHang() // parked inside batch_poll's ssh_exec (topo 1)
    const agentsBefore = fs.readFileSync(path.join(flow.projectPath, 'AGENTS.md'), 'utf8')
    assert.deepEqual(await stopSelfcheck(flow.start.runId, flow.projectPath), { ok: true, status: 'stopping' })
    // both submitted LSF jobs get a best-effort bkill through the exec funnel
    const bkills = await until(() => {
      const k = flow.ctx.__execLog.filter((c) => c.name === 'ssh_exec' && c.arguments.command.includes('bkill '))
      return k.length >= 2 ? k : null
    })
    assert.equal(bkills?.length, 2, 'one bkill per topology')
    assert.match(bkills[0].arguments.command, /bkill \\"4242\\"/)
    flow.ctx.__resolveHang() // release the parked poll; the next gate cancels
    const run = await waitStatus(flow.start.runId, flow.projectPath, 'cancelled')
    assert.equal(run.summary.cancelled, true)
    assert.equal(run.summary.ok, false)
    assert.deepEqual(run.diagnoses, [], 'no diagnosis sessions on a user stop')
    for (const topo of ['lpf', 'hpf']) {
      assert.ok(fs.existsSync(path.join(run.runDir, 'remote', topo, '.batch_job.json')),
        `${topo} staging evidence kept (cancelled runs are not cleaned)`)
    }
    assert.equal(fs.readFileSync(path.join(flow.projectPath, 'AGENTS.md'), 'utf8'), agentsBefore,
      'a cancelled run must not re-sync AGENTS.md from half-finished measurements')
    // idempotent + error shapes
    assert.deepEqual(await stopSelfcheck(flow.start.runId, flow.projectPath), { ok: true, status: 'cancelled' })
    assert.equal((await stopSelfcheck('rc_nope', flow.projectPath)).code, 404)
    assert.equal((await stopSelfcheck(null, flow.projectPath)).code, 400)
  } finally {
    flow.ctx.__resolveHang() // never leave a parked poll: it would leak runningBySession
    flow.restoreAll()
    await rmRetry(flow.tmp)
  }
})

test('selfcheck poll live progress: the polling step row carries the latest counts mid-wait', async () => {
  const flow = await startFlow({ scenario: { pollRounds: 2, hangPoll: true }, settings: REMOTE_LSF })
  try {
    assert.ok(flow.start.runId, 'run started')
    await flow.ctx.__waitHang() // one incomplete round done, second poll parked
    const mid = getSelfcheck(flow.start.runId, flow.projectPath)
    const polling = mid.steps.filter((s) => s.item.includes('batch_poll'))
    assert.ok(polling.length, 'a polling step exists mid-run')
    const row = polling[polling.length - 1]
    assert.equal(row.ms, null, 'still in flight (no elapsed stamp)')
    assert.match(row.result, /polling lpf: running \(3\/9\)/, 'live counts on the step row')
    flow.ctx.__resolveHang()
    const run = await waitDone(flow.start.runId, flow.projectPath)
    assert.equal(run.summary.ok, true)
    const done = run.steps.find((s) => s.item.includes('batch_poll') && s.attempt !== 'fallback')
    assert.equal(done.ok, true)
    assert.match(done.result, /completed 9\/9/)
  } finally {
    flow.ctx.__resolveHang()
    flow.restoreAll()
    await rmRetry(flow.tmp)
  }
})

// ---- the 2 s worker-start gate + the conditional script heal ---------------

test('flow: spectre + remote scheduler=ssh — the 2 s worker-start gate waits, then polls to a terminal state', async () => {
  // ssh submits are detached: the gate probes sweep_progress.json
  // directly every 2 s (the user-approved ssh_exec bypass) before handing
  // over to batch_poll — and the ssh chain polls to a TERMINAL state,
  // never a one-round break that leaves the run undecided
  let f
  // the gate writes the wait onto its step row between two probes: read the
  // row from inside the NEXT probe instead of racing it from outside
  const gateRows = []
  f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'ssh' },
    scenario: { gateProbes: 2, onGateProbe: (n) => { if (n > 1 && f) gateRows.push(getSelfcheck(f.start.runId, f.projectPath)) } },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.ok(gateRows.length, 'the gate probes again after a not-yet round')
    assert.ok(gateRows.some((view) => view.steps.some((s) => /waiting for worker start/.test(String(s.result)))),
      'the gate step row shows the wait (live status, not a silent hole)')
    assert.equal(run.summary.ok, true, JSON.stringify(run.steps.map((s) => [s.item, s.ok, s.result, s.detail])))
    const poll = run.steps.find((s) => s.item.includes('batch_poll') && s.attempt !== 'fallback')
    assert.equal(poll.ok, true)
    assert.match(poll.result, /completed 9\/9/)
  } finally {
    f.restoreAll()
    await rmRetry(f.tmp)
  }
})

test('flow: spectre + remote scheduler=ssh — a dead channel in the gate fails fast instead of burning the budget', async () => {
  // three consecutive channel-level errors (no exit code at all — exit 1 is
  // "not present yet", never a failure) abort the gate with an actionable
  // message; the remote chain is marked failed without waiting the budget
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'ssh' },
    scenario: { gateChannelFail: true },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.equal(run.summary.remote, 'failed')
    assert.equal(run.summary.ok, false)
    const poll = run.steps.find((s) => s.item.includes('batch_poll'))
    assert.equal(poll.ok, false)
    assert.match(String(poll.detail), /ssh channel unusable/)
  } finally {
    f.restoreAll()
    await rmRetry(f.tmp)
  }
})

// ---- scheduler=local out-of-cluster: the login-node run --------------------

test('flow: spectre + remote scheduler=local — the login-node run: detached launch, worker-start gate, progress-file poll, no fallback', async () => {
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'local' },
    scenario: { gateProbes: 1 },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    const run = await waitDone(f.start.runId, f.projectPath)
    assert.equal(run.summary.ok, true, JSON.stringify(run.steps.map((s) => [s.item, s.ok, s.result, s.detail])))
    assert.equal(run.summary.remote, 'ok')
    assert.equal(run.summary.fallback, undefined)
    // one submit + one poll, both the primary local attempt
    const sched = run.steps.filter((s) => s.settingColumn === 'scheduler')
    assert.equal(sched.length, 2)
    assert.ok(sched.every((s) => s.ok === true && s.attempt === 'primary'))
    assert.match(sched[0].item, /\(LPF\+HPF, local\)/)
    assert.match(sched[1].result, /completed 9\/9/)
    // the submit went through the REAL batch tool: the detached guard block
    // on the configured alias, once per topology, and the job records name
    // the login-node run dirs the remote verify then parses in place
    const submits = f.ctx.__execLog.filter((x) => x.name === 'batch_submit')
    assert.equal(submits.length, 2)
    assert.ok(submits.every((x) => x.arguments.scheduler === 'local' && x.arguments.machine_id === 'node1'))
    const launches = f.ctx.__execLog.filter((x) => x.name === 'ssh_exec' && String(x.arguments.command).includes('nohup sh -c'))
    assert.equal(launches.length, 2)
    assert.ok(launches.every((x) => x.arguments.alias === 'node1'))
    const verify = f.ctx.__execLog.filter((x) => x.name === 'ssh_exec' && String(x.arguments.command).includes('spectre_psf_parse.py'))
    assert.deepEqual(verify.map((x) => /(lpf|hpf)_local/.exec(String(x.arguments.command))?.[1]).sort(), ['hpf', 'lpf'],
      'the remote verify parses inside each login-node run dir')
    const polls = f.ctx.__execLog.filter((x) => x.name === 'ssh_exec' && String(x.arguments.command).includes('__BJOB__'))
    assert.ok(polls.length >= 2 && polls.every((x) => !String(x.arguments.command).includes('bjobs')),
      'a login-node run polls the progress files, never bjobs')
  } finally {
    f.restoreAll()
    await rmRetry(f.tmp)
  }
})

test('flow: spectre + remote scheduler=local — a failed login-node run fails the verdict; the ssh fallback is the LSF retry only', async () => {
  const f = await startFlow({
    settings: { machine_id: 'node1', remote_root: '/home/op/sim', scheduler: 'local' },
    scenario: { sshRunFail: true },
  })
  try {
    assert.ok(f.start.runId, f.start.error)
    await waitDone(f.start.runId, f.projectPath)
    const run = await waitDiagnoses(f.start.runId, f.projectPath, 1)
    assert.equal(run.summary.remote, 'failed')
    assert.equal(run.summary.ok, false)
    assert.equal(run.summary.fallback, undefined)
    const sched = run.steps.filter((s) => s.settingColumn === 'scheduler')
    assert.equal(sched.length, 2) // submit + poll only: no other node to retry on
    assert.ok(sched.every((s) => s.ok === false))
    const submits = f.ctx.__execLog.filter((x) => x.name === 'batch_submit')
    assert.ok(submits.length > 0 && submits.every((x) => x.arguments.scheduler === 'local'),
      'no ssh fallback submit was issued')
  } finally {
    f.restoreAll()
    await rmRetry(f.tmp)
  }
})

test('script heal (package-path-first): a project-local root completes from the package tree; the packaged root never copies', async () => {
  const tmp = await tmpDir()
  const projectPath = path.join(tmp, 'project')
  await fsp.mkdir(projectPath, { recursive: true })
  // the legacy flipped shape: the config points INSIDE .harnessams, the tree
  // is partial, one file is the user's own copy
  const scriptsDir = path.join(projectPath, '.harnessams', 'scripts')
  fs.mkdirSync(path.join(scriptsDir, 'spectre'), { recursive: true })
  fs.writeFileSync(path.join(scriptsDir, 'spectre', 'spectre_sweep_worker.py'), '# legacy local copy (copy-if-missing must keep it)\n')
  await fsp.writeFile(path.join(projectPath, '.harnessams', 'workspace_config.json'), JSON.stringify({
    version: 1,
    workspace: { sim_scripts_dir: scriptsDir, trash_dir: '.harnessams/trash' },
    settings: defaultSettings(),
  }, null, 2), 'utf8')
  try {
    const r = await healProjectScriptsAt(projectPath)
    assert.equal(r.healed, true)
    const sibling = defaultSimScriptsDir()
    if (fs.existsSync(path.join(sibling, 'spectre', 'spectre_psf_parse.py'))) {
      assert.ok(fs.existsSync(path.join(scriptsDir, 'spectre', 'spectre_psf_parse.py')),
        'the partial tree completed from the package')
      assert.ok(fs.readFileSync(path.join(scriptsDir, 'spectre', 'spectre_sweep_worker.py'), 'utf8').includes('legacy local copy'),
        'copy-if-missing: the user-edited local file is never clobbered')
      assert.ok(fs.existsSync(path.join(projectPath, '.harnessams', 'assets', 'numfallback.py')),
        'the sibling assets bucket heals too')
    }

    // the packaged default root (a fresh project's shape) never stages a copy
    const fresh = path.join(tmp, 'fresh')
    await fsp.mkdir(fresh, { recursive: true })
    await writeSettings(fresh, defaultSettings())
    const r2 = await healProjectScriptsAt(fresh)
    assert.equal(r2.healed, false)
    assert.ok(!fs.existsSync(path.join(fresh, '.harnessams', 'scripts')), 'no project copy for the packaged root')
  } finally { await fsp.rm(tmp, { recursive: true, force: true }) }
})

test('selfcheck tool surface: action enum carries stop and the runner dispatches it', async () => {
  const ctx = makeHarness({ scenario: {} })
  const def = toolDefinitions(ctx).find((d) => d.name === 'harnessams_selfcheck')
  assert.ok(def, 'selfcheck tool registered')
  assert.deepEqual(def.parameters.action.enum, ['run', 'status', 'stop', 'env', 'save_agentsmd'])
  assert.match(def.description, /"stop" cancels a running self-check/)
  // action=stop without a run_id → 400; unknown action lists the stop branch
  const noId = await runSelfcheckAction(ctx, { sessionId: 's', project: { id: 'w', path: 'D:/proj/x', title: 'X' }, action: 'stop' })
  assert.equal(noId.code, 400)
  const bogus = await runSelfcheckAction(ctx, { sessionId: 's', project: { id: 'w', path: 'D:/proj/x', title: 'X' }, action: 'bogus' })
  assert.match(bogus.error, /run \| status \| stop \| env \| save_agentsmd/)
})
