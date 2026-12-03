// Per-project automation store + runner (phase-2 automation feature). Two
// artifacts under <workspace>/.harnessams/:
//   automation.json — the task list: entries { key, name, description,
//     created_at, updated_at, created_by_session, files, mode, auto_analysis },
//     where `files` is an ORDERED list of command-file names (the run order),
//     `mode` picks the execution channel ('remote', the default, or 'local'),
//     and `auto_analysis` opts a failed run into an automatic diagnosis
//     session (2026-11-29).
//   automation/     — the SHARED command library: plain .txt files, FLAT,
//     deliberately decoupled from tasks — one file may back several tasks
//     (cross-task reuse), and a task's `files` list is just references.
// The store follows the sessions.json discipline (D-003): versionless, LENIENT
// read (invalid entries / command names / mode values skipped or defaulted
// with surfaced warnings, unknown fields ride through), STRICT write (the
// entry being written is fully validated; the merge base is the lenient view
// so a skipped entry self-heals off disk on the next write).
// The automation key is minted at creation: the creating session's id (a
// delegated subagent resolves to its topmost user-visible ancestor,
// src/subagent.js — D-003) plus a yymmddhhmmss local stamp; a same-second
// collision gets a numeric suffix.
// Running is stateless ON DISK: no run records ever land in automation.json —
// the last run's status/result lives in PROCESS MEMORY only (RUN_MEMORY
// below; a host restart clears it, a page reload does not). A run reads the
// entry, reads each command file FROM DISK at run time (an
// edited library file needs no re-registration) and executes them
// SEQUENTIALLY in registration order. The channel follows the entry's mode:
//   remote — each file is a shell script through the dsh-ssh exec funnel
//     (channel/remote.js execRemote) on the project's settings.machine_id;
//   local — each non-comment line is ONE tool call, `toolName {json}`,
//     dispatched through the registered tool surface (ctx.tools via callTool)
//     on THIS host, no ssh wrapper; a tool that declares a `project`
//     parameter gets the running task's project path injected so library
//     files stay machine-independent.
// Both the sidebar's POST /api/automation/run and the run_automation tool
// land here. Abort follows the channel contract: the caller's signal races
// each call and rides the batch input (remote: KILL + channel close
// best-effort, an aborted command may orphan — D-004; local: an aborted race
// means the tool call may or may not have taken effect). Post-run: the result
// payload feeds RUN_MEMORY (the sidebar status column and its detail dialog
// read it); a FAILED run of an auto_analysis task consumes the reserved seam —
// a diagnosis session spawns automatically (analyzeAutomation below); the
// running entry carries live file-position progress for the dialog and the
// progress-analysis prompt.
// A command file longer than OVERSIZE_LINES warns wherever its content is
// surfaced (config results, run results, the list view): heavy material
// belongs on the server, referenced by path, not carried through every run.
// A fresh project seeds one demo task (ensureDefaultAutomation) so the list
// is never empty out of the box.
// (covered by tests/automation.test.mjs)
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { parseJsonBom, atomicWrite } from '../lib/io.js'
import { readSettingsAt, ensureTrashDir } from './settings.js'
import { ensureAgentsMdTemplate } from './agentsmd.js'
import { execRemote, callTool } from '../channel/remote.js'
import { createDiagnosisSession } from './diagnose.js'

const STORE_DIR = '.harnessams'
const AUTOMATION_FILE = 'automation.json'
const COMMAND_DIR_NAME = 'automation'

const MAX_NAME = 80
const MAX_DESC = 2000
const MAX_COMMANDS = 64
const MAX_CONTENT = 100_000
// per-command remote budget: execRemote turns it into `timeout -s KILL <N>s
// sh -c <command>` remotely, so exit 137 = the deadline, not a failure
const COMMAND_TIMEOUT_MS = 120_000
// stdout/stderr kept per result (the payload rides tool results and the
// sidebar's run dialog — megabyte dumps help nobody)
const MAX_OUTPUT = 20_000
// analysis-prompt caps (buildAutomationPrompt): entries and per-field text —
// the same size discipline diagnose.js applies to the self-check prompt
const MAX_PROMPT_ENTRIES = 12
const MAX_PROMPT_TEXT = 1500
// A command file over this many lines warns: its content rides every run, so
// heavy material belongs on the server and the file just references it.
const OVERSIZE_LINES = 50
// The bundled skill that documents the upload-heavy-content-to-the-server
// workflow (src/skills/automation). A name landing here appends
// "see the <name> skill" to the oversize warning.
const HEAVY_COMMAND_SKILL = 'automation'

// One command .txt name: a single printable-ASCII segment ending in .txt.
// The library is FLAT under .harnessams/automation/ — no subdirectories, no
// traversal: the name is both the reference key and the file name.
const COMMAND_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.txt$/

// Automation key: creating session id (SESSION_ID_RE shape) + 12-digit stamp
// + optional numeric collision suffix.
const KEY_RE = /^[\w-]{6,160}$/

const ENTRY_KNOWN = new Set(['key', 'name', 'description', 'created_at', 'updated_at', 'created_by_session', 'files', 'mode', 'auto_analysis'])

// Line count of a command file's content (CRLF/CR fold to LF first — the same
// fold the runner applies before executing).
function commandLineCount(content) {
  const folded = String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n$/, '')
  return folded.length === 0 ? 0 : folded.split('\n').length
}

// The >OVERSIZE_LINES warning text: heavy content should live on the server,
// the command file referencing it by path.
function oversizeWarning(name, lines) {
  return `command file ${name} is ${lines} lines (> ${OVERSIZE_LINES}) — prefer uploading heavy `
    + `content to the server and referencing it by path`
    + (HEAVY_COMMAND_SKILL ? ` (see the ${HEAVY_COMMAND_SKILL} skill)` : '')
}

// ---- file locations -----------------------------------------------------------

export function automationPath(workspacePath) {
  return path.join(workspacePath, STORE_DIR, AUTOMATION_FILE)
}

export function commandDirPath(workspacePath) {
  return path.join(workspacePath, STORE_DIR, COMMAND_DIR_NAME)
}

// ---- validation ----------------------------------------------------------------

function commandFileError(name) {
  if (typeof name !== 'string' || !name.trim()) return 'command file name is required'
  if (name.length > 84) return `command file name too long (max 84 chars): ${name}`
  if (!COMMAND_FILE_RE.test(name)) {
    return `command file name must be one printable-ASCII .txt segment (flat under automation/, no path separators, no ".."): ${JSON.stringify(name)}`
  }
  return null
}

function commandItemError(item) {
  if (item == null || typeof item !== 'object' || Array.isArray(item)) {
    return 'each command must be an object { file, content? }'
  }
  const ferr = commandFileError(item.file)
  if (ferr) return ferr
  if (item.content != null && (typeof item.content !== 'string' || !item.content.trim())) {
    return `command content must be a non-empty string when present: ${item.file}`
  }
  if (typeof item.content === 'string' && item.content.length > MAX_CONTENT) {
    return `command content too long (max ${MAX_CONTENT} chars): ${item.file}`
  }
  return null
}

// The commands payload of add/update: an ordered list of { file, content? }.
// `content` present = create-or-overwrite the shared file (identical content
// is a no-op); `content` absent = a pure reference — the file must already
// exist (the reuse path). Returns { commands, files } or { error }.
function normalizeCommandsInput(commands) {
  if (!Array.isArray(commands) || commands.length < 1) {
    return { error: 'commands must be a non-empty array of { file, content? } items' }
  }
  if (commands.length > MAX_COMMANDS) return { error: `too many commands (max ${MAX_COMMANDS})` }
  const out = []
  for (const c of commands) {
    const e = commandItemError(c)
    if (e) return { error: e }
    out.push({ file: c.file, content: typeof c.content === 'string' ? c.content : null })
  }
  return { commands: out, files: out.map((c) => c.file) }
}

// STRICT entry validation (the write path): every known field must hold.
// Unknown fields are the caller's business (CRUD copies them from the
// stored entry). auto_analysis rides the value ONLY when the caller states
// it, so an update that does not mention the flag never clears a stored true.
// Returns { value } or { error }.
function validateEntryInput({ key, name, description, files, mode, auto_analysis }) {
  if (key != null && (typeof key !== 'string' || !KEY_RE.test(key))) {
    return { error: `invalid automation key: ${JSON.stringify(key)}` }
  }
  if (name == null || typeof name !== 'string' || !name.trim()) {
    return { error: 'automation name is required (a non-empty string)' }
  }
  if (name.length > MAX_NAME) return { error: `automation name too long (max ${MAX_NAME} chars)` }
  if (description != null && typeof description !== 'string') {
    return { error: 'automation description must be a string' }
  }
  if (description != null && description.length > MAX_DESC) {
    return { error: `automation description too long (max ${MAX_DESC} chars)` }
  }
  if (mode != null && mode !== 'remote' && mode !== 'local') {
    return { error: `mode must be 'remote' or 'local': ${JSON.stringify(mode)}` }
  }
  if (auto_analysis != null && typeof auto_analysis !== 'boolean') {
    return { error: `auto_analysis must be a boolean: ${JSON.stringify(auto_analysis)}` }
  }
  if (!Array.isArray(files) || files.length < 1) {
    return { error: 'automation files must be a non-empty array of command file names (the run order)' }
  }
  if (files.length > MAX_COMMANDS) return { error: `too many command references (max ${MAX_COMMANDS})` }
  for (const f of files) {
    const e = commandFileError(f)
    if (e) return { error: e }
  }
  return {
    value: {
      key, name: name.trim(), description: String(description ?? '').trim(), files: [...files],
      mode: mode === 'local' ? 'local' : 'remote',
      ...(auto_analysis != null ? { auto_analysis: auto_analysis === true } : {}),
    },
  }
}

// ---- store read (LENIENT) ------------------------------------------------------

function restRoot(raw) {
  const rest = {}
  for (const [k, v] of Object.entries(raw)) if (k !== 'automations') rest[k] = v
  return rest
}

function normalizeEntryLenient(raw, i) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { warning: `automations[${i}]: entry is not an object — skipped` }
  }
  if (typeof raw.key !== 'string' || !KEY_RE.test(raw.key)) {
    return { warning: `automations[${i}]: key does not match the automation key shape — entry skipped` }
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    return { warning: `automations[${i}]: name is not a non-empty string — entry skipped` }
  }
  const warnings = []
  let files = []
  if (raw.files === undefined || raw.files === null) {
    warnings.push(`automations[${i}]: files is missing — treated as none`)
  } else if (!Array.isArray(raw.files)) {
    warnings.push(`automations[${i}]: files is not an array — treated as none`)
  } else {
    for (const f of raw.files) {
      if (commandFileError(f) == null) files.push(f)
      else warnings.push(`automations[${i}]: bad command file name ${JSON.stringify(String(f))} — dropped`)
    }
  }
  // mode: 'local' | 'remote' (absent = remote); anything else warns and reads
  // back as remote (the entry itself stays, only the channel defaults)
  let mode = 'remote'
  if (raw.mode !== undefined && raw.mode !== null) {
    if (raw.mode === 'local' || raw.mode === 'remote') mode = raw.mode
    else warnings.push(`automations[${i}]: mode is not 'remote' or 'local' — treated as remote`)
  }
  // auto_analysis: only a literal true reads true (absent/false = false); any
  // other non-null value warns and reads false (the flag gates an automatic
  // session spawn — a truthy string must not silently arm it)
  let autoAnalysis = false
  if (raw.auto_analysis !== undefined && raw.auto_analysis !== null) {
    if (raw.auto_analysis === true) autoAnalysis = true
    else if (raw.auto_analysis !== false) warnings.push(`automations[${i}]: auto_analysis is not a boolean — treated as false`)
  }
  const fallbackStamp = new Date().toISOString()
  const rest = {}
  for (const [k, v] of Object.entries(raw)) if (!ENTRY_KNOWN.has(k)) rest[k] = v
  const entry = {
    ...rest,
    key: raw.key,
    name: raw.name.trim().slice(0, MAX_NAME),
    description: typeof raw.description === 'string' ? raw.description.slice(0, MAX_DESC) : '',
    created_at: typeof raw.created_at === 'string' && raw.created_at ? raw.created_at : fallbackStamp,
    updated_at: typeof raw.updated_at === 'string' && raw.updated_at
      ? raw.updated_at
      : (typeof raw.created_at === 'string' && raw.created_at ? raw.created_at : fallbackStamp),
    ...(typeof raw.created_by_session === 'string' && raw.created_by_session
      ? { created_by_session: raw.created_by_session } : {}),
    files,
    mode,
    auto_analysis: autoAnalysis,
  }
  return { entry, warnings }
}

// Read the automation list — LENIENT. A missing file is the no-automations
// normal (silent); unreadable/unparsable reads as empty WITH a warning;
// invalid entries and command names are skipped with surfaced warnings (a
// next write self-heals them off disk); unknown root and entry fields ride
// through. Returns { automations, warnings, rest } — consumers destructuring
// { automations, warnings } are unaffected.
export async function readAutomations(workspacePath) {
  let raw
  try {
    raw = parseJsonBom(await fsp.readFile(automationPath(workspacePath), 'utf8'))
  } catch (e) {
    if (e && e.code === 'ENOENT') return { automations: [], warnings: [] }
    return { automations: [], warnings: ['automation.json is not readable or not valid JSON — treated as empty ('
      + String(e?.code ?? e?.message ?? e) + ')'] }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { automations: [], warnings: ['automation.json: root is not an object — treated as empty'] }
  }
  if (raw.automations === undefined || raw.automations === null) {
    return { automations: [], warnings: [], rest: restRoot(raw) }
  }
  if (!Array.isArray(raw.automations)) {
    return { automations: [], warnings: ['automation.json: automations is not an array — treated as empty'], rest: restRoot(raw) }
  }
  const out = []
  const warnings = []
  const seen = new Set()
  for (let i = 0; i < raw.automations.length; i++) {
    const n = normalizeEntryLenient(raw.automations[i], i)
    if (n.warning) { warnings.push(n.warning); continue }
    if (seen.has(n.entry.key)) {
      warnings.push(`automations[${i}]: duplicate key ${n.entry.key} — entry skipped`)
      continue
    }
    seen.add(n.entry.key)
    out.push(n.entry)
    for (const w of n.warnings) warnings.push(w)
  }
  return { automations: out, warnings, rest: restRoot(raw) }
}

// ---- store write + command files ------------------------------------------------

// Write the whole automations array (read-modify-write from the lenient
// view; unknown root fields survive the roundtrip). The .harnessams creation
// moment also lays the AGENTS.md config-table template (same as
// writeSessionConfig — idempotent, never throws).
async function writeStore(workspacePath, automations, rest = {}) {
  const dir = path.join(workspacePath, STORE_DIR)
  const fresh = !fs.existsSync(dir)
  await fsp.mkdir(dir, { recursive: true })
  if (fresh) await ensureAgentsMdTemplate(workspacePath)
  await atomicWrite(automationPath(workspacePath),
    JSON.stringify({ ...rest, automations }, null, 2) + '\n')
}

// Write one shared command file. Idempotent: identical content is a no-op
// (a file referenced by several tasks is not "re-created"); different content
// OVERWRITES — the shared-library edit semantics: every referencing task sees
// the new content on its next run. An oversize (>OVERSIZE_LINES) file warns in
// the result either way — the warning rides config results and the list/run
// views. Returns { file, written, warnings? } or { error }.
export async function writeCommandFile(workspacePath, name, content) {
  const e = commandFileError(name)
  if (e) return { error: e }
  if (typeof content !== 'string' || !content.trim()) return { error: `command content must be a non-empty string: ${name}` }
  if (content.length > MAX_CONTENT) return { error: `command content too long (max ${MAX_CONTENT} chars): ${name}` }
  const lines = commandLineCount(content)
  const warnings = lines > OVERSIZE_LINES ? [oversizeWarning(name, lines)] : []
  const dir = commandDirPath(workspacePath)
  const target = path.join(dir, name)
  let written = true
  try {
    const cur = await fsp.readFile(target, 'utf8')
    if (cur === content) written = false
  } catch { /* missing — written below */ }
  if (written) {
    await fsp.mkdir(dir, { recursive: true })
    await atomicWrite(target, content)
  }
  return { file: name, written, ...(warnings.length ? { warnings } : {}) }
}

// ---- key minting -----------------------------------------------------------------

function stampYYMMDDHHMMSS(d = new Date()) {
  const p2 = (n) => String(n).padStart(2, '0')
  return `${p2(d.getFullYear() % 100)}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
    + `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`
}

// sessionId + yymmddhhmmss; a same-second collision in one workspace gets a
// numeric suffix (the stamp alone cannot distinguish two adds in one second).
// Exported for tests (the suffix path needs a controlled taken-set/clock).
export function makeAutomationKey(sessionId, taken, now = new Date()) {
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : 'noagent'
  const base = `${sid}-${stampYYMMDDHHMMSS(now)}`
  if (!taken.has(base)) return base
  for (let i = 2; i < 100; i++) {
    const k = `${base}-${i}`
    if (!taken.has(k)) return k
  }
  throw new Error('cannot derive a unique automation key (same-second collision)')
}

// ---- CRUD (the config_automation tool's back end) --------------------------------

// Lay the commands payload down: content items create/overwrite their shared
// file, reference items require the file to exist. Runs BEFORE the entry is
// registered — a failed write leaves no half-registered task. Oversize
// warnings from the content items ride along. Returns { files, warnings? }
// or { error }.
async function layCommands(workspacePath, commands) {
  const warnings = []
  for (const c of commands) {
    if (c.content == null) {
      try {
        await fsp.access(path.join(commandDirPath(workspacePath), c.file))
      } catch {
        return { error: `command file does not exist (reference-only item, no content to create it): ${c.file}` }
      }
    } else {
      const w = await writeCommandFile(workspacePath, c.file, c.content)
      if (w.error) return { error: w.error }
      if (w.warnings) warnings.push(...w.warnings)
    }
  }
  return { files: commands.map((c) => c.file), ...(warnings.length ? { warnings } : {}) }
}

export async function addAutomation(workspacePath, { sessionId, name, description, commands, mode, auto_analysis }) {
  const cn = normalizeCommandsInput(commands)
  if (cn.error) return { error: cn.error, code: 400 }
  const v = validateEntryInput({ name, description, files: cn.files, mode, auto_analysis })
  if (v.error) return { error: v.error, code: 400 }
  const laid = await layCommands(workspacePath, cn.commands)
  if (laid.error) return { error: laid.error, code: 400 }
  const store = await readAutomations(workspacePath)
  const key = makeAutomationKey(sessionId, new Set(store.automations.map((a) => a.key)))
  const now = new Date().toISOString()
  const entry = {
    ...v.value,
    auto_analysis: v.value.auto_analysis === true,
    key,
    created_at: now,
    updated_at: now,
    created_by_session: typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : 'noagent',
  }
  await writeStore(workspacePath, [...store.automations, entry], store.rest)
  const warnings = [...store.warnings, ...(laid.warnings ?? [])]
  return {
    ok: true, key, name: entry.name, files: entry.files, mode: entry.mode,
    ...(warnings.length ? { warnings } : {}),
  }
}

export async function updateAutomation(workspacePath, { key, name, description, commands, mode, auto_analysis }) {
  if (typeof key !== 'string' || !key.trim()) return { error: 'key is required for action=update', code: 400 }
  const k = key.trim()
  const store = await readAutomations(workspacePath)
  const idx = store.automations.findIndex((a) => a.key === k)
  if (idx < 0) return { error: `no such automation in this project: ${k}`, code: 404 }
  const cur = store.automations[idx]
  let files = cur.files
  let laidWarnings = []
  if (commands != null) {
    const cn = normalizeCommandsInput(commands)
    if (cn.error) return { error: cn.error, code: 400 }
    const laid = await layCommands(workspacePath, cn.commands)
    if (laid.error) return { error: laid.error, code: 400 }
    files = laid.files
    laidWarnings = laid.warnings ?? []
  }
  const v = validateEntryInput({
    key: k,
    name: name != null ? name : cur.name,
    description: description != null ? description : cur.description,
    files,
    // mode follows the update-merge semantics: pass it to switch, omit to keep
    mode: mode != null ? mode : (cur.mode ?? 'remote'),
    // same for auto_analysis: state it to switch, omit to keep (the lenient
    // read always materializes the flag, so cur carries a boolean here)
    auto_analysis: auto_analysis != null ? auto_analysis : (cur.auto_analysis === true ? true : null),
  })
  if (v.error) return { error: v.error, code: 400 }
  // unknown fields of the stored entry ride through the update (D-003)
  const entry = { ...cur, ...v.value, updated_at: new Date().toISOString() }
  const automations = [...store.automations]
  automations[idx] = entry
  await writeStore(workspacePath, automations, store.rest)
  const warnings = [...store.warnings, ...laidWarnings]
  return {
    ok: true, key: k, name: entry.name, files: entry.files, mode: entry.mode,
    ...(entry.auto_analysis === true ? { auto_analysis: true } : {}),
    ...(warnings.length ? { warnings } : {}),
  }
}

// Deleting a task NEVER touches the command files — they are the shared
// library and may back other tasks; an orphan nobody references anymore is
// removable through safe_trash like any other file.
export async function deleteAutomation(workspacePath, { key }) {
  if (typeof key !== 'string' || !key.trim()) return { error: 'key is required for action=delete', code: 400 }
  const k = key.trim()
  const store = await readAutomations(workspacePath)
  const cur = store.automations.find((a) => a.key === k)
  if (!cur) return { error: `no such automation in this project: ${k}`, code: 404 }
  await writeStore(workspacePath, store.automations.filter((a) => a.key !== k), store.rest)
  RUN_MEMORY.delete(runMemoryKey(workspacePath, k))
  return {
    ok: true, key: k, files_kept: cur.files,
    ...(store.warnings.length ? { warnings: [...store.warnings] } : {}),
  }
}

// ---- the run (stateless on disk, sequential) --------------------------------------

// The last run per task, PROCESS MEMORY ONLY (never a run record on disk —
// the store file stays the task list alone). The sidebar's status column and
// its detail dialog read it through the two readers below; a host restart
// clears it. Keyed by workspace path + automation key so distinct projects
// (and distinct test fixtures) never collide.
const RUN_MEMORY = new Map()
// A terminal entry carries the whole result payload, so the table needs a
// ceiling: without one every task ever run in the process stayed resident.
const RUN_MEMORY_MAX = 100

function runMemoryKey(workspacePath, key) {
  // the same project spelled with another casing or separator variant is the
  // same entry (Windows paths are not canonical)
  const p = path.resolve(String(workspacePath ?? '.'))
  return `${process.platform === 'win32' ? p.toLowerCase() : p}\u0000${key}`
}

function rememberRun(memKey, entry) {
  RUN_MEMORY.delete(memKey)
  RUN_MEMORY.set(memKey, entry)
  for (const [k, v] of RUN_MEMORY) {
    if (RUN_MEMORY.size <= RUN_MEMORY_MAX) break
    if (v?.status === 'running') continue
    RUN_MEMORY.delete(k)
  }
}

// The light list-view projection (no result payload): { status, started_at,
// finished_at? } or null when the task never ran in this process.
export function readRunStatus(workspacePath, key) {
  const e = RUN_MEMORY.get(runMemoryKey(workspacePath, key))
  if (!e) return null
  return { status: e.status, started_at: e.started_at, ...(e.finished_at != null ? { finished_at: e.finished_at } : {}) }
}

// The full memory entry for the detail route: the running marker, or the
// finished run with its complete result payload under `result`. Same null
// contract as readRunStatus.
export function readRunMemory(workspacePath, key) {
  return RUN_MEMORY.get(runMemoryKey(workspacePath, key)) ?? null
}

export function capOutput(s) {
  const t = String(s ?? '')
  if (t.length <= MAX_OUTPUT) return t
  return t.slice(0, MAX_OUTPUT) + `\n…[truncated ${t.length - MAX_OUTPUT} chars]`
}

// Does the registered tool declare a `project` parameter? Only such tools get
// the running task's project path injected — a `project` field must never
// land on a tool whose schema does not know it.
function declaresProjectParam(ctx, name) {
  try {
    const def = ctx?.tools?.get?.(name)
    return def?.parameters?.properties ? Object.hasOwn(def.parameters.properties, 'project') : false
  } catch {
    return false
  }
}

// One LOCAL-mode command file: each non-comment line is ONE tool call,
// `toolName {json-args}` — dispatched through the registered tool surface
// (callTool, the same programmatic path the self-check uses for batch_poll),
// so a local task can drive any tool without the ssh wrapper. Blank lines and
// `#` comments are skipped; a bad line reports independently and the rest
// still run. The project injection keeps library files machine-independent;
// a line's own `project` value always wins.
async function runLocalCommandFile(ctx, project, file, content, meta, signal) {
  const recs = []
  const rows = content.split('\n')
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].trim()
    if (!line || line.startsWith('#')) continue
    const rec = { file, line: i + 1, ...meta }
    const t0 = Date.now()
    const m = /^(\S+)[ \t]+(.+)$/.exec(line)
    let args = null
    if (!m) {
      rec.ok = false
      rec.error = 'a local command line is "toolName {json-args}" — no arguments found'
    } else {
      rec.tool = m[1]
      try {
        const parsed = JSON.parse(m[2])
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
        else { rec.ok = false; rec.error = 'local command arguments must be a JSON object' }
      } catch (e) {
        rec.ok = false
        rec.error = `local command arguments are not valid JSON: ${String(e?.message ?? e)}`
      }
    }
    if (args && rec.tool === 'local_exec' && typeof args.project === 'string' && args.project.trim()) {
      // local_exec turns `project` into its workdir AND its sandbox root, so a
      // command line must not widen it: only the task's own project is legal
      // (2026-12-03 review — a line could pin the sandbox to C:\\ otherwise).
      if (path.resolve(project.path, args.project) !== path.resolve(project.path)) {
        rec.ok = false
        rec.error = 'local_exec project must be the automation task\'s project — the sandbox root is not overridable'
        args = null
      }
    }
    if (args) {
      if (!('project' in args) && declaresProjectParam(ctx, rec.tool)) {
        args = { ...args, project: project.path }
      }
      const r = await callTool(ctx, rec.tool, args, { timeoutMs: COMMAND_TIMEOUT_MS, signal })
      // line-level ok: a thrown/aborted call is an error, and so is a VALUE
      // that says it failed — HA tools report { ok: false }, dsh-ssh's exec
      // reports { success: false } (the pipeline only flags thrown bodies as
      // isError; a failed value would otherwise ride as a ✓ with its JSON)
      const v = r.value && typeof r.value === 'object' ? r.value : null
      rec.ok = !r.isError && !(v && (v.ok === false || v.success === false))
      if (r.isError) {
        if (signal?.aborted === true) {
          // the race cut the call off mid-flight: unlike the remote KILL, a
          // local tool call either happened or it did not — say exactly that
          rec.aborted = true
          rec.error = 'aborted before the call settled — the tool call may or may not have taken effect'
        } else {
          rec.error = capOutput(r.text)
        }
      } else {
        const text = r.text || (r.value != null ? JSON.stringify(r.value, null, 2) : '')
        if (text) rec.text = capOutput(text)
      }
    }
    rec.duration_ms = Date.now() - t0
    recs.push(rec)
  }
  return recs
}

// One REMOTE-mode command file: the whole content is a shell script through
// the dsh-ssh exec funnel on the project's machine_id.
async function runRemoteCommand(ctx, machine, file, command, meta, signal) {
  const rec = { file, ...meta }
  const t0 = Date.now()
  const r = await execRemote(ctx, machine, command, { timeoutMs: COMMAND_TIMEOUT_MS, signal })
  rec.ok = !!r.ok
  rec.exitCode = r.exitCode
  rec.stdout = capOutput(r.stdout)
  rec.stderr = capOutput(r.stderr)
  rec.timedOut = !!r.timedOut
  if (r.isError) {
    // the aborted-race / channel-error face: the remote outcome is uncertain
    rec.error = capOutput(r.text)
    if (signal?.aborted === true) rec.aborted = true
  } else if (!r.ok) {
    rec.error = r.timedOut
      ? `remote timeout after ${COMMAND_TIMEOUT_MS / 1000}s (exit 137)`
      : (capOutput(r.stderr) || capOutput(r.text) || `exit ${r.exitCode}`)
  }
  rec.duration_ms = Date.now() - t0
  return rec
}

// Run ONE automation by key. No run records on disk — the last run's status
// and payload land in RUN_MEMORY (process memory, cleared by a host restart):
// reads the entry,
// then executes its files' contents sequentially, each read from disk at run
// time, on the channel the entry's `mode` picks (remote: the dsh-ssh exec
// funnel on settings.machine_id — unconfigured refuses up front; local: tool
// calls on this host, no machine needed). Every command reports
// independently — a failure does not stop the rest (the overall status just
// fails). The caller's `signal` (a tool turn's exec.signal or the UI route's
// request-abort controller) races each call and rides the batch input.
// Post-run: the payload feeds RUN_MEMORY; the reserved seam's first consumer
// (2026-11-29) is the auto_analysis hook in the finally below (a FAILED run
// spawns its diagnosis session) — the list/dialog analysis buttons ride
// analyzeAutomation.
export async function runAutomation(ctx, { project, key, signal, lang }) {
  if (typeof key !== 'string' || !key.trim()) return { error: 'automation key is required', code: 400 }
  const k = key.trim()
  const store = await readAutomations(project.path)
  const entry = store.automations.find((a) => a.key === k)
  if (!entry) return { error: `no such automation in this project: ${k}`, code: 404 }
  const isLocal = entry.mode === 'local'
  let machine = null
  if (!isLocal) {
    const settings = readSettingsAt(project.path)
    if (!settings.machine_id) {
      return {
        error: 'machine_id is not configured — pick a dsh-ssh host alias in the project settings table (Overview) before running automations',
        code: 400,
      }
    }
    machine = settings.machine_id
  }
  const startedAt = new Date().toISOString()
  const langEff = lang === 'zh' ? 'zh' : 'en'
  const memKey = runMemoryKey(project.path, k)
  const live = RUN_MEMORY.get(memKey)
  if (live?.status === 'running') {
    return {
      error: `automation "${entry.name}" is already running in this project — wait for it to finish (the sidebar status column is live) or stop it there`,
      code: 409,
    }
  }
  // the in-memory status goes live only after the validations — a refused run
  // (bad key, unconfigured machine) leaves the task's previous status as-is.
  // total/done/current plus the partial-results snapshot give the status
  // dialog and the progress-analysis prompt a live position (mutated in place
  // by syncProgress; the terminal write replaces the entry)
  const runToken = randomUUID()
  rememberRun(memKey, {
    status: 'running', token: runToken, started_at: startedAt,
    mode: isLocal ? 'local' : 'remote', machine, key: k, name: entry.name,
    lang: langEff, total: entry.files.length, done: 0, current: entry.files[0] ?? null,
  })
  const results = []
  const syncProgress = (done, current) => {
    const mem = RUN_MEMORY.get(memKey)
    // the token keeps a superseded run (a raced duplicate, a test fixture)
    // from mutating the entry that now belongs to another run
    if (mem && mem.status === 'running' && mem.token === runToken) {
      mem.done = done
      mem.current = current
      mem.results = results.slice()
    }
  }
  let payload
  try {
    for (let fi = 0; fi < entry.files.length; fi++) {
      const file = entry.files[fi]
      syncProgress(fi, file)
      let content
      try {
        // executed from disk at run time: CRLF folds to LF so a stray Windows
        // editor cannot break the remote sh -c (storage itself stays verbatim)
        content = (await fsp.readFile(path.join(commandDirPath(project.path), file), 'utf8')).replace(/\r\n/g, '\n')
      } catch (e) {
        results.push({ file, ok: false, error: `command file unreadable: ${String(e?.code ?? e?.message ?? e)}` })
        continue
      }
      const lines = commandLineCount(content)
      const meta = { lines, ...(lines > OVERSIZE_LINES ? { oversize: true } : {}) }
      if (isLocal) {
        results.push(...await runLocalCommandFile(ctx, project, file, content, meta, signal))
      } else {
        results.push(await runRemoteCommand(ctx, machine, file, content, meta, signal))
      }
      syncProgress(fi + 1, entry.files[fi + 1] ?? null)
    }
    const status = signal?.aborted === true
      ? 'aborted'
      : (results.length > 0 && results.every((x) => x.ok) ? 'done' : 'failed')
    payload = {
      ok: status === 'done',
      key: k,
      name: entry.name,
      mode: isLocal ? 'local' : 'remote',
      machine,
      status,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      results,
      ...(store.warnings.length ? { warnings: [...store.warnings] } : {}),
    }
  } catch (e) {
    // an unexpected internal failure still settles the memory entry (never a
    // stuck 'running'): the payload turns failed with the reason on it
    payload = {
      ok: false,
      key: k,
      name: entry.name,
      mode: isLocal ? 'local' : 'remote',
      machine,
      status: 'failed',
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      results,
      error: String(e?.message ?? e),
    }
  } finally {
    // a superseded run (a raced duplicate) must not settle the entry another
    // run now owns; the token is what makes that judgement safe
    const cur = RUN_MEMORY.get(memKey)
    if (!(cur && cur.token !== runToken && cur.status === 'running')) {
      rememberRun(memKey, {
        status: payload.status,
        started_at: startedAt,
        finished_at: payload.finished_at,
        mode: payload.mode,
        machine: payload.machine,
        key: k,
        name: payload.name,
        lang: langEff,
        result: payload,
      })
      // the reserved post-run seam (2026-11-29): a FAILED run of an
      // auto_analysis task spawns its diagnosis session automatically —
      // fire-and-forget, the run has already settled and the record lands on
      // the terminal entry for the dialog either way
      if (payload.status === 'failed' && entry.auto_analysis === true) {
        void analyzeAutomation(ctx, { project, key: k, mode: 'session', lang: langEff, trigger: 'auto' })
          .catch(() => { /* best-effort by contract */ })
      }
    }
  }
  return payload
}

// ---- run analysis (2026-11-29): the state prompt + two delivery modes ----------

function capPromptText(s) {
  const t = String(s ?? '')
  return t.length > MAX_PROMPT_TEXT ? t.slice(0, MAX_PROMPT_TEXT) + `… (${t.length} chars total)` : t
}

// The analysis prompt for one task's run state. Three phases by the RUN_MEMORY
// entry's status: 'progress' (running — assess healthy vs stuck), 'debug'
// (failed — root cause), 'summary' (done/aborted — outcome recap). English
// body with a trailing answer-language line, the same shape
// buildSelfcheckPrompt uses; per-command material is size-capped so a
// many-command run still yields a few KB.
export function buildAutomationPrompt({ phase, name, key, mode, machine, files, run, lang }) {
  const lines = []
  lines.push('You are the diagnostic agent of the HarnessAMS workbench.')
  lines.push('')
  if (phase === 'progress') {
    lines.push('An automation task run is IN PROGRESS. Assess whether it is healthy or stuck.')
  } else if (phase === 'debug') {
    lines.push('An automation task run reported failures. Diagnose the root cause.')
  } else {
    lines.push('An automation task run has finished. Summarize the outcome and flag anything anomalous.')
  }
  lines.push('Context:')
  lines.push(`- Task: ${name} (key ${key})`)
  lines.push(mode === 'local'
    ? '- Mode: local — each command-file line is one tool call on this host'
    : `- Mode: remote — each command file runs as a shell script on machine "${machine ?? 'n/a'}" via dsh-ssh`)
  if (Array.isArray(files) && files.length) {
    lines.push(`- Command files (run order): ${files.join(', ')}`)
  }
  lines.push(`- Started: ${run?.started_at ?? 'n/a'}`)
  if (phase === 'progress') {
    const t0 = Date.parse(run?.started_at ?? '')
    const elapsed = Number.isFinite(t0) ? Math.max(0, Math.round((Date.now() - t0) / 1000)) : null
    lines.push(`- Elapsed so far: ${elapsed != null ? elapsed + ' s' : 'n/a'}`)
    lines.push(`- Position: command file ${run?.current ?? 'n/a'} (file ${Number(run?.done ?? 0) + 1} of ${run?.total ?? '?'})`)
  } else {
    lines.push(`- Finished: ${run?.finished_at ?? 'n/a'} (status: ${run?.status ?? 'n/a'})`)
  }
  lines.push(`- Time: ${new Date().toISOString()}`)
  const results = Array.isArray(run?.results) ? run.results : []
  if (results.length) {
    lines.push('')
    lines.push(phase === 'progress' ? 'Results so far, verbatim:' : 'Per-command results, verbatim:')
    for (let i = 0; i < Math.min(results.length, MAX_PROMPT_ENTRIES); i++) {
      const r = results[i] ?? {}
      lines.push(`${i + 1}. ${r.file ?? '?'}${r.tool ? ' [' + r.tool + ']' : ''} — ${r.ok ? 'ok' : 'FAILED'}`
        + `${r.exitCode != null ? ', exit ' + r.exitCode : ''}${r.timedOut ? ', timed out' : ''}`
        + `${r.duration_ms != null ? ', ' + r.duration_ms + ' ms' : ''}${r.line != null ? ' (line ' + r.line + ')' : ''}`)
      const text = [r.error, r.stdout, r.stderr ? '[stderr] ' + r.stderr : ''].filter(Boolean).join('\n')
      if (text) lines.push('   ' + capPromptText(text))
    }
    if (results.length > MAX_PROMPT_ENTRIES) {
      lines.push(`(+ ${results.length - MAX_PROMPT_ENTRIES} more commands not shown)`)
    }
  }
  lines.push('')
  lines.push('Instructions:')
  lines.push('- READ-ONLY analysis: do not create, modify, move, or delete anything.')
  if (mode !== 'local') {
    lines.push(`- You may run read-only commands on machine "${machine ?? 'n/a'}" via the dsh-ssh ssh_exec tool to verify. If the channel itself errors out, say so and analyze from the evidence above instead.`)
  } else {
    lines.push('- You may run read-only local commands to verify (this host).')
  }
  if (phase === 'debug') {
    lines.push('- The likely fault families: machine connectivity/permissions, command failure (non-zero exit), per-command timeout (120 s), local tool-call rejection, command-file content. Identify which one this is.')
    lines.push('- Give: (1) the most likely root cause, (2) the evidence for it, (3) the next concrete read-only command(s) to confirm, and, when obvious, (4) what a fix would look like — without applying it.')
  } else if (phase === 'progress') {
    lines.push('- Judge stuck vs normal: each command has a 120 s per-command deadline; one long-running command is normal, silence well past the deadline is not.')
  } else {
    lines.push('- Recap: which commands succeeded or failed, whether any output looks anomalous, and whether the task seems fit to re-run as-is.')
  }
  lines.push('- Keep the answer compact and structured.')
  lines.push('')
  lines.push(lang === 'zh' ? 'Answer in Chinese.' : 'Answer in English.')
  return lines.join('\n')
}

// Build the state prompt for one task's last run and deliver it one of two
// ways: mode 'copy' returns { status: 'prompt', prompt } (the caller writes
// the clipboard); mode 'session' spawns a diagnosis session anchored to the
// project workspace. The debug-phase session record also lands on the
// RUN_MEMORY terminal entry (the dialog surfaces what the analysis did);
// progress/summary records are return-only (a terminal write replaces them
// anyway). trigger distinguishes the automatic post-failure spawn ('auto' —
// runAutomation's finally) from the UI buttons ('manual').
export async function analyzeAutomation(ctx, { project, key, mode, lang, trigger = 'manual' }) {
  if (typeof key !== 'string' || !key.trim()) return { error: 'automation key is required', code: 400 }
  if (mode !== 'copy' && mode !== 'session') return { error: 'mode must be "copy" or "session"', code: 400 }
  const k = key.trim()
  const mem = readRunMemory(project.path, k)
  if (!mem) {
    return { error: 'no run recorded for this automation (run status lives in process memory only — a host restart clears it)', code: 404 }
  }
  const phase = mem.status === 'running' ? 'progress' : mem.status === 'failed' ? 'debug' : 'summary'
  const langEff = lang === 'zh' ? 'zh' : (typeof mem.lang === 'string' ? mem.lang : 'en')
  const store = await readAutomations(project.path)
  const entry = store.automations.find((a) => a.key === k) ?? null
  const title = 'HarnessAMS diagnosis: automation @ ' + (mem.mode === 'local' ? 'local' : (mem.machine ?? 'remote'))
  // terminal entries carry the results inside `result`; running entries carry
  // them (plus the position fields) directly — one view serves both
  const runView = { ...mem, ...(mem.result ?? {}) }
  const prompt = buildAutomationPrompt({
    phase, name: mem.name, key: k, mode: mem.mode, machine: mem.machine,
    files: entry?.files ?? [], run: runView, lang: langEff,
  })
  const record = { trigger, phase, status: 'failed', sessionId: null, error: null, title, at: new Date().toISOString() }
  if (mode === 'copy') {
    record.status = 'prompt'
    record.prompt = prompt
    return { ok: true, ...record }
  }
  // the session mode anchors to the project's workspace — the same lookup the
  // self-check orchestrator uses (selfcheck.js localWorkspaceId)
  const workspaceId = (typeof ctx.workspaceRegistry?.list === 'function' ? ctx.workspaceRegistry.list() : [])
    .find((x) => x?.path === project.path)?.id ?? null
  if (!workspaceId) {
    record.error = 'no workspace to anchor the diagnosis session (project workspace not registered)'
  } else {
    const r = await createDiagnosisSession(ctx, { workspaceId, title, prompt })
    if (r.error) record.error = r.error
    else record.status = 'done'
    record.sessionId = r.sessionId ?? null
  }
  if (phase === 'debug') mem.debug = record
  return { ok: true, ...record }
}

// ---- the list view's per-file metadata ---------------------------------------------

// Line metadata of one command file for the list view (the oversize hint's
// data); null = unreadable.
export async function commandFileMeta(workspacePath, name) {
  try {
    const content = await fsp.readFile(path.join(commandDirPath(workspacePath), name), 'utf8')
    const lines = commandLineCount(content)
    return { lines, oversize: lines > OVERSIZE_LINES }
  } catch {
    return null
  }
}

// ---- the default demo tasks ---------------------------------------------------------

// The tasks every project starts with (the automation list is never empty out
// of the box): two local-mode lines calling safe_trash — listing the project
// trash (names, original paths, trashed times, sizes), then purging every
// entry of it. Seeded exactly when automation.json does not exist yet (the
// project-init moment); deleting a task (the store file then exists) does not
// resurrect it. The name/description copy follows the language the sidebar is
// rendered in — the client's effectiveLang() rides the project-init body as
// lang (the same plumbing as the run/analyze routes); absent or unknown = en.
const DEFAULT_TASKS = [
  {
    file: 'list-trash.txt',
    command: 'safe_trash {"action":"list"}',
    name: {
      en: 'List project trash',
      zh: '\u5217\u51FA\u56DE\u6536\u7AD9',
    },
    description: {
      en: 'Demo task: runs the safe_trash tool with action=list — prints every entry '
        + 'currently in this project\'s trash directory (name, original path, trashed time, size). '
        + 'Local mode: each command line is a tool call executed on this host, no ssh wrapper.',
      zh: '\u793A\u4F8B\u4EFB\u52A1\uFF1A\u8C03\u7528 safe_trash \u5DE5\u5177\u7684 list \u52A8\u4F5C\u2014\u2014'
        + '\u5217\u51FA\u672C\u9879\u76EE\u56DE\u6536\u7AD9\u76EE\u5F55\u4E2D\u7684\u5168\u90E8\u6761\u76EE'
        + '\uFF08\u540D\u79F0\u3001\u539F\u8DEF\u5F84\u3001\u56DE\u6536\u65F6\u95F4\u3001\u5927\u5C0F\uFF09\u3002'
        + '\u672C\u5730\u6A21\u5F0F\uFF1A\u6BCF\u884C\u547D\u4EE4\u5373\u4E00\u6B21\u5DE5\u5177\u8C03\u7528'
        + '\uFF0C\u5728\u672C\u673A\u6267\u884C\uFF0C\u4E0D\u5957 ssh \u58F3\u3002',
    },
  },
  {
    file: 'empty-trash.txt',
    command: 'safe_trash {"action":"empty"}',
    name: {
      en: 'Empty project trash',
      zh: '\u6E05\u7A7A\u5783\u573E\u6876',
    },
    description: {
      en: 'Demo task: runs the safe_trash tool with action=empty — purges every entry in '
        + 'this project\'s trash directory. Local mode: each command line is a tool call executed '
        + 'on this host, no ssh wrapper.',
      zh: '\u793A\u4F8B\u4EFB\u52A1\uFF1A\u8C03\u7528 safe_trash \u5DE5\u5177\u7684 empty \u52A8\u4F5C\u2014\u2014'
        + '\u6E05\u7A7A\u672C\u9879\u76EE\u56DE\u6536\u7AD9\u76EE\u5F55\u4E2D\u7684\u5168\u90E8\u6761\u76EE\u3002'
        + '\u672C\u5730\u6A21\u5F0F\uFF1A\u6BCF\u884C\u547D\u4EE4\u5373\u4E00\u6B21\u5DE5\u5177\u8C03\u7528'
        + '\uFF0C\u5728\u672C\u673A\u6267\u884C\uFF0C\u4E0D\u5957 ssh \u58F3\u3002',
    },
  },
]

export async function ensureDefaultAutomation(workspacePath, { lang } = {}) {
  try {
    await fsp.access(automationPath(workspacePath))
    return { ok: true, created: false }
  } catch { /* absent — seed below */ }
  const pick = (copy) => (lang === 'zh' ? copy.zh : copy.en)
  const taken = new Set() // both keys mint in the same second: the second takes the -2 suffix
  const now = new Date().toISOString()
  const entries = []
  for (const t of DEFAULT_TASKS) {
    const w = await writeCommandFile(workspacePath, t.file, t.command)
    if (w.error) return { ok: false, error: w.error }
    const key = makeAutomationKey('seed', taken)
    taken.add(key)
    entries.push({
      key,
      name: pick(t.name),
      description: pick(t.description),
      created_at: now,
      updated_at: now,
      created_by_session: 'seed',
      files: [t.file],
      mode: 'local',
    })
  }
  await writeStore(workspacePath, entries)
  await ensureTrashDir(workspacePath) // the seeding moment is the automation birth: the trash folder ships with it
  return { ok: true, created: true, key: entries[0].key, keys: entries.map((e) => e.key) }
}
