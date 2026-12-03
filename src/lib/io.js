// Shared IO primitives — the single implementation of each (D-001): the
// promisified execFile shared by every local process channel, the BOM-tolerant
// JSON readers, and the atomic tmp+rename writers. Zero dependencies beyond
// node builtins: lib/ holds leaf primitives only, and no project or session
// context ever enters this layer.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const execFileAsync = promisify(execFile)

// BOM-tolerant parse of already-read text (the parse half alone, for
// consumers that read with their own async fs).
export function parseJsonBom(text) {
  const s = String(text)
  return JSON.parse(s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)
}

// Tolerant JSON read: strip a UTF-8 BOM before parsing, null on ANY failure
// (missing, unreadable, corrupt). The plugin's own writes are atomic and
// BOM-free; hand-copied fixtures and zh-CN Windows editors are not.
export function readJsonTolerant(file) {
  try {
    return parseJsonBom(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// Strict variant for fail-loud consumers: the same BOM tolerance, but a read
// or parse failure throws (the caller decides what a missing file means).
export function readJsonBom(file) {
  return parseJsonBom(fs.readFileSync(file, 'utf8'))
}

// Atomic write (tmp + rename): a reader never sees a half-written file, and a
// crashed writer leaves at most a stray .tmp beside the target. The async and
// sync twins both exist because live call sites use both styles.
// Two hard edges learned on Windows (2026-12-03 review):
//   - the tmp name carries the pid and a random suffix: a FIXED `file + .tmp`
//     let two concurrent writers of the same target clobber each other's
//     half-written file (and the trash's meta write was one of them);
//   - a rename over a file some other handle holds open (a concurrent reader,
//     a virus scanner) fails with EPERM/EACCES — transient, so both twins
//     retry it on a short backoff before reporting.
const RENAME_RETRY_MS = [5, 10, 20, 40, 80, 160, 320, 640, 1000]
const RENAME_TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY'])

const tmpPathFor = (file) => `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`

// Per-target write chain: the last writer of a target wins, but no two writes
// interleave their tmp+rename pair.
const writeChains = new Map()

function enqueue(key, work) {
  const prev = writeChains.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(work)
  writeChains.set(key, run)
  const clear = () => { if (writeChains.get(key) === run) writeChains.delete(key) }
  run.then(clear, clear)
  return run
}

async function writeAtomic(file, text) {
  const tmp = tmpPathFor(file)
  try {
    await fsp.writeFile(tmp, text, 'utf8')
    for (let attempt = 0; ; attempt++) {
      try {
        return await fsp.rename(tmp, file)
      } catch (e) {
        const transient = process.platform === 'win32' && RENAME_TRANSIENT.has(e?.code)
        if (!transient || attempt >= RENAME_RETRY_MS.length) throw e
        await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS[attempt]))
      }
    }
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

export function atomicWrite(file, text) {
  return enqueue(path.resolve(file), () => writeAtomic(file, text))
}

export function atomicWriteSync(file, text) {
  const tmp = tmpPathFor(file)
  fs.writeFileSync(tmp, text, 'utf8')
  let last = null
  for (let attempt = 0; attempt <= RENAME_RETRY_MS.length; attempt++) {
    try {
      return fs.renameSync(tmp, file)
    } catch (e) {
      last = e
      const transient = process.platform === 'win32' && RENAME_TRANSIENT.has(e?.code)
      if (!transient || attempt === RENAME_RETRY_MS.length) break
      // sync twin: a busy-wait is unacceptable, so yield the loop once and
      // retry; the backoff table still caps the attempts
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(RENAME_RETRY_MS[attempt], 50))
    }
  }
  try { fs.rmSync(tmp, { force: true }) } catch { /* already renamed */ }
  throw last
}

// Serialize a read-modify-write section over one file (the global store's
// pin/local-fact/freshness updaters): atomicWrite alone prevents tearing, not
// the lost update two concurrent readers-writers produce.
const fileLocks = new Map()

export function withFileLock(file, fn) {
  const key = path.resolve(file)
  const prev = fileLocks.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  fileLocks.set(key, run)
  const clear = () => { if (fileLocks.get(key) === run) fileLocks.delete(key) }
  run.then(clear, clear)
  return run
}
