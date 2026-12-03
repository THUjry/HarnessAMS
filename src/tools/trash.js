// Workspace trash (safety by default): deletion never destroys. Two sharp edges
// are fenced: restore/purge/empty resolve entry names strictly inside the trash
// root (a ../ name would escape — and purge is a recursive delete), and every
// entry is a DIRECTORY holding the item plus .trash_meta.json, so trashing a
// plain file cannot break meta writing. Flat one-file entries without meta
// (an earlier trash layout still found in some workspaces) restore as-is.
import fs from 'node:fs'
import path from 'node:path'
import { resolveWorkspacePathsAt } from '../core/settings.js'
import { resolveProjectTool } from '../core/project.js'
import { effectiveSessionId } from '../subagent.js'
import { atomicWriteSync } from '../lib/io.js'

// Trash root: the owning project's workspace_config.json workspace.trash_dir
// (default .harnessams/trash under the project root). `projectRoot` is the
// SESSION-RESOLVED project root (D-002: no ancestor walk-up — the safe_trash
// tool resolves the project from the calling session or an explicit `project`
// argument, and the target path itself no longer picks the project).
export function trashDir(projectRoot) {
  return resolveWorkspacePathsAt(projectRoot ?? process.cwd()).trash_dir
}

function nowStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function movePath(src, dst) {
  try {
    fs.renameSync(src, dst)
  } catch (e) {
    if (e?.code !== 'EXDEV') throw e
    // cross-device trash (another drive): copy + delete
    fs.cpSync(src, dst, { recursive: true, errorOnExist: true })
    fs.rmSync(src, { recursive: true, force: true })
  }
}

function treeSize(p) {
  try {
    const st = fs.statSync(p)
    if (st.isFile()) return st.size
  } catch { return 0 }
  let total = 0
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const q = path.join(d, ent.name)
      if (ent.isDirectory()) walk(q)
      else { try { total += fs.statSync(q).size } catch { /* unreadable */ } }
    }
  }
  try { walk(p) } catch { /* unreadable */ }
  return total
}

function rootOf(opts) { return path.resolve(opts?.trashDir ?? trashDir(opts?.anchor)) }

// Fence a restore/purge target: a single name segment, resolved strictly inside
// the trash root (realpath catches ../, absolute paths, drive letters and
// symlinked escapes alike).
function resolveEntry(trash, name) {
  const n = String(name ?? '')
  if (!n || n === '.' || n === '..' || /[\\/]/.test(n) || /^[A-Za-z]:/.test(n) || n.includes('\0')) {
    throw new Error(`invalid trash entry name: ${JSON.stringify(name)}`)
  }
  let entryReal
  try {
    entryReal = fs.realpathSync(path.join(trash, n))
  } catch {
    throw new Error(`no such trash entry: ${n}`)
  }
  const rootReal = fs.realpathSync(trash)
  if (entryReal !== rootReal && !entryReal.startsWith(rootReal + path.sep)) {
    throw new Error(`trash entry escapes the trash directory: ${n}`)
  }
  return entryReal
}

// Move paths into the trash. Each entry is <trash>/<stamp>_<basename>/ holding
// the moved item (under its own basename) plus .trash_meta.json. Relative
// paths resolve against opts.anchor (the tool face passes the session
// project root) — path.resolve would otherwise pick the host process cwd.
export function trashPaths(paths, opts = {}) {
  const trash = rootOf(opts)
  fs.mkdirSync(trash, { recursive: true })
  const rootReal = fs.realpathSync(trash)
  const lines = []
  for (const raw of paths) {
    const abs = path.resolve(opts?.anchor ?? '.', String(raw))
    if (!fs.existsSync(abs)) throw new Error(`path does not exist: ${abs}`)
    const base = path.basename(abs)
    if (!base) throw new Error(`cannot trash a filesystem root: ${abs}`)
    const real = fs.realpathSync(abs)
    if (real === rootReal || real.startsWith(rootReal + path.sep)) {
      throw new Error(`refusing to trash the trash directory itself: ${abs}`)
    }
    const stamp = nowStamp()
    let entry = path.join(trash, `${stamp}_${base}`)
    for (let i = 1; fs.existsSync(entry); i++) entry = path.join(trash, `${stamp}_${base}_x${i}`)
    fs.mkdirSync(entry)
    const dest = path.join(entry, base)
    const metaPath = path.join(entry, '.trash_meta.json')
    let moved = false
    try {
      movePath(abs, dest)
      moved = true
      atomicWriteSync(metaPath, JSON.stringify({ original_path: abs, trashed_at: stamp }, null, 2) + '\n')
    } catch (e) {
      // The item is already inside the entry: never destroy it. Undo the move
      // when possible, drop the half-written meta tmp, and only remove the entry
      // when it is EMPTY (rmdir throws otherwise, and that is the kept case).
      // The tmp name carries pid+random (lib/io.js), so drop every
      // `.trash_meta.json.*.tmp` the failed write may have left behind.
      try {
        for (const f of fs.readdirSync(entry)) {
          if (/^\.trash_meta\.json\..*\.tmp$/.test(f)) fs.rmSync(path.join(entry, f), { force: true })
        }
      } catch { /* unreadable entry — the rmdir below decides */ }
      if (moved) {
        try { movePath(dest, abs) } catch { /* stays inside the entry, never destroyed */ }
      }
      try { fs.rmdirSync(entry) } catch { /* not empty: the item is still inside */ }
      throw e
    }
    lines.push(`trashed ${abs} -> ${entry}`)
  }
  return lines
}

// List entries: same JSON shape the Python script printed
// ([{name, original_path, trashed_at, size_bytes}]).
export function listTrash(opts = {}) {
  const trash = rootOf(opts)
  if (!fs.existsSync(trash)) return []
  const items = []
  for (const name of fs.readdirSync(trash).sort()) {
    const p = path.join(trash, name)
    let meta = {}
    try {
      meta = JSON.parse(fs.readFileSync(path.join(p, '.trash_meta.json'), 'utf8'))
    } catch { /* missing/unreadable meta (flat file entries have none) */ }
    items.push({
      name,
      original_path: meta.original_path ?? null,
      trashed_at: meta.trashed_at ?? null,
      size_bytes: treeSize(p),
    })
  }
  return items
}

// Restore an entry back into destDir (relative dirs and the '.' default
// resolve against opts.anchor, the session project root). Entries hold the
// item under its own basename inside the entry; flat entries moved the item
// AS the entry (its
// children sit at the top level), so anything else restores the whole entry
// directory. The destination name strips the leading <date>_<time> stamp (some
// entries cut at the FIRST underscore, leaving 'HHMMSS_name' behind).
export function restoreEntry(name, destDir = '.', opts = {}) {
  const trash = rootOf(opts)
  if (!fs.existsSync(trash)) throw new Error(`no such trash entry: ${name}`)
  const entry = resolveEntry(trash, name)
  const dest = path.resolve(opts?.anchor ?? '.', String(destDir ?? '.'))
  const stripped = /^\d{8}_\d{6}_(.+)$/.exec(name)?.[1]
    ?? (name.includes('_') ? name.split('_').slice(1).join('_') : name)
  const inner = fs.readdirSync(entry)
    .filter((f) => f !== '.trash_meta.json' && !/^\.trash_meta\.json\..*\.tmp$/.test(f))
  let src, target
  if (inner.length === 1 && inner[0] === stripped) {
    src = path.join(entry, inner[0])
    target = path.join(dest, inner[0])
  } else {
    src = entry
    target = path.join(dest, stripped)
  }
  if (fs.existsSync(target)) throw new Error(`restore target already exists: ${target}`)
  fs.mkdirSync(dest, { recursive: true })
  movePath(src, target)
  if (src !== entry) fs.rmSync(entry, { recursive: true, force: true })
  return `restored -> ${target}`
}

// Really destroy one entry (explicit — the single-entry face of empty).
// resolveEntry fences the recursive delete inside the trash root.
export function purgeEntry(name, opts = {}) {
  const trash = rootOf(opts)
  if (!fs.existsSync(trash)) throw new Error(`no such trash entry: ${name}`)
  const entry = resolveEntry(trash, name)
  fs.rmSync(entry, { recursive: true, force: true })
  return `purged ${name}`
}

// Empty the whole trash root: purge every entry, one fenced resolveEntry per
// name, each reported independently (an unfenceable entry fails alone, the
// rest still go). A missing root is the trivially-empty normal.
export function emptyTrash(opts = {}) {
  const trash = rootOf(opts)
  if (!fs.existsSync(trash)) return { lines: [], failures: [] }
  const lines = []
  const failures = []
  for (const name of fs.readdirSync(trash).sort()) {
    try {
      const entry = resolveEntry(trash, name)
      fs.rmSync(entry, { recursive: true, force: true })
      lines.push(`purged ${name}`)
    } catch (e) {
      failures.push(`${name}: ${String(e?.message ?? e)}`)
    }
  }
  return { lines, failures }
}

// Model-facing safe_trash tool (the definition lives beside the mechanics it
// routes to). D-002: the project comes from the calling session (or an
// explicit `project` argument) — the target path itself no longer anchors the
// trash root through a walk-up.
export function safeTrashTool(ctx) {
  return {
    name: 'safe_trash',
    description: 'Project trash (safety by default): move paths into the owning project\'s '
      + '.harnessams/trash instead of deleting, then list, restore, explicitly purge an entry, '
      + 'or empty the whole trash (restore/purge take an entry name exactly as list reports it; '
      + 'names are fenced inside the trash directory; relative paths resolve against the '
      + 'project root).',
    parameters: {
      action: { type: 'string', required: true, enum: ['trash', 'list', 'restore', 'purge', 'empty'],
        description: 'trash | list | restore | purge | empty' },
      path: { type: 'string', description: 'trash: path to move; restore/purge: trash entry name (from list)' },
      dest: { type: 'string', description: 'restore destination directory' },
      project: { type: 'string', description: 'Optional explicit workspace path (default: the calling session\'s workspace)' },
    },
    async execute(args, exec) {
      // A subagent caller anchors on its topmost user-visible ancestor
      // (src/subagent.js) — the trash root follows the user session's project.
      const sid = effectiveSessionId(ctx, exec?.agent)
      const p = resolveProjectTool(ctx?.workspaceRegistry, sid, args.project)
      if (p.error) return { ok: false, error: p.error }
      const opts = { trashDir: trashDir(p.project.path), anchor: p.project.path }
      if (args.action === 'list') {
        const entries = listTrash(opts)
        return { ok: true, entries, output: JSON.stringify(entries, null, 2) }
      }
      if (args.action === 'empty') {
        const { lines, failures } = emptyTrash(opts)
        if (failures.length) {
          return { ok: false, error: `emptied ${lines.length} entries; failures:\n${failures.join('\n')}` }
        }
        const output = lines.length
          ? `emptied ${lines.length} entries from ${opts.trashDir}:\n${lines.join('\n')}`
          : 'trash is already empty'
        return { ok: true, purged: lines.length, output }
      }
      if (args.action === 'restore') {
        if (!args.path) return { ok: false, error: 'restore requires path=<trash entry name from list>' }
        return { ok: true, output: restoreEntry(String(args.path), args.dest ? String(args.dest) : '.', opts) }
      }
      if (args.action === 'purge') {
        if (!args.path) return { ok: false, error: 'purge requires path=<trash entry name from list>' }
        return { ok: true, output: purgeEntry(String(args.path), opts) }
      }
      if (args.action === 'trash') {
        if (!args.path) return { ok: false, error: 'trash requires path=<file or directory>' }
        return { ok: true, output: trashPaths([String(args.path)], opts).join('\n') }
      }
      return { ok: false, error: `unknown action: ${args.action}` }
    },
  }
}
