// In-flight batch watchers — the ctx.jobs tasks that monitor a submitted
// batch and report its verdict. One watcher per run directory, pure module
// state, no ctx coupling (the core/bgsubmit.js precedent; tools/ imports it
// directly). A host restart clears all of it: the job file records nothing
// about a watcher, so batch_poll then polls on its own.
//
// - a watcher is { id, jobId, remoteDir, frame, settled, result, done, cancel }:
//   `frame` is the latest poll frame, `result` the payload a settled watcher
//   hands out (the terminal verdict, or the frame it retired on at the end of
//   its watch window) and null when it was lost or cancelled, `done` never
//   rejects;
// - one per run directory: registering a second watcher cancels the first,
//   and a submit into a directory supersedes its watcher the same way — the
//   previous run's terminal verdict is never handed out as the new run's.
import path from 'node:path'

const watches = new Map() // resolved run dir -> watcher

// Windows path casing is not canonical (D:\x vs d:\x are the same directory
// but different strings), so the key folds case there.
const watchKey = (runDir) => {
  const abs = path.resolve(String(runDir))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function getBatchWatch(runDir) {
  return watches.get(watchKey(runDir)) ?? null
}

// Register a watcher for a run directory, cancelling the one already there.
// Called inside the jobs starter, so the entry is committed synchronously
// with the job: a poll that reads a complete job record always finds the
// watcher registered right after it.
export function registerBatchWatch(runDir, watch) {
  const key = watchKey(runDir)
  const previous = watches.get(key)
  if (previous && previous !== watch) {
    previous.cancel('superseded by a newer submit for this run directory')
  }
  watches.set(key, watch)
  return watch
}

// Only the watcher that OWNS the entry may clear it.
export function clearBatchWatch(runDir, watch) {
  const key = watchKey(runDir)
  if (watches.get(key) === watch) watches.delete(key)
}

// Cancel and forget whatever watches a run directory — a submit into it.
export function supersedeBatchWatch(runDir) {
  const previous = getBatchWatch(runDir)
  if (previous) previous.cancel('superseded by a newer submit for this run directory')
  watches.delete(watchKey(runDir))
}

// Test seam: a watcher loop keeps ticking until it is cancelled, so the
// suite cancels every live one between cases.
export function cancelAllBatchWatchesForTest() {
  for (const watch of watches.values()) watch.cancel('test teardown')
  watches.clear()
}
