// Remote live progress for the batch_poll session card (client.js useSimProgress,
// §4.1): reads the batch's own progress files on the executing side — over the
// dsh-ssh exec funnel (every out-of-cluster job, the login-node local run
// included), or locally through the ctx.shell seam for an in-cluster
// LSF job (no machine in the job file; bjobs and the progress files live on
// this host's shared filesystem) — the same pollCommand one-shot the
// batch_poll tool runs, minus the queue-id ceremony. Everything the poll needs
// (machine alias, remote dir, job id, total_points fallback) comes from the
// run dir's .batch_job.json that batch_submit wrote — the caller supplies
// nothing beyond the fenced runDir.
// Like remotebrowse.js this server module bridges to remote.js/batch.js helpers
// (pure modules, no ctx coupling); progress.js itself stays a pure local-fs read.
//
// A short single-flight cache bounds the ssh pressure: however many cards poll
// (and however often scroll remounts refetch), each run dir costs at most one
// exec channel per TTL window — comfortably under the ~10-channel MaxSessions
// budget of one shared connection. Failures resolve to { unreachable: true }
// (HTTP 200) so the card keeps its last frame plus a dim note instead of going
// blank — the §4.1 rule: a visible card at every moment, placeholder never.
// The callId fast path comes first: a card whose own batch_poll call is in
// flight passes that call's id (exec.callId) and is served the tool's latest
// published frame from the in-flight store (core/pollframes.js) — zero exec
// while the single poller ticks. Misses (settled calls, replayed cards, hosts
// without callId) fall through to the single-flight poll below.
import path from 'node:path'
import { readRunProgress } from '../core/progress_files.js'
import { getPollFrame } from '../core/pollframes.js'
import { readJob, pollCommand, parsePollOutput } from '../core/batch.js'
import { resolveRemoteDir } from '../lib/remotepath.js'
import { resolveMachine, buildChannel } from '../channel/remote.js'
import { isLiveSubmit } from '../core/bgsubmit.js'
import { readProgressRemoteConfig } from '../core/globalstore.js'

const remoteCache = new Map() // resolved runDir -> { ts, promise }

// One remote poll, uncached. Never rejects — every failure becomes the
// unreachable shape the client renders as "keep last frame + note".
async function pollRemoteJob(ctx, runDir, job, timeoutMs) {
  try {
    // lsf asks bjobs; the detached launches (ssh, out-of-cluster local) read
    // the progress files alone
    const scheduler = job.scheduler === 'local' ? 'local' : job.scheduler === 'ssh' ? 'ssh' : 'lsf'
    const jobId = String(job.job_id ?? '')
    if (!/^[\w.-]+$/.test(jobId)) throw new Error(`job file has no usable job_id (${jobId || 'none'})`)
    // In-cluster LSF (no machine recorded): poll through the local shell seam
    // (the channel matrix builder — alias null selects the local path).
    let remoteRoot = job.remote_root
    let alias = null
    if (!(scheduler === 'lsf' && job.cluster_env === 'in-cluster' && !job.machine_id)) {
      const target = await resolveMachine(ctx, job.machine_id, job.remote_root)
      remoteRoot = target.remoteRoot
      alias = target.alias
    }
    const channel = buildChannel(ctx, { alias, inCluster: job.cluster_env === 'in-cluster' })
    const exec = channel.exec
    const remoteDir = resolveRemoteDir(remoteRoot, job.remote_dir)
    const r = await exec(pollCommand({ remoteDir, jobId, scheduler }), { timeoutMs })
    if (!r.ok) {
      return { remote: true, unreachable: true, run_dir: runDir,
        error: String(r.stderr || r.stdout || r.text || 'remote poll failed').slice(0, 400) }
    }
    return { remote: true, run_dir: runDir, ...parsePollOutput(r.stdout, { total: job.total_points }) }
  } catch (e) {
    return { remote: true, unreachable: true, run_dir: runDir, error: String(e?.message ?? e).slice(0, 400) }
  }
}

// A background submit's provisional or failed job record carries no remote
// dir and no job id — there is nothing to poll remotely. `submitting` answers
// the 0/N first frame with zero ssh; a failed submit, or a provisional record
// with no live submit behind it (the host was restarted mid-submit), answers
// the unreachable shape so the card keeps its last frame and shows the reason.
function pendingSubmitPayload(job, runDir) {
  const total = Number(job.total_points) || 0
  if (job.state === 'submit_failed') {
    return { remote: true, unreachable: true, run_dir: runDir,
      error: `batch submit failed at the ${job.step ?? 'unknown'} step: ${job.error ?? 'no detail'}` }
  }
  if (!isLiveSubmit(runDir)) {
    return { remote: true, unreachable: true, run_dir: runDir,
      error: `stale submitting record (started_at ${job.started_at ?? 'unknown'}): the host was restarted `
        + 'mid-submit — verify the remote state before re-submitting' }
  }
  return {
    remote: true, submitting: true, run_dir: runDir, state: 'submitting', job_state: 'submitting',
    total, completed: 0, succeeded: 0, failed: 0, pending: total, compute_node: null,
    updated_at: job.started_at ?? null,
  }
}

export async function progressRemotePayload(ctx, runDir, callId) {
  const dir = String(runDir ?? '').trim()
  const job = dir ? readJob(dir) : null
  if (!job || (job.scheduler === 'local' && job.cluster_env !== 'out-of-cluster')) {
    // Not a submitted batch (local sweep / plain directory), or an in-cluster
    // scheduler=local one — the run directory IS the truth on this host: local
    // semantics, identical to /api/progress (the client normalizes both
    // shapes alike). An out-of-cluster scheduler=local job (the login-node
    // run) is a remote batch and takes the poll below.
    // Without the local branch the endpoint tried to resolve a remote machine
    // off a job file that has none, answered `unreachable`, and the card froze
    // on its first frame (2026-11-23 instance check).
    return { remote: false, ...readRunProgress(dir) }
  }
  if (job.state === 'submitting' || job.state === 'submit_failed') return pendingSubmitPayload(job, dir)
  const key = path.resolve(dir)
  // In-flight fast path: the entry exists exactly while the card's own poll
  // call ticks (the tool deletes it on settle), and the run dir must match —
  // a stale or foreign id simply misses and takes the poll below.
  if (callId) {
    const live = getPollFrame(String(callId))
    if (live && path.resolve(live.runDir) === key) {
      return { remote: true, run_dir: dir, ...live.frame }
    }
  }
  const cfg = await readProgressRemoteConfig()
  const hit = remoteCache.get(key)
  if (hit && Date.now() - hit.ts < cfg.cache_ttl_sec * 1000) return hit.promise
  const promise = pollRemoteJob(ctx, dir, job, cfg.poll_timeout_sec * 1000)
  remoteCache.set(key, { ts: Date.now(), promise })
  if (remoteCache.size > cfg.cache_max) {
    // Insertion-order prune: drop the oldest entry (first Map key).
    remoteCache.delete(remoteCache.keys().next().value)
  }
  return promise
}

// Test seam: the single-flight cache is module state; tests reset it between cases.
export function resetRemoteCacheForTest() {
  remoteCache.clear()
}
