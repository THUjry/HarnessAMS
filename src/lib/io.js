// Shared IO primitives — the single implementation of each (D-001): the
// promisified execFile shared by every local process channel, the BOM-tolerant
// JSON readers, and the atomic tmp+rename writers. Zero dependencies beyond
// node builtins: lib/ holds leaf primitives only, and no project or session
// context ever enters this layer.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import fsp from 'node:fs/promises'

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
// On Windows a rename over a file some other handle holds open (a concurrent
// reader, a virus scanner) fails with EPERM/EACCES — a transient state, so
// the async twin retries the rename on a short backoff before reporting it.
const RENAME_RETRY_MS = [5, 10, 20, 40, 80, 160, 320, 640, 1000]
const RENAME_TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY'])

export async function atomicWrite(file, text) {
  const tmp = file + '.tmp'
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
}

export function atomicWriteSync(file, text) {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}
