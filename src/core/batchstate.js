// In-process state of the batch lifecycle — the registries batch_submit, its
// background watcher and batch_poll run on: the submits in flight plus the
// naming lock and the alias slots, the in-flight batch watchers, and the
// in-flight poll frames. Pure module state, no ctx coupling: core/, tools/ and
// server/ import this directly. A host restart clears all of it: for a submit
// that is exactly what the stale-submitting detection relies on (a job file
// still in its provisional `submitting` state with no live entry here means
// the host died mid-submit), and the job file records nothing about a
// watcher, so batch_poll then polls on its own.
import path from 'node:path'
import limits from '../limits.js'

// The live table and the watcher table are keyed by run directory. Windows
// path casing is not canonical (D:\x vs d:\x are the same directory but
// different strings), so the key folds case there — a mixed-case poll used to
// read as "no live submit" and report a phantom host restart.
const runKey = (runDir) => {
  const abs = path.resolve(String(runDir))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

// ---- submit coordination ------------------------------------------------------
//
// Background-submit coordination for batch_submit's ctx.jobs task (the typed
// handle a MODEL call's remote submit returns): the in-process registry of
// submits still in flight plus the two serialization devices concurrent
// background submits need.
//
// - live table: resolved run dir -> { bgJobId, startedAt }. Written inside
//   the jobs starter (synchronously, before the registry commits the job) and
//   cleared when the background body settles, AFTER its final job-file write —
//   so "not live" always means the file has reached a final state, or the
//   process that owned it is gone.
// - submit lock, keyed by remote_root: the naming critical section. RawResults
//   lives on a shared filesystem, so the key is the root, not the machine.
//   Auto-naming lists the directory and picks the next free Sim name; two
//   unserialized submits can list the same siblings and pick the same name
//   (the directory only appears once an upload creates it), so the critical
//   section ends with an explicit mkdir placeholder. The worker scripts tree
//   uploads inside the same critical section: concurrent submits rewrite the
//   SAME remote .py paths, and a half-written file is importable by a worker
//   another submit just launched — serializing both is the fix that adds no
//   new semantics. In-process only (two host instances racing on one root are
//   out of scope, as today).
// - alias slots: background submits share the dsh-ssh connection pool and
//   every upload opens an SFTP channel on it — a burst of concurrent submits
//   hits the OpenSSH MaxSessions limit (`Channel open failure`).
//   BG_SUBMIT_CONCURRENCY bounds how many background submits per alias run at
//   once, the run-dir uploads after the critical section included. An
//   alias-less (in-cluster) submit copies files locally and is not limited.
//   This is not the foreground "no waiting, no semaphore" ruling of
//   channel/remote.js: it bounds only background tasks, which never hold a
//   model-facing call open.
// Both waits are abortable by the task-owned signal: a cancelled submit that
// is still queued never reaches the remote side.
// (covered by tests/batch.test.mjs — the background submit group)
export const BG_SUBMIT_CONCURRENCY = 3

const live = new Map() // resolved run dir -> { bgJobId, startedAt }
const lockTails = new Map() // remote root -> settles when the current holder releases
const aliasSlots = new Map() // alias -> { active, queue: [{ settle, detach }] }

// A cancel that landed while the submit was WAITING (for the lock or a slot).
// A cancel during the work itself surfaces as the channel call's own abort
// failure; the background body reads both as "cancelled before the launch".
export class BgSubmitCancelled extends Error {
  constructor(reason) {
    super(`cancelled while queued: ${reason ?? 'background job killed'}`)
    this.name = 'BgSubmitCancelled'
  }
}

// `promise` is known never to reject; the only way out early is the abort.
function waitAbortable(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new BgSubmitCancelled(signal.reason))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new BgSubmitCancelled(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(() => { signal.removeEventListener('abort', onAbort); resolve() })
  })
}

// Run `fn` as the only holder for `key`. FIFO by arrival; a waiter that is
// cancelled while queued releases its turn without touching `fn`.
export async function withSubmitLock(key, fn, signal = null) {
  const previous = lockTails.get(key) ?? Promise.resolve()
  let release = () => {}
  const held = new Promise((resolve) => { release = resolve })
  const tail = previous.then(() => held)
  lockTails.set(key, tail)
  try {
    await waitAbortable(previous, signal)
    if (signal?.aborted) throw new BgSubmitCancelled(signal.reason)
    return await fn()
  } finally {
    release()
    if (lockTails.get(key) === tail) lockTails.delete(key)
  }
}

// Run `fn` inside one of the alias's BG_SUBMIT_CONCURRENCY slots. FIFO by
// arrival; a slot handed to a waiter is never up for grabs in between.
export async function withAliasSlot(alias, fn, signal = null) {
  if (!alias) return fn()
  if (signal?.aborted) throw new BgSubmitCancelled(signal.reason)
  const slot = aliasSlots.get(alias) ?? { active: 0, queue: [] }
  aliasSlots.set(alias, slot)
  if (slot.active < BG_SUBMIT_CONCURRENCY && slot.queue.length === 0) {
    // free capacity and nobody waiting: the slot is taken HERE, synchronously —
    // a count bumped after an await would let every same-tick arrival in
    slot.active += 1
  } else {
    await new Promise((resolve, reject) => {
      let onAbort = null
      const entry = {
        settle: resolve,
        detach: () => signal?.removeEventListener('abort', onAbort),
      }
      onAbort = () => {
        const i = slot.queue.indexOf(entry)
        if (i >= 0) slot.queue.splice(i, 1)
        reject(new BgSubmitCancelled(signal.reason))
      }
      slot.queue.push(entry)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    // a holder handed the slot over: its count is already paid
  }
  try {
    return await fn()
  } finally {
    const next = slot.queue.shift()
    if (next) {
      // hand the slot over: this holder's count becomes the waiter's
      next.detach()
      next.settle(true)
    } else {
      slot.active -= 1
      if (slot.active === 0) aliasSlots.delete(alias)
    }
  }
}

export function markLiveSubmit(runDir, { bgJobId = null, startedAt = null } = {}) {
  live.set(runKey(runDir), { bgJobId, startedAt })
}

export function isLiveSubmit(runDir) {
  return live.has(runKey(runDir))
}

// Only the submit that OWNS the live entry may clear it: two overlapping
// background submits of the same run_dir used to delete each other's record,
// and the survivor was then reported as a stale mid-submit from a restart.
export function clearLiveSubmit(runDir, bgJobId = null) {
  const key = runKey(runDir)
  const cur = live.get(key)
  if (!cur) return
  if (bgJobId != null && cur.bgJobId != null && cur.bgJobId !== bgJobId) return
  live.delete(key)
}

// Test seam: the tables are module state; tests reset them between cases.
export function resetBgSubmitForTest() {
  live.clear()
  lockTails.clear()
  aliasSlots.clear()
}

// ---- batch watchers -----------------------------------------------------------
//
// The ctx.jobs tasks that monitor a submitted batch and report its verdict.
// One watcher per run directory.
//
// - a watcher is { id, jobId, remoteDir, frame, settled, result, done, cancel }:
//   `frame` is the latest poll frame, `result` the payload a settled watcher
//   hands out (the terminal verdict, or the frame it retired on at the end of
//   its watch window) and null when it was lost or cancelled, `done` never
//   rejects;
// - one per run directory: registering a second watcher cancels the first,
//   and a submit into a directory supersedes its watcher the same way — the
//   previous run's terminal verdict is never handed out as the new run's.
const watches = new Map() // resolved run dir -> watcher

export function getBatchWatch(runDir) {
  return watches.get(runKey(runDir)) ?? null
}

// Register a watcher for a run directory, cancelling the one already there.
// Called inside the jobs starter, so the entry is committed synchronously
// with the job: a poll that reads a complete job record always finds the
// watcher registered right after it.
export function registerBatchWatch(runDir, watch) {
  const key = runKey(runDir)
  const previous = watches.get(key)
  if (previous && previous !== watch) {
    previous.cancel('superseded by a newer submit for this run directory')
  }
  watches.set(key, watch)
  return watch
}

// Only the watcher that OWNS the entry may clear it.
export function clearBatchWatch(runDir, watch) {
  const key = runKey(runDir)
  if (watches.get(key) === watch) watches.delete(key)
}

// Cancel and forget whatever watches a run directory — a submit into it.
export function supersedeBatchWatch(runDir) {
  const previous = getBatchWatch(runDir)
  if (previous) previous.cancel('superseded by a newer submit for this run directory')
  watches.delete(runKey(runDir))
}

// Test seam: a watcher loop keeps ticking until it is cancelled, so the
// suite cancels every live one between cases.
export function cancelAllBatchWatchesForTest() {
  for (const watch of watches.values()) watch.cancel('test teardown')
  watches.clear()
}

// ---- poll frames --------------------------------------------------------------
//
// In-flight poll frames keyed by tool call id (§4.1): while a blocking
// batch_poll call ticks, every parsed frame is published here under the
// call's exec.callId — the host mints that id at dispatch (the dsh-tools
// pipeline) and the session card's toolview owner carries the same one, so
// /api/progress-remote can serve the card the tool's own latest frame
// straight from memory, zero exec on the read side: one poller, every reader
// of that call. An entry lives exactly as long as the call — the tool deletes
// it in a finally on settle whatever the outcome — so existence IS the
// in-flight signal: no TTL, and settled or replayed cards simply miss and
// fall back to the endpoint's own poll. The cap is only a leak guard
// (insertion-order prune, the progressRemote.js remoteCache idiom).
// (covered by tests/pollframes.test.mjs — the store contract; the write and
// read sides by tests/batch.test.mjs and tests/progress.test.mjs)
const STORE_MAX = limits.store_max
const frames = new Map() // callId -> { ts, runDir, frame }

export function setPollFrame(callId, runDir, frame) {
  frames.set(String(callId), { ts: Date.now(), runDir, frame })
  if (frames.size > STORE_MAX) {
    // Insertion-order prune: drop the oldest entry (first Map key).
    frames.delete(frames.keys().next().value)
  }
}

export function getPollFrame(callId) {
  return frames.get(String(callId)) ?? null
}

export function deletePollFrame(callId) {
  frames.delete(String(callId))
}

// Test seam: the store is module state; tests reset it between cases.
export function resetPollFramesForTest() {
  frames.clear()
}
