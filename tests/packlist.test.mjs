// Package manifest (package.json files[]): every module the tarball ships must
// also ship the relative targets it imports. The 2026-12-03 review found
// src/subagent.js missing from files[] while five tools import it — npm pack
// would install a plugin that cannot even load. This test reads the REAL pack
// list (dry run, nothing written) and resolves every relative import inside it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The npm package root is src/ (see PUBLISH.md); tests live one level up.
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

function packList() {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
    // npm is a .cmd shim on Windows — spawn it through the shell there
    shell: process.platform === 'win32',
  })
  const parsed = JSON.parse(out)
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  return entry.files.map((f) => String(f.path).replace(/\\/g, '/'))
}

test('packlist: every packaged module ships the relative targets it imports', () => {
  const files = packList()
  const shipped = new Set(files)
  // the P0 itself, spelled out: the root module is easy to forget in files[]
  assert.ok(shipped.has('subagent.js'), 'files[] must ship subagent.js (tools/ imports it)')
  assert.ok(shipped.has('index.js') && shipped.has('tool.js') && shipped.has('skills.js'))

  const missing = []
  for (const file of files) {
    if (!/\.(mjs|js)$/.test(file)) continue
    const text = fs.readFileSync(path.join(PKG_ROOT, file), 'utf8')
    const specs = [
      ...text.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g),
      ...text.matchAll(/\bimport\s+['"](\.[^'"]+)['"]/g),
    ].map((m) => m[1])
    for (const spec of specs) {
      const resolved = path.posix.join(path.posix.dirname(file), spec)
      const candidates = [resolved, resolved + '.js', resolved + '.mjs', resolved + '/index.js']
      if (!candidates.some((c) => shipped.has(c))) missing.push(`${file} -> ${spec}`)
    }
  }
  assert.deepEqual(missing, [], 'packaged modules import files the tarball does not ship')
})
