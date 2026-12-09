// Scripts-tree sync marker for batch_submit: which (machine, remote scripts
// root) pair already holds the local worker scripts tree, so a submit stages
// the tree once instead of on every call (nine uploads of the same bytes on
// every submit was seconds of pure overhead, and a second submit re-writing
// the same remote .py files while a worker another submit just launched was
// importing them was a real failure). Pure module state on disk — the marker
// is a project file, nothing in memory — so tools/ imports it directly.
//
// - marker file: <project>/.harnessams/scripts_synced.json, one entry per
//   key "<machine alias or local>|<remote scripts root>";
// - the entry carries a digest of the LOCAL tree as it stood at the upload
//   (relative path, size and mtime of every script and asset file): an edited
//   or upgraded tree digests differently and uploads again, an unchanged one
//   is recognized. The marker therefore never pins a stale remote copy of a
//   tree that moved on;
// - `sync_scripts: true` forces an upload whatever the marker says (the
//   self-check does exactly that, so it is also the refresh entry after an
//   upgrade), `sync_scripts: false` never uploads.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite, readJsonTolerant, withFileLock } from '../lib/io.js'
import { listAssets, listPyTree } from './scriptStage.js'

export function scriptsSyncMarkerPath(projectPath) {
  return path.join(path.resolve(String(projectPath)), '.harnessams', 'scripts_synced.json')
}

// One entry per (machine alias, remote scripts root) pair. An alias-less
// submit (in-cluster LSF: the transfer is a local copy) keys as "local".
export function scriptsSyncKey(alias, scriptsRoot) {
  return `${alias || 'local'}|${String(scriptsRoot).replace(/\/+$/, '')}`
}

// The digest of the local worker tree plus its sibling assets bucket — the
// same two listings the upload walks.
export function scriptsTreeFingerprint(root) {
  const files = [
    ...listPyTree(root).map((f) => [`scripts/${f.rel}`, f.local]),
    ...listAssets(root).files.map((f) => [`assets/${f.rel}`, f.local]),
  ]
  const rows = files.map(([rel, local]) => {
    const st = fs.statSync(local)
    return `${rel}\t${st.size}\t${Math.round(st.mtimeMs)}`
  })
  return crypto.createHash('sha1').update(rows.join('\n')).digest('hex')
}

function markerOf(projectPath) {
  const marker = readJsonTolerant(scriptsSyncMarkerPath(projectPath))
  return marker && typeof marker === 'object' && !Array.isArray(marker) ? marker : {}
}

// The recorded sync of one key: the entry when the remote tree there is the
// local tree as it stands now, null when it was never staged or has moved on.
export function scriptsSynced(projectPath, key, fingerprint) {
  const entry = markerOf(projectPath)[key]
  return entry && typeof entry === 'object' && entry.fingerprint === fingerprint ? entry : null
}

// Record a complete, successful upload. The read-modify-write runs under the
// marker file's lock: two submits to different machines may finish together.
export async function markScriptsSynced(projectPath, key, { files, fingerprint }) {
  const file = scriptsSyncMarkerPath(projectPath)
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await withFileLock(file, async () => {
    const marker = markerOf(projectPath)
    marker[key] = { at: new Date().toISOString(), files, fingerprint }
    await atomicWrite(file, JSON.stringify(marker, null, 2) + '\n')
  })
}
