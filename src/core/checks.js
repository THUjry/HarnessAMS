// Local environment checks. The per-machine remote check buttons were retired
// with the Overview health-check panel (2026-11-18): the project-settings +
// self-check block is the Overview's single entry now, and this module feeds
// two consumers — the "list local environment" button and the AGENTS.md
// project-config sync (the local python facts persisted at finalize).
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { readSettingsAt } from './settings.js'
import { sasPython } from '../channel/py.js'

// Node + python facts for the AGENTS.md config table, the local-env rows, and
// the finalize-side measurement (persistLocalFacts). Never throws. The python
// facts are the SmartAnaSim resolver's own probe — this plugin runs no python
// to learn them; without a usable python (or without the plugin) they degrade
// to empty strings plus .error, so one absent interpreter cannot fail a config
// sync.
export async function localEnvFacts(ctx) {
  const node = { version: process.version, path: process.execPath }
  const p = await sasPython(ctx)
  const python = p.command
    ? { version: p.version ?? '', path: p.executable ?? '', numpy: p.numpy ?? null, error: '' }
    : { version: '', path: '', numpy: null, error: p.error ?? 'no python on this host' }
  return { node, python }
}

// The "local compute" settings row's presence verdict (2026-11-30 user
// ruling): python at the measured path is enough — no interpreter run, just
// fs.existsSync on the persisted local_python_path (the fact a finalize/env
// listing measured). exists is null while nothing is measured yet (the row
// keeps its usual fallback); never throws.
export function localPythonPresence(projectPath) {
  const out = { path: null, version: null, exists: null }
  if (typeof projectPath !== 'string' || !projectPath) return out
  try {
    const settings = readSettingsAt(projectPath)
    out.version = settings.local_python_version ?? null
    out.path = settings.local_python_path ?? null
  } catch { /* unreadable config — nothing measured */ }
  if (typeof out.path === 'string' && out.path) {
    out.exists = fs.existsSync(out.path)
  }
  return out
}

// `rootPath` anchors the disk-capacity and writability rows — the project root
// (the family workspace_root config is retired; the Overview passes the
// session's project path). `ctx` reaches the SmartAnaSim python resolver.
export async function runLocalChecks(rootPath, ctx) {
  const root = typeof rootPath === 'string' && rootPath ? rootPath : process.cwd()
  const results = []
  const t = async (name, fn) => {
    const t0 = Date.now()
    try { results.push({ item: name, ...(await fn()), ms: Date.now() - t0, ok: true }) }
    catch (e) { results.push({ item: name, ok: false, detail: String(e.message ?? e), ms: Date.now() - t0 }) }
  }
  await t('Connectivity (local)', async () => ({ result: 'local', detail: os.hostname() }))
  // Node/Python carry the absolute executable path in .detail — the AGENTS.md
  // config table stores version + path, and the row keeps the same facts.
  await t('Node', async () => ({ result: process.version, detail: process.execPath }))
  await t('Python', async () => {
    const p = (await localEnvFacts(ctx)).python
    if (!p.version) throw new Error(p.error || 'no python on this host')
    return { result: 'Python ' + p.version, detail: (p.path || '(executable path not resolved)')
      + (p.numpy ? `, numpy: ${p.numpy}` : '') }
  })
  await t('Disk capacity (workspace)', async () => {
    const st = await fsp.statfs(root)
    const total = Number(st.blocks) * Number(st.bsize)
    const free = Number(st.bavail) * Number(st.bsize)
    if (!total) throw new Error('statfs returned 0')
    const row = { result: `${(total / 2 ** 30).toFixed(1)} GiB total, ${(free / 2 ** 30).toFixed(1)} GiB free `
      + `(${(100 * (total - free) / total).toFixed(0)}% used)` }
    // `warn` only when it applies: an own key holding undefined fails the tool
    // registry's lossless-JSON check, so the env rows must stay JSON-clean
    // (they are the harnessams_selfcheck action=env tool result).
    if (free / total < 0.1) row.warn = 'free space < 10%'
    return row
  })
  await t('Workspace writable', async () => {
    const probe = path.join(root, '.write_probe')
    await fsp.writeFile(probe, 'ok')
    await fsp.rm(probe)
    return { result: 'writable' }
  })
  return results
}
