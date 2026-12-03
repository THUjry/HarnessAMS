// Background-submit coordination for batch_submit's ctx.jobs task (the typed
// handle a MODEL call's remote submit returns): the in-process registry of
// submits still in flight plus the two serialization devices concurrent
// background submits need. Pure module state, no ctx coupling — tools/,
// server/ and core/progress_files.js import it directly (the
// core/pollframes.js precedent). A host restart clears all of it, which is
// exactly what the stale-submitting detection relies on: a job file still in
// its provisional `submitting` state with no live entry here means the host
// died mid-submit.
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
import path from 'node:path'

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

// Windows path casing is not canonical (D:\x vs d:\x are the same directory but
// different strings), so the key folds case there — a mixed-case poll used to
// read as "no live submit" and report a phantom host restart.
const liveKey = (runDir) => {
  const abs = path.resolve(String(runDir))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function markLiveSubmit(runDir, { bgJobId = null, startedAt = null } = {}) {
  live.set(liveKey(runDir), { bgJobId, startedAt })
}

export function isLiveSubmit(runDir) {
  return live.has(liveKey(runDir))
}

// Only the submit that OWNS the live entry may clear it: two overlapping
// background submits of the same run_dir used to delete each other's record,
// and the survivor was then reported as a stale mid-submit from a restart.
export function clearLiveSubmit(runDir, bgJobId = null) {
  const key = liveKey(runDir)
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
