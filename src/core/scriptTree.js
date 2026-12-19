// The worker scripts tree: its single listings (the python tree and the
// sibling assets bucket), the lazy project-local staging built on them, and
// the batch_submit sync marker that records where the tree was uploaded.
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { atomicWrite, readJsonTolerant, withFileLock } from '../lib/io.js'

// ---- project-local staging ----------------------------------------------------
//
// Lazy project script staging — the copy-if-missing half of the 2026-11-26
// package-path-first policy (the plotly shape): a fresh project resolves its
// worker scripts tree straight from the PACKAGE install location (the
// SmartAnaSim sibling in either layout — see defaultSimScriptsDir /
// resolveScriptsSource in settings.js) and never seeds .harnessams/scripts
// at init. A local copy exists only where a config EXPLICITLY points at one
// — the legacy flipped layout (pre-2026-11-26 inits wrote
// <project>/.harnessams/scripts into sim_scripts_dir) or a hand-set root —
// and those are healed lazily at self-check start (the
// isProjectLocalScriptsRoot gate). The batch channel needs the sibling
// assets/ bucket either way (snp_common resolves its pure-stdlib fallback
// at <scripts root>/../assets/numfallback.py — the SmartAnaSim package
// layout, mirrored by the legacy project-local .harnessams pair).
// The self-check testbench is assembled in-process (core/selfcheck.js) — no
// self-check script is ever staged into the project.
//
// Copy-if-missing per file: a copy the user edited is never clobbered, a
// partial tree gets completed, an up-to-date project is a no-op. The source
// root is resolved by the caller and passed in — the staging half imports
// nothing of the package (lib/io.js is the sync marker's).

// The python tree walk — the single implementation (the batch channel's
// pluginScripts uploads the same tree this module stages).
export function listPyTree(root) {
  const out = []
  const walk = (dir, prefix) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '__pycache__') continue
      const rel = prefix ? prefix + '/' + ent.name : ent.name
      const abs = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(abs, rel)
      else if (ent.name.endsWith('.py')) out.push({ rel, local: abs })
    }
  }
  walk(root, '')
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

// The sibling assets listing — the single implementation (the batch channel's
// pluginAssets uploads the same bucket this module stages).
export function listAssets(srcRoot) {
  // sibling assets/ of the scripts root (see the staging comment above)
  const dir = path.join(path.resolve(srcRoot), '..', 'assets')
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return { dir, files: [] }
  }
  return {
    dir,
    files: entries.filter((e) => e.isFile() && e.name.endsWith('.py'))
      .map((e) => ({ rel: e.name, local: path.join(dir, e.name) }))
      .sort((a, b) => a.rel.localeCompare(b.rel)),
  }
}

async function copyIfMissing(local, dest) {
  if (fs.existsSync(dest)) return false
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  await fsp.copyFile(local, dest)
  return true
}

// True when the resolved scripts root is the project's OWN .harnessams tree
// (the legacy flipped layout or an explicit config) — the only root shape a
// local copy-if-missing heal still makes sense for under the
// package-path-first policy.
export function isProjectLocalScriptsRoot(projectPath, scriptsRoot) {
  if (typeof projectPath !== 'string' || !projectPath) return false
  const local = path.join(path.resolve(projectPath), '.harnessams', 'scripts')
  return path.resolve(String(scriptsRoot)) === local
}

// Stage the project's reusable simulation scripts. Returns what it laid down
// (for observability); missing sources fail open (an empty staged list — the
// batch channel's own guidance fires later if the configured root is unusable).
export async function ensureProjectScripts(workspacePath, srcRoot) {
  const scriptsDir = path.join(workspacePath, '.harnessams', 'scripts')
  const assetsDir = path.join(workspacePath, '.harnessams', 'assets')
  const staged = []

  // the dir must exist even when nothing was copied (an empty scripts root is
  // still a resolvable one — simScriptsDir() requires existence)
  await fsp.mkdir(scriptsDir, { recursive: true })

  const src = srcRoot ? path.resolve(srcRoot) : null
  if (src && fs.existsSync(src) && fs.statSync(src).isDirectory()
    && path.resolve(scriptsDir) !== path.resolve(src)) {
    for (const f of listPyTree(src)) {
      if (await copyIfMissing(f.local, path.join(scriptsDir, ...f.rel.split('/')))) staged.push(f.rel)
    }
    for (const f of listAssets(src).files) {
      if (await copyIfMissing(f.local, path.join(assetsDir, f.rel))) staged.push(`assets/${f.rel}`)
    }
  }

  return { scriptsDir, assetsDir, staged }
}

// ---- batch_submit sync marker -------------------------------------------------
//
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
