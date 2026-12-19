// Sidebar Dashboard: serving the local HTML reports attached to a session (see
// core/project.js — reports[] in the per-session config store), and the
// packaged digital assets served from the plugin package under
// /harnessams/assets/ (the single shared plotly.min.js and its notices file).
// A report may sit anywhere on the local disk; it is served read-only together
// with its sibling files (data/*.js, images) so relative references inside the
// document keep working — the report's own directory is the serving boundary,
// resolved per request through the workspace registry's session stores (the
// route carries no secrets: just opaque session/report ids). The add-report
// picking surface (host folder chooser, native file dialog, one-level listing)
// lives in src/channel/picker.js. Asset requests are whitelist-by-lookup (no
// path traversal) and revalidated daily (max-age=86400, must-revalidate) with a
// content+time ETag — the URL is not versioned and an upgrade replaces the
// bytes under it, so a year of immutable would pin the old copy; unchanged
// bytes still answer 304.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { readSessionConfigs } from '../core/project.js'

// Reports load scripts next to themselves (gen_sweep_report emits
// data/Round<N>.js); a wrong MIME silently kills them, so types are by
// extension — never a blanket text/html. The packaged assets type from the
// same table.
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

export function mimeFor(absPath) {
  return MIME_TYPES[path.extname(absPath).toLowerCase()] ?? 'application/octet-stream'
}

// A lookup can legally miss while the store write it depends on is still in
// flight: the sidebar mounts the report iframe from its own state and PUTs
// the session entry in the same breath (client.js persistConfig), while this
// resolver reads sessions.json per request. Measured on the dev host: the id
// appears in the store ~15 ms after the PUT is dispatched, and a frame that
// answered 404 for that window stays on the error text (nothing reloads it).
// So an unknown session/report id is retried briefly before it is final —
// genuinely removed reports pay the bounded delay once, never a wrong answer.
const MISS_RETRY_MS = 50
const MISS_ATTEMPTS = 3

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Resolve <sessionId>/<reportId>/<rel> across every registered workspace's
// session store: rel is interpreted against the report file's own directory.
// Returns { abs } on success or { error, code } for the route to translate.
// `retry: true` marks the id-not-found miss the wrapper above tolerates.
export async function resolveReportFile(registry, sessionId, reportId, rel) {
  for (let attempt = 1; ; attempt++) {
    const hit = await findReportFile(registry, sessionId, reportId, rel)
    if (!hit.retry) return hit
    if (attempt >= MISS_ATTEMPTS) return { error: hit.error, code: hit.code }
    await sleep(MISS_RETRY_MS)
  }
}

async function findReportFile(registry, sessionId, reportId, rel) {
  if (!registry || typeof registry.list !== 'function') {
    return { error: 'workspaceRegistry service unavailable', code: 503 }
  }
  for (const ws of registry.list()) {
    if (!ws?.path) continue
    const { sessions } = await readSessionConfigs(ws.path).catch(() => ({ sessions: {} }))
    const entry = sessions[sessionId]
    if (!entry) continue
    const report = (entry.reports ?? []).find((r) => r?.id === reportId)
    if (!report) continue
    const base = path.dirname(path.resolve(report.path))
    // empty rel = the report document itself (the iframe's trailing-slash URL);
    // anything else resolves against the report's own directory
    const abs = rel ? path.resolve(base, rel) : path.resolve(report.path)
    if (abs !== base && !abs.startsWith(base + path.sep)) {
      return { error: 'forbidden', code: 403 }
    }
    // The prefix check only sees the lexical path: a symlink INSIDE the report
    // directory could still point anywhere (2026-12-03 review). Resolve both
    // sides and compare again, then require a regular file.
    let realBase = base
    let realAbs = abs
    try {
      realBase = await fsp.realpath(base)
      realAbs = await fsp.realpath(abs)
    } catch {
      return { error: 'report file not found', code: 404 }
    }
    if (realAbs !== realBase && !realAbs.startsWith(realBase + path.sep)) {
      return { error: 'forbidden', code: 403 }
    }
    const st = await fsp.stat(realAbs).catch(() => null)
    if (!st || !st.isFile()) return { error: 'not a regular file', code: 404 }
    return { abs: realAbs }
  }
  return {
    error: 'report not found (session or report id unknown, or the report was removed)',
    code: 404,
    retry: true,
  }
}

// ---- packaged assets ----------------------------------------------------------

const ASSET_DIR = path.resolve(import.meta.dirname ?? '.', '../assets')
const ALLOWED = new Map([
  ['plotly.min.js', path.join(ASSET_DIR, 'plotly.min.js')],
  ['THIRD_PARTY_NOTICES.md', path.join(ASSET_DIR, 'THIRD_PARTY_NOTICES.md')],
])
const cache = new Map()

// The vendored .js packages the plugin ships, with their licenses — the console's
// asset area lists exactly these. Keep in sync with the ALLOWED whitelist and
// THIRD_PARTY_NOTICES.md. (The vendored xterm bundle was removed with the
// dsh-remote terminal — see THIRD_PARTY_NOTICES.md. The family-workspace copy
// scan is retired with the family workspace, 2026-11-26: the route reports the
// package copies only.)
const VENDORED = [
  { file: 'plotly.min.js', label: 'plotly.js', license: 'MIT' },
]

function load(name) {
  if (cache.has(name)) return cache.get(name)
  const file = ALLOWED.get(name)
  const body = fs.readFileSync(file)
  const st = fs.statSync(file)
  const entry = {
    body,
    type: mimeFor(name),
    size: body.length,
    // an in-place plugin upgrade keeps the file name: the validator must see
    // the write date too, or a browser keeps the old plotly for a year
    etag: '"' + body.length.toString(16) + '-' + Math.round(st.mtimeMs).toString(16) + '"',
  }
  cache.set(name, entry)
  return entry
}

// GET/HEAD handler for /harnessams/assets/<name>; responds itself.
export function serveAsset(req, res, name) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); res.end(); return
  }
  let decoded
  try {
    decoded = decodeURIComponent(name)
  } catch {
    // a malformed escape (%zz) is a client error, not a server crash
    res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'malformed asset name' })); return
  }
  if (!ALLOWED.has(decoded)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'unknown asset' })); return }
  let entry
  try { entry = load(decoded) } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.message ?? e) })); return
  }
  const headers = {
    'Content-Type': entry.type,
    'Content-Length': entry.size,
    // revalidate daily instead of a year of `immutable`: the URL is not
    // versioned, and an upgrade replaces the bytes under it
    'Cache-Control': 'public, max-age=86400, must-revalidate',
    'ETag': entry.etag,
  }
  if (req.headers?.['if-none-match'] === entry.etag) {
    res.writeHead(304, headers); res.end(); return
  }
  res.writeHead(200, headers)
  if (req.method === 'HEAD') { res.end(); return }
  res.end(entry.body)
}

// Status for the console's asset area: the package copies, always.
export function assetsStatus() {
  const plotlyPath = ALLOWED.get('plotly.min.js')
  let available = false, bytes = 0
  try {
    const st = fs.statSync(plotlyPath)
    available = true
    bytes = st.size
  } catch { /* shipped file missing */ }
  const packages = VENDORED.map((v) => {
    const abs = ALLOWED.get(v.file)
    let pkg = null
    try { pkg = { path: abs, bytes: fs.statSync(abs).size } } catch { /* shipped file missing */ }
    return { ...v, url: '/harnessams/assets/' + v.file, pkg }
  })
  return {
    plotly: {
      available,
      bytes,
      url: '/harnessams/assets/plotly.min.js',
      notes_url: '/harnessams/assets/THIRD_PARTY_NOTICES.md',
    },
    packages,
  }
}
