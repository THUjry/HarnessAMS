// Self-check diagnosis sessions: when a self-check run ends with failed steps,
// the orchestrator (selfcheck.js) hands them to a freshly created DSH session.
// This module drives the DSH session controller (ctx service
// `sessionController`): create() binds the new session to the current project's
// workspace, prompt() delivers the diagnosis text as the first user turn (the
// controller auto-resolves/starts the agent), rename() is cosmetic. The old
// Overview health-check handoff (buildDiagnosisPrompt + POST /api/checks/analyze)
// was retired with that panel on 2026-11-18 — selfcheck.js builds its own prompt
// and consumes sanitizeFailed/createDiagnosisSession directly.
// 2026-11-29: prompt() also delivers into an EXISTING session — the
// settings.selfcheck_end_action='inject' face targets the session that STARTED
// the run, so the analysis happens where the user already is.
// Deliberately PRIVATE: no ctx service key and no model tool is registered for
// this — other plugins cannot route through it (by design).
import { randomUUID } from 'node:crypto'
import limits from '../limits.js'

// Prompt-size guards: a check run can carry wide tables, but the diagnosis
// agent only needs the failure signals — cap entries and text so the prompt
// stays a few KB even for a 30-row bjobs listing.
const MAX_FAILED_ENTRIES = limits.max_failed_entries
const MAX_TEXT_CHARS = limits.max_text_chars
const MAX_RAW_LINES = limits.max_raw_lines
const MAX_RAW_LINE_CHARS = limits.max_raw_line_chars

const cap = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? t.slice(0, n) + `… (${t.length} chars total)` : t
}

// Keep only the fields that carry diagnostic signal, size-capped. Unknown
// fields are dropped so a client cannot bloat or shape the prompt freely.
export function sanitizeFailed(failed) {
  const list = Array.isArray(failed) ? failed.filter((x) => x && typeof x === 'object') : []
  const out = list.slice(0, MAX_FAILED_ENTRIES).map((x) => {
    const out = { item: cap(x.item, 120), ok: false, ms: Number(x.ms) || 0 }
    if (x.cmd) out.cmd = cap(x.cmd, 500)
    if (x.result) out.result = cap(x.result, MAX_TEXT_CHARS)
    if (x.detail) out.detail = cap(x.detail, MAX_TEXT_CHARS)
    if (x.warn) out.warn = cap(x.warn, 300)
    if (x.truncated) out.truncated = true
    if (Array.isArray(x.rowsRaw) && x.rowsRaw.length) {
      out.rowsRaw = x.rowsRaw.slice(0, MAX_RAW_LINES).map((l) => cap(l, MAX_RAW_LINE_CHARS))
    }
    if (Array.isArray(x.rows) && x.rows.length) {
      out.rows = x.rows.slice(0, MAX_RAW_LINES).map((r) => (Array.isArray(r) ? r.map((c) => cap(c, 200)) : []))
    }
    return out
  })
  // The prompt promises the failures are "verbatim", so the drop must be
  // visible: carry the count as a non-enumerable tag (the array keeps its
  // shape for every existing reader).
  if (list.length > out.length) {
    Object.defineProperty(out, 'dropped', { value: list.length - out.length, enumerable: false })
  }
  return out
}

// Create the diagnosis session and deliver the prompt. Lazy-degrading access
// to `sessionController` (same pattern as ctx.get('sessions') in machines.js):
// a composition without it fails soft with { error }, never throws. rename()
// is best-effort — a missing/failed title service must not fail the handoff.
export async function createDiagnosisSession(ctx, { workspaceId, title, prompt }) {
  const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : null
  if (!sc || typeof sc.create !== 'function' || typeof sc.prompt !== 'function') {
    return { error: 'sessionController service unavailable — cannot create a diagnosis session (dsh version without the session API?)' }
  }
  let sessionId
  try {
    const r = await sc.create({ workspaceId })
    sessionId = r?.sessionId
  } catch (e) {
    return { error: 'session create failed: ' + String(e?.message ?? e) }
  }
  if (!sessionId) return { error: 'session create returned no sessionId' }
  try {
    // The controller's public prompt(request, signal) REQUIRES the cancellation
    // signal as the second argument (it calls signal.throwIfAborted() before
    // admission — verified 0.2.1-rc.2); admission itself is quick, so a bounded
    // timeout signal is enough. Since 0.3.0-rc.2 the request also requires
    // mode ('queue' | 'steer'); a diagnosis prompt queues behind any active turn.
    await sc.prompt({
      sessionId,
      mode: 'queue',
      requestId: 'hams-diag-' + randomUUID(),
      content: [{ type: 'text', text: prompt }],
    }, AbortSignal.timeout(15000))
  } catch (e) {
    // The session exists but stayed empty — report both so the client can point
    // the user at it anyway (the prompt can be re-sent manually).
    return { error: 'session created but prompt delivery failed: ' + String(e?.message ?? e), sessionId }
  }
  try {
    if (typeof sc.rename === 'function') await sc.rename({ sessionId, title })
  } catch { /* the title is cosmetic */ }
  return { sessionId }
}

// Deliver the diagnosis prompt into an EXISTING session (the
// selfcheck_end_action='inject' face): the target is the session that STARTED
// the self-check run, so no create()/workspace binding is involved. Same
// lazy-degrading sessionController access and prompt(request, signal) contract
// as createDiagnosisSession above; soft-fails with { error }, never throws.
export async function injectDiagnosisPrompt(ctx, { sessionId, prompt }) {
  const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : null
  if (!sc || typeof sc.prompt !== 'function') {
    return { error: 'sessionController service unavailable — cannot deliver the diagnosis prompt (dsh version without the session API?)' }
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    return { error: 'no session to deliver the diagnosis prompt into (the run recorded no starting session)' }
  }
  try {
    await sc.prompt({
      sessionId,
      mode: 'queue',
      requestId: 'hams-diag-' + randomUUID(),
      content: [{ type: 'text', text: prompt }],
    }, AbortSignal.timeout(15000))
  } catch (e) {
    return { error: 'diagnosis prompt delivery failed: ' + String(e?.message ?? e) }
  }
  return { ok: true }
}
