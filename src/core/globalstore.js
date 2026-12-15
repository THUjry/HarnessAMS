// Plugin-global store (§2.3, 2026-11-25): machine-scope facts that outlive any
// one project. Five tenants:
//   nodes   — the cluster toolchain pins a node MEASURED for any project (a
//             green self-check pins them, see selfcheck.js finalize); the next
//             fresh project on the same node prefills from here, so its
//             AGENTS.md yaml never starts with null pins. Entries also carry
//             the measured remote_python_numpy tri-state (yes / no / fallback
//             — the numpy mode of the interpreter the worker ran under).
//   local   — THIS host's own python facts (local_python_version / _path, and
//             the local_python_numpy tri-state): measured by a self-check's
//             finalize-side probe, remembered here, prefilling fresh projects
//             on the same machine. Null until the first measurement.
//   display — the UI globals; today one: selfcheck_fresh_sec, the freshness
//             window (seconds) the settings-table status cells restore by (a
//             verdict within the window shows its check mark, past it the
//             table says "not self-checked for > N s"; the console page owns
//             the write face).
//   timing  — the runtime cadence and tool timeouts, ALL IN SECONDS:
//             poll_gap_sec / bridge_gap_sec / tick_budget_sec / watch_cap_sec /
//             poll_turn_budget_sec / wait_sec_cap_sec / tool_timeout_sec.
//             Every consumer reads its defaults from here; a hand-edit of the
//             file changes the cadence without restarting the host.
//   progress_remote — the remote progress endpoint knobs: cache_ttl_sec,
//             cache_max, poll_timeout_sec.
// Location: HARNESSAMS_GLOBAL_STORE (tests point it at a tmp file) ->
// (DSH_HOME || ~/.dsh)/harnessams.json — the dsh-ssh.json neighborhood, NOT the
// family workspace (that one is cleanable at any time). Every read is
// fail-open (missing/corrupt = defaults); writes are read-modify-write,
// atomic, idempotent, and small.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite, withFileLock } from '../lib/io.js'
import { dshHome } from '../lib/paths.js'

export const DEFAULT_FRESH_SEC = 1800
const FRESH_SEC_MIN = 1
const FRESH_SEC_MAX = 86400

// Runtime timing defaults (seconds). Every positive finite number accepted;
// an invalid/absent key falls back to its own default without rejecting the
// rest of the section.
export const DEFAULT_TIMING = {
  poll_gap_sec: 5,
  bridge_gap_sec: 1,
  tick_budget_sec: 30,
  watch_cap_sec: 1200,
  poll_turn_budget_sec: 1200,
  wait_sec_cap_sec: 600,
  tool_timeout_sec: 30,
}
const TIMING_KEYS = Object.keys(DEFAULT_TIMING)

export const DEFAULT_PROGRESS_REMOTE = {
  cache_ttl_sec: 4,
  cache_max: 64,
  poll_timeout_sec: 10,
}
const PROGRESS_REMOTE_KEYS = Object.keys(DEFAULT_PROGRESS_REMOTE)

// The numpy tri-state both python-fact fields use (2026-11-25 ruling): "yes"
// the interpreter imports numpy natively, "fallback" it does not but the staged
// numfallback asset imports, "no" neither works (e.g. a python 2 shell where
// even the pure-stdlib fallback has py3 syntax). null = not measured yet.
const NUMPY_STATES = ['yes', 'no', 'fallback']
const numpyState = (v) => (typeof v === 'string' && NUMPY_STATES.includes(v) ? v : null)

function storePath() {
  const env = process.env.HARNESSAMS_GLOBAL_STORE
  if (env) return path.resolve(env)
  return path.join(dshHome(), 'harnessams.json')
}

function emptyStore() {
  return {
    nodes: {},
    local: null,
    display: { selfcheck_fresh_sec: DEFAULT_FRESH_SEC },
    timing: { ...DEFAULT_TIMING },
    progress_remote: { ...DEFAULT_PROGRESS_REMOTE },
  }
}

async function writeStore(store) {
  const p = storePath()
  await fsp.mkdir(path.dirname(p), { recursive: true })
  await atomicWrite(p, JSON.stringify(store, null, 2) + '\n')
}

// The explicitly stored object (no merged defaults) — writers patch only the
// field they own so unset timing / progress_remote keys never leak into the
// file and hand-added keys stay put.
async function readRawObject() {
  try {
    const raw = JSON.parse(await fsp.readFile(storePath(), 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

async function patchRaw(mutator) {
  return withFileLock(storePath(), async () => {
    const raw = await readRawObject()
    const out = mutator(raw)
    await writeStore(raw)
    return out
  })
}

function readPositive(raw, defaults, integer = false) {
  const out = { ...defaults }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of Object.keys(defaults)) {
    const v = Number(raw[key])
    if (!Number.isFinite(v) || v <= 0) continue
    if (integer && !Number.isInteger(v)) continue
    out[key] = v
  }
  return out
}

export async function readGlobalStore() {
  let raw = null
  try {
    raw = JSON.parse(await fsp.readFile(storePath(), 'utf8'))
  } catch {
    return emptyStore() // missing or corrupt — defaults, the next write heals
  }
  const store = emptyStore()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return store
  if (raw.display && typeof raw.display === 'object' && !Array.isArray(raw.display)) {
    const s = Number(raw.display.selfcheck_fresh_sec)
    if (Number.isFinite(s) && s >= FRESH_SEC_MIN && s <= FRESH_SEC_MAX) store.display.selfcheck_fresh_sec = Math.round(s)
  }
  store.timing = readPositive(raw.timing, DEFAULT_TIMING)
  store.progress_remote = readPositive(raw.progress_remote, DEFAULT_PROGRESS_REMOTE, true)
  if (raw.nodes && typeof raw.nodes === 'object' && !Array.isArray(raw.nodes)) {
    for (const [k, v] of Object.entries(raw.nodes)) {
      if (!k || typeof k !== 'string' || !v || typeof v !== 'object') continue
      const str = (x) => (typeof x === 'string' && x.trim() ? x.slice(0, 400) : null)
      store.nodes[k] = {
        remote_python: str(v.remote_python),
        remote_spectre_cmd: str(v.remote_spectre_cmd),
        remote_python_numpy: numpyState(v.remote_python_numpy),
        updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : null,
      }
    }
  }
  if (raw.local && typeof raw.local === 'object' && !Array.isArray(raw.local)) {
    const str = (x) => (typeof x === 'string' && x.trim() ? x.slice(0, 400) : null)
    const v = raw.local
    const facts = {
      local_python_version: str(v.local_python_version),
      local_python_path: str(v.local_python_path),
      local_python_numpy: numpyState(v.local_python_numpy),
      updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : null,
    }
    if (facts.local_python_version || facts.local_python_path || facts.local_python_numpy) store.local = facts
  }
  return store
}

// Runtime timing section (seconds), fail-open defaults for every key.
export async function readTimingConfig() {
  return (await readGlobalStore()).timing
}

// Synchronous variants for plugin start (tool descriptions embed the window
// values at registration); same fail-open defaults.
function readRawSync() {
  try { return JSON.parse(fs.readFileSync(storePath(), 'utf8')) } catch { return null }
}

export function readTimingConfigSync() {
  const raw = readRawSync()
  return readPositive(raw?.timing, DEFAULT_TIMING)
}

export function readProgressRemoteConfigSync() {
  const raw = readRawSync()
  return readPositive(raw?.progress_remote, DEFAULT_PROGRESS_REMOTE, true)
}

// Remote-progress endpoint knobs, fail-open defaults for every key.
export async function readProgressRemoteConfig() {
  return (await readGlobalStore()).progress_remote
}

// The remembered pins for one node key (the dsh-ssh machine_id, or an
// in-cluster hostname). Null when nothing is remembered yet.
export async function getNodePins(nodeKey) {
  if (!nodeKey || typeof nodeKey !== 'string') return null
  const { nodes } = await readGlobalStore()
  const v = nodes[nodeKey]
  if (!v) return null
  return {
    remote_python: v.remote_python,
    remote_spectre_cmd: v.remote_spectre_cmd,
    remote_python_numpy: v.remote_python_numpy,
    updatedAt: v.updatedAt,
  }
}

// Remember what a node runs. The caller states the FULL current pin pair (a
// green run's measurement, or an explicit pin write): null means unpinned for
// that key, and both-null removes the entry — so an explicit clear keeps
// sticking (heal reads this store and never re-fills a cleared key; only a
// later green run re-measures). The measured remote_python_numpy tri-state is
// preserved across a pin write (only a valid yes/no/fallback value overwrites,
// so an explicit pin write cannot erase the last measurement).
export async function updateNodePins(nodeKey, { remote_python, remote_spectre_cmd, remote_python_numpy } = {}) {
  if (!nodeKey || typeof nodeKey !== 'string') return { error: 'node key required' }
  const python = remote_python ?? null
  const spectre = remote_spectre_cmd ?? null
  // read-modify-write under a per-file lock: the atomic write alone still let
  // two concurrent updaters overwrite each other's node entry
  return patchRaw((raw) => {
    const nodes = raw.nodes && typeof raw.nodes === 'object' && !Array.isArray(raw.nodes) ? raw.nodes : null
    if (!python && !spectre) {
      if (nodes?.[nodeKey]) {
        delete nodes[nodeKey]
        if (Object.keys(nodes).length) raw.nodes = nodes
        else delete raw.nodes
      }
      return { ok: true, removed: true }
    }
    const prev = nodes?.[nodeKey]
    raw.nodes = {
      ...(nodes ?? {}),
      [nodeKey]: {
        remote_python: python,
        remote_spectre_cmd: spectre,
        remote_python_numpy: numpyState(remote_python_numpy) ?? prev?.remote_python_numpy ?? null,
        updatedAt: new Date().toISOString(),
      },
    }
    return { ok: true }
  })
}

// This host's remembered python facts (the local_python_* prefill source —
// the field names match the settings keys one-to-one). Null when nothing has
// been measured yet. updateLocalFacts states the full current triple — a null
// field clears that fact (only a fresh measurement refills).
export async function getLocalFacts() {
  const { local } = await readGlobalStore()
  return local
}

export async function updateLocalFacts({ local_python_version, local_python_path, local_python_numpy } = {}) {
  const str = (x) => (typeof x === 'string' && x.trim() ? x.slice(0, 400) : null)
  const facts = {
    local_python_version: str(local_python_version),
    local_python_path: str(local_python_path),
    local_python_numpy: numpyState(local_python_numpy),
    updatedAt: new Date().toISOString(),
  }
  return patchRaw((raw) => {
    if (facts.local_python_version || facts.local_python_path || facts.local_python_numpy) raw.local = facts
    else delete raw.local
    return { ok: true }
  })
}

export async function getFreshSec() {
  return (await readGlobalStore()).display.selfcheck_fresh_sec
}

// selfcheck_fresh_sec (seconds, 1..86400). null clears the explicit field so
// the default applies again (the file stays without the key).
export async function setFreshSec(seconds) {
  if (seconds === null || seconds === undefined) {
    return patchRaw((raw) => {
      if (raw.display && typeof raw.display === 'object' && !Array.isArray(raw.display)) {
        delete raw.display.selfcheck_fresh_sec
        delete raw.display.selfcheck_fresh_min
        if (!Object.keys(raw.display).length) delete raw.display
      }
      return { ok: true, value: DEFAULT_FRESH_SEC, stored: false }
    })
  }
  const s = Number(seconds)
  if (!Number.isFinite(s) || s < FRESH_SEC_MIN || s > FRESH_SEC_MAX) {
    return { error: `selfcheck_fresh_sec must be a number of seconds within ${FRESH_SEC_MIN}..${FRESH_SEC_MAX}` }
  }
  const value = Math.round(s)
  return patchRaw((raw) => {
    const display = raw.display && typeof raw.display === 'object' && !Array.isArray(raw.display) ? raw.display : {}
    delete display.selfcheck_fresh_min
    display.selfcheck_fresh_sec = value
    raw.display = display
    return { ok: true, value, stored: true }
  })
}

// Patch explicit timing / progress_remote entries. null deletes a key (the
// default takes over); values are validated against the section's default
// table. Only touched keys are written — untouched keys stay absent.
async function patchSectionEntries(section, defaults, entries, integerKeys = []) {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return { error: `${section} must be an object of key -> value` }
  }
  const keys = Object.keys(entries)
  if (!keys.length) return { error: `${section} patch is empty` }
  const clean = {}
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) {
      return { error: `unknown ${section} key: ${key}` }
    }
    const val = entries[key]
    if (val === null || val === undefined) { clean[key] = null; continue }
    const n = Number(val)
    if (!Number.isFinite(n) || n <= 0) return { error: `${section}.${key} must be a positive number` }
    if (integerKeys.includes(key) && !Number.isInteger(n)) {
      return { error: `${section}.${key} must be a positive integer` }
    }
    clean[key] = n
  }
  return patchRaw((raw) => {
    const cur = raw[section] && typeof raw[section] === 'object' && !Array.isArray(raw[section]) ? { ...raw[section] } : {}
    for (const [key, val] of Object.entries(clean)) {
      if (val === null) delete cur[key]
      else cur[key] = val
    }
    if (Object.keys(cur).length) raw[section] = cur
    else delete raw[section]
    return { ok: true, [section]: cur }
  })
}

export async function setTimingConfig(entries) {
  return patchSectionEntries('timing', DEFAULT_TIMING, entries)
}

export async function setProgressRemoteConfig(entries) {
  return patchSectionEntries('progress_remote', DEFAULT_PROGRESS_REMOTE, entries, ['cache_max'])
}

// The explicitly stored config (no defaults) for the console form: absent
// values come back null / absent keys so rows render empty until the user sets them.
export async function readStoredConfig() {
  const raw = await readRawObject()
  const out = { selfcheck_fresh_sec: null, timing: {}, progress_remote: {} }
  const d = raw.display && typeof raw.display === 'object' && !Array.isArray(raw.display) ? raw.display.selfcheck_fresh_sec : undefined
  if (Number.isFinite(Number(d)) && Number(d) >= FRESH_SEC_MIN && Number(d) <= FRESH_SEC_MAX) out.selfcheck_fresh_sec = Math.round(Number(d))
  for (const [section, defaults, integerKeys] of [['timing', DEFAULT_TIMING, []], ['progress_remote', DEFAULT_PROGRESS_REMOTE, ['cache_max']]]) {
    const src = raw[section]
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue
    for (const key of Object.keys(defaults)) {
      if (!(key in src)) continue
      const n = Number(src[key])
      if (!Number.isFinite(n) || n <= 0) continue
      if (integerKeys.includes(key) && !Number.isInteger(n)) continue
      out[section][key] = n
    }
  }
  return out
}
