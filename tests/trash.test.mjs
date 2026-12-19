// Trash module (src/tools/trash.js). The sharp edges are pinned here: restore/purge must
// fence the entry name inside the trash root (no ../, no separators, no drive letters),
// trashing a plain file must not break meta writing, and purge is fenced rmtree.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { listTrash, purgeEntry, restoreEntry, trashPaths, emptyTrash } from '../src/tools/trash.js'
import { testsWorkspace } from './helpers.mjs'

const sandbox = () => fs.mkdtempSync(path.join(testsWorkspace(), 'hams-trash-'))

test('trash: file and directory round-trip with meta + list shape', () => {
  const box = sandbox()
  try {
    const trash = path.join(box, '.trash')
    const file = path.join(box, 'a.txt')
    const dir = path.join(box, 'proj')
    fs.writeFileSync(file, 'hello trash')
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'sub', 'x.txt'), 'nested')

    const lines = trashPaths([file, dir], { trashDir: trash })
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^trashed .* -> /)

    const entries = listTrash({ trashDir: trash })
    assert.equal(entries.length, 2)
    const fileEntry = entries.find((e) => e.name.endsWith('_a.txt'))
    const dirEntry = entries.find((e) => e.name.endsWith('_proj'))
    assert.ok(fileEntry && dirEntry, JSON.stringify(entries.map((e) => e.name)))

    // new layout: entry dir holds the item under its own basename + meta
    const entryDir = path.join(trash, fileEntry.name)
    const meta = JSON.parse(fs.readFileSync(path.join(entryDir, '.trash_meta.json'), 'utf8'))
    assert.equal(meta.original_path, file)
    assert.equal(fs.readFileSync(path.join(entryDir, 'a.txt'), 'utf8'), 'hello trash')
    assert.ok(fileEntry.size_bytes > 0)
    assert.ok(dirEntry.size_bytes > 0)

    // restore the file entry: item comes back under its basename, entry dir gone
    const dest = path.join(box, 'back')
    const line = restoreEntry(fileEntry.name, dest, { trashDir: trash })
    assert.match(line, /^restored -> /)
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'hello trash')
    assert.ok(!fs.existsSync(entryDir))
    assert.equal(listTrash({ trashDir: trash }).length, 1)
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('trash: fences — traversal, separators, drive letters, missing entries', () => {
  const box = sandbox()
  try {
    const trash = path.join(box, '.trash')
    fs.mkdirSync(trash, { recursive: true })
    fs.mkdirSync(path.join(trash, '20260109_000000_x'))
    fs.mkdirSync(path.join(box, 'outside')) // outside the trash root

    for (const bad of ['../outside', 'a/b', 'a\\b', 'C:\\evil', '..', '.', '']) {
      assert.throws(() => restoreEntry(bad, box, { trashDir: trash }), { message: /invalid trash entry name/ },
        `restoreEntry must reject ${JSON.stringify(bad)}`)
      assert.throws(() => purgeEntry(bad, { trashDir: trash }), { message: /invalid trash entry name/ },
        `purgeEntry must reject ${JSON.stringify(bad)}`)
    }
    assert.throws(() => restoreEntry('ghost', box, { trashDir: trash }), { message: /no such trash entry/ })
    assert.ok(fs.existsSync(path.join(box, 'outside')), 'nothing outside the trash was touched')
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('trash: purge removes one entry; trash refuses missing paths and the trash dir itself', () => {
  const box = sandbox()
  try {
    const trash = path.join(box, '.trash')
    fs.mkdirSync(trash, { recursive: true })
    const victim = path.join(box, 'victim')
    fs.mkdirSync(path.join(victim, 'deep'), { recursive: true })
    fs.writeFileSync(path.join(victim, 'deep', 'f.bin'), 'x')
    trashPaths([victim], { trashDir: trash })
    const [entry] = listTrash({ trashDir: trash })
    assert.equal(purgeEntry(entry.name, { trashDir: trash }), `purged ${entry.name}`)
    assert.equal(listTrash({ trashDir: trash }).length, 0)
    assert.ok(!fs.existsSync(path.join(trash, entry.name)))

    assert.throws(() => trashPaths([path.join(box, 'missing')], { trashDir: trash }),
      { message: /path does not exist/ })
    assert.throws(() => trashPaths([trash], { trashDir: trash }), { message: /refusing to trash the trash/ })
    fs.writeFileSync(path.join(trash, 'inner.txt'), 'x')
    assert.throws(() => trashPaths([path.join(trash, 'inner.txt')], { trashDir: trash }),
      { message: /refusing to trash the trash/ })
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('trash: empty purges every entry independently; a missing root is the empty normal', () => {
  const box = sandbox()
  try {
    const trash = path.join(box, '.trash')
    assert.deepEqual(emptyTrash({ trashDir: trash }), { lines: [], failures: [] },
      'a missing trash root is already empty')
    fs.mkdirSync(trash, { recursive: true })
    for (const name of ['20260109_000000_a', '20260109_000001_b']) {
      fs.mkdirSync(path.join(trash, name))
      fs.writeFileSync(path.join(trash, name, 'x.txt'), 'payload')
    }
    const r = emptyTrash({ trashDir: trash })
    assert.equal(r.lines.length, 2)
    assert.deepEqual(r.failures, [])
    assert.equal(listTrash({ trashDir: trash }).length, 0)
    // a stuck entry fails alone, the rest still purge
    fs.mkdirSync(path.join(trash, '20260109_000002_c'))
    const real = fs.realpathSync
    const boom = new Error('fenced resolve exploded')
    fs.realpathSync = () => { throw boom }
    try {
      const partial = emptyTrash({ trashDir: trash })
      assert.deepEqual(partial.lines, [])
      assert.equal(partial.failures.length, 1)
    } finally {
      fs.realpathSync = real
    }
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('trash: legacy layout (item moved AS the entry, meta inside) restores whole entry', () => {
  const box = sandbox()
  try {
    const trash = path.join(box, '.trash')
    fs.mkdirSync(path.join(trash, '20260101_000000_oldproj'), { recursive: true })
    fs.writeFileSync(path.join(trash, '20260101_000000_oldproj', 'x.txt'), 'legacy')
    fs.writeFileSync(path.join(trash, '20260101_000000_oldproj', '.trash_meta.json'),
      JSON.stringify({ original_path: '/gone/oldproj', trashed_at: '20260101_000000' }))

    const line = restoreEntry('20260101_000000_oldproj', path.join(box, 'out'), { trashDir: trash })
    assert.match(line, /oldproj/)
    assert.equal(fs.readFileSync(path.join(box, 'out', 'oldproj', 'x.txt'), 'utf8'), 'legacy')
    assert.ok(!fs.existsSync(path.join(trash, '20260101_000000_oldproj')))
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('trash: a failed meta write restores the item instead of destroying it', () => {
  const box = sandbox()
  const real = fs.renameSync
  try {
    const trash = path.join(box, '.trash')
    const file = path.join(box, 'keep.txt')
    fs.writeFileSync(file, 'do not lose me')
    // every meta rename fails (the atomic writer retries transient EPERM, so a
    // one-shot injection would just be retried into success)
    fs.renameSync = (src, dst) => {
      if (String(dst).endsWith('.trash_meta.json')) {
        const e = new Error('EPERM: injected meta failure')
        e.code = 'EPERM'
        throw e
      }
      return real(src, dst)
    }
    assert.throws(() => trashPaths([file], { trashDir: trash }), /EPERM/)
    fs.renameSync = real
    assert.equal(fs.readFileSync(file, 'utf8'), 'do not lose me')
    assert.equal(listTrash({ trashDir: trash }).length, 0)
  } finally {
    fs.renameSync = real
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('trash: when the meta write AND the rollback fail the item stays in the entry', () => {
  const box = sandbox()
  const real = fs.renameSync
  try {
    const trash = path.join(box, '.trash')
    const file = path.join(box, 'keep.txt')
    fs.writeFileSync(file, 'do not lose me either')
    // the meta rename AND the rollback move fail; the forward move succeeds
    fs.renameSync = (src, dst) => {
      if (String(dst).endsWith('.trash_meta.json') || String(dst) === file) {
        const e = new Error('EPERM: injected failure')
        e.code = 'EPERM'
        throw e
      }
      return real(src, dst)
    }
    assert.throws(() => trashPaths([file], { trashDir: trash }), /EPERM/)
    fs.renameSync = real
    assert.ok(!fs.existsSync(file))
    const entries = listTrash({ trashDir: trash })
    assert.equal(entries.length, 1)
    assert.equal(fs.readFileSync(path.join(trash, entries[0].name, 'keep.txt'), 'utf8'), 'do not lose me either')
  } finally {
    fs.renameSync = real
    fs.rmSync(box, { recursive: true, force: true })
  }
})

test('trash: relative paths and the restore dest anchor to the project root, not the host cwd', () => {
  const box = sandbox()
  try {
    const trash = path.join(box, '.trash')
    const proj = path.join(box, 'proj')
    fs.mkdirSync(path.join(proj, 'Cascade', 'orders'), { recursive: true })
    fs.writeFileSync(path.join(proj, 'Cascade', 'orders', 'O01'), 'stale')

    const lines = trashPaths(['Cascade/orders/O01'], { trashDir: trash, anchor: proj })
    assert.equal(lines.length, 1)
    assert.ok(!fs.existsSync(path.join(proj, 'Cascade', 'orders', 'O01')))

    const entries = listTrash({ trashDir: trash })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].original_path, path.join(proj, 'Cascade', 'orders', 'O01'))

    // no explicit dest: the '.' default anchors to the project root too
    const line = restoreEntry(entries[0].name, undefined, { trashDir: trash, anchor: proj })
    assert.match(line, /^restored -> /)
    assert.equal(fs.readFileSync(path.join(proj, 'O01'), 'utf8'), 'stale')
    assert.ok(!fs.existsSync(path.join(process.cwd(), 'Cascade')))
  } finally {
    fs.rmSync(box, { recursive: true, force: true })
  }
})
