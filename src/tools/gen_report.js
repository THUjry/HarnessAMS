// gen_sweep_report (§6.3, 2026-11-21; underscore name 2026-11-23) and
// register_report (§6.3, 2026-11-26). The renderer is a pure report drawer:
// raw-data processing is the MODEL's job (remote analysis by default; only
// compact results are pulled back), so it consumes a model-written spec JSON
// (points/curves inline or via {"$file"} references) and renders the sweep
// dashboard in the DESIGN FOLDER (§6.3, 2026-11-25: <project>/<design>/ holds
// the report HTML, its data JS in SimResults/<report name>/ — one directory
// per report — and Figs/). Registration is its own concern (§6.3):
// gen_sweep_report auto-registers into the CALLING session's dashboard unless
// register: false, and register_report attaches ANY existing local HTML (not
// only this renderer's output) into the calling session's dashboard — both
// share the identity anchor (callerAnchor) and registerReportIntoSession
// below. Chart PNGs go into <design>/Figs/ ONLY when that session's "Report
// figures" option is on (HarnessAMS session panel, default off — headless
// jsdom+plotly+resvg, fail-open). Project anchoring (§2.1): the OUTPUT root
// comes from the spec (spec.project_dir, or the spec sitting in a SimResults/
// directory — its parent is the design folder); the CONFIG root (sessions
// store, plotly source) comes from the calling session's project — no
// walk-up from paths.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveDir } from '../channel/py.js'
import { readJsonBom } from '../lib/io.js'
import { auxChartSpecs, chartSpecs, curveMids, genReportFromSpec, isMarkerSymbol } from '../core/report_render.js'
import { exportFigs } from '../core/figs_export.js'
import { anchorToolPath, resolveProjectTool } from '../core/project.js'
import { effectiveSessionId } from '../subagent.js'

// --- report registration target: the calling session's HarnessAMS dashboard.
// Since the task retirement (2026-11-19, §2.2) each DSH session carries its
// own report list in <workspace>/.harnessams/sessions.json; the calling session
// is identified EXACTLY through the tool execution context (exec.agent.id IS
// the SessionId — probe-verified, see probe-taskmerge-20261119; a delegated
// subagent resolves to its topmost user-visible ancestor via src/subagent.js,
// so the store never gains child-id entries). Two consumers share this anchor:
// gen_sweep_report's auto-registration (default on, register: false opts out)
// and the register_report tool (any existing local HTML). server/project.js
// owns the store and its validation; this side only merges one report into one
// session entry through writeSessionConfig (atomic, defensive).

const SESSIONS_DIR = '.harnessams'
const MAX_REPORTS = 32 // same cap as the sidebar's writer (server/project.js)
const MAX_NAME = 80 // same cap as the store's writer (server/project.js)

// The shared caller anchor: resolves the calling session's identity and the
// CONFIG root (§2.1 — the session's project, or an explicit project argument;
// never a path walk-up). A delegated subagent resolves to its topmost
// user-visible ancestor; a subagent whose lineage did not resolve degrades to
// NO identity (sid null, subagentUnresolved true) so the store never gains a
// child-id entry. Returns { sid, configRoot, subagentUnresolved } or
// { anchorError } (the caller decides whether to throw or to report).
function callerAnchor(ctx, exec, projectArg) {
  const rawAgentId = typeof exec?.agent?.id === 'string' && exec.agent.id ? exec.agent.id : null
  const effective = effectiveSessionId(ctx, exec?.agent)
  const subagentUnresolved = effective !== null && effective === rawAgentId
    && exec?.agent?.session?.header?.origin === 'subagent'
  const sid = subagentUnresolved ? null : effective
  const p = sid || projectArg
    ? resolveProjectTool(ctx.workspaceRegistry, sid, projectArg)
    : null
  if (p?.error) return { anchorError: p.error }
  return { sid, configRoot: p?.project?.path ?? null, subagentUnresolved }
}

// A path argument against the caller's project: a relative path joins the
// project root, an absolute one passes through; with no resolvable project the
// argument comes back untouched and the tool's own resolution applies.
function anchoredArg(ctx, exec, projectArg, value) {
  return anchorToolPath(ctx.workspaceRegistry, effectiveSessionId(ctx, exec?.agent), projectArg, value) ?? value
}

// Sessions store at a KNOWN project root (§2.1: the config root comes from
// the calling session — no ancestor walk-up). Returns { storeDir } always
// (readSessionConfigs fails open on a missing store).
export function sessionsStoreAt(projectRoot) {
  return { storeDir: path.join(path.resolve(String(projectRoot ?? '.')), SESSIONS_DIR) }
}

// Append (or reuse) `reportPath` in session `sessionId`'s entry and select it
// on that session's dashboard. Creates the entry when absent; preserves the
// entry's display/check_params; a `name` option overrides the entry's display
// name (missing entry fields — id, added_at — are filled here from the caller
// side). Returns { session, report, warnings? } or { error } — never throws,
// never clobbers sibling sessions (single-session merge write). `warnings`
// carries the store's read-side skip notices (§2.3) so tool results can
// surface them.
export async function registerReportIntoSession(storeDir, sessionId, reportPath, { name } = {}) {
  const { readSessionConfigs, writeSessionConfig } = await import('../core/project.js')
  const workspacePath = path.dirname(path.resolve(storeDir))
  const abs = path.resolve(reportPath)
  const store = await readSessionConfigs(workspacePath)
  const entry = store.sessions[sessionId] ?? { display: 'overview', reports: [], dashboard_selected: null }
  const reports = Array.isArray(entry.reports) ? entry.reports : []
  let report = reports.find((r) => r && typeof r.path === 'string' && path.resolve(r.path) === abs)
  if (!report) {
    if (reports.length >= MAX_REPORTS) {
      return { error: `this session already has ${MAX_REPORTS} reports (max) — remove one in the sidebar dashboard first` }
    }
    const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, MAX_NAME) : path.basename(abs)
    report = { id: 'r-' + randomUUID().slice(0, 8), name: label, path: abs, added_at: new Date().toISOString() }
    reports.push(report)
  }
  const state = { ...entry, reports, dashboard_selected: report.id }
  const w = await writeSessionConfig(workspacePath, sessionId, state)
  if (w.error) return { error: w.error }
  return {
    session: sessionId,
    report,
    ...(store.warnings && store.warnings.length ? { warnings: store.warnings } : {}),
  }
}

// The calling session's "Report figures" option — the PNG export gate. It
// lives on the SESSION (the option sits in the HarnessAMS session panel, above
// the dashboard), not in the project settings. No session entry, no store or
// a flag that is not exactly true all mean off.
export async function sessionReportFigs(storeDir, sessionId) {
  const { readSessionConfigs } = await import('../core/project.js')
  const store = await readSessionConfigs(path.dirname(path.resolve(storeDir)))
  return store.sessions[sessionId]?.report_figs === true
}

// --- spec loading -----------------------------------------------------------
const SAFE_ID_RE = /^[\w][\w.-]*$/

// points / curves may be inline or {"$file": "<path relative to the project
// root, or absolute>"}. Returns the resolved value; throws actionable errors.
function resolveRef(value, what, projectRoot) {
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.$file === 'string') {
    const p = path.isAbsolute(value.$file) ? value.$file : path.join(projectRoot, value.$file)
    if (!fs.existsSync(p)) {
      throw new Error(`${what}: $file not found: ${p} (paths resolve against the project root ${projectRoot})`)
    }
    try {
      return readJsonBom(p)
    } catch (e) {
      throw new Error(`${what}: $file is not valid JSON: ${p} (${e.message})`)
    }
  }
  return value
}

function labelOfPoint(p) {
  if (p && typeof p.label === 'string' && p.label) return p.label
  if (p && p.params && typeof p.params === 'object') {
    return Object.keys(p.params).map((k) => `${k}=${p.params[k] ?? '-'}`).join(', ')
  }
  return String(p ? p.index : '-')
}

// A non-empty all-finite-numeric array, or an actionable error naming the
// exact spec path (shared by the smith/aux normalizers below).
function numArr(v, what) {
  if (!Array.isArray(v) || !v.length || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    throw new Error(`${what} must be a non-empty numeric array`)
  }
  return v
}

// The fields every marker annotation shares, whatever chart kind carries it:
// {label?, symbol?, color?, size?}. symbol is validated against the plotly
// grammar (isMarkerSymbol — report_render.js owns the table) because plotly
// itself silently renders unknown names as circles: a typo must fail loud
// here instead. Position fields (x/y vs zre/zim) are the caller's concern.
function markerCommon(m, what) {
  if (!m || typeof m !== 'object') throw new Error(`${what} is not an object`)
  const out = {}
  if (typeof m.label === 'string' && m.label) out.label = m.label
  if (m.symbol !== undefined) {
    if (!isMarkerSymbol(m.symbol)) {
      throw new Error(`${what}.symbol "${m.symbol}" is not a plotly marker symbol ` +
        `(base shapes: circle, square, diamond, cross, x, triangle-*, pentagon, hexagon, octagon, ` +
        `star, hexagram, star-*, diamond-tall/wide, hourglass, bowtie, circle-cross/x, square-cross/x, ` +
        `diamond-cross/x, cross-thin, x-thin, asterisk, hash, y-*, line-*, arrow-*; ` +
        `optional -open and/or -dot suffix)`)
    }
    out.symbol = m.symbol
  }
  if (m.color !== undefined) {
    if (typeof m.color !== 'string' || !m.color) throw new Error(`${what}.color must be a non-empty string`)
    out.color = m.color
  }
  if (m.size !== undefined) {
    if (typeof m.size !== 'number' || !Number.isFinite(m.size) || !(m.size > 0)) {
      throw new Error(`${what}.size must be a positive finite number`)
    }
    out.size = m.size
  }
  return out
}

// The finite-number position fields of one marker, checked under the keys
// the chart kind uses (x/y on curves, zre/zim on smith).
function markerPos(m, keys, what) {
  for (const k of keys) {
    if (typeof m[k] !== 'number' || !Number.isFinite(m[k])) {
      throw new Error(`${what}.${k} must be a finite number`)
    }
  }
  return keys.reduce((o, k) => (o[k] = m[k], o), {})
}

// Normalize rounds[at].smith: {title?, z0?, series, markers?} where series is
// a non-empty array of {index?, label?, zre:[], zim:[], dash?} on the z plane
// (normalized impedance — the renderer draws scattersmith real/imag pairs)
// and markers are single z points {label?, zre, zim, symbol?, color?, size?}.
// Validation mirrors the curves style: actionable errors naming the exact
// spec path. Returns the normalized fragment (a fresh object).
function normalizeSmith(raw, at) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`rounds[${at}].smith must be {title?, z0?, series, markers?} (inline or {"$file": ...})`)
  }
  if (!Array.isArray(raw.series) || !raw.series.length) {
    throw new Error(`rounds[${at}].smith.series must be a non-empty array of {index?, label?, zre:[], zim[], dash?}`)
  }
  const series = raw.series.map((s, i) => {
    if (!s || typeof s !== 'object') throw new Error(`rounds[${at}].smith.series[${i}] is not an object`)
    const zre = numArr(s.zre, `rounds[${at}].smith.series[${i}].zre`)
    const zim = numArr(s.zim, `rounds[${at}].smith.series[${i}].zim`)
    if (zre.length !== zim.length) {
      throw new Error(`rounds[${at}].smith.series[${i}].zre/zim must have equal lengths (${zre.length} vs ${zim.length})`)
    }
    return {
      index: typeof s.index === 'number' ? s.index : i,
      ...(typeof s.label === 'string' && s.label ? { label: s.label } : {}),
      zre, zim,
      ...(typeof s.dash === 'string' && s.dash ? { dash: s.dash } : {}),
    }
  })
  const markers = (Array.isArray(raw.markers) ? raw.markers : []).map((m, i) => {
    const what = `rounds[${at}].smith.markers[${i}]`
    return { ...markerCommon(m, what), ...markerPos(m, ['zre', 'zim'], what) }
  })
  return {
    ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
    ...(typeof raw.z0 === 'number' && raw.z0 > 0 ? { z0: raw.z0 } : {}),
    series,
    ...(markers.length ? { markers } : {}),
  }
}

// Normalize rounds[at].aux: an array of STANDALONE chart fragments rendered
// BELOW the points table — never cross-linked (no point indices, no
// highlighting; their plotly legend toggles traces). Each fragment:
// {title?, kind?: 'curve'|'smith' (default 'curve'), x_label?, y_label?, z0?,
//  series, markers?} where a curve series is {label?, x:[], y:[], dash?}
// (free-form arrays, arbitrary axes) and a smith series is
// {label?, zre:[], zim:[], dash?}. markers are single-point annotations —
// {label?, x, y, symbol?, color?, size?} on curve kinds, {label?, zre, zim,
// symbol?, color?, size?} on smith. Returns the normalized array.
function normalizeAux(raw, at) {
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error(`rounds[${at}].aux must be a non-empty array of {title?, kind?, series, markers?} (inline or {"$file": ...})`)
  }
  return raw.map((c, ci) => {
    if (!c || typeof c !== 'object') throw new Error(`rounds[${at}].aux[${ci}] is not an object`)
    const kind = c.kind === 'smith' ? 'smith' : 'curve'
    if (!Array.isArray(c.series) || !c.series.length) {
      throw new Error(`rounds[${at}].aux[${ci}].series must be a non-empty array`)
    }
    const series = c.series.map((s, i) => {
      if (!s || typeof s !== 'object') throw new Error(`rounds[${at}].aux[${ci}].series[${i}] is not an object`)
      if (kind === 'curve') {
        const x = numArr(s.x, `rounds[${at}].aux[${ci}].series[${i}].x`)
        const y = numArr(s.y, `rounds[${at}].aux[${ci}].series[${i}].y`)
        if (x.length !== y.length) {
          throw new Error(`rounds[${at}].aux[${ci}].series[${i}].x/y must have equal lengths (${x.length} vs ${y.length})`)
        }
        return {
          ...(typeof s.label === 'string' && s.label ? { label: s.label } : {}),
          x, y,
          ...(typeof s.dash === 'string' && s.dash ? { dash: s.dash } : {}),
        }
      }
      const zre = numArr(s.zre, `rounds[${at}].aux[${ci}].series[${i}].zre`)
      const zim = numArr(s.zim, `rounds[${at}].aux[${ci}].series[${i}].zim`)
      if (zre.length !== zim.length) {
        throw new Error(`rounds[${at}].aux[${ci}].series[${i}].zre/zim must have equal lengths (${zre.length} vs ${zim.length})`)
      }
      return {
        ...(typeof s.label === 'string' && s.label ? { label: s.label } : {}),
        zre, zim,
        ...(typeof s.dash === 'string' && s.dash ? { dash: s.dash } : {}),
      }
    })
    const markerKeys = kind === 'curve' ? ['x', 'y'] : ['zre', 'zim']
    const markers = (Array.isArray(c.markers) ? c.markers : []).map((m, i) => {
      const what = `rounds[${at}].aux[${ci}].markers[${i}]`
      return { ...markerCommon(m, what), ...markerPos(m, markerKeys, what) }
    })
    return {
      ...(typeof c.title === 'string' && c.title ? { title: c.title } : {}),
      kind,
      ...(kind === 'curve'
        ? (typeof c.x_label === 'string' && c.x_label ? { x_label: c.x_label } : {})
        : {}),
      ...(kind === 'curve'
        ? (typeof c.y_label === 'string' && c.y_label ? { y_label: c.y_label } : {})
        : {}),
      ...(kind === 'smith' && typeof c.z0 === 'number' && c.z0 > 0 ? { z0: c.z0 } : {}),
      series,
      ...(markers.length ? { markers } : {}),
    }
  })
}

// Normalize + derive everything the renderer needs from one spec round.
// Column names are the UNION across all points (the 2026-11-21 empty-table
// bug took them from points[0] only — a failed first point blanked columns).
function buildRoundData(specRound, projectRoot, at) {
  const id = String(specRound.id ?? '')
  if (!SAFE_ID_RE.test(id)) {
    throw new Error(`rounds[${at}].id "${id}" is not filename-safe (use e.g. Sim0_20260805_batch1)`)
  }
  const rawPoints = resolveRef(specRound.points, `rounds[${at}].points`, projectRoot)
  if (!Array.isArray(rawPoints) || !rawPoints.length) {
    throw new Error(`rounds[${at}].points must be a non-empty array (inline or {"$file": ...})`)
  }
  const points = rawPoints.map((p, i) => {
    if (!p || typeof p !== 'object') throw new Error(`rounds[${at}].points[${i}] is not an object`)
    return {
      index: typeof p.index === 'number' ? p.index : i,
      label: labelOfPoint(p),
      params: (p.params && typeof p.params === 'object') ? p.params : {},
      metrics: (p.metrics && typeof p.metrics === 'object') ? p.metrics : {},
      status: typeof p.status === 'string' ? p.status : 'success',
      elapsed_sec: typeof p.elapsed_sec === 'number' ? p.elapsed_sec : null,
    }
  })
  const paramNames = [...new Set(points.flatMap((p) => Object.keys(p.params)))]
  const metricNames = [...new Set(points.flatMap((p) => Object.keys(p.metrics)))]
  const ok = points.filter((p) => p.status === 'success' || p.status === 'partial')
  const summary = {}
  for (const k of metricNames) {
    const vals = ok.map((p) => p.metrics[k])
      .filter((v) => typeof v === 'number' && Number.isFinite(v))
    if (!vals.length) continue
    summary[k] = { min: Math.min(...vals), max: Math.max(...vals), mean: vals.reduce((a, b) => a + b, 0) / vals.length, n: vals.length }
  }
  let curves = specRound.curves === undefined ? null
    : resolveRef(specRound.curves, `rounds[${at}].curves`, projectRoot)
  if (curves) {
    if (!curves.x_signal || !Array.isArray(curves.signals) || !Array.isArray(curves.points)) {
      throw new Error(`rounds[${at}].curves must be {x_signal, signals:[{name, dB?}], points:[{index, label?, x:[], y:{}}], markers?:[]} (inline or {"$file": ...})`)
    }
    curves.points = curves.points.map((p, i) => ({
      index: typeof p.index === 'number' ? p.index : i,
      label: (p && typeof p.label === 'string' && p.label) || `curve ${i}`,
      x: Array.isArray(p.x) ? p.x : [],
      y: (p.y && typeof p.y === 'object') ? p.y : {},
    }))
    // curves.markers: annotation points on the round's curve charts.
    // signal scopes a marker to the chart of that signal name; omitted = it
    // lands on EVERY curve chart of the round (the shared-x convention makes
    // a round-wide x position meaningful on all of them at once).
    if (curves.markers !== undefined && curves.markers !== null) {
      if (!Array.isArray(curves.markers)) {
        throw new Error(`rounds[${at}].curves.markers must be an array of {signal?, label?, x, y, symbol?, color?, size?}`)
      }
      const signalNames = new Set(curves.signals.map((s) => s && s.name).filter((n) => typeof n === 'string'))
      curves.markers = curves.markers.map((m, i) => {
        const what = `rounds[${at}].curves.markers[${i}]`
        const out = { ...markerCommon(m, what), ...markerPos(m, ['x', 'y'], what) }
        if (m.signal !== undefined && m.signal !== null) {
          if (typeof m.signal !== 'string' || !signalNames.has(m.signal)) {
            throw new Error(`${what}.signal "${m.signal}" does not match any rounds[${at}].curves.signals name`)
          }
          out.signal = m.signal
        }
        return out
      })
    }
  }
  let smith = specRound.smith === undefined ? null
    : resolveRef(specRound.smith, `rounds[${at}].smith`, projectRoot)
  if (smith) smith = normalizeSmith(smith, at)
  let aux = specRound.aux === undefined ? null
    : resolveRef(specRound.aux, `rounds[${at}].aux`, projectRoot)
  if (aux) aux = normalizeAux(aux, at)
  const rd = {
    round: id,
    title: typeof specRound.title === 'string' && specRound.title ? specRound.title : id,
    param_names: paramNames,
    metric_names: metricNames,
    n_points: points.length,
    n_success: points.filter((p) => p.status === 'success').length,
    n_partial: points.filter((p) => p.status === 'partial').length,
    n_failed: points.filter((p) => p.status !== 'success' && p.status !== 'partial').length,
    summary,
    points,
    ...(curves ? { curves } : {}),
    ...(smith ? { smith } : {}),
    ...(aux ? { aux } : {}),
    ...(typeof specRound.note === 'string' && specRound.note ? { note: specRound.note } : {}),
    ...(curves ? { curve_mids: curveMids({ curves }) || undefined, curve_x_label: curves.x_signal } : {}),
  }
  if (rd.curve_mids === undefined) delete rd.curve_mids
  rd.charts = chartSpecs(rd)
  rd.aux_charts = auxChartSpecs(rd)
  // the smith/aux chart specs embed the series arrays — drop the raw
  // fragments so the data JS does not carry them twice (FOOT_JS reads
  // charts/aux_charts, never smith/aux)
  if (rd.smith) delete rd.smith
  if (rd.aux) delete rd.aux
  return rd
}

// OUTPUT root (the design folder, §4.2): spec.project_dir > the spec file's
// parent's parent when the spec sits directly in <design>/SimResults/ > error.
// Purely local — no project-root verification, no walk-up.
function deriveProjectRoot(specFile, specObj, projectRoot = null) {
  if (specObj.project_dir) {
    const raw = String(specObj.project_dir)
    // a relative project_dir anchors like `$file` does (the session project
    // root), not at whatever directory the server process happens to run in
    return path.isAbsolute(raw) ? path.resolve(raw)
      : (projectRoot ? path.resolve(projectRoot, raw) : path.resolve(raw))
  }
  const abs = path.resolve(specFile)
  if (path.basename(path.dirname(abs)) === 'SimResults') return path.dirname(path.dirname(abs))
  return null
}

export function genReportTools(ctx) {
  return [
    {
      name: 'gen_sweep_report',
      description: 'Render the sweep-result HTML report from a model-written spec JSON and register it into the '
        + 'CALLING session\'s dashboard. This tool ONLY draws — you process the raw data and pass compact '
        + 'results. Spec: {project_dir?, title?, conclusions?, out?, meta?, default_round?, rounds:[{id, '
        + 'title?, points, curves?, smith?, aux?, note?}]} (rounds list by descending natural id, page and '
        + 'result alike — order them by id, not by array position; default_round is the id the page opens '
        + 'on, the first-listed when omitted); points/curves/smith are inline arrays or {"$file": path} '
        + 'references (big arrays belong in files). points: [{index?, label?, params:{}, metrics:{}, '
        + 'status?}] (scalar metrics render in the table). curves: {x_signal, signals:[{name, dB?}], '
        + 'points:[{index, label?, x:[], y:{}}], markers?:[{signal?, label?, x, y, symbol?, color?, '
        + 'size?}]} — every curve chart of a round plots the SAME x_signal; marker signal scopes one '
        + 'chart (omitted = every chart). smith: {title?, z0?, series:[{index?, '
        + 'label?, zre:[], zim:[], dash?}], markers?:[{label?, zre, zim, symbol? (plotly name), '
        + 'color?, size?}]} — z plane (z=(1+G)/(1-G), 50 Ohm default), one series = one design '
        + 'point; worked flow: the smith-chart skill. aux: [{title?, kind?: "curve"|"smith", '
        + 'x_label?, y_label?, z0?, series, markers?}] — standalone charts below the table, never '
        + 'cross-linked (curve series {label?, x:[], y:[], dash?} plus x/y markers; smith series '
        + '{label?, zre:[], zim:[], dash?}). Pitfalls: "out" is a bare .html filename (no directories; '
        + 'same name overwrites; the data JS lands in SimResults/<name>/); "meta" must be a plain '
        + 'string. Ctrl/Cmd-click adds to the cross-highlight selection; PNG export into Figs/ only '
        + 'with the session\'s "Report figures" option. project_dir is the design folder the report '
        + 'lands in: absolute, or relative to the session project root; without it the spec must sit '
        + 'directly inside <design>/SimResults/.',
      parameters: {
        spec: { type: 'string', required: true, description: 'Report spec JSON path (schema in the description)' },
        project: { type: 'string', description: 'Workspace override (default: calling session)' },
        register: { type: 'boolean', description: 'Render without registering (attach later via register_report)' },
      },
      async execute(args, exec) {
        const specFile = resolveDir(anchoredArg(ctx, exec, args.project, args.spec))
        if (!fs.existsSync(specFile)) throw new Error(`spec file not found: ${specFile}`)
        let spec
        try {
          spec = readJsonBom(specFile)
        } catch (e) {
          throw new Error(`spec is not valid JSON: ${specFile} (${e.message})`)
        }
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          throw new Error(`spec must be a JSON object: ${specFile}`)
        }
        // OUTPUT root = the design folder (spec-anchored, local rule); CONFIG
        // root = the calling session's project (§2.1: the sessions store, the
        // plotly source, and the registration all resolve there — no walk-up).
        // A delegated subagent anchors on its topmost user-visible ancestor
        // (src/subagent.js): its reports land in the user session's entry. A
        // subagent whose lineage did not resolve degrades to NO session
        // identity (the report still renders, registration is skipped with a
        // reason) instead of throwing at the anchor — the store never gains a
        // child-id entry. The shared callerAnchor also serves register_report.
        const anchor = callerAnchor(ctx, exec, args.project)
        if (anchor.anchorError) throw new Error(anchor.anchorError)
        const { sid, configRoot, subagentUnresolved } = anchor
        const project = deriveProjectRoot(specFile, spec, configRoot)
        if (!project) {
          throw new Error('cannot determine the output root (the design folder) — set project_dir in the spec, or place the spec '
            + 'directly inside <design>/SimResults/')
        }
        if (!Array.isArray(spec.rounds) || !spec.rounds.length) {
          throw new Error('spec.rounds must be a non-empty array of {id, points, curves?}')
        }
        let outName = null
        if (spec.out !== undefined) {
          outName = String(spec.out).replace(/[\\/]+$/, '')
          if (outName !== path.basename(outName) || !/\.html$/i.test(outName)) {
            throw new Error(`spec.out must be a bare .html filename (no directories): ${spec.out}`)
          }
        }
        const roundData = spec.rounds.map((r, i) => {
          if (!r || typeof r !== 'object') throw new Error(`rounds[${i}] is not an object`)
          return buildRoundData(r, project, i)
        })
        // the round the page opens on must be one of the spec's own rounds:
        // a typo would otherwise fall back to the first-listed one silently
        const defaultRound = spec.default_round == null ? null : String(spec.default_round)
        if (defaultRound !== null && !roundData.some((rd) => rd.round === defaultRound)) {
          throw new Error(`default_round ${JSON.stringify(defaultRound)} matches no round id `
            + `(rounds: ${roundData.map((rd) => rd.round).join(', ')})`)
        }
        const prepared = {
          title: typeof spec.title === 'string' && spec.title ? spec.title : null,
          metaLine: typeof spec.meta === 'string' && spec.meta ? spec.meta : null,
          conclusions: typeof spec.conclusions === 'string' ? spec.conclusions : null,
          outName,
          open: defaultRound,
          rounds: roundData,
        }
        const gen = genReportFromSpec(project, prepared, { configRoot })

        // The calling session (identity = the topmost user-visible session —
        // exec.agent.id itself, or a subagent's resolved ancestor) and its
        // store: the PNG gate and the registration both key off them. No
        // session-resolved project → no store lookup (the report still
        // renders; the plotly chain falls to the CDN after the route step and
        // the never-seeded project copy).
        const found = configRoot ? sessionsStoreAt(configRoot) : null

        // PNG export is OPT-IN per session: the "Report figures" option of the
        // calling session in the HarnessAMS session panel (default off —
        // continuously saved chart images consume significant disk). When
        // enabled it stays fail-open: a missing renderer never fails the report.
        const figsOn = found ? await sessionReportFigs(found.storeDir, sid) : false
        const figs = figsOn
          ? await exportFigs({
              rounds: roundData,
              plotlyFile: gen.plotlyLocal,
              figsDir: path.join(project, 'Figs'),
            })
          : { figs: [], error: 'disabled: turn on "Report figures" in the HarnessAMS session panel (above the dashboard) to export PNGs (they consume disk)' }
        const lines = [`[report] ${roundData.length} round(s) -> ${gen.reportPath}`]
        lines.push(figs.figs.length
          ? `[figs] ${figs.figs.length} png -> ${path.join(project, 'Figs')}`
            + (figs.error ? ` (${figs.error})` : '')
          : `[figs] skipped${figs.error ? `: ${figs.error}` : ' (no charts)'}`)

        const result = {
          ok: true,
          output: lines.join('\n'),
          report_path: gen.reportPath,
          report_dir: project,
          rounds: gen.entries.map((e) => ({ id: e.id, n_points: e.n_points })),
          ...(figs.figs.length ? { figs: figs.figs } : {}),
          ...(figs.error ? { figs_note: figs.error } : {}),
        }

        // Auto-registration into the CALLING session's dashboard (identity =
        // the topmost user-visible session; §2.2), with an opt-out: register:
        // false leaves the file unattached — the model then calls register_report
        // itself (any session context, external HTML included). The report is
        // already on disk, so a failure here is reported, never thrown. The
        // store stays keyed by USER-VISIBLE sessions only.
        if (args.register === false) {
          result.registered = false
          result.register_note = 'skipped: register=false — attach it with register_report {report_path} '
            + 'when (and from whichever session context) you want it on a dashboard'
        } else if (subagentUnresolved) {
          result.registered = false
          result.register_error = 'delegated subagent identity did not resolve to a user-visible session — report generated at '
            + result.report_path + ' but not registered (the parent session re-runs gen_sweep_report, or add it in the sidebar dashboard)'
        } else if (!sid) {
          result.registered = false
          result.register_error = 'no session identity in the tool execution context — report generated at '
            + result.report_path + ' but not registered (add it in the HarnessAMS sidebar dashboard)'
        } else if (!found) {
          result.registered = false
          result.register_error = 'no project resolved for the calling session — report generated at '
            + result.report_path + ' but not registered (open the HarnessAMS sidebar in this workspace once first)'
        } else {
          const r = await registerReportIntoSession(found.storeDir, sid, gen.reportPath)
          if (r.error) { result.registered = false; result.register_error = r.error }
          else {
            result.registered = true
            result.session = r.session
            result.report = r.report
            if (r.warnings?.length) result.store_warnings = r.warnings
          }
        }
        return result
      },
    },
    {
      name: 'register_report',
      description: 'Register an EXISTING local HTML report file into the CALLING session\'s HarnessAMS '
        + 'dashboard — for reports gen_sweep_report did NOT generate (hand-written or third-party HTML), '
        + 'or to attach a report later after register: false. Entry fields resolve from the caller: the '
        + 'session key (a delegated subagent resolves to its topmost user-visible ancestor), the store '
        + 'location (the calling session\'s project, or an explicit project argument), and the display '
        + 'name (defaults to the file\'s basename). Pitfalls: report_path must be an existing .html/.htm '
        + 'file (absolute or project-relative); registering the same path twice reuses the entry; a session '
        + 'holds at most 32 reports; foreign files get no plotly routing — their own <script src> tags '
        + 'must work offline.',
      parameters: {
        report_path: { type: 'string', required: true, description: 'Existing report HTML file (absolute or project-relative)' },
        name: { type: 'string', description: 'Display name override (default: the basename)' },
        project: { type: 'string', description: 'Workspace path override (default: the calling session)' },
      },
      async execute(args, exec) {
        if (typeof args.report_path !== 'string' || !args.report_path.trim()) {
          throw new Error('report_path is required (absolute, or relative to the project root)')
        }
        const abs = path.resolve(anchoredArg(ctx, exec, args.project, args.report_path))
        let st = null
        try { st = fs.statSync(abs) } catch { throw new Error(`report file not found: ${abs}`) }
        if (!st.isFile()) throw new Error(`report path is not a regular file: ${abs}`)
        if (!/\.html?$/i.test(abs)) throw new Error(`report path must end in .html (or .htm): ${abs}`)
        // Identity strictly from the caller (§2.2: a delegated subagent anchors
        // on its topmost user-visible ancestor; there is deliberately NO
        // session_id override — the store stays keyed by user-visible sessions).
        // Unlike gen_sweep_report there is no on-disk artifact to salvage, so
        // every failure below THROWS.
        const anchor = callerAnchor(ctx, exec, args.project)
        if (anchor.anchorError) throw new Error(anchor.anchorError)
        const { sid, configRoot, subagentUnresolved } = anchor
        if (subagentUnresolved) {
          throw new Error('delegated subagent identity did not resolve to a user-visible session — '
            + 'call register_report from the parent session, or add the report in the HarnessAMS sidebar dashboard')
        }
        if (!sid) {
          throw new Error('no session identity in the tool execution context — cannot key the registration '
            + '(add the report in the HarnessAMS sidebar dashboard)')
        }
        if (!configRoot) {
          throw new Error('no project resolved for the calling session — open the HarnessAMS sidebar in '
            + 'this workspace once first, or pass an explicit project')
        }
        const r = await registerReportIntoSession(sessionsStoreAt(configRoot).storeDir, sid, abs, { name: args.name })
        if (r.error) throw new Error(r.error)
        return {
          ok: true,
          output: `[register] ${abs} -> session ${sid}`,
          registered: true,
          session: r.session,
          report: r.report,
          ...(r.warnings?.length ? { store_warnings: r.warnings } : {}),
        }
      },
    },
  ]
}
