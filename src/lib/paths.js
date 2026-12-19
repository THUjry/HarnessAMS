// Path primitives — the single implementation of each, no fs and no channel.
// Local half: where the package and the host home sit. Remote half: the POSIX
// path string logic shared by the batch channel, the self-check chains and the
// AGENTS.md block writer (agentsmd importing it from core/batch.js would close
// a cycle through settings: agentsmd <- settings <- batch <- agentsmd).
// src/ IS the npm package root in this plugin (unlike SmartAnaSim, whose
// package root sits above src/); DSH_HOME is the host's profile root (~/.dsh
// by default, DSH_HOME override).
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// ---- package location and host home -------------------------------------------
// The npm package root (src/), resolved from this module (src/lib/ is one
// level down).
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// The DSH host home: the DSH_HOME override when set, else ~/.dsh.
export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

// ---- remote (POSIX) paths -----------------------------------------------------

export function remoteJoin(...parts) {
  return path.posix.join(...parts)
}

export function normalizeRemoteRoot(root) {
  const r = path.posix.normalize(String(root ?? '').replace(/\\/g, '/'))
  if (!r || r === '.' || !r.startsWith('/')) throw new Error(`remotePath must be absolute: ${root}`)
  return r.replace(/\/+$/, '') || '/'
}

export function resolveRemoteDir(remoteRoot, remoteDir) {
  const root = normalizeRemoteRoot(remoteRoot)
  if (!remoteDir || typeof remoteDir !== 'string') throw new Error('remote_dir is required')
  const raw = remoteDir.replace(/\\/g, '/')
  const candidate = raw.startsWith('/') ? path.posix.normalize(raw) : path.posix.join(root, raw)
  if (candidate !== root && !candidate.startsWith(root + '/')) {
    throw new Error(`remote_dir escapes the remote workspace (${root}): ${remoteDir}`)
  }
  return candidate
}

// The default remote scripts root convention: <remote_root>/.harnessams/scripts
// (the AGENTS.md yaml row renders the same path).
export function defaultRemoteScriptsDir(remoteRoot) {
  return remoteJoin(remoteRoot, '.harnessams', 'scripts')
}

export function sanitizeRel(rel) {
  const normalized = path.posix.normalize(String(rel ?? '').replace(/\\/g, '/'))
  if (!normalized || normalized === '.' || normalized.startsWith('/')
      || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`unsafe relative path: ${rel}`)
  }
  return normalized
}
