// Shared sweep-report rendering (§6.3, 2026-11-21): the report HTML/data-JS
// templates and the Node-side chart-spec builder. The same chartSpecs() output
// feeds BOTH the browser page (the data JS embeds ready-to-plot {data, layout}
// per chart — the client only calls newPlot and binds interactions) and the
// headless PNG exporter (src/core/figs_export.js), so a figure and its PNG cannot
// drift apart. Visual language follows the verified AttST0p5dB_ch.html
// dashboard: #f9f9f7 page, #fcfcfb cards, legend-less curve charts with the
// table-swatch color mapping, selection dims other curves (width 4 vs 1,
// opacity 1 vs 0.08), DOM legend grid as the reliable cross-highlight path
// (plotly_click does not fire in the host's embedded browser — 2026-11-21).
// 2026-11-24: curve charts ONLY — one trace = one design point (the
// metric-vs-sweep-index chart type is gone; scalars live in the table and
// summary cards); cross-highlight keys on trace-order indices, never on label
// matching (two label sources drifted apart and silently killed highlighting);
// a DOM hit-test fallback covers hosts where plotly_click never fires; the
// manifest is newest-first (natural id order).
// Smith charts (2026-12-01) join as a SECOND chart kind under the same
// invariant: one series trace = one design point, plotted on the z plane
// (normalized impedance) as scattersmith real/imag pairs. A round may carry
// curves and smith together; the shared index space cross-highlights across
// both chart kinds.
// Marker annotations (2026-12-01) work on EVERY chart kind: smith markers are
// z-plane points, curve markers are x/y points scoped by an optional signal
// (omitted = every curve chart of the round). Marker traces ride FIRST with
// indices -1 — annotations, never design points: clicks on them are ignored,
// they never dim, and the hit test skips them. The symbol vocabulary is
// plotly's own grammar (53 base names, optionally -open/-dot) validated
// fail-loud in gen_report.js — unknown names would otherwise silently render
// as circles inside plotly.
// Page sections (2026-12-01): main chart area (linked curve + smith charts;
// every curve chart of a round plots the SAME x signal — one shared axis by
// convention, x is per-round not per-chart) → the points table → auxiliary
// charts (rounds[i].aux, standalone: free-form x/y curves or smith series,
// never cross-linked, their plotly legend toggles traces). Ctrl-click
// (Cmd on macOS) adds/removes series from the selection instead of
// replacing it.
// (covered by tests/report_inject.test.mjs)
import fs from 'node:fs'
import path from 'node:path'
import { readJsonBom } from '../lib/io.js'

const PLOTLY_CDN = 'https://cdn.plot.ly/plotly-3.0.1.min.js'
// The plugin server's own route to the SAME packaged copy (whitelist lookup,
// immutable caching with a size ETag — server/assets.js): the report chain's
// DEFAULT first step. Any page served from the DSH web origin (a /dash URL,
// the retired dashboard iframe) resolves it same-origin with ZERO per-project
// copying; from a file:// document it simply fails and the chain moves on.
const PLOTLY_ROUTE = '/harnessams/assets/plotly.min.js'

// JSON reads tolerating a UTF-8 BOM come from lib/io.js (the single
// implementation — gen_report's fail-loud spec reads use the same helper).

// Server-side HTML text escaping: names go into <title>/<h1> text and the
// inline MANIFEST — escaping HTML specials (quotes included) means they can
// neither inject markup nor break out of the inline JS string literal.
export function htmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// JSON string for INLINE <script> embedding: a literal '</' would terminate
// the script tag, so break it as '<\/' (identity inside a JS string literal).
export function inlineJson(v) {
  return JSON.stringify(v).replaceAll('</', '<\\/')
}

// Model-written conclusions text → HTML card content. Deliberately tiny
// inline formatting only (paragraphs, **bold**, `code`, "- " list items);
// no markdown library (JS single implementation, zero new deps).
export function conclusionsHtml(text) {
  if (!text || typeof text !== 'string') return ''
  const inline = (s) => htmlEscape(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
  const blocks = String(text).replace(/\r\n/g, '\n').split(/\n{2,}/)
  const parts = []
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '')
    if (!lines.length) continue
    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      parts.push('<ul>' + lines.map((l) => '<li>' + inline(l.replace(/^\s*[-*]\s+/, '')) + '</li>').join('') + '</ul>')
    } else {
      parts.push('<p>' + lines.map(inline).join('<br>') + '</p>')
    }
  }
  return parts.join('')
}

// HSL blue-to-red gradient — the ONE color authority for swatches and curves.
// Duplicated verbatim in the report's FOOT_JS (client-side legend swatches);
// keep the two in sync.
export function hslColor(i, n) {
  n = n || 1
  return `hsl(${Math.round(240 - 240 * (n <= 1 ? 0.5 : i / (n - 1)))},65%,50%)`
}

// --- chart specs (single source of truth for browser + PNG exporter) --------
// rd comes from buildRoundData(): {points, metric_names, curves?, smith?,
// aux?, note?}. chartSpecs returns the MAIN chart specs (the linked area:
// curve charts + the round's smith chart); auxChartSpecs returns the
// standalone ones. Curve charts: one trace per parameter combination, i.e.
// one design point per curve, x = the curves' shared real signal (every
// curve chart of the round plots that ONE x — the shared-axis convention).
// curves.markers are annotation traces riding FIRST at indices -1 — a
// marker's optional signal scopes it to one chart, omitted lands it on every
// curve chart of the round. Scalar metrics are table/summary material and
// never charts. indices maps trace order -> point index and is THE
// cross-highlight key (labels are display-only).
export function chartSpecs(rd) {
  const specs = []
  const curves = rd.curves
  if (curves && Array.isArray(curves.points) && curves.points.length) {
    const roundMarkers = Array.isArray(curves.markers) ? curves.markers : []
    for (let si = 0; si < (curves.signals || []).length; si++) {
      const sk = curves.signals[si]
      const disp = sk.name + (sk.dB ? ' (dB)' : '')
      const mk = roundMarkers.filter((m) => !m.signal || m.signal === sk.name)
      const markerTraces = mk.map((m, i) => {
        const label = (typeof m.label === 'string' && m.label) || `marker ${i}`
        return {
          x: [m.x], y: [m.y], mode: 'markers', name: label,
          marker: markerAttrs(m), cliponaxis: false,
          hovertemplate: `${label}<br>${curves.x_signal}: %{x:.4g}<br>${disp}: %{y:.4g}<extra></extra>`,
        }
      })
      const traces = markerTraces.concat(curves.points.map((p, pi) => ({
        x: p.x, y: (p.y && p.y[sk.name]) ? p.y[sk.name] : [],
        mode: 'lines+markers', name: p.label,
        line: { width: 2, color: hslColor(pi, curves.points.length) },
        marker: { size: 7, opacity: 0.3, color: hslColor(pi, curves.points.length), line: { width: 0 } },
        legendgroup: String(p.index), cliponaxis: false, connectgaps: false,
        hovertemplate: `${p.label}<br>${curves.x_signal}: %{x:.4g}<br>${disp}: %{y:.4g}<extra></extra>`,
      })))
      specs.push({
        id: `chart-curve-${si}`, kind: 'curve', title: disp, slug: slugify(sk.name),
        data: traces, layout: chartLayout(disp, curves.x_signal),
        // markers ride first as -1 (annotations, never design points)
        indices: mk.map(() => -1).concat(curves.points.map((p) => p.index)),
      })
    }
  }
  if (rd.smith && Array.isArray(rd.smith.series) && rd.smith.series.length) {
    specs.push(smithChartSpec(rd))
  }
  return specs
}

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'chart'
}

function chartLayout(ytitle, xtitle) {
  return {
    title: { text: ytitle, font: { size: 20 } },
    xaxis: { title: { text: xtitle, standoff: 14 }, tickfont: { size: 16 }, showgrid: true,
      gridcolor: '#e8e8e8', zeroline: false, linecolor: '#ccc', linewidth: 1, ticks: 'outside', ticklen: 5 },
    yaxis: { title: { text: ytitle, standoff: 12 }, tickfont: { size: 16 }, gridcolor: '#e8e8e8',
      zeroline: true, zerolinecolor: '#ddd' },
    margin: { t: 48, b: 60, l: 76, r: 40 }, height: 480,
    showlegend: false, hovermode: 'closest', clickmode: 'event',
    hoverlabel: { font: { size: 15 }, bgcolor: '#fff', bordercolor: '#ccc' },
    paper_bgcolor: '#fcfcfb', plot_bgcolor: '#fcfcfb',
    font: { family: 'system-ui, -apple-system, sans-serif', color: '#0b0b0b' },
  }
}

// --- marker annotations (shared by every chart kind) --------------------------
// The plotly marker-symbol grammar, verified against the vendored
// src/assets/plotly.min.js: 53 base shape names (plotly's own numbering 0-52)
// each optionally suffixed -open and -dot. gen_report.js validates specs
// against this table fail-loud — plotly itself silently falls back to a
// circle for unknown names, so a typo would vanish into a default dot. The
// resolver here only picks defaults: stroke-only shapes (plotly's noFill
// family) default to black at a larger size so thin lines stay legible next
// to curve colors; everything else defaults to the annotation red.
const MARKER_BASE_SYMBOLS = [
  'circle', 'square', 'diamond', 'cross', 'x',
  'triangle-up', 'triangle-down', 'triangle-left', 'triangle-right',
  'triangle-ne', 'triangle-se', 'triangle-sw', 'triangle-nw',
  'pentagon', 'hexagon', 'hexagon2', 'octagon',
  'star', 'hexagram', 'star-triangle-up', 'star-triangle-down',
  'star-square', 'star-diamond', 'diamond-tall', 'diamond-wide',
  'hourglass', 'bowtie',
  'circle-cross', 'circle-x', 'square-cross', 'square-x', 'diamond-cross', 'diamond-x',
  'cross-thin', 'x-thin', 'asterisk', 'hash',
  'y-up', 'y-down', 'y-left', 'y-right',
  'line-ew', 'line-ns', 'line-ne', 'line-nw',
  'arrow-up', 'arrow-down', 'arrow-left', 'arrow-right',
  'arrow-bar-up', 'arrow-bar-down', 'arrow-bar-left', 'arrow-bar-right',
]
const MARKER_SYMBOL_RE = new RegExp('^(?:' + MARKER_BASE_SYMBOLS.join('|') + ')(?:-open)?(?:-dot)?$')
const THIN_MARKER_SYMBOLS = new Set(['cross-thin', 'x-thin', 'asterisk', 'hash',
  'y-up', 'y-down', 'y-left', 'y-right', 'line-ew', 'line-ns', 'line-ne', 'line-nw'])

export function isMarkerSymbol(s) {
  return typeof s === 'string' && MARKER_SYMBOL_RE.test(s)
}

// marker.* attributes for one annotation: the normalized spec pre-validated
// symbol/color/size, so this resolver only fills display defaults.
function markerAttrs(m) {
  const symbol = isMarkerSymbol(m.symbol) ? m.symbol : 'circle'
  const thin = THIN_MARKER_SYMBOLS.has(symbol)
  return {
    symbol,
    size: (typeof m.size === 'number' && m.size > 0) ? m.size : (thin ? 18 : 16),
    color: m.color || (thin ? '#000000' : '#c0392b'),
    line: { width: 1, color: '#333333' },
  }
}

// --- smith chart specs (the second chart kind) --------------------------------
// Series live on the z plane (normalized impedance, z = (1+G)/(1-G) at z0) as
// scattersmith real/imag pairs. Marker traces come FIRST: annotations, never
// design points (in the MAIN chart they carry indices -1 — clicks ignored,
// never dimmed). Per-point hover text carries the z and Z values; the trace
// name (the series label) stays in the hover's secondary box, which keeps
// the embedded text compact. smithTraces is shared by the MAIN spec (labels
// resolve through the round's points, cross-linked) and the AUX specs
// (plain labels, standalone).

function smithZText(z0, zre, zim) {
  const re = Number(zre) || 0, im = Number(zim) || 0
  const sign = im < 0 ? '-' : '+'
  return `z = ${re.toFixed(3)} ${sign} j${Math.abs(im).toFixed(3)}<br>` +
    `Z = ${(z0 * re).toFixed(1)} ${sign} j${Math.abs(z0 * im).toFixed(1)} Ohm`
}

function smithTraces({ series, markers = [], z0 = 50, labelFor }) {
  const markerTraces = markers.map((m, i) => {
    const label = (typeof m.label === 'string' && m.label) || `marker ${i}`
    return {
      type: 'scattersmith', mode: 'markers',
      name: label,
      real: [m.zre], imag: [m.zim],
      marker: markerAttrs(m),
      text: [`${label}<br>${smithZText(z0, m.zre, m.zim)}`],
      hovertemplate: '%{text}<extra></extra>',
    }
  })
  const seriesTraces = series.map((s, si) => ({
    type: 'scattersmith', mode: 'lines',
    name: (typeof s.label === 'string' && s.label) || labelFor(s, si) || `series ${si}`,
    real: s.zre, imag: s.zim,
    line: { width: 2, color: hslColor(si, series.length), ...(s.dash ? { dash: s.dash } : {}) },
    text: s.zre.map((zre, i) => smithZText(z0, zre, s.zim[i])),
    hovertemplate: '%{text}',
  }))
  return markerTraces.concat(seriesTraces)
}

function smithChartSpec(rd) {
  const smith = rd.smith
  const z0 = typeof smith.z0 === 'number' && smith.z0 > 0 ? smith.z0 : 50
  const markers = Array.isArray(smith.markers) ? smith.markers : []
  const pointLabel = (index) => {
    const p = (rd.points || []).find((q) => q.index === index)
    return p && typeof p.label === 'string' ? p.label : null
  }
  const title = (typeof smith.title === 'string' && smith.title) || 'Smith chart'
  return {
    id: 'chart-smith', kind: 'smith',
    title, slug: 'smith-chart',
    data: smithTraces({
      series: smith.series, markers, z0,
      labelFor: (s) => pointLabel(s.index),
    }),
    layout: smithLayout(title),
    // markers ride first as -1 (annotations, never design points); series map
    // to point indices so curve charts and the smith chart highlight together
    indices: markers.map(() => -1).concat(smith.series.map((s, si) =>
      (typeof s.index === 'number' ? s.index : si))),
  }
}

function smithLayout(title) {
  return {
    title: { text: title, font: { size: 20 } },
    smith: {},
    margin: { t: 48, b: 40, l: 40, r: 40 }, height: 560,
    showlegend: false, hovermode: 'closest', clickmode: 'event',
    hoverlabel: { font: { size: 15 }, bgcolor: '#fff', bordercolor: '#ccc' },
    paper_bgcolor: '#fcfcfb', plot_bgcolor: '#fcfcfb',
    font: { family: 'system-ui, -apple-system, sans-serif', color: '#0b0b0b' },
  }
}

// --- aux chart specs (standalone, rendered BELOW the table) ------------------
// rounds[i].aux = [{title?, kind?: 'curve'|'smith' (default 'curve'), x_label?,
// y_label?, z0?, series, markers?}] — free-form arrays, NO point indices and
// NO cross-highlight machinery: the plotly legend is their interaction face
// (toggle traces). A curve aux chart plots arbitrary x/y per series; a smith
// aux chart reuses smithTraces on the z plane. markers are annotation points
// (x/y on curve kinds, zre/zim on smith) that join the plotly legend like
// any trace. The specs ride rd.aux_charts (never rd.charts) so the page's
// linked machinery never picks them up.
export function auxChartSpecs(rd) {
  const aux = rd.aux
  if (!Array.isArray(aux) || !aux.length) return []
  return aux.map((c, ci) => (c.kind === 'smith' ? auxSmithSpec(c, ci) : auxCurveSpec(c, ci)))
}

const AUX_LEGEND = { orientation: 'v', x: 1.02, xanchor: 'left', yanchor: 'top', font: { size: 12 } }

function auxCurveSpec(c, ci) {
  const series = c.series
  const markers = Array.isArray(c.markers) ? c.markers : []
  const xLabel = (typeof c.x_label === 'string' && c.x_label) || 'x'
  const yLabel = (typeof c.y_label === 'string' && c.y_label) || 'value'
  const markerTraces = markers.map((m, i) => {
    const label = (typeof m.label === 'string' && m.label) || `marker ${i}`
    return {
      x: [m.x], y: [m.y], mode: 'markers', name: label,
      marker: markerAttrs(m), cliponaxis: false,
      hovertemplate: `${label}<br>${xLabel}: %{x:.4g}<br>${yLabel}: %{y:.4g}<extra></extra>`,
    }
  })
  const traces = markerTraces.concat(series.map((s, si) => ({
    x: s.x, y: s.y,
    mode: 'lines+markers', name: (typeof s.label === 'string' && s.label) || `series ${si}`,
    line: { width: 2, color: hslColor(si, series.length), ...(s.dash ? { dash: s.dash } : {}) },
    marker: { size: 7, opacity: 0.3, color: hslColor(si, series.length), line: { width: 0 } },
    hovertemplate: `${(typeof s.label === 'string' && s.label) || `series ${si}`}` +
      `<br>${xLabel}: %{x:.4g}<br>${yLabel}: %{y:.4g}<extra></extra>`,
  })))
  const layout = chartLayout(yLabel, xLabel)
  layout.title.text = (typeof c.title === 'string' && c.title) || `aux chart ${ci}`
  layout.showlegend = series.length > 1 || markers.length > 0
  layout.legend = AUX_LEGEND
  if (layout.showlegend) layout.margin = { ...layout.margin, r: 170 }
  return {
    id: `chart-aux-${ci}`, kind: 'curve',
    title: layout.title.text, slug: slugify(layout.title.text),
    data: traces, layout,
  }
}

function auxSmithSpec(c, ci) {
  const z0 = typeof c.z0 === 'number' && c.z0 > 0 ? c.z0 : 50
  const title = (typeof c.title === 'string' && c.title) || `aux smith ${ci}`
  const layout = smithLayout(title)
  layout.showlegend = c.series.length > 1 || (Array.isArray(c.markers) && c.markers.length > 0)
  layout.legend = AUX_LEGEND
  if (layout.showlegend) layout.margin = { ...layout.margin, r: 170 }
  return {
    id: `chart-aux-${ci}`, kind: 'smith',
    title, slug: slugify(title),
    data: smithTraces({
      series: c.series,
      markers: Array.isArray(c.markers) ? c.markers : [],
      z0,
      labelFor: () => null,
    }),
    layout,
  }
}

// Mid-curve samples for the info bar: { "<point index>": { x: midX, y:
// {"s21 (dB)": midVal} } } — one scalar per signal per point, so the data JS
// does not need to carry the raw curves twice (traces already embed them).
export function curveMids(rd) {
  const curves = rd.curves
  if (!curves || !Array.isArray(curves.points) || !curves.points.length) return null
  const mids = {}
  for (const p of curves.points) {
    if (!Array.isArray(p.x) || !p.x.length) continue
    const m = Math.floor(p.x.length / 2)
    const y = {}
    for (const sk of curves.signals || []) {
      const arr = p.y && p.y[sk.name]
      y[sk.name + (sk.dB ? ' (dB)' : '')] = Array.isArray(arr) && typeof arr[m] === 'number' ? arr[m] : null
    }
    mids[String(p.index)] = { x: p.x[m], y }
  }
  return mids
}

// --- HTML templates ---------------------------------------------------------
// Placeholders: __TITLE__, __PLOTLY__, __PLOTLY_FALLBACK__, __NOW__, __META__,
// __CONCLUSIONS__, __OPEN__, __ROUNDS__. Everything is placeholder replacement
// — no interpolation — matching the original generator's style. Raw template
// preserves regex backslashes in FOOT_JS verbatim.

const HEAD = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__ - sweep report</title>
<script src="__PLOTLY__"></script>
__PLOTLY_FALLBACK__
<script>window.Plotly || document.write('<script src="__CDN__"><\\/script>');</script>
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { background: #f9f9f7; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; padding: 36px; display: flex; flex-direction: column; align-items: center; }
.container { max-width: none; width: 100%; }   /* full-width: the selector stays left-anchored on wide screens (user 2026-11-21), the sidebar iframe is unaffected */
h1 { font-size: 32px; font-weight: 600; color: #0b0b0b; margin: 0 0 4px 0; }
.filter-line { font-size: 17px; color: #898781; margin: 0 0 6px 0; }
.hint { font-size: 18px; color: #898781; margin: 0 0 20px 0; }
.conclusions-box { background: #fcfcfb; border-radius: 12px; padding: 20px 24px; margin-bottom: 24px; box-shadow: 0 2px 6px rgba(0,0,0,0.08); }
.conclusions-box h2 { font-size: 20px; font-weight: 600; color: #0b0b0b; margin-bottom: 10px; }
.conclusions-box p { font-size: 17px; color: #0b0b0b; line-height: 1.6; margin: 6px 0; }
.conclusions-box ul { margin: 6px 0 6px 22px; }
.conclusions-box li { font-size: 17px; color: #0b0b0b; line-height: 1.6; }
.conclusions-box code { background: #f0f0ee; border-radius: 4px; padding: 1px 6px; font-family: ui-monospace, Consolas, monospace; font-size: 15px; }
.cards { display: flex; flex-wrap: wrap; gap: 14px; margin: 0 0 20px 0; }
.card { background: #fcfcfb; border-radius: 8px; padding: 12px 20px; box-shadow: 0 1px 4px rgba(0,0,0,0.06); min-width: 190px; }
.card .k { font-size: 14px; color: #898781; }
.card .v { font-size: 19px; font-weight: 600; color: #0b0b0b; margin-top: 2px; }
.card .s { font-size: 14px; color: #52514e; margin-top: 2px; }
#info-bar { background: #fcfcfb; border-radius: 8px; padding: 14px 24px; margin-bottom: 20px; font-size: 19px; color: #0b0b0b; box-shadow: 0 1px 4px rgba(0,0,0,0.06); min-height: 32px; cursor: pointer; }
#info-bar:hover { background: #f0f0ee; }
.chart-box { background: #fcfcfb; border-radius: 12px; padding: 20px 16px 12px 16px; margin-bottom: 24px; box-shadow: 0 2px 6px rgba(0,0,0,0.08); }
#selector-bar { display: flex; align-items: center; gap: 12px; margin: 18px 0 20px 0; flex-wrap: wrap; }
#selector-bar label { font-size: 16px; font-weight: 600; color: #52514e; }
#round-select { font-size: 16px; padding: 8px 14px; border-radius: 8px; border: 1px solid #ccc; background: #fcfcfb; cursor: pointer; }
#round-select:hover { border-color: #888; }
#round-info { font-size: 15px; color: #898781; }
.table-box { background: #fcfcfb; border-radius: 12px; padding: 20px; margin-bottom: 24px; box-shadow: 0 2px 6px rgba(0,0,0,0.08); }
.table-box h2 { font-size: 20px; font-weight: 600; color: #0b0b0b; margin-bottom: 14px; }
.tbl { width: 100%; border-collapse: collapse; font-size: 15px; }
.tbl th { background: #f3f3f1; color: #52514e; font-weight: 600; padding: 10px 14px; text-align: left; border-bottom: 2px solid #ddd; }
.tbl th.sortable { cursor: pointer; user-select: none; }
.tbl th.sortable:hover { background: #e8e8e4; }
.tbl th .sort-arrow { margin-left: 4px; font-size: 12px; opacity: 0.4; }
.tbl th.sort-active .sort-arrow { opacity: 1; }
.tbl td { padding: 8px 14px; border-bottom: 1px solid #eee; color: #0b0b0b; cursor: pointer; }
.tbl tr:hover td { background: #f0f5ff; }
.tbl tr.selected td { background: #dce8ff; font-weight: 600; }
.tbl td.num { text-align: right; font-variant-numeric: tabular-nums; }
.swatch { display: inline-block; width: 14px; height: 14px; border-radius: 3px; vertical-align: middle; margin-right: 6px; }
.legend-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 4px 10px; font-size: 13px; margin-bottom: 20px; }
.legend-item { padding: 4px 8px; border-radius: 6px; cursor: pointer; display: flex; align-items: center; gap: 6px; min-width: 0; }
.legend-item:hover { background: #f0f5ff; }
.legend-item.selected { background: #dce8ff; font-weight: 600; }
.legend-item .lbl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tbl tr.bad td:first-child .swatch { outline: 2px solid #c0392b; }
</style>
</head>
<body>
<div class="container">
<h1>__TITLE__ — sweep report</h1>
<div class="filter-line">Generated __NOW____META__</div>
__CONCLUSIONS__
<div id="selector-bar">
  <label for="round-select">Select batch:</label>
  <select id="round-select"></select>
  <span id="round-info"></span>
</div>
<div id="dashboard-area" style="display:none">
  <p class="hint">Click legend entry / table row (or a curve) → cross-highlight | Ctrl-click adds to / removes from the selection | Click blank area or info bar to deselect</p>
  <div id="info-bar">Click a legend entry or table row to cross-highlight a parameter combination (Ctrl-click for multiple)</div>
  <div id="legend-grid" class="legend-grid"></div>
  <div class="cards" id="summary-cards"></div>
  <div id="chart-area"></div>
  <div class="table-box"><h2>All Parameter Combinations</h2>
    <div style="overflow-x:auto"><table class="tbl" id="points-table">
      <thead id="points-head"></thead><tbody id="points-body"></tbody>
    </table></div>
  </div>
  <div id="aux-area" style="display:none">
    <h2 style="font-size:20px;font-weight:600;color:#0b0b0b;margin:0 0 4px 0;">Auxiliary charts</h2>
    <p class="filter-line" style="margin:0 0 14px 0;">Standalone charts — not cross-linked with the table; legend entries toggle traces</p>
    <div id="aux-charts"></div>
  </div>
</div>
<div id="placeholder" style="padding:60px;text-align:center;color:#aaa;font-size:18px">Select a batch to load data</div>
</div>
`

const FOOT_JS = String.raw`
<script>
const MANIFEST = { project: "__TITLE__", open: __OPEN__, rounds: [__ROUNDS__] };
var ROUND_DATA = null;                       // hard rule: var, not const (batch switching re-declares)

var SEL = [], clickFired = false, sortCol = null, sortAsc = true;  // SEL = selected point indices (strings)
var PTS = [], N = 0, PARAM_KEYS = [], METRIC_KEYS = [];
var CHART_DIVS = [];                         // every MAIN chart div id (linked curve + smith charts)
var MIDS = null, X_LABEL = "";               // mid-curve samples for the info bar

function num(v, n) {                         // hard rule: robust formatter
  return (typeof v === "number" && isFinite(v)) ? v.toFixed(n === undefined ? 4 : n) : "-";
}
function show(v) { return (v === null || v === undefined || v === "") ? "-" : String(v); }
function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function fmtVal(v) {
  if (typeof v !== "number" || !isFinite(v)) return esc(show(v));
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(3);
  return num(v, 4).replace(/\.?0+$/, "");
}
function labelOf(p) {                        // k=v comma label of one parameter combination
  if (p && p.params) {
    return Object.keys(p.params).map(function (k) { return k + "=" + show(p.params[k]); }).join(", ");
  }
  return show(p ? p.index : "-");
}
function hsl(i, n) {                         // HSL blue-to-red gradient (swatch + curve colors)
  n = n || N;
  return "hsl(" + Math.round(240 - 240 * (n <= 1 ? 0.5 : i / (n - 1))) + ",65%,50%)";
}

function populateSelect() {
  const selEl = document.getElementById("round-select");
  selEl.innerHTML = "";
  for (const r of MANIFEST.rounds) {
    const opt = document.createElement("option");
    opt.value = r.file; opt.textContent = r.title + " (" + r.n_points + " pts)";
    selEl.appendChild(opt);
  }
  selEl.onchange = function () { loadRound(selEl.value); };
}

function loadRound(file) {                   // hard rule: script injection + ?v= cache-bust
  // the dropdown shows the round on screen, whichever round opened the page
  const selEl = document.getElementById("round-select");
  if (selEl && Array.prototype.some.call(selEl.options, function (o) { return o.value === file; })) {
    selEl.value = file;
  }
  const old = document.getElementById("round-data-script");
  if (old) old.remove();
  const el = document.createElement("script");
  el.id = "round-data-script";
  el.src = file + "?v=" + Date.now();
  el.onload = function () { buildReport(ROUND_DATA); };
  el.onerror = function () {
    document.getElementById("round-info").textContent = "data load failed: " + file;
  };
  document.head.appendChild(el);
}

function buildReport(RD) {
  if (!RD) return;
  PTS = RD.points || []; N = PTS.length;
  for (const p of PTS) { p.label = p.label || labelOf(p); }
  PARAM_KEYS = RD.param_names || []; METRIC_KEYS = RD.metric_names || [];
  MIDS = RD.curve_mids || null; X_LABEL = RD.curve_x_label || "";
  document.getElementById("placeholder").style.display = "none";
  document.getElementById("dashboard-area").style.display = "block";
  document.getElementById("round-info").textContent =
    "Status: " + RD.n_success + " success / " + RD.n_failed + " failed";
  sortCol = null; sortAsc = true; SEL = [];
  document.getElementById("info-bar").textContent = "Click a legend entry or table row to cross-highlight a parameter combination (Ctrl-click for multiple)";
  try { buildLegend(); } catch (e) { console.warn("legend", e); }
  try { buildSummary(RD); } catch (e) { console.warn("summary", e); }   // hard rule: per-section isolation
  try { buildCharts(RD); } catch (e) { console.warn("charts", e); }
  try { buildTable(RD); } catch (e) { console.warn("table", e); }
  try { buildAux(RD); } catch (e) { console.warn("aux", e); }
}

// Per-combination legend grid (cascade-report pattern): pure-DOM click
// highlighting that works regardless of plotly_click support — the primary
// cross-highlight path; curve clicks ride el.on('plotly_click') best-effort.
function buildLegend() {
  const grid = document.getElementById("legend-grid");
  grid.innerHTML = "";
  grid.style.display = N >= 2 ? "" : "none";
  PTS.forEach(function (p, i) {
    const it = document.createElement("div");
    it.className = "legend-item";
    it.dataset.index = String(p.index);
    it.title = p.label;
    const sw = document.createElement("span");
    sw.className = "swatch";
    sw.style.background = hsl(i);
    const tx = document.createElement("span");
    tx.className = "lbl";
    tx.textContent = p.label;
    it.appendChild(sw);
    it.appendChild(tx);
    grid.appendChild(it);
  });
}

function buildSummary(RD) {
  const cards = document.getElementById("summary-cards");
  cards.innerHTML = "";
  for (const [k, s] of Object.entries(RD.summary || {})) {
    const c = document.createElement("div");
    c.className = "card";
    c.innerHTML = '<div class="k">' + esc(show(k)) + '</div>'
      + '<div class="v">min ' + fmtVal(s.min) + ' / max ' + fmtVal(s.max) + '</div>'
      + '<div class="s">mean ' + fmtVal(s.mean) + ' (n=' + s.n + ')</div>';
    cards.appendChild(c);
  }
  cards.style.display = cards.childElementCount ? "" : "none";
}

function newChartBox(id) {
  const box = document.createElement("div");
  box.className = "chart-box";
  const div = document.createElement("div");
  div.id = id;
  box.appendChild(div);
  document.getElementById("chart-area").appendChild(box);
  return div;
}

// Charts render from the Node-built specs embedded in ROUND_DATA.charts
// (single source of truth — the PNG exporter plots the very same specs).
// Curve charts only: one trace = one design point. _hamsIndices (trace order
// -> point index) is attached per div because cross-highlighting keys on
// INDICES, never on trace-name/label matching.
function buildCharts(RD) {
  const area = document.getElementById("chart-area");
  area.innerHTML = "";
  CHART_DIVS = [];
  if (RD.note) {
    const note = document.createElement("p");
    note.className = "filter-line"; note.textContent = RD.note;
    area.appendChild(note);
  }
  const specs = RD.charts || [];
  if (!specs.length) { area.innerHTML += '<p class="hint">No curve data in this batch — scalars are in the table below.</p>'; return; }
  specs.forEach(function (sp) {
    const div = newChartBox(sp.id);
    Plotly.newPlot(div, sp.data, sp.layout, { displayModeBar: false });
    div._hamsIndices = sp.indices || [];
    CHART_DIVS.push(div.id);
    div.on("plotly_click", function (evt) {                 // trace order maps to point indices
      clickFired = true;
      if (evt.points && evt.points[0] && div._hamsIndices.length) {
        const idx = div._hamsIndices[evt.points[0].curveNumber];
        const ctrl = evt.event && (evt.event.ctrlKey || evt.event.metaKey);  // Ctrl adds to the selection
        if (typeof idx === "number" && idx >= 0) toggle(String(idx), ctrl);  // -1 = smith markers: not groups
      }
    });
    div.on("plotly_deselect", resetAll);
    addDomClick(div);
  });
}

// Auxiliary charts render from RD.aux_charts (standalone specs): no
// _hamsIndices, no click binding, no cross-highlight — their plotly legend
// toggles traces. They live BELOW the points table in their own section.
function buildAux(RD) {
  const area = document.getElementById("aux-charts");
  const section = document.getElementById("aux-area");
  area.innerHTML = "";
  const specs = RD.aux_charts || [];
  section.style.display = specs.length ? "" : "none";
  specs.forEach(function (sp) {
    const box = document.createElement("div");
    box.className = "chart-box";
    const div = document.createElement("div");
    div.id = sp.id;
    box.appendChild(div);
    area.appendChild(box);
    Plotly.newPlot(div, sp.data, sp.layout, { displayModeBar: false });
  });
}

// DOM click path (blank-deselect + hit-test fallback): plotly_click does not
// fire in every host (IAB record, 2026-11-21), so a bare DOM click first tries
// a manual nearest-trace hit test from the chart's own layout geometry; a miss
// acts as the blank-area deselect. When plotly's own event DID fire, the
// clickFired flag short-circuits this handler entirely.
function addDomClick(el) {
  el.addEventListener("click", function (ev) {
    setTimeout(function () {
      if (clickFired) { clickFired = false; return; }
      const idx = hitTest(el, ev);
      if (idx !== null && idx !== undefined && Number(idx) >= 0) { toggle(String(idx), ev.ctrlKey || ev.metaKey); }
      else if (SEL.length) { resetAll(); }
    }, 10);
  });
}

// px -> data inversion against Plotly's effective (_fullLayout) ranges; the
// nearest sample of any trace within ~25 px wins and maps to its point index.
// Annotation traces (indices -1: curve markers) are skipped — they are not
// click targets. Returns the point index, or null when the click hit nothing
// plot-like.
function hitTest(el, ev) {
  const fl = el._fullLayout;
  if (!fl || !fl.xaxis || !fl.yaxis || !el._hamsIndices || !el._hamsIndices.length || !el.data) return null;
  const m = fl.margin || { t: 48, b: 60, l: 76, r: 40 };
  const rect = el.getBoundingClientRect();
  const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
  const plotL = m.l, plotR = Math.max(m.l + 1, el.clientWidth - m.r);
  const plotT = m.t, plotB = Math.max(m.t + 1, el.clientHeight - m.b);
  if (px < plotL - 4 || px > plotR + 4 || py < plotT - 4 || py > plotB + 4) return null;
  const xr = fl.xaxis.range, yr = fl.yaxis.range;
  if (!xr || xr.length !== 2 || !yr || yr.length !== 2) return null;
  const xlog = fl.xaxis.type === "log", ylog = fl.yaxis.type === "log";
  const X = function (v) { return xlog ? Math.log10(v) : v; };
  const Y = function (v) { return ylog ? Math.log10(v) : v; };
  const w = plotR - plotL, h = plotB - plotT;
  const dataX = xr[0] + (px - plotL) / w * (xr[1] - xr[0]);
  let best = null, bestD = 25;
  el.data.forEach(function (tr, ti) {
    if (!Array.isArray(tr.x) || !tr.x.length || tr.visible === false) return;
    if (!(Number(el._hamsIndices[ti]) >= 0)) return;   // -1 = marker annotations: not click targets
    let bi = 0, bd = Infinity;
    for (let i = 0; i < tr.x.length; i++) {
      if (typeof tr.x[i] !== "number") continue;
      const d = Math.abs(X(tr.x[i]) - dataX);
      if (d < bd) { bd = d; bi = i; }
    }
    const yv = tr.y && tr.y[bi];
    if (typeof yv !== "number" || !isFinite(yv)) return;
    const sx = plotL + (X(tr.x[bi]) - xr[0]) / (xr[1] - xr[0]) * w;
    const sy = plotB - (Y(yv) - yr[0]) / (yr[1] - yr[0]) * h;
    const dist = Math.sqrt((px - sx) * (px - sx) + (py - sy) * (py - sy));
    if (dist < bestD) { bestD = dist; best = el._hamsIndices[ti]; }
  });
  return best;
}

function buildTable(RD) {
  const COLS = [{ key: "index", label: "#", kind: "num" }]
    .concat(PARAM_KEYS.map(function (k) { return { key: k, label: k, kind: "param" }; }))
    .concat(METRIC_KEYS.map(function (k) { return { key: k, label: k, kind: "metric" }; }))
    .concat([{ key: "status", label: "status", kind: "txt" }, { key: "elapsed_sec", label: "elapsed s", kind: "num" }]);

  function sortArrow(ci) { return sortCol !== ci ? "" : (sortAsc ? " ▴" : " ▾"); }
  function buildHead() {
    let h = "<tr><th></th>";
    COLS.forEach(function (c, ci) {
      h += '<th class="sortable" data-col="' + ci + '">' + esc(c.label) + '<span class="sort-arrow">' + sortArrow(ci) + '</span></th>';
    });
    document.getElementById("points-head").innerHTML = h + "</tr>";
    document.querySelectorAll("#points-head th.sortable").forEach(function (th) {
      th.addEventListener("click", function () { sortTable(parseInt(this.dataset.col, 10)); });
    });
  }
  function cellVal(p, c) {
    if (c.kind === "metric") return { txt: fmtVal(p.metrics ? p.metrics[c.key] : null), cls: "num" };
    if (c.kind === "param") return { txt: esc(show(p.params ? p.params[c.key] : null)), cls: "" };  // params live at p.params, not the point root
    if (c.kind === "num") return { txt: num(p[c.key], 2), cls: "num" };
    if (c.key === "index") return { txt: esc(String(p.index)), cls: "num" };
    return { txt: esc(show(p[c.key])), cls: "" };
  }
  function buildRows(list) {
    let t = "";
    list.forEach(function (p) {
      const gi = PTS.indexOf(p);
      t += '<tr data-index="' + esc(String(p.index)) + '" class="' + ((p.status === "success" || p.status === "partial") ? "ok" : "bad") + '">';
      t += '<td><span class="swatch" style="background:' + hsl(gi) + '"></span></td>';
      COLS.forEach(function (c) { const cv = cellVal(p, c); t += '<td class="' + cv.cls + '">' + cv.txt + "</td>"; });
      t += "</tr>";
    });
    document.getElementById("points-body").innerHTML = t;
    document.querySelectorAll("#points-body tr").forEach(function (tr) {
      tr.addEventListener("click", function (e) { toggle(this.dataset.index, e.ctrlKey || e.metaKey); });
    });
    SEL.forEach(function (idx) {
      const r = document.querySelector('#points-body tr[data-index="' + idx + '"]');
      if (r) r.classList.add("selected");
    });
  }
  function sortTable(ci) {
    if (sortCol === ci) sortAsc = !sortAsc; else { sortCol = ci; sortAsc = true; }
    document.querySelectorAll("#points-head th.sortable").forEach(function (th, i) {
      th.classList.toggle("sort-active", i === ci);
    });
    buildHead();
    const c = COLS[ci];
    const sorted = PTS.slice().sort(function (a, b) {
      const va = cellVal(a, c).txt, vb = cellVal(b, c).txt;
      const na = parseFloat(va), nb = parseFloat(vb);
      if (isFinite(na) && isFinite(nb) && va !== "" && vb !== "") return sortAsc ? na - nb : nb - na;
      return sortAsc ? String(va).localeCompare(String(vb)) : String(vb).localeCompare(String(va));
    });
    buildRows(sorted);
  }
  buildHead();
  buildRows(PTS);
}

// toggle(idx, ctrl): a plain click replaces the selection with idx (clicking
// the lone selection clears it); a Ctrl/Cmd-click adds idx to the selection
// or removes it when already selected. An empty selection is a reset.
function toggle(idx, ctrl) {
  idx = String(idx);
  const i = SEL.indexOf(idx);
  if (ctrl) {
    if (i >= 0) SEL.splice(i, 1); else SEL.push(idx);
  } else {
    if (i >= 0 && SEL.length === 1) { resetAll(); return; }
    SEL = [idx];
  }
  if (!SEL.length) { resetAll(); return; }
  highlightSel();
}

function highlightSel() {                    // cross-highlight: table rows + curve dimming + info bar
  document.querySelectorAll("#points-body .selected").forEach(function (r) { r.classList.remove("selected"); });
  document.querySelectorAll("#legend-grid .legend-item").forEach(function (it) {
    it.classList.toggle("selected", SEL.indexOf(it.dataset.index) >= 0);
  });
  const bar = document.getElementById("info-bar");
  const parts = SEL.slice(0, 4).map(function (idx) {
    const p = PTS.find(function (q) { return String(q.index) === idx; });
    if (!p) return "";
    let txt = "<b>" + esc(p.label) + "</b>";
    const ms = p.metrics ? Object.keys(p.metrics).map(function (k) { return esc(k) + " = " + fmtVal(p.metrics[k]); }) : [];
    if (MIDS) {                              // mid-curve samples (precomputed server-side)
      const cm = MIDS[String(idx)];
      if (cm) {
        for (const k of Object.keys(cm.y || {})) { ms.push(esc(k) + " = " + fmtVal(cm.y[k])); }
        if (cm.x !== undefined && cm.x !== null) { ms.push(esc(X_LABEL || "x mid") + " = " + fmtVal(cm.x)); }
      }
    }
    if (ms.length) txt += " → " + ms.join(" | ");
    return txt;
  }).filter(Boolean);
  bar.innerHTML = parts.join("<br>") + (SEL.length > 4 ? "<br>+" + (SEL.length - 4) + " more selected" : "");
  CHART_DIVS.forEach(function (id) {         // selected curve width 4 / others 1 @ opacity 0.08;
    const el = document.getElementById(id);  // keyed on trace-order indices, not labels
    if (!el || !el.data) return;
    const w = [], o = [];
    el.data.forEach(function (tr, ti) {
      const m = el._hamsIndices && SEL.indexOf(String(el._hamsIndices[ti])) >= 0;
      const fixed = el._hamsIndices && Number(el._hamsIndices[ti]) < 0;  // smith markers stay lit
      w.push(m ? 4 : (fixed ? 2 : 1)); o.push(m || fixed ? 1 : 0.08);
    });
    Plotly.restyle(id, { "line.width": w, opacity: o });
  });
  SEL.forEach(function (idx) {
    const row = document.querySelector('#points-body tr[data-index="' + idx + '"]');
    if (row) row.classList.add("selected");
  });
}

function resetAll() {
  SEL = [];
  document.getElementById("info-bar").textContent = "Click a legend entry or table row to cross-highlight a parameter combination (Ctrl-click for multiple)";
  document.querySelectorAll("#legend-grid .selected").forEach(function (it) { it.classList.remove("selected"); });
  CHART_DIVS.forEach(function (id) {
    if (document.getElementById(id)) Plotly.restyle(id, { "line.width": 2, opacity: 1 });
  });
  document.querySelectorAll("#points-body .selected").forEach(function (r) { r.classList.remove("selected"); });
}

document.getElementById("info-bar").onclick = resetAll;
// native DOM listener ONCE at startup — the container survives batch switches
document.getElementById("legend-grid").addEventListener("click", function (e) {
  const it = e.target.closest(".legend-item");
  if (it) toggle(it.dataset.index, e.ctrlKey || e.metaKey);
});

populateSelect();
if (MANIFEST.rounds.length) { loadRound(MANIFEST.open || MANIFEST.rounds[0].file); }
</script>
</body>
</html>
`

// --- plotly source resolution (§6.3: config-driven, session-project ------
// anchored; the findProjectConfigFrom walk-up is retired) -------------------
function isFileLoose(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}

// The workspace section's plotly fields at a KNOWN project root (the report
// tool resolved the session's project — no ancestor walk). Null when the
// config is missing/unreadable.
function readPlotlyConfig(configRoot) {
  if (!configRoot) return null
  try {
    const raw = readJsonBom(path.join(configRoot, '.harnessams', 'workspace_config.json'))
    const ws = raw?.workspace && typeof raw.workspace === 'object' ? raw.workspace : {}
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
    return { plotly_url: str(ws.plotly_url), plotly_asset: str(ws.plotly_asset) }
  } catch { return null }
}

// The packaged plotly.min.js (the seed source): this module's ancestors —
// assets/, src/assets/, installed-sibling layouts. A PACKAGE search, not a
// .harnessams project walk (that one is retired, §6.3).
function packagedPlotly() {
  let d = path.resolve(import.meta.dirname ?? '.')
  for (let i = 0; i < 5; i++) {
    for (const cand of [path.join(d, 'assets', 'plotly.min.js'),
      path.join(d, 'src', 'assets', 'plotly.min.js'),
      path.join(d, 'node_modules', 'dsh-harnessams', 'assets', 'plotly.min.js'),
      path.join(d, 'dsh-harnessams', 'assets', 'plotly.min.js')]) {
      if (isFileLoose(cand)) return cand
    }
    const parent = path.dirname(d)
    if (parent === d) break
    d = parent
  }
  return null
}

// The plotly layout at a KNOWN project root — the cfg -> target -> seed
// derivation shared by resolvePlotlySrc and seedProjectPlotly (the single
// implementation): the project's default copy target, the plotly_url target
// (an http(s) expert override or a custom local one), and the seed source
// (plotly_asset expert override, else the packaged copy). Pure derivation —
// no I/O side effects. Null when the config root is absent.
function plotlyLayout(configRoot) {
  if (!configRoot) return null
  const cfg = readPlotlyConfig(configRoot)
  const url = cfg?.plotly_url
  const projectCopy = path.join(configRoot, '.harnessams', 'assets', 'plotly.min.js')
  let target = projectCopy
  if (url) {
    const norm = url.replace(/\\/g, '/')
    target = path.isAbsolute(norm) ? norm : path.resolve(configRoot, norm)
  }
  let seed = null
  if (cfg?.plotly_asset) {
    const a = cfg.plotly_asset.replace(/\\/g, '/')
    seed = path.isAbsolute(a) ? a : path.resolve(configRoot, a)
  }
  if (!seed || !isFileLoose(seed)) seed = packagedPlotly()
  return { cfg, url, projectCopy, target, isDefault: path.resolve(target) === path.resolve(projectCopy), seed }
}

// Resolve the report's plotly chain (user ruling 2026-11-26, three steps —
// supersedes the §6.3 two-step "seed at generation" flow): `outDir` anchors
// the relative src of the project-copy step (the report's own directory — the
// design folder); `configRoot` is the session project root whose
// workspace.plotly_url names the project copy.
//   step 2 (the DEFAULT src): the plugin server's route to the packaged copy
//     (PLOTLY_ROUTE) — same-origin whenever the report is served from the DSH
//     web origin, zero per-project copying;
//   step 1 (in-page fallback): the PROJECT copy at workspace.plotly_url
//     (default .harnessams/assets/plotly.min.js) by relative path — NOT
//     seeded here anymore; it appears on demand when the user opens the
//     report outside the sidebar (POST /api/open-local → seedProjectPlotly
//     just before launching the OS viewer), which is what keeps double-click /
//     file:// viewing offline-capable;
//   step 3 (in-page fallback): the CDN.
// An http(s) plotly_url is an expert override used verbatim as the single src
// (no local file — the PNG exporter skips with its visible reason); a custom
// LOCAL plotly_url keeps the §6.3 behavior (direct relative reference, a
// sibling copy when outDir sits on another drive) without the route step.
// Returns { src, localSrc, localFile }: localSrc is the step-1 in-page
// fallback line's src (null = the line is omitted — the copy may not exist
// yet, the chain handles that); localFile is a local plotly.min.js for the
// PNG exporter (an existing project copy, else the packaged copy).
export function resolvePlotlySrc(outDir, configRoot) {
  const layout = plotlyLayout(configRoot)
  const url = layout?.url
  if (url && /^https?:\/\//i.test(url)) return { src: url, localSrc: null, localFile: null }
  if (!layout) return { src: PLOTLY_ROUTE, localSrc: null, localFile: null }
  const { projectCopy, target, isDefault, seed } = layout
  if (isDefault) {
    // DEFAULT target: the route serves the packaged copy (step 2, the src);
    // the project copy (step 1) may not exist yet — it is seeded on demand by
    // the open-outside-sidebar path. No I/O side effects here.
    const localFile = [projectCopy, seed].find(isFileLoose) ?? null
    const rel = path.relative(outDir, projectCopy)
    const localSrc = path.isAbsolute(rel) ? null : rel.replace(/\\/g, '/')
    return { src: PLOTLY_ROUTE, localSrc, localFile }
  }
  // Expert local override (§6.3 behavior kept): reference the user's own
  // file directly — no route step, no seeding.
  if (!isFileLoose(target)) return { src: PLOTLY_CDN, localSrc: null, localFile: null }
  const rel = path.relative(outDir, target)
  if (path.isAbsolute(rel)) {
    // out dir on a different drive than the target: no relative route, keep a sibling copy
    const sibling = path.join(outDir, 'plotly.min.js')
    fs.copyFileSync(target, sibling)
    return { src: 'plotly.min.js', localSrc: null, localFile: sibling }
  }
  return { src: rel.replace(/\\/g, '/'), localSrc: null, localFile: target }
}

// Seed the project plotly copy on demand (user ruling 2026-11-26): the "open
// outside the sidebar" path (POST /api/open-local, report documents only)
// calls this just before launching the OS viewer, so the file:// document's
// step-1 relative reference resolves offline. Copy-if-missing; a size
// mismatch refreshes from the packaged copy (plotly version bump). Only the
// DEFAULT target is managed here — an http(s) plotly_url or a custom local
// target is the user's own file, untouched. Every path where the copy EXISTS
// at the default target afterwards carries present: true (the open-local
// route then declares plotly_url in workspace_config.json); refusal paths
// omit the flag.
export function seedProjectPlotly(configRoot) {
  const layout = plotlyLayout(configRoot)
  if (!layout) return { seeded: false, reason: 'no project root' }
  const { url, target, isDefault, seed } = layout
  if (url && /^https?:\/\//i.test(url)) return { seeded: false, reason: 'plotly_url is an http(s) source' }
  if (!isDefault) return { seeded: false, reason: 'custom plotly_url target' }
  if (isFileLoose(target)) {
    // the copy already exists: a size match is a no-op, a mismatch refreshes
    // (plotly version bump); present: true either way — the route declares it
    if (!seed || !isFileLoose(seed)) return { seeded: false, present: true, reason: 'no packaged plotly source' }
    if (fs.statSync(target).size === fs.statSync(seed).size) return { seeded: false, present: true, reason: 'already present' }
    fs.copyFileSync(seed, target)
    return { seeded: true, present: true, path: target, refreshed: true }
  }
  if (!seed || !isFileLoose(seed)) return { seeded: false, reason: 'no packaged plotly source' }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(seed, target)
  return { seeded: true, present: true, path: target }
}

// Natural-order comparison (numeric chunks compare as numbers, so Sim10 sorts
// above Sim9) — used to order the manifest NEWEST-FIRST: round ids carry the
// date/batch, so a descending natural order puts the latest simulation first
// in the in-report batch dropdown and as the default-loaded round.
function naturalCompare(a, b) {
  const A = String(a).split(/(\d+)/), B = String(b).split(/(\d+)/)
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const x = A[i] ?? '', y = B[i] ?? ''
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const d = parseInt(x, 10) - parseInt(y, 10)
      if (d) return d
    } else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

// --- report assembly --------------------------------------------------------
// §6.3 layout inside the DESIGN FOLDER (§6.3, 2026-11-25: projectDir is the
// design folder — the project root holds only .harnessams, AGENTS.md, and the
// design folders): report HTML at <design>/ (outName defaults to
// <design>_report.html), its data JS at <design>/SimResults/<report base
// name>/<round id>.js, PNGs in <design>/Figs/. The data directory is PER
// REPORT, named after the HTML file: two reports of one design used to share
// SimResults/<round id>.js, so the later report silently replaced the earlier
// one's numbers (the session dashboard could list both, but both rendered the
// newest one's data). `configRoot` (the session project root) drives the
// plotly source; without one the CDN fallback applies.
// prepared = { title, metaLine?, conclusions?, outName?, open? (the id of the
// round the page opens on; the first-listed round when absent), rounds:
// [roundData] } where each roundData already carries .charts specs. Returns
// { reportPath, dataDir, entries, plotlyLocal }.
export function genReportFromSpec(projectDir, prepared, { configRoot } = {}) {
  const project = path.resolve(projectDir)
  const projectName = path.basename(project.replace(/[\\/]+$/, ''))
  const reportFile = prepared.outName || `${projectName}_report.html`
  const dataRel = `SimResults/${reportFile.replace(/\.html$/i, '')}`
  const dataDir = path.join(project, dataRel)
  fs.mkdirSync(dataDir, { recursive: true })

  const entries = []
  for (const rd of prepared.rounds) {
    // hard rule: data JS is plain utf-8 without BOM, one var line.
    fs.writeFileSync(path.join(dataDir, `${rd.round}.js`), 'var ROUND_DATA = ' + JSON.stringify(rd) + ';', 'utf8')
    entries.push({ id: rd.round, title: rd.title || rd.round, file: `${dataRel}/${rd.round}.js`, n_points: rd.n_points })
  }
  entries.sort((a, b) => naturalCompare(b.id, a.id))

  const title = prepared.title || projectName
  const roundsJs = entries.map((e) => (
    `{id:${inlineJson(e.id)},title:${inlineJson(e.title)},file:${inlineJson(e.file)},n_points:${e.n_points}}`
  )).join(',')
  // the round the page opens on: the dropdown order (descending id) decides
  // nothing about it — only this field does
  const openEntry = prepared.open != null ? entries.find((e) => e.id === prepared.open) : null
  const openJs = openEntry ? inlineJson(openEntry.file) : 'null'
  const plotly = resolvePlotlySrc(project, configRoot)
  // Step-1 in-page fallback line: the PROJECT copy by relative path. The copy
  // may not exist yet (it is seeded on demand by the open-outside-sidebar
  // path); a failed load just moves the chain on to the CDN. Empty when there
  // is no project-relative copy to reference (http(s) plotly_url, no project
  // root, cross-drive design folder).
  const plotlyFallback = plotly.localSrc
    ? `<script>window.Plotly || document.write('<script src="${plotly.localSrc}"><\\/script>');</script>`
    : ''
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const nowStamp = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} `
    + `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())} UTC`
  const concl = conclusionsHtml(prepared.conclusions)
  // Function replacers everywhere: a string replacement interprets `$&`,
  // ``$` `` and `$'` as patterns, so a title or data blob carrying them was
  // rewritten (2026-12-03 review).
  let html = HEAD
    .replaceAll('__TITLE__', () => htmlEscape(title))
    .replaceAll('__PLOTLY__', () => plotly.src)
    .replaceAll('__PLOTLY_FALLBACK__', () => plotlyFallback)
    .replaceAll('__CDN__', () => PLOTLY_CDN)
    .replaceAll('__NOW__', () => nowStamp)
    .replaceAll('__META__', () => (prepared.metaLine ? ' | ' + htmlEscape(prepared.metaLine) : ''))
    .replaceAll('__CONCLUSIONS__', () => (concl
      ? `<div class="conclusions-box"><h2>Conclusions</h2>${concl}</div>`
      : ''))
  html += FOOT_JS
    .replaceAll('__TITLE__', () => htmlEscape(title))
    .replaceAll('__OPEN__', () => openJs)
    .replaceAll('__ROUNDS__', () => roundsJs)
  // hard rule: main HTML is utf-8-sig (BOM prevents single-byte-locale misreads)
  const reportPath = path.join(project, reportFile)
  fs.writeFileSync(reportPath, '\ufeff' + html, 'utf8')
  return { reportPath, dataDir, entries, plotlyLocal: plotly.localFile }
}
