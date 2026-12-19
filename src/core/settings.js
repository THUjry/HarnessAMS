// Per-project workspace config — the SINGLE config file (2026-11-19, §2.1):
// <workspace>/.harnessams/workspace_config.json. It replaces both the retired
// project_settings.json and the retired family harnessams.json, and carries two
// sections:
//   workspace — install/env facts (worker scripts root, plotly seed + url,
//     trash dir). Not a UI surface: laid down once with resolved defaults at
//     file creation and hand-edited only; every key still has a runtime
//     default so a missing or partial section fails open.
//   settings  — the run settings the Overview table stages + confirms through
//     the harnessams_selfcheck tool (working environment / scheduler / machine /
//     remote_root / selfcheck_remote_dir / simulator, the cluster toolchain
//     pins remote_python + remote_spectre_cmd, §7.1) plus the MEASURED python
//     facts: local_python_version/_path and the local_python_numpy /
//     remote_python_numpy tri-states (yes / no / fallback — §6.2,
//     2026-11-25). The facts are null until a green self-check measures them;
//     global-store memory prefills fresh projects.
//     The remote root now lives HERE
//     (settings.remote_root), not in a family map — the project is the single
//     authority, so UI / config file / AGENTS.md can never disagree.
// Project anchoring (§2.1): there is NO findProjectRoot walk-up anymore —
// every consumer resolves the project from the calling SESSION (or an explicit
// project argument) and reads this file at that root; resolveWorkspacePathsAt
// resolves the workspace section's relative keys against a GIVEN root.
// Per-session check params are NOT here (§2.2: sessions.json carries the
// confirmed table; checkparams.js reads the project fallback file).
// (covered by tests/selfcheck.test.mjs, tests/server.test.mjs, tests/agentsmd.test.mjs)
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ensureAgentsMdTemplate } from './agentsmd.js'
import { getNodePins, getLocalFacts } from './globalstore.js'
import { PKG_ROOT } from '../lib/paths.js'
import { atomicWrite, parseJsonBom } from '../lib/io.js'
import limits from '../limits.js'

const STORE_DIR = '.harnessams'
const CONFIG_FILE = 'workspace_config.json'

const ENUMS = {
  cluster_env: ['in-cluster', 'out-of-cluster'],
  // the three schedules; what each one means follows cluster_env — the
  // six-form table below (SCHEDULE_FORMS)
  scheduler: ['lsf', 'ssh', 'local'],
  simulator: ['spectre', 'none'],
  selfcheck_end_action: ['inject', 'session'],
  local_python_numpy: ['yes', 'no', 'fallback'],
  remote_python_numpy: ['yes', 'no', 'fallback'],
}

// The numpy tri-state fields and their legal values (§6.2): "yes" the
// interpreter imports numpy natively; "fallback" it does not but the staged
// numfallback asset imports (the pure-stdlib shim); "no" neither works (a
// python 2 shell where even the fallback has py3 syntax). null = unmeasured.
export const NUMPY_KEYS = ['local_python_numpy', 'remote_python_numpy']
export const NUMPY_STATES = ENUMS.local_python_numpy

// Every MEASURED python-fact settings key (loose validation — these are facts,
// not configurable knobs; the AGENTS.md reconcile map validates them the same
// way, but with Windows-legal paths rather than the POSIX pin rules).
export const PY_FACT_KEYS = ['local_python_version', 'local_python_path', ...NUMPY_KEYS]

// Stricter shared helper for the loose string facts (also used by the
// AGENTS.md reconcile): non-empty trimmed string, <=limits.max_string_chars, no control
// characters; null/'' → null.
function normalizeLooseFact(value, key) {
  if (value == null || value === '') return { value: null, error: null }
  if (typeof value !== 'string' || !value.trim()) {
    return { value: null, error: `${key} must be a non-empty string or null` }
  }
  const norm = value.trim()
  if (norm.length > limits.max_string_chars) return { value: null, error: `${key} too long (max ${limits.max_string_chars} chars)` }
  if (/[\u0000-\u001F]/.test(norm)) return { value: null, error: `${key} must not contain control characters (it renders into the AGENTS.md yaml)` }
  return { value: norm, error: null }
}

export function defaultSettings() {
  return {
    cluster_env: 'out-of-cluster',
    machine_id: null,
    remote_root: null,
    // the self-check's remote artifact dir (renamed 2026-11-25 from remote_dir:
    // the name collided with batch_submit's remote_dir ARG — the batch output
    // dir it auto-names under remote_root, a different thing)
    selfcheck_remote_dir: '.harnessams/selfcheck',
    // 2026-11-29: what a FAILED self-check does with its diagnosis prompt.
    // 'inject' delivers it into the session that STARTED the run (any launch
    // button — both share one startRun funnel — or the in-chat tool call; the
    // run records that sessionId); 'session' spawns a fresh diagnosis session
    // (the behavior before the key existed).
    selfcheck_end_action: 'session',
    scheduler: 'lsf',
    simulator: 'spectre',
    // cluster toolchain pins (§7.1): absolute paths to the executables the
    // batch channel runs on the cluster side; null = unpinned, the bare
    // defaults apply (python3 / spectre on PATH)
    remote_python: null,
    remote_spectre_cmd: null,
    // MEASURED python facts (§6.2, 2026-11-25): local_* describe THIS host's
    // python as the SmartAnaSim plugin resolves it (read at self-check
    // finalize, remembered plugin-globally so a fresh project prefills);
    // remote_python_numpy describes the interpreter the worker ran under
    // (worker telemetry on a green run). null = not measured yet; the numpy
    // fields are the yes/no/fallback tri-state.
    local_python_version: null,
    local_python_path: null,
    local_python_numpy: null,
    remote_python_numpy: null,
  }
}

// ---- workspace section: resolved defaults at creation -----------------------
// sim_scripts_dir points at the SmartAnaSim scripts tree (the worker source for
// batch_submit). The two shipped layouts nest this package one level apart, so
// the sibling sits at a different DEPTH in each:
//   dev checkout — PKG_ROOT is <repo>/HarnessAMS/src, so the sibling repo
//                  HarnessAMS-SmartAnaSim is TWO levels up;
//   installed    — PKG_ROOT is <profile>/node_modules/dsh-harnessams, so the
//                  sibling package dsh-harnessams-smart-ana-sim (the real npm
//                  name — an earlier "dsh-harnessams-sim" probe never matched)
//                  is ONE level up, not two.
// Probing one depth for both names misses the installed sibling entirely (the
// probe lands on <profile>/ instead of node_modules). Both depths are offered,
// the layout's own shape first; a candidate only counts as a scripts root when
// it carries the batch worker (a bare directory can be a stale-layout
// leftover), and the first candidate is the hand-editable default when none is
// usable. Note path.join folds '..' away, hence the explicit parents.
function isInstalledLayout(pkgRoot) {
  return path.basename(path.dirname(pkgRoot)) === 'node_modules'
}

export function packagedScriptsCandidates(pkgRoot = PKG_ROOT) {
  const dev = path.join(pkgRoot, '..', '..', 'HarnessAMS-SmartAnaSim', 'scripts')
  const installed = path.join(pkgRoot, '..', 'dsh-harnessams-smart-ana-sim', 'scripts')
  return isInstalledLayout(pkgRoot) ? [installed, dev] : [dev, installed]
}

// The batch channel's worker entry: the file every usable scripts root must
// carry. Root resolution validates THIS file, not just the directory — a stale
// install path can leave a directory behind while the worker moved with the
// package.
export const SIM_WORKER_REL = 'spectre/spectre_sweep_worker.py'

export function isUsableScriptsRoot(root) {
  if (typeof root !== 'string' || !root) return false
  try {
    return fs.statSync(path.join(path.resolve(root), ...SIM_WORKER_REL.split('/'))).isFile()
  } catch { return false }
}

export function defaultSimScriptsDir() {
  const candidates = packagedScriptsCandidates()
  for (const c of candidates) {
    if (isUsableScriptsRoot(c)) return path.resolve(c)
  }
  return path.resolve(candidates[0])
}

// Root choice, pure (the tests exercise it with a fixture package layout):
// a usable configured root wins; otherwise the first usable packaged
// candidate stands in; otherwise the configured root comes back unchanged so
// the consumer fails loud with the actionable guidance. `fallback` marks the
// stand-in for the callers that warn.
export function chooseScriptsRoot(configured, candidates) {
  const dir = path.resolve(String(configured))
  if (isUsableScriptsRoot(dir)) return { root: dir, fallback: false }
  for (const c of candidates) {
    if (isUsableScriptsRoot(c)) return { root: path.resolve(c), fallback: true }
  }
  return { root: dir, fallback: false }
}

// The CONFIGURED root (HARNESSAMS_SIM_SCRIPTS_DIR -> workspace.sim_scripts_dir)
// without any stand-in. The lazy healer needs this raw value: it decides
// whether the configured root is the project's own .harnessams tree, a
// decision a fallback would erase. `workspacePath` IS the project root (no
// walk-up, §2.1).
export function configuredScriptsSource(workspacePath) {
  const env = process.env.HARNESSAMS_SIM_SCRIPTS_DIR
  if (env) return path.resolve(env)
  return resolveWorkspacePathsAt(workspacePath).sim_scripts_dir
}

// Source root for the scripts tree consumers (the batch channel's uploads,
// the numfallback probe): the configured root when it carries the worker, else
// a usable packaged candidate (a config written under an older install layout
// must not wedge the tools). The env override stays absolute — an explicit
// HARNESSAMS_SIM_SCRIPTS_DIR never silently falls back (tests/custom trees).
// `info` carries `configured` + `fallback` so callers can warn.
export function resolveScriptsSourceInfo(workspacePath) {
  const configured = configuredScriptsSource(workspacePath)
  if (process.env.HARNESSAMS_SIM_SCRIPTS_DIR) {
    return { root: configured, configured, fallback: false, source: 'env' }
  }
  const choice = chooseScriptsRoot(configured, packagedScriptsCandidates())
  return { root: choice.root, configured, fallback: choice.fallback, source: 'config' }
}

export function resolveScriptsSource(workspacePath) {
  return resolveScriptsSourceInfo(workspacePath).root
}

export function defaultWorkspaceSection() {
  return {
    sim_scripts_dir: defaultSimScriptsDir(),
    trash_dir: '.harnessams/trash',
  }
}

// Workspace keys the file may carry BEYOND the defaults (2026-11-26 ruling):
// known so a present value survives every parseConfig rewrite, but never
// default-filled. plotly_url — the project-copy declaration — enters the file
// only after a successful seed-on-open copy (declarePlotlyUrl) or as a
// hand-edited expert override; plotly_asset — the seed-source override, an
// absolute path — is hand-edit only, since writing the package location by
// default would pin a stale install as the refresh source. Absent values are
// fine downstream: the report HEAD defaults to the same-origin package route
// and seeding falls back to the packaged copy.
const OPTIONAL_WORKSPACE_KEYS = ['plotly_asset', 'plotly_url']

// The plotly_url declaration declarePlotlyUrl writes after a successful
// seed: the seeded copy's location, project-relative.
const DEFAULT_PLOTLY_URL = '.harnessams/assets/plotly.min.js'

// ---- file location -----------------------------------------------------------

export function configPath(workspacePath) {
  return path.join(workspacePath, STORE_DIR, CONFIG_FILE)
}

// ---- read/normalize ----------------------------------------------------------

function parseConfig(raw) {
  const workspace = defaultWorkspaceSection()
  const settings = defaultSettings()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: { version: 1, workspace, settings }, defaults: true }
  }
  const wsIn = raw.workspace
  if (wsIn && typeof wsIn === 'object' && !Array.isArray(wsIn)) {
    for (const k of [...Object.keys(workspace), ...OPTIONAL_WORKSPACE_KEYS]) {
      const v = wsIn[k]
      if (typeof v === 'string' && v.trim()) workspace[k] = v.trim()
    }
  }
  const sIn = raw.settings
  if (sIn && typeof sIn === 'object' && !Array.isArray(sIn)) {
    for (const k of Object.keys(settings)) {
      const v = sIn[k]
      if (k === 'machine_id') {
        if (typeof v === 'string' && v.trim()) settings.machine_id = v.trim().slice(0, 120)
      } else if (k === 'remote_root') {
        if (typeof v === 'string' && v.trim()) settings.remote_root = v.trim().replace(/\\/g, '/')
      } else if (k === 'selfcheck_remote_dir') {
        if (typeof v === 'string' && v.trim()) settings.selfcheck_remote_dir = v.trim().replace(/\\/g, '/')
      } else if (PIN_KEYS.includes(k)) {
        // an invalid stored pin (hand-edited) reads as unpinned — the same
        // fail-open every other key gets
        settings[k] = normalizePin(v, k).value
      } else if (k === 'local_python_version' || k === 'local_python_path') {
        // measured facts: same fail-open (invalid reads as unmeasured)
        settings[k] = normalizeLooseFact(v, k).value
      } else if (ENUMS[k] && ENUMS[k].includes(v)) {
        settings[k] = v
      }
    }
    // legacy configs wrote the self-check dir as remote_dir (renamed 2026-11-25
    // to end the collision with the batch_submit remote_dir ARG): migrate on
    // read, fail-open like every other key — the next write persists the new key
    if (sIn.selfcheck_remote_dir === undefined
      && typeof sIn.remote_dir === 'string' && sIn.remote_dir.trim()) {
      settings.selfcheck_remote_dir = sIn.remote_dir.trim().replace(/\\/g, '/')
    }
  }
  return { config: { version: 1, workspace, settings } }
}

// A missing file is the defaults, not an error (fresh project, first write
// pending); a corrupt file throws — silently resetting settings would be worse.
// Returns { config, defaults? }.
export async function readConfig(workspacePath) {
  let raw = null
  try {
    raw = parseJsonBom(await fsp.readFile(configPath(workspacePath), 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  return parseConfig(raw)
}

export function readConfigSync(workspacePath) {
  let raw = null
  try {
    raw = parseJsonBom(fs.readFileSync(configPath(workspacePath), 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  return parseConfig(raw)
}

export async function readSettings(workspacePath) {
  const { config } = await readConfig(workspacePath)
  return { settings: config.settings }
}

// Settings at a KNOWN project root, synchronously (the batch tools' setup is
// synchronous). No walk-up (§2.1): the caller resolved the project from the
// calling session (or an explicit project argument). A missing or corrupt file
// = the defaults (out-of-cluster, lsf).
export function readSettingsAt(projectRoot) {
  const base = path.resolve(String(projectRoot ?? '.'))
  try {
    return readConfigSync(base).config.settings
  } catch {
    return defaultSettings()
  }
}

// ---- the six working forms ---------------------------------------------------
//
// cluster_env × scheduler is the WHOLE working form — there is no separate
// run-mode setting. ONE table says what each form is, and every consumer reads
// it here: validateSettings (the cross-key rule), the self-check (which chain
// runs, which prerequisites the start needs), the batch tools (the one form
// that runs on this host). The browser half cannot import this module and
// mirrors the two row-visibility predicates it needs.
//   chain  — which self-check chain runs: `local` = everything on THIS DSH
//            host (the run directory is the truth, no remote root); `remote` =
//            staged under remote_root and monitored there.
//   machine — the form targets a dsh-ssh host (machine_id required).
//   root    — the form stages under remote_root (remote_root required).
// What the three schedules mean per environment:
//   local — in-cluster: a detached worker spawned on THIS host; out-of-cluster:
//           the same detached launch as ssh, straight on the login node (the
//           remote single machine — no queue, no second hop).
//   ssh   — a detached launch on another node (in-cluster over plain ssh,
//           out-of-cluster through the dsh-ssh jump chain).
//   lsf   — bsub, on this host in-cluster, through the ssh node out-of-cluster.
export const SCHEDULE_FORMS = {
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
}

// The form a settings object selects. Null only for a value outside the two
// enums — the per-key validation reports those before any consumer gets here.
export function scheduleForm(settings) {
  return SCHEDULE_FORMS[settings?.cluster_env]?.[settings?.scheduler] ?? null
}

// The same lookup for a (cluster_env, scheduler) pair — the batch tools take
// the schedule from the CALL (the tool argument), not from the settings.
// (covered by tests/selfcheck.test.mjs — the six cells and the cross-key rule)
export function scheduleFormOf(clusterEnv, scheduler) {
  return SCHEDULE_FORMS[clusterEnv]?.[scheduler] ?? null
}

// Resolve the workspace section's path keys against a GIVEN project root
// (relative values like ".harnessams/trash" are project-relative by design —
// the caller passes the session-resolved project root; no ancestor walk).
// plotly_url is passed through unresolved — its classification (URL vs local
// path) is the report renderer's business. Sync — the consumers (batch/trash)
// are synchronous call sites.
export function resolveWorkspacePathsAt(projectRoot) {
  const base = path.resolve(String(projectRoot ?? '.'))
  let ws = defaultWorkspaceSection()
  try {
    const { config } = readConfigSync(base)
    ws = config.workspace
  } catch { /* corrupt or missing — defaults already in place */ }
  return {
    root: base,
    sim_scripts_dir: path.isAbsolute(ws.sim_scripts_dir) ? ws.sim_scripts_dir : path.resolve(base, ws.sim_scripts_dir),
    plotly_asset: typeof ws.plotly_asset === 'string' && ws.plotly_asset
      ? (path.isAbsolute(ws.plotly_asset) ? ws.plotly_asset : path.resolve(base, ws.plotly_asset))
      : null,
    plotly_url: typeof ws.plotly_url === 'string' ? ws.plotly_url : '',
    trash_dir: path.isAbsolute(ws.trash_dir) ? ws.trash_dir : path.resolve(base, ws.trash_dir),
  }
}

// The trash folder ships with a fresh project (the default tasks address it
// from minute one). Best-effort by design: an unwritable configured location
// never blocks the creating write — the first trash operation still creates
// the folder lazily.
export async function ensureTrashDir(workspacePath) {
  try {
    await fsp.mkdir(resolveWorkspacePathsAt(workspacePath).trash_dir, { recursive: true })
  } catch { /* unwritable — the lazy creation on first trash stands */ }
}

// ---- cluster toolchain pins (§7.1) --------------------------------------------
//
// remote_python / remote_spectre_cmd name the executables the batch channel
// runs on the cluster side by ABSOLUTE path (a green self-check measures and
// pins them; the harnessams-setup skill takes over when it cannot decide);
// null = unpinned, the bare defaults apply (python3 /
// spectre on PATH). ONE normalizer guards every face — settings file, tool
// argument, UI row — because the value is joined into a remote command line:
// absolute POSIX path to the executable FILE, ASCII, no whitespace or shell
// characters, no "..". A bare name is refused with guidance: it resolves
// through whatever PATH the startup chain left behind. Returns
// { value, error } — value is null whenever error is set.
// (covered by tests/selfcheck.test.mjs — pin validation and partial-write merge)

export const PIN_KEYS = ['remote_python', 'remote_spectre_cmd']

export function normalizePin(value, key) {
  if (value == null || value === '') return { value: null, error: null }
  if (typeof value !== 'string' || !value.trim()) {
    return { value: null, error: `${key} must be an absolute path to the executable, or null` }
  }
  const norm = value.trim().replace(/\\/g, '/')
  if (!norm.startsWith('/')) {
    return { value: null, error: `${key} must be an ABSOLUTE path to the executable (starts with "/"), not the bare name `
      + `${JSON.stringify(norm)}: a bare name resolves through whatever PATH the shell startup chain left behind — `
      + 'omit it (null keeps the default) or run the harnessams-setup skill to verify and pin the real path' }
  }
  if (norm.length > limits.max_string_chars) return { value: null, error: `${key} too long (max ${limits.max_string_chars} chars)` }
  if (norm.split('/').includes('..')) return { value: null, error: `${key} must not contain ".."` }
  if (norm.endsWith('/') || !/^\/[A-Za-z0-9._+@/-]+$/.test(norm)) {
    return { value: null, error: `${key} must name the executable file — absolute, ASCII, no spaces or shell characters `
      + `(it is joined into a remote command line): ${JSON.stringify(norm)}` }
  }
  return { value: norm, error: null }
}

// ---- validate + write --------------------------------------------------------

// Context-free per-key validation for ONE value (§2.3, 2026-11-25): the
// single authority validateSettings loops over, and the AGENTS.md reconcile
// (reconcile.js) reuses to validate one hand-edited yaml row before adopting
// it. Nullable keys accept null/'' → { value: null }; NO cross-key coupling —
// the whole-object validateSettings call owns the coupling rules, so the
// reconcile can adopt a pair of rows that only make sense together.
export function validateSettingValue(key, value) {
  if (key === 'machine_id') {
    if (value == null || value === '') return { value: null, error: null }
    if (typeof value !== 'string' || !value.trim()) {
      return { value: null, error: 'machine_id must be a non-empty string or null' }
    }
    return { value: value.trim().slice(0, 120), error: null }
  }
  if (key === 'remote_root') {
    if (value == null || value === '') return { value: null, error: null }
    if (typeof value !== 'string' || !value.trim()) {
      return { value: null, error: 'remote_root must be a non-empty string or null' }
    }
    const norm = value.trim().replace(/\\/g, '/')
    if (!norm.startsWith('/')) return { value: null, error: 'remote_root must be an absolute remote path (starts with "/")' }
    if (norm.length > limits.max_string_chars) return { value: null, error: `remote_root too long (max ${limits.max_string_chars} chars)` }
    if (norm.split('/').includes('..')) return { value: null, error: 'remote_root must not contain ".."' }
    return { value: norm.replace(/\/+$/, '') || '/', error: null }
  }
  if (key === 'selfcheck_remote_dir') {
    if (typeof value !== 'string' || !value.trim()) {
      return { value: null, error: 'selfcheck_remote_dir is required (a path relative to remote_root, or absolute)' }
    }
    const norm = value.trim().replace(/\\/g, '/')
    if (norm.length > limits.max_string_chars) return { value: null, error: `selfcheck_remote_dir too long (max ${limits.max_string_chars} chars)` }
    if (norm.split('/').includes('..')) return { value: null, error: 'selfcheck_remote_dir must not contain ".."' }
    return { value: norm, error: null }
  }
  if (PIN_KEYS.includes(key)) return normalizePin(value, key)
  if (key === 'local_python_version' || key === 'local_python_path') return normalizeLooseFact(value, key)
  if (ENUMS[key]) {
    if (NUMPY_KEYS.includes(key) && (value == null || value === '')) return { value: null, error: null }
    if (!ENUMS[key].includes(value)) {
      const orNull = NUMPY_KEYS.includes(key) ? ' (or null — not measured yet)' : ''
      return { value: null, error: `${key} must be one of: ${ENUMS[key].join(', ')}${orNull}` }
    }
    return { value, error: null }
  }
  return { value: null, error: `unknown settings key: ${key}` }
}

// Validate a full settings object (the tool `settings` param after the partial
// merge, or a staged table confirm). remote_root: absolute POSIX path fencing
// selfcheck_remote_dir (resolveRemoteDir re-fences at use time); ".." rejected here.
// The cross-key rule IS the six-form table (SCHEDULE_FORMS): a form that
// targets a machine requires machine_id, a form on the remote chain requires
// remote_root. Per-key rules come from validateSettingValue (single
// authority); the coupling check below is this function's own.
export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'settings must be an object' }
  }
  const out = {}
  for (const k of Object.keys(defaultSettings())) {
    const r = validateSettingValue(k, input[k])
    if (r.error) return { error: r.error }
    out[k] = r.value
  }
  const form = scheduleForm(out)
  if (!form) return { error: `no working form for cluster_env=${out.cluster_env} + scheduler=${out.scheduler}` }
  const named = `cluster_env=${out.cluster_env} + scheduler=${out.scheduler}`
  if (form.machine && !out.machine_id) {
    return { error: `machine_id is required for ${named} (pick a dsh-ssh host alias)` }
  }
  if (form.root && !out.remote_root) {
    return { error: `remote_root is required for ${named} (the absolute remote path that fences selfcheck_remote_dir)` }
  }
  return { settings: out }
}

// Project storage initialization (POST /api/project-init at sidebar-open is
// the primary timing, the fresh writeSettings path and the self-check start
// are backstops). Idempotent: the AGENTS.md template lands only while
// missing. Since 2026-11-26 there is NO script staging and NO sim_scripts_dir
// flip here anymore (the package-path-first policy, §3.6): a
// fresh config keeps the packaged default root (the SmartAnaSim sibling in
// either layout), .harnessams/scripts copies exist only where a config
// explicitly points at one (the legacy flipped projects, a hand-set root —
// healed lazily by the self-check's conditional stager), and the fresh-init
// asymmetry the 2026-11-25 wave fixed is gone with the staging itself.
export async function initProjectStorage(workspacePath, { settings } = {}) {
  const dir = path.join(workspacePath, STORE_DIR)
  const finalPath = configPath(workspacePath)
  const fresh = !fs.existsSync(dir)
  // the config FILE is the write trigger, not the .harnessams dir: a
  // session-config write creates the dir (and the AGENTS.md template) without
  // a config — init still lays the defaults down for that shape (the
  // 2026-11-25 asymmetry fix, minus the staging/flip it used to ride)
  const configMissing = !fs.existsSync(finalPath)
  const cur = await readConfig(workspacePath)
  await fsp.mkdir(dir, { recursive: true })
  if (fresh) {
    // Measured local python facts prefill from the plugin-global memory
    // (§2.3): the local_node_* rows render from process either way (dsh runs
    // on node — always available, filled at establishment), the python rows
    // PERSIST here, honestly null when this machine was never measured. Pins
    // stay null on a fresh config (no machine to attribute them to yet; the
    // project-init heal fills them from node memory when machine_id is set).
    try {
      const facts = await getLocalFacts()
      if (facts) {
        for (const k of ['local_python_version', 'local_python_path', 'local_python_numpy']) {
          if (cur.config.settings[k] == null && facts[k] != null) cur.config.settings[k] = facts[k]
        }
      }
    } catch { /* memory unreadable — the honest nulls stand */ }
    // The template renders the settings about to be WRITTEN when the caller
    // states them (writeSettings' fresh path) — a template carrying the
    // pre-write defaults would read as a divergent hand-edit at the next
    // reconcile (§2.3).
    await ensureAgentsMdTemplate(workspacePath, { settings: settings ?? cur.config.settings })
    await ensureTrashDir(workspacePath)
  }
  if (configMissing) {
    await atomicWrite(finalPath, JSON.stringify({ version: 1, workspace: cur.config.workspace, settings: cur.config.settings }, null, 2) + '\n')
  }
  return { fresh }
}

// Read-modify-write of the settings section only — the workspace section
// survives untouched. Fresh file: workspace defaults are laid down (script
// dir and trash dir; the plotly fields stay out until a seed declares them,
// see declarePlotlyUrl) and the AGENTS.md config-table template rides the
// .harnessams creation moment. Since 2026-11-26 nothing else is staged: the
// workspace default for sim_scripts_dir stays the packaged root (the
// SmartAnaSim scripts tree), and only an explicit project-local value keeps
// a project copy meaningful (the self-check's lazy healer owns that case).
export async function writeSettings(workspacePath, settings) {
  const dir = path.join(workspacePath, STORE_DIR)
  const finalPath = configPath(workspacePath)
  const fresh = !fs.existsSync(dir)
  if (fresh) await initProjectStorage(workspacePath, { settings })
  const cur = await readConfig(workspacePath)
  // Surgical on the RAW file: parseConfig only knows the declared keys, so
  // rebuilding from it dropped unknown top-level/workspace keys the user had
  // put there (the sibling declarePlotlyUrl already did it this way).
  let base = {}
  try {
    const raw = parseJsonBom(await fsp.readFile(finalPath, 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) base = raw
  } catch { /* missing or corrupt — the normalized shape below stands */ }
  const ws = base.workspace && typeof base.workspace === 'object' && !Array.isArray(base.workspace)
    ? base.workspace
    : cur.config.workspace
  await fsp.mkdir(dir, { recursive: true })
  await atomicWrite(finalPath, JSON.stringify({
    ...base,
    version: typeof base.version === 'number' ? base.version : 1,
    workspace: ws,
    settings,
  }, null, 2) + '\n')
  return settings
}

// ---- plotly declaration (seed-on-open policy, 2026-11-26 ruling) -------------
//
// The workspace section carries no plotly fields until they mean something:
// once a seed-on-open copy exists at the default target, this adds the
// plotly_url declaration so the config states where the copy lives. The
// write is SURGICAL on the raw JSON — a present value (default, custom
// local, http(s)) is never touched, unknown keys survive (parseConfig would
// drop them), and the settings section round-trips verbatim. A missing file
// becomes the minimal { version, workspace, settings } shape. IO errors
// propagate; the caller (the open-local route) fail-opens.
export async function declarePlotlyUrl(workspacePath) {
  const file = configPath(workspacePath)
  let raw = null
  try {
    raw = parseJsonBom(await fsp.readFile(file, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const wsIn = base.workspace && typeof base.workspace === 'object' && !Array.isArray(base.workspace)
    ? base.workspace
    : null
  if (wsIn && typeof wsIn.plotly_url === 'string' && wsIn.plotly_url.trim()) {
    return { added: false, reason: 'already declared' }
  }
  const out = { ...base, version: typeof base.version === 'number' ? base.version : 1 }
  out.workspace = { ...(wsIn ?? {}), plotly_url: DEFAULT_PLOTLY_URL }
  if (out.settings === undefined) out.settings = {}
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await atomicWrite(file, JSON.stringify(out, null, 2) + '\n')
  return { added: true, path: file }
}

// Prefill NULL settings fields from the plugin-global memories (§2.3, widened
// §2.3): a node measured for any earlier project heals a project on the same
// machine (the toolchain pins plus the measured remote_python_numpy tri-state
// — machine-scoped, machine_id required); THIS host's remembered python facts
// heal the local_python_* fields (host-scoped, no machine needed). Only NULL
// fields are healed — an explicit value always wins, and a remembered
// null/cleared key never refills (only a later green run re-measures). The
// AGENTS.md reconcile (reconcile.js) runs BEFORE this at each write entry so a
// hand-edited yaml value beats the memory. Returns the (possibly healed)
// settings.
export async function healFromGlobalMemory(workspacePath) {
  let settings
  try {
    ({ settings } = await readSettings(workspacePath))
  } catch (e) {
    return { error: `workspace_config.json unreadable: ${e?.message ?? e}` }
  }
  const patch = {}
  const needNode = [...PIN_KEYS, 'remote_python_numpy'].filter((k) => settings[k] == null)
  if (needNode.length && settings.machine_id) {
    const pins = await getNodePins(settings.machine_id)
    if (pins) for (const k of needNode) if (pins[k]) patch[k] = pins[k]
  }
  const needLocal = ['local_python_version', 'local_python_path', 'local_python_numpy']
    .filter((k) => settings[k] == null)
  if (needLocal.length) {
    const facts = await getLocalFacts()
    if (facts) for (const k of needLocal) if (facts[k]) patch[k] = facts[k]
  }
  if (!Object.keys(patch).length) return { settings }
  const v = validateSettings({ ...settings, ...patch })
  if (v.error) return { settings } // a remembered fact that stopped validating: keep nulls, no error
  await writeSettings(workspacePath, v.settings)
  return { settings: v.settings, healed: Object.keys(patch) }
}
