// Bundled-skill registration tests: frontmatter parsing,
// the catalog shape (name + description + directory resourceBase — only the
// catalog lines are model-facing; bodies load on demand), and fail-open on a
// missing ctx.skills or a broken SKILL.md.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { bundledSkills, readSkillManifest, registerSkills } from '../src/skills.js'
import { testsWorkspace } from './helpers.mjs'

// dependency-free Gamma <-> z conversions (z = zre + j*zim, Gamma = gre + j*gim)
const gammaOf = (zre, zim) => {
  const numRe = zre - 1, numIm = zim, denRe = zre + 1, denIm = zim
  const den = denRe * denRe + denIm * denIm
  return [(numRe * denRe + numIm * denIm) / den, (numIm * denRe - numRe * denIm) / den]
}
const zOf = (gre, gim) => {
  const numRe = 1 + gre, numIm = gim, denRe = 1 - gre, denIm = -gim
  const den = denRe * denRe + denIm * denIm
  return [(numRe * denRe + numIm * denIm) / den, (numIm * denRe - numRe * denIm) / den]
}

test('skills: the packaged skills register with catalog metadata and a directory resourceBase', () => {
  const reg = []
  const names = registerSkills({ skills: { register: (s) => reg.push(s) } })
  assert.deepEqual(names, ['automation', 'batch-sweep', 'dca-cascade-analysis', 'dca-cell-design', 'harnessams-setup', 'smith-chart'])
  assert.equal(reg.length, 6)
  for (const s of reg) {
    assert.match(s.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/) // the kebab-case grammar
    assert.ok(s.description.length > 20 && s.description.length <= 500,
      `description length ${s.description.length}`)
    assert.equal(s.source, 'bundled')
    assert.equal(s.resourceBase.kind, 'directory')
    assert.ok(fs.existsSync(path.join(s.resourceBase.path, 'SKILL.md')))
    assert.ok(!s.content.startsWith('---'), 'frontmatter is stripped from the body')
    assert.ok(s.content.length > 1000, 'body is substantial')
  }
})

test('skills: automation documents the task store, the shared command library and the run contract', () => {
  const s = bundledSkills().find((x) => x.name === 'automation')
  assert.ok(s && !s.error, s?.error ?? 'automation missing')
  const { description, content } = s.manifest
  assert.match(description, /automation/i)
  // the two artifacts, the CRUD/run tool faces and the execution semantics
  for (const needle of [
    '.harnessams/automation.json', '.harnessams/automation/',
    'config_automation', 'run_automation', 'safe_trash',
    'ssh_exec', 'machine_id', '120 s per command',
    'Run button', 'POST /api/automation/run',
    'yymmddhhmmss', 'KEEPS its command files',
  ]) {
    assert.ok(content.includes(needle), `automation lost "${needle}"`)
  }
  assert.ok(/^[\x00-\x7F]*$/.test(content), 'ASCII-only skill body')
})

test('skills: harnessams-setup is onboarding to a green self-check, then harvest, verify, pin: read-only, through ssh_exec, no path to guess', () => {
  const s = bundledSkills().find((x) => x.name === 'harnessams-setup')
  assert.ok(s && !s.error, s?.error ?? 'harnessams-setup missing')
  const { description, content } = s.manifest
  assert.match(description, /green self-check/i)
  // the three steps, then the three stages, in order
  const at = ['\n## Step 0', '\n## Step 1', '\n## Step 2', '\n### Stage 1', '\n### Stage 2', '\n### Stage 3']
    .map((h) => content.indexOf(h))
  assert.ok(at.every((i, k) => i >= 0 && (k === 0 || i > at[k - 1])), 'Step 0-2 then harvest, verify, pin: in that order')
  // stage 1 keeps the whole startup chain including the alias line (a lead to
  // harvest, not something to delete); stage 2 probes with command -v; stage 3
  // pins through the self-check's partial settings write
  for (const needle of [
    // the read and write faces a model has for the project
    '## Project Config (HarnessAMS)', 'harnessams_selfcheck { action: "env" }', 'ssh_list',
    'harnessams_selfcheck { action: "save_agentsmd", settings:', 'scheduler: "ssh"', 'action: "status"',
    '~/.bashrc', '~/.bash_profile', '/etc/profile.d', 'alias python3=',
    'command -v spectre', 'remote_python', 'remote_spectre_cmd', 'ssh_exec', 'never raw shell ssh',
    'harnessams_selfcheck { action: "run", settings: { remote_python:',
    // the host is not visible to a model: take it from the user or ask
    'ask which configured host',
    // a spectre candidate has a version probe of its own
    '<spectre candidate> -V',
    // a log the user supplies outranks the startup files
    'spectre.out', 'read the log first',
  ]) {
    assert.ok(content.includes(needle), `harnessams-setup lost "${needle}"`)
  }
  // probes go through ssh_exec: no raw shell ssh, no host placeholder to guess
  assert.ok(!/ssh <[a-z]+>/.test(content), 'no raw shell ssh probe')
  assert.ok(!/absolute path, always/.test(content), 'no always-absolute path stance')
  assert.ok(!content.includes('module list'), 'no interactive-only module list probe')
  assert.ok(/^[\x00-\x7F]*$/.test(content), 'ASCII-only skill body')
})

test('skills: smith-chart computes the series fragment and assembles the report spec', () => {
  const s = bundledSkills().find((x) => x.name === 'smith-chart')
  assert.ok(s && !s.error, s?.error ?? 'smith-chart missing')
  const { description, content } = s.manifest
  assert.match(description, /smith/i)
  // the computation script, the report tool it feeds, the raw-data scope
  // boundary (the extraction recipe lives in the SAS cli page), the
  // assembly contract (z-plane series, points_hint rows, curves coexistence)
  // and the CSV dialect table (polar / polar about a centre / cartesian)
  for (const needle of [
    'gen_smith_series.py', 'gen_sweep_report', 'points_hint',
    'loadpull_example.csv', 'loadpull_cartesian_example.csv',
    'z = (1 + Gamma)/(1 - Gamma)',
    '"$file"', 'curves` AND `smith`', '--loadpull', '--s22', 'spectre-cli.md',
    '--grid polar', '--grid cartesian', '--centre "re,im"', '--plane gamma', '--plane z',
    'zre', 'zim', 'dash', 'star', 'cross',
  ]) {
    assert.ok(content.includes(needle), `smith-chart lost "${needle}"`)
  }
  assert.ok(/^[\x00-\x7F]*$/.test(content), 'ASCII-only skill body')
})

test('skills: the resources referenced by each skill body all exist', () => {
  const byName = Object.fromEntries(bundledSkills().map((s) => [s.name, s]))
  const cell = byName['dca-cell-design']
  assert.ok(cell && !cell.error, cell?.error ?? 'dca-cell-design missing')
  for (const rel of [
    'sky130_examples/sky130proc/template_ST.scs', 'sky130_examples/sky130proc/template_T.scs',
    'sky130_examples/sky130proc/template_Pi.scs', 'sky130_examples/sky130proc/sky130_fd_pr__nfet_01v8_lvt.scs',
    'sky130_examples/sky130proc/nfet_switch.json', 'sky130_examples/sky130proc/nfet_ron_coff.csv',
    'sky130_examples/sky130proc/nfet_lvt_ron_coff.csv',
    'sky130_examples/Example.md',
    'sky130_examples/ST1/design.json', 'sky130_examples/ST1/sp_ref.sp', 'sky130_examples/ST1/sp_att.sp',
    'sky130_examples/T4/design.json', 'sky130_examples/T4/sp_ref.sp', 'sky130_examples/T4/sp_att.sp',
    'sky130_examples/Pi8/design.json', 'sky130_examples/Pi8/sp_ref.sp', 'sky130_examples/Pi8/sp_att.sp',
    'scripts/calc_simplet.py', 'scripts/calc_t_type.py', 'scripts/calc_pi.py',
    'scripts/gen_lvt_cards.py',
  ]) {
    assert.ok(fs.existsSync(path.join(cell.dir, rel)), `missing resource ${rel}`)
  }
  const cascade = byName['dca-cascade-analysis']
  assert.ok(cascade && !cascade.error, cascade?.error ?? 'dca-cascade-analysis missing')
  for (const rel of [
    'scripts/gen_cascade_report.py',
    'example/cell_st1.scs', 'example/cell_t2.scs', 'example/cell_t4.scs',
    'example/cell_pi8.scs', 'example/cascade.scs',
    'example/Analysis/data/Round1.js', 'example/Analysis/Cascade4bit_report.html',
  ]) {
    assert.ok(fs.existsSync(path.join(cascade.dir, rel)), `missing resource ${rel}`)
  }
  const smith = byName['smith-chart']
  assert.ok(smith && !smith.error, smith?.error ?? 'smith-chart missing')
  for (const rel of ['scripts/gen_smith_series.py', 'example/loadpull_example.csv',
    'example/loadpull_cartesian_example.csv']) {
    assert.ok(fs.existsSync(path.join(smith.dir, rel)), `missing resource ${rel}`)
  }
})

// Every calculator resolves its data file through DEFAULT_DATA_DIR at run
// time — a stale default fails only when a model actually runs it. This
// guard resolves each DEFAULT_DATA_DIR the way the script would and asserts
// the data file exists.
test('skills: the calculators\' default data dir resolves at sky130proc', () => {
  const byName = Object.fromEntries(bundledSkills().map((s) => [s.name, s]))
  const cell = byName['dca-cell-design']
  assert.ok(cell && !cell.error, cell?.error ?? 'dca-cell-design missing')
  for (const script of ['calc_pi.py', 'calc_t_type.py', 'calc_simplet.py']) {
    const src = fs.readFileSync(path.join(cell.dir, 'scripts', script), 'utf8')
    const i = src.indexOf('DEFAULT_DATA_DIR')
    assert.ok(i >= 0, `${script} lost its DEFAULT_DATA_DIR definition`)
    // bound the slice by paren depth from normpath( — the expression nests
    // (abspath(__file__)), so a plain indexOf('))') would cut it open
    const open = src.indexOf('os.path.normpath(', i)
    assert.ok(open > i, `${script}: DEFAULT_DATA_DIR is not an os.path.normpath call`)
    let depth = 0, j = open + 'os.path.normpath('.length - 1
    for (; j < src.length; j++) {
      if (src[j] === '(') depth++
      else if (src[j] === ')') { depth--; if (depth === 0) { j++; break } }
    }
    const block = src.slice(i, j)
    assert.ok(block.includes("os.path.dirname(os.path.abspath(__file__))"),
      `${script}: the first join segment must anchor at the script dir`)
    assert.ok(/'sky130proc'/.test(block),
      `${script}: the default must resolve inside sky130_examples/sky130proc/`)
    // the quoted join segments resolve relative to the script dir, exactly the
    // way os.path.join would ('..','sky130_examples','sky130proc')
    const rel = [...block.matchAll(/'([^']*)'/g)].map((x) => x[1]).join('/')
    const dataDir = path.resolve(path.join(cell.dir, 'scripts'), rel)
    assert.ok(fs.existsSync(path.join(dataDir, 'nfet_switch.json')),
      `${script}: DEFAULT_DATA_DIR has no nfet_switch.json (${dataDir})`)
  }
})

test('skills: fail-open — no ctx.skills registers nothing; broken manifests skip individually', () => {
  assert.deepEqual(registerSkills({}), [])
  assert.deepEqual(registerSkills({ skills: {} }), [])

  const dir = fs.mkdtempSync(path.join(testsWorkspace(), 'hams-skills-'))
  try {
    fs.mkdirSync(path.join(dir, 'good'))
    fs.mkdirSync(path.join(dir, 'bad'))
    fs.writeFileSync(path.join(dir, 'good', 'SKILL.md'),
      '---\nname: good-skill\ndescription: a good one\n---\n# body\n')
    fs.writeFileSync(path.join(dir, 'bad', 'SKILL.md'), 'no frontmatter here\n')
    const reg = []
    const names = registerSkills({ skills: { register: (s) => reg.push(s.name) } }, dir)
    assert.deepEqual(names, ['good-skill'])
    assert.deepEqual(reg, ['good-skill'])

    const m = readSkillManifest(path.join(dir, 'good', 'SKILL.md'))
    assert.equal(m.name, 'good-skill')
    assert.equal(m.description, 'a good one')
    assert.equal(m.content, '# body\n')
    assert.match(readSkillManifest(path.join(dir, 'bad', 'SKILL.md')).error, /frontmatter/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('skills: folded (>) frontmatter descriptions join into one line', () => {
  const dir = fs.mkdtempSync(path.join(testsWorkspace(), 'hams-skfold-'))
  try {
    fs.mkdirSync(path.join(dir, 'folded'))
    fs.writeFileSync(path.join(dir, 'folded', 'SKILL.md'),
      '---\nname: folded-skill\ndescription: >\n  Multi line\n  description text\n---\n# body\n')
    const m = readSkillManifest(path.join(dir, 'folded', 'SKILL.md'))
    assert.equal(m.description, 'Multi line description text')
    assert.equal(m.content, '# body\n')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('skills: gen_smith_series smoke — a linear-field polar grid yields exact rho circles', () => {
  const gen = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'scripts', 'gen_smith_series.py')
  const csv = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'example', 'loadpull_example.csv')
  const dir = fs.mkdtempSync(path.join(testsWorkspace(), 'hams-smithgen-'))
  try {
    const out = path.join(dir, 'smith.json')
    // levels sit BETWEEN grid rho values, so every level crosses each ray
    // exactly once (a level on a grid value would double-cross)
    const r = spawnSync('python', ['-B', gen, '--loadpull', csv,
      '--levels', '12.9,10.9,8.9', '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, `generator failed:\n${r.stdout}\n${r.stderr}`)
    const data = JSON.parse(fs.readFileSync(out, 'utf8'))
    // the grid's value depends on rho only (V = 10 - 20*(rho - 0.45)), so a
    // level V maps to the exact circle rho = 0.45 + (10 - V)/20
    const expectRho = [0.305, 0.405, 0.505]
    assert.equal(data.smith.series.length, 3)
    data.smith.series.forEach((s, i) => {
      assert.equal(s.zre.length, s.zim.length)
      assert.equal(s.zre[0], s.zre[s.zre.length - 1], 'the ring must close')
      const devs = s.zre.map((zre, k) => {
        const [gRe, gIm] = gammaOf(zre, s.zim[k])
        return Math.abs(Math.hypot(gRe, gIm) - expectRho[i])
      })
      assert.ok(Math.max(...devs) < 1e-3, `ring ${i} deviates from rho ${expectRho[i]}`)
    })
    // the peak marker rides as a star at the grid's max (rho 0.2; the peak
    // row is a tie across phi, so only |Gamma| is fixed)
    const m = data.smith.markers[0]
    assert.equal(m.symbol, 'star')
    const [mgRe, mgIm] = gammaOf(m.zre, m.zim)
    assert.ok(Math.abs(Math.hypot(mgRe, mgIm) - 0.2) < 1e-3, 'peak marker at rho 0.2')
    // one points_hint row per series, indexed in order
    assert.equal(data.points_hint.length, 3)
    assert.deepEqual(data.points_hint.map((h) => h.index), [0, 1, 2])

    // the S22 leg takes a processed complex value (never a raw file): the
    // output gains the conjugate contours and the conjugate-match center
    const out2 = path.join(dir, 'smith_s22.json')
    const r2 = spawnSync('python', ['-B', gen, '--loadpull', csv,
      '--levels', '12.9', '--s22', '0.5,-0.5', '--freq', '94e9',
      '--db-min', '-14', '--db-max', '-12', '--out', out2], { encoding: 'utf8' })
    assert.equal(r2.status, 0, `generator failed:\n${r2.stdout}\n${r2.stderr}`)
    const d2 = JSON.parse(fs.readFileSync(out2, 'utf8'))
    assert.equal(d2.smith.series.length, 4)      // 1 ring + 3 contours
    assert.equal(d2.smith.markers.length, 2)     // star + cross-thin
    // z = (1+G)/(1-G) with G = 0.5-0.5j gives z = 1-2j, so the
    // conjugate-match center lands on its conjugate, 1+2j
    const cross = d2.smith.markers[1]
    assert.equal(cross.symbol, 'cross-thin')
    assert.equal(cross.zre, 1)
    assert.equal(cross.zim, 2)
    assert.match(cross.label, /S22\* @ 94\.0 GHz/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('skills: gen_smith_series partial grid — a phi sector yields OPEN arcs, full-circle layouts close', () => {
  const gen = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'scripts', 'gen_smith_series.py')
  const dir = fs.mkdtempSync(path.join(testsWorkspace(), 'hams-smithsec-'))
  try {
    // V = 19 - 20*rho (linear in rho): a level maps to the exact circle
    // rho = 0.45 + (10 - V)/20 regardless of phi coverage
    const rho = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]
    const gridCsv = (phis) => {
      const rows = ['phi,' + rho.join(',')]
      for (const p of phis) rows.push(p + ',' + rho.map((r) => (19 - 20 * r).toFixed(2)).join(','))
      return rows.join('\n') + '\n'
    }
    const run = (csv, out) => spawnSync('python', ['-B', gen, '--loadpull', csv,
      '--levels', '12.9,10.9,8.9', '--out', out], { encoding: 'utf8' })
    const expectRho = [0.305, 0.405, 0.505]

    // a 2nd-quadrant sector: contours are OPEN arcs that stop exactly at the
    // sector boundary rays (90 and 180 deg) -- no wrap-around, no auto-close,
    // no error
    const secCsv = path.join(dir, 'sector.csv')
    fs.writeFileSync(secCsv, gridCsv([90, 105, 120, 135, 150, 165, 180]))
    const secOut = path.join(dir, 'sector.json')
    const r1 = run(secCsv, secOut)
    assert.equal(r1.status, 0, `sector run failed:\n${r1.stdout}\n${r1.stderr}`)
    const sec = JSON.parse(fs.readFileSync(secOut, 'utf8'))
    assert.equal(sec.smith.series.length, 3)
    sec.smith.series.forEach((s, i) => {
      const open = s.zre[0] !== s.zre[s.zre.length - 1] || s.zim[0] !== s.zim[s.zim.length - 1]
      assert.ok(open, 'a sector arc must NOT auto-close')
      const devs = s.zre.map((zre, k) => {
        const [gRe, gIm] = gammaOf(zre, s.zim[k])
        return Math.abs(Math.hypot(gRe, gIm) - expectRho[i])
      })
      assert.ok(Math.max(...devs) < 1e-3, `arc ${i} deviates from rho ${expectRho[i]}`)
      const ang = (k) => {
        const [gRe, gIm] = gammaOf(s.zre[k], s.zim[k])
        return Math.atan2(gIm, gRe) * 180 / Math.PI
      }
      // the arc ends on the sector boundary rays (the 4-decimal z rounding
      // wobbles the angle slightly)
      for (const a of [ang(0), ang(s.zre.length - 1)]) {
        assert.ok(Math.min(Math.abs(a - 90), Math.abs(a - 180)) < 0.01,
          `arc end must sit on a boundary ray, got ${a}`)
      }
    })
    assert.deepEqual(sec.points_hint.map((h) => h.metrics.closed), [0, 0, 0])
    assert.equal(sec.smith.markers[0].symbol, 'star')

    // full-circle layouts still close: exclusive (30..360, wrap column added)
    // and inclusive (0..360, last column = first ray)
    for (const [name, phis] of [['excl', [30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360]],
      ['incl', [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360]]]) {
      const csv = path.join(dir, name + '.csv')
      fs.writeFileSync(csv, gridCsv(phis))
      const out = path.join(dir, name + '.json')
      const r = run(csv, out)
      assert.equal(r.status, 0, `${name} run failed:\n${r.stdout}\n${r.stderr}`)
      const d = JSON.parse(fs.readFileSync(out, 'utf8'))
      d.smith.series.forEach((s, i) => {
        assert.equal(s.zre[0], s.zre[s.zre.length - 1], `${name} ring must close`)
        const devs = s.zre.map((zre, k) => {
          const [gRe, gIm] = gammaOf(zre, s.zim[k])
          return Math.abs(Math.hypot(gRe, gIm) - expectRho[i])
        })
        assert.ok(Math.max(...devs) < 1e-3, `${name} ring ${i} deviates`)
      })
      assert.deepEqual(d.points_hint.map((h) => h.metrics.closed), [1, 1, 1])
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// A measured off-centre disk (OP1dB in dBm): 36 phi rows x rho {0, .1, .2,
// .3, .4} about Gamma = (-0.3, 0.3), the rho = 0 column repeating the centre
// value down the rows.
const MEASURED_DISK = [
  'phi/rho,0.0,0.1,0.2,0.3,0.4',
  '0,4.342,4.426,4.439,4.382,4.250',
  '10,4.342,4.369,4.306,4.149,3.887',
  '20,4.342,4.305,4.148,3.863,3.430',
  '30,4.342,4.207,3.927,3.496,2.874',
  '40,4.342,4.070,3.610,2.956,2.065',
  '50,4.342,3.942,3.318,2.465,1.340',
  '60,4.342,3.828,3.063,2.043,0.533',
  '70,4.342,3.732,2.855,1.545,-0.250',
  '80,4.342,3.659,2.701,1.108,-0.892',
  '90,4.342,3.609,2.606,0.831,-1.551',
  '100,4.342,3.585,2.527,0.708,-1.902',
  '110,4.342,3.586,2.538,0.739,-1.959',
  '120,4.342,3.611,2.653,0.923,-1.700',
  '130,4.342,3.657,2.802,1.259,-1.062',
  '140,4.342,3.722,2.966,1.741,-0.026',
  '150,4.342,3.801,3.156,2.333,0.882',
  '160,4.342,3.892,3.361,2.683,1.657',
  '170,4.342,3.990,3.569,3.022,2.170',
  '180,4.342,4.093,3.773,3.339,2.628',
  '190,4.342,4.196,3.963,3.527,2.796',
  '200,4.342,4.255,4.021,3.601,2.920',
  '210,4.342,4.291,4.071,3.659,3.009',
  '220,4.342,4.326,4.118,3.710,3.079',
  '230,4.342,4.359,4.164,3.761,3.147',
  '240,4.342,4.392,4.212,3.820,3.225',
  '250,4.342,4.423,4.265,3.893,3.324',
  '260,4.342,4.453,4.324,3.982,3.449',
  '270,4.342,4.482,4.387,4.087,3.601',
  '280,4.342,4.507,4.453,4.204,3.778',
  '290,4.342,4.528,4.517,4.328,3.973',
  '300,4.342,4.543,4.574,4.450,4.174',
  '310,4.342,4.550,4.619,4.557,4.362',
  '320,4.342,4.548,4.643,4.635,4.516',
  '330,4.342,4.535,4.642,4.668,4.608',
  '340,4.342,4.510,4.609,4.643,4.608',
  '350,4.342,4.474,4.541,4.549,4.493',
].join('\n') + '\n'

test('skills: gen_smith_series dialects — cartesian gamma/z grids and a polar disk about a shifted centre', () => {
  const gen = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'scripts', 'gen_smith_series.py')
  const cartesianExample = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'example', 'loadpull_cartesian_example.csv')
  const dir = fs.mkdtempSync(path.join(testsWorkspace(), 'hams-smithdial-'))
  const run = (csv, args, out) => spawnSync('python', ['-B', gen, '--loadpull', csv,
    ...args, '--out', out], { encoding: 'utf8' })
  const load = (out) => JSON.parse(fs.readFileSync(out, 'utf8'))
  // grid CSV from a corner label, the column values, the row values and a cell function
  const table = (corner, cols, rows, cell) => [corner + ',' + cols.join(','),
    ...rows.map((r) => r + ',' + cols.map((c) => cell(c, r)).join(','))].join('\n') + '\n'
  const closed = (d) => d.points_hint.map((h) => h.metrics.closed)
  const gammas = (s) => s.zre.map((zre, k) => gammaOf(zre, s.zim[k]))
  try {
    // cartesian, gamma plane -- the bundled example (V = 19 - 20*|Gamma| on a
    // 0.1 grid): rings at rho 0.305/0.405/0.505 stay inside the square, so they
    // close, and their vertices sit on the circle up to the grid's chord error
    const exOut = path.join(dir, 'cart_example.json')
    const r0 = run(cartesianExample, ['--grid', 'cartesian', '--levels', '12.9,10.9,8.9'], exOut)
    assert.equal(r0.status, 0, `cartesian example failed:\n${r0.stdout}\n${r0.stderr}`)
    const ex = load(exOut)
    assert.equal(ex.smith.series.length, 3)
    ex.smith.series.forEach((s, i) => {
      assert.equal(s.zre[0], s.zre[s.zre.length - 1], 'a ring inside the rectangle closes')
      const devs = gammas(s).map(([gx, gy]) => Math.abs(Math.hypot(gx, gy) - [0.305, 0.405, 0.505][i]))
      assert.ok(Math.max(...devs) < 0.02, `cartesian ring ${i} deviates from its circle`)
    })
    assert.deepEqual(closed(ex), [1, 1, 1])
    assert.deepEqual([ex.smith.markers[0].zre, ex.smith.markers[0].zim], [1, 0], 'peak at Gamma = 0')

    // cartesian, gamma plane, exact: V = 10 - 10*x is linear, so a level is the
    // vertical line x = (10 - level)/10 running the full grid height (open)
    const xs = Array.from({ length: 11 }, (_, k) => +(k * 0.1 - 0.5).toFixed(1))
    const linCsv = path.join(dir, 'cart_linear.csv')
    fs.writeFileSync(linCsv, table('y/x', xs, xs, (x) => (10 - 10 * x).toFixed(2)))
    const linOut = path.join(dir, 'cart_linear.json')
    const r1 = run(linCsv, ['--grid', 'cartesian', '--levels', '12.9,10.9,8.9'], linOut)
    assert.equal(r1.status, 0, `cartesian linear run failed:\n${r1.stdout}\n${r1.stderr}`)
    const lin = load(linOut)
    assert.equal(lin.smith.series.length, 3)
    lin.smith.series.forEach((s, i) => {
      const pts = gammas(s)
      assert.equal(pts.length, 11, 'one vertex per grid row')
      pts.forEach(([gx]) => assert.ok(Math.abs(gx - [-0.29, -0.09, 0.11][i]) < 1e-3,
        `level ${i} must sit on its vertical line, got x = ${gx}`))
      const ends = [pts[0][1], pts[10][1]].sort((a, b) => a - b)
      assert.ok(Math.abs(ends[0] + 0.5) < 1e-3 && Math.abs(ends[1] - 0.5) < 1e-3,
        'the line spans the grid height')
    })
    assert.deepEqual(lin.points_hint.map((h) => h.metrics), Array.from({ length: 3 }, () => ({ pts: 11, closed: 0 })))
    // the peak is the x = -0.5 column (a tie down the rows -> the last row, y = 0.5)
    assert.deepEqual([lin.smith.markers[0].zre, lin.smith.markers[0].zim], [0.2, 0.4])

    // cartesian, z plane: V = 9 - 2*zre over zre x zim, levels midway between
    // the zre columns; the interpolation runs on the Gamma plane, so every
    // vertex is the Gamma chord's midpoint between the two corners of its edge
    const zs = [0.5, 1, 1.5, 2], zi = [-1, -0.5, 0, 0.5, 1]
    const zCsv = path.join(dir, 'cart_z.csv')
    fs.writeFileSync(zCsv, table('zim/zre', zs, zi, (zre) => (9 - 2 * zre).toFixed(2)))
    const zOut = path.join(dir, 'cart_z.json')
    const r2 = run(zCsv, ['--grid', 'cartesian', '--plane', 'z', '--levels', '7.5,6.5,5.5'], zOut)
    assert.equal(r2.status, 0, `z-plane run failed:\n${r2.stdout}\n${r2.stderr}`)
    const zd = load(zOut)
    assert.equal(zd.smith.series.length, 3)
    zd.smith.series.forEach((s, i) => {
      const expect = zi.map((y) => {
        const a = gammaOf(0.5 + 0.5 * i, y), b = gammaOf(1 + 0.5 * i, y)
        return zOf((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
      }).sort((p, q) => p[1] - q[1])
      const got = s.zre.map((zre, k) => [zre, s.zim[k]]).sort((p, q) => p[1] - q[1])
      got.forEach(([zre, zim], k) => assert.ok(
        Math.abs(zre - expect[k][0]) < 1e-3 && Math.abs(zim - expect[k][1]) < 1e-3,
        `z-plane level ${i} vertex ${k}: got ${zre},${zim}, expected ${expect[k]}`))
    })
    assert.deepEqual(closed(zd), [0, 0, 0])
    // the peak is the zre = 0.5 column (a tie down the rows -> the last row, zim = 1)
    assert.deepEqual([zd.smith.markers[0].zre, zd.smith.markers[0].zim], [0.5, 1])

    // polar about a shifted centre: V = 10 - 20*rho on a disk of radius 0.4
    // about (-0.3, 0.3) -- the rings are exact circles ABOUT THE CENTRE and
    // close (full circle); the peak is the rho = 0 column, i.e. the centre
    const rho = [0, 0.1, 0.2, 0.3, 0.4]
    const phis = Array.from({ length: 36 }, (_, k) => k * 10)
    const diskCsv = path.join(dir, 'disk_shift.csv')
    fs.writeFileSync(diskCsv, table('phi/rho', rho, phis, (r) => (10 - 20 * r).toFixed(2)))
    const shiftedOut = path.join(dir, 'disk_shift.json')
    const r3 = run(diskCsv, ['--centre', '-0.3,0.3', '--levels', '8.9,6.9,4.9,2.9'], shiftedOut)
    assert.equal(r3.status, 0, `shifted disk failed:\n${r3.stdout}\n${r3.stderr}`)
    const shifted = load(shiftedOut)
    assert.equal(shifted.smith.series.length, 4)
    shifted.smith.series.forEach((s, i) => {
      assert.equal(s.zre[0], s.zre[s.zre.length - 1], 'the shifted ring closes')
      const devs = gammas(s).map(([gx, gy]) => Math.abs(Math.hypot(gx + 0.3, gy - 0.3) - [0.055, 0.155, 0.255, 0.355][i]))
      assert.ok(Math.max(...devs) < 1e-3, `shifted ring ${i} deviates from its circle about the centre`)
    })
    assert.deepEqual(closed(shifted), [1, 1, 1, 1])
    const [mgRe, mgIm] = gammaOf(shifted.smith.markers[0].zre, shifted.smith.markers[0].zim)
    assert.ok(Math.abs(mgRe + 0.3) < 1e-3 && Math.abs(mgIm - 0.3) < 1e-3, 'the peak marker sits on the centre')
    // the same CSV without --centre reads rho from the origin: the rings are
    // then circles about the origin
    const plainOut = path.join(dir, 'disk_plain.json')
    const r4 = run(diskCsv, ['--levels', '8.9,6.9,4.9,2.9'], plainOut)
    assert.equal(r4.status, 0, `plain disk failed:\n${r4.stdout}\n${r4.stderr}`)
    load(plainOut).smith.series.forEach((s, i) => {
      const devs = gammas(s).map(([gx, gy]) => Math.abs(Math.hypot(gx, gy) - [0.055, 0.155, 0.255, 0.355][i]))
      assert.ok(Math.max(...devs) < 1e-3, `plain ring ${i} deviates from its circle about the origin`)
    })

    // the measured disk: every level is an OPEN arc (each runs out of the disk
    // at the rim), the contours never leave the disk, and the arcs are
    // anchored by their vertex counts and end points
    const mdCsv = path.join(dir, 'disk_measured.csv')
    fs.writeFileSync(mdCsv, MEASURED_DISK)
    const mdOut = path.join(dir, 'disk_measured.json')
    const r5 = run(mdCsv, ['--centre', '-0.3,0.3', '--levels', '-1,0,1,2,3,4,4.5',
      '--value-name', 'OP1dB'], mdOut)
    assert.equal(r5.status, 0, `measured disk failed:\n${r5.stdout}\n${r5.stderr}`)
    const md = load(mdOut)
    assert.deepEqual(md.points_hint.map((h) => h.metrics.pts), [7, 10, 14, 16, 24, 37, 21])
    assert.deepEqual(closed(md), [0, 0, 0, 0, 0, 0, 0])
    const ends = [[0.2264, 0.6862, 0.1151, 0.4314], [0.3058, 0.7614, 0.1114, 0.384],
      [0.3976, 0.8164, 0.1132, 0.3307], [0.5221, 0.8564, 0.1243, 0.261],
      [0.6722, 0.8577, 0.2075, 0.0779], [0.9268, 0.7412, 0.7254, -0.1075],
      [1.0753, 0.518, 0.9997, 0.0756]]
    md.smith.series.forEach((s, i) => {
      const first = [s.zre[0], s.zim[0]], last = [s.zre[s.zre.length - 1], s.zim[s.zim.length - 1]]
      const [e0, e1, e2, e3] = ends[i]
      const forward = Math.abs(first[0] - e0) < 1e-3 && Math.abs(first[1] - e1) < 1e-3
        && Math.abs(last[0] - e2) < 1e-3 && Math.abs(last[1] - e3) < 1e-3
      const backward = Math.abs(last[0] - e0) < 1e-3 && Math.abs(last[1] - e1) < 1e-3
        && Math.abs(first[0] - e2) < 1e-3 && Math.abs(first[1] - e3) < 1e-3
      assert.ok(forward || backward, `arc ${i} ends at ${first} / ${last}`)
      gammas(s).forEach(([gx, gy]) => assert.ok(
        Math.hypot(gx + 0.3, gy - 0.3) <= 0.4 + 1e-3, `arc ${i} leaves the disk at ${gx},${gy}`))
    })
    // the peak (rho 0.3, phi 330 about the centre -> Gamma = -0.0402 + 0.15j)
    const [pkRe, pkIm] = gammaOf(md.smith.markers[0].zre, md.smith.markers[0].zim)
    assert.ok(Math.abs(pkRe + 0.04019) < 1e-3 && Math.abs(pkIm - 0.15) < 1e-3, 'peak marker carries the centre shift')
    assert.match(md.smith.markers[0].label, /OP1dB = 4\.67 dBm, Z = 44\.2 \+13\.6j Ohm/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('skills: gen_smith_series rejects dialect misuse and inconsistent grids instead of drawing a wrong chart', () => {
  const gen = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'scripts', 'gen_smith_series.py')
  const polarExample = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'example', 'loadpull_example.csv')
  const cartesianExample = path.join(import.meta.dirname, '..', 'src', 'skills',
    'smith-chart', 'example', 'loadpull_cartesian_example.csv')
  const dir = fs.mkdtempSync(path.join(testsWorkspace(), 'hams-smithbad-'))
  const run = (csv, args) => spawnSync('python', ['-B', gen, '--loadpull', csv, ...args],
    { encoding: 'utf8' })
  try {
    // an x axis that folds back on itself, a row shorter than the header, a
    // rho = 0 column whose cells disagree, and the two option/dialect mixes
    const foldCsv = path.join(dir, 'fold.csv')
    fs.writeFileSync(foldCsv, ['y/x,-0.4,-0.2,0.0,-0.1,0.2', '-0.3,1,2,3,4,5', '0.0,1,2,3,4,5', '0.3,1,2,3,4,5'].join('\n') + '\n')
    const raggedCsv = path.join(dir, 'ragged.csv')
    fs.writeFileSync(raggedCsv, 'y/x,-0.4,-0.2,0.0\n-0.3,1,2,3\n0.0,1,2\n')
    const disagreeCsv = path.join(dir, 'disagree.csv')
    fs.writeFileSync(disagreeCsv, MEASURED_DISK.replace('50,4.342,3.942', '50,4.400,3.942'))
    const cases = [
      ['--centre on a cartesian grid', cartesianExample, ['--grid', 'cartesian', '--centre', '0.1,0.1'],
        /--centre applies to --grid polar only/],
      ['--plane z on a polar grid', polarExample, ['--plane', 'z'], /--plane applies to --grid cartesian only/],
      ['non-monotonic x axis', foldCsv, ['--grid', 'cartesian'], /x values of a cartesian grid must be strictly monotonic/],
      ['ragged row', raggedCsv, ['--grid', 'cartesian'], /line 3 has 3 fields, the header has 4/],
      ['disagreeing rho = 0 column', disagreeCsv, ['--levels', '1'], /rho = 0 column is ONE grid point and must repeat one value/],
    ]
    for (const [name, csv, args, re] of cases) {
      const r = run(csv, args)
      assert.notEqual(r.status, 0, `${name} must fail`)
      assert.match(r.stderr, re)
    }
    // a rho = 0 column that differs only in the last digits is the same grid
    // point: it is pinned to the first row's value and the run goes on
    const jitterCsv = path.join(dir, 'jitter.csv')
    fs.writeFileSync(jitterCsv, MEASURED_DISK.replace('50,4.342,3.942', '50,4.3420001,3.942'))
    const r = run(jitterCsv, ['--levels', '3'])
    assert.equal(r.status, 0, `jitter run failed:\n${r.stdout}\n${r.stderr}`)
    assert.match(r.stderr, /rho = 0 column pinned to its first-row value/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('skills: gen_cascade_report smoke — synthetic 2-bit cascade in both input modes', () => {
  const gen = path.join(import.meta.dirname, '..', 'src', 'skills',
    'dca-cascade-analysis', 'scripts', 'gen_cascade_report.py')
  const dir = fs.mkdtempSync(path.join(testsWorkspace(), 'hams-cascgen-'))
  const spText = (att) => {
    const lines = ['HEADER', '"number of ports" 2',
      '"PORT0:r" 5.0e+01', '"PORT0:num" 1', '"PORT1:r" 5.0e+01', '"PORT1:num" 2',
      'TRACE', '"freq" "sweep"', '"s11" "S-Param"', '"s21" "S-Param"',
      '"s22" "S-Param"', 'VALUE']
    for (let i = 1; i <= 5; i++) {
      const g = Math.pow(10, -att / 20)
      lines.push(`"freq" ${(i * 1e9).toExponential(15)}`)
      lines.push('"s11" (1.0e-01 1.0e-03)')
      lines.push(`"s21" (${g.toFixed(6)} 0.0)`)
      lines.push('"s22" (1.2e-01 -1.0e-03)')
    }
    lines.push('END')
    return lines.join('\n') + '\n'
  }
  const cascadeJson = JSON.stringify({
    cascade_name: 'Smoke2bit', temperature: 27,
    cells: [
      { name: 'A', folder: 'AttA', architecture: 'T-type', target_att_db: 2, control_bit: 0,
        bestPoints_params: {}, devices: [] },
      { name: 'B', folder: 'AttB', architecture: 'Pi-type', target_att_db: 4, control_bit: 1,
        bestPoints_params: {}, devices: [] },
    ],
  })
  const run = (args) => {
    const r = spawnSync('python', ['-B', gen, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, `generator failed:\n${r.stdout}\n${r.stderr}`)
    return r.stdout
  }
  try {
    // Results/RoundN mode
    const r1 = path.join(dir, 'ws', 'Results', 'Round1')
    fs.mkdirSync(r1, { recursive: true })
    for (let k = 0; k < 4; k++) {
      fs.writeFileSync(path.join(r1, `sp_${k.toString(2).padStart(2, '0')}.sp`),
        spText([0, 2, 4, 6][k]))
    }
    fs.writeFileSync(path.join(r1, 'cascade_cells.json'), cascadeJson)
    for (const cell of ['AttA', 'AttB']) {
      const top = path.join(dir, cell, 'top')
      fs.mkdirSync(top, { recursive: true })
      fs.writeFileSync(path.join(top, 'bestPoints.json'), '{"points": [{}]}')
    }
    const out1 = path.join(dir, 'out1')
    run([path.join(dir, 'ws'), '--out', out1, '--cells-base', dir])
    const js1 = fs.readFileSync(path.join(out1, 'data', 'Round1.js'), 'utf8')
    assert.match(js1, /"ref_ctrl":"00"/)
    assert.match(js1, /"traces":\[/)
    const html1 = fs.readFileSync(path.join(out1, 'Smoke2bit_report.html'), 'utf8')
    assert.match(html1, /Worst Match - max\(S11,S22\) \(dB\)/)
    // every template placeholder must be filled in the generated HTML
    assert.doesNotMatch(html1, /__[A-Z][A-Z0-9]*__/)

    // --run-dir mode (NN/netlist.scs.raw/sp.sp, NN = control word value)
    const rd = path.join(dir, 'rundir')
    for (let k = 0; k < 4; k++) {
      const raw = path.join(rd, String(k).padStart(2, '0'), 'netlist.scs.raw')
      fs.mkdirSync(raw, { recursive: true })
      fs.writeFileSync(path.join(raw, 'sp.sp'), spText([0, 2, 4, 6][k]))
    }
    fs.writeFileSync(path.join(rd, 'cascade_cells.json'), cascadeJson)
    const out2 = path.join(dir, 'out2')
    run(['--run-dir', rd, '--out', out2])
    const js2 = fs.readFileSync(path.join(out2, 'data', 'rundir.js'), 'utf8')
    // both modes see the same states; expected_db maps 01 -> 2 dB, 10 -> 4 dB
    assert.match(js2, /"ctrl":"11"/)
    const acc = JSON.parse(js2.replace(/^var ROUND_DATA = /, '').replace(/;\s*$/, '')).acc
    assert.deepEqual(acc.map((a) => a.expected), [0, 2, 4, 6])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
