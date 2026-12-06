// The non-UI copy dictionary (src/client/noUI.js): table integrity (identical
// zh/en key sets, non-empty strings, the pair accessor), key usage parity with
// the source, and the guard that keeps product copy out of server modules —
// no escaped CJK code point outside the dictionary.
// Run: bare `node --test` from the repo root.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NOUI, noUI } from '../src/client/noUI.js'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))

// Every first-party source module under src/ (the vendored assets and the
// installed dependencies are not source).
function sourceFiles(dir = SRC, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      if (ent.name !== 'assets' && ent.name !== 'node_modules') sourceFiles(p, out)
    } else if (/\.(mjs|js)$/.test(ent.name)) {
      out.push(p)
    }
  }
  return out
}

const relOf = (file) => path.relative(SRC, file).split(path.sep).join('/')

test('noUI: the table is a complete bilingual dictionary and noUI(key) returns the pair', () => {
  const keys = Object.keys(NOUI.zh).sort()
  assert.ok(keys.length >= 5, 'the table carries its copy entries')
  assert.deepEqual(Object.keys(NOUI.en).sort(), keys, 'zh and en must carry the same key set')
  for (const key of keys) {
    for (const lang of ['zh', 'en']) {
      assert.equal(typeof NOUI[lang][key], 'string', `${lang} ${key} must be a string`)
      assert.notEqual(NOUI[lang][key].trim(), '', `${lang} ${key} must not be empty`)
    }
    assert.deepEqual(noUI(key), { en: NOUI.en[key], zh: NOUI.zh[key] })
    assert.notEqual(noUI(key), noUI(key), 'each call hands out a fresh object')
  }
  assert.throws(() => noUI('no.such.key'), /unknown copy key/, 'an unknown key is a programming error')
})

test('noUI: every table key is referenced by the source and every reference resolves', () => {
  const used = new Set()
  for (const file of sourceFiles()) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\bnoUI\('([^']+)'\)/g)) used.add(m[1])
  }
  assert.deepEqual([...used].sort(), Object.keys(NOUI.zh).sort())
})

// An escape is a hit when it decodes into the content gate's CJK class.
const ESCAPE = /\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g
const isCjk = (cp) => (cp >= 0x2E80 && cp <= 0x9FFF) || (cp >= 0xF900 && cp <= 0xFAFF)
  || (cp >= 0xFF00 && cp <= 0xFFEF) || (cp >= 0x20000 && cp <= 0x3FFFF)
const escapedCjk = (text) => [...text.matchAll(ESCAPE)].some((m) => isCjk(parseInt(m[1] ?? m[2], 16)))

test('noUI: no source module carries an escaped CJK code point — product copy lives in the dictionary', () => {
  assert.ok(escapedCjk("const s = '\\u4e2d\\u6587'"), 'an escaped ideograph is a hit')
  assert.ok(escapedCjk("const s = '\\u{4e2d}'"), 'the code-point escape form is a hit')
  assert.ok(escapedCjk("const s = '\\uFF0C'"), 'fullwidth punctuation is a hit')
  assert.ok(!escapedCjk("const s = '\\u00e9 \\u2014 \\uFEFF'"), 'Latin, typographic and BOM escapes pass')
  assert.ok(!escapedCjk('/[\\u0000-\\u001F]/'), 'control-character escapes pass')

  // the two client scripts are the dictionary home (client.js keeps its own
  // dictionary discipline); everything else is a plain source module
  const hits = []
  for (const file of sourceFiles()) {
    if (relOf(file).startsWith('client/')) continue
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (escapedCjk(line)) hits.push(`${relOf(file)}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(hits, [], 'escaped CJK code points outside the dictionary')
  // the non-UI dictionary spells its copy literally, so the copy stays readable
  const dict = fs.readFileSync(path.join(SRC, 'client', 'noUI.js'), 'utf8')
  assert.ok(!/\\u[0-9a-fA-F]{4}|\\u\{/.test(dict), 'noUI.js must not hide its copy behind escapes')
})
