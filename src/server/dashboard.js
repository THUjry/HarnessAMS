// Sidebar Dashboard: serving the local HTML reports attached to a session (see
// project.js — reports[] in the per-session config store). A report may sit
// anywhere on the local disk; it is served read-only together with its sibling
// files (data/*.js, images) so relative references inside the document keep
// working — the report's own directory is the serving boundary, resolved per
// request through the workspace registry's session stores (the route carries
// no secrets: just opaque session/report ids). The add-report picking surface
// (host folder chooser, native file dialog, one-level listing) lives in
// src/channel/picker.js since 2026-11-26.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { readSessionConfigs } from '../core/project.js'

// Reports load scripts next to themselves (gen_sweep_report emits
// data/Round<N>.js); a wrong MIME silently kills them, so types are by
// extension — never a blanket text/html.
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
