---
name: smith-chart
description: >
  Compute Smith-chart series data for gen_sweep_report with the bundled
  Python script: load-pull iso-value rings from a grid CSV (polar about the
  origin or a shifted centre, or cartesian in the Gamma or z plane),
  optional S22 conjugate-match contours from a processed S22 value, and
  Gamma/impedance conversion. Use whenever the user asks for a Smith chart
  report, load-pull contours, or an impedance-matching cross-check of sweep
  results.
---

# smith-chart - Smith-chart series for sweep reports

The report tool (gen_sweep_report) only draws; this skill owns the
computation. The bundled script turns PROCESSED sweep results into the smith
fragment a report spec consumes: z-plane series point arrays, markers, and a
points_hint table (one row per series = one design point) so the report's
table and legend cross-highlight the Smith chart exactly like curve charts.

Scope boundary: this skill starts FROM the load-pull grid CSV and a
processed S22 value. Raw simulator output is NOT its job - the `lphb`
netlist syntax and the lphb-output -> grid-CSV extraction recipe live in
the SmartAnaSim smart-spectre skill's `spectre-cli.md` (the `Load pull`
chapter), and the plain-python psfascii parsing helpers in its
`spectre-cli.md` analysis-scripts section.

## When to use

- The user asks for a Smith chart, load-pull contours or iso-power rings, or
  a load-pull report of sweep results.
- Cross-checking a load-pull optimum against the S22 conjugate-match center
  on one chart.
- Any Gamma/z impedance conversion while assembling such a report.

## Inputs expected

- A load-pull grid CSV: header row = the column values, first column = the
  row values, cells = the swept scalar (e.g. Pout in dBm). Pick the dialect
  with `--grid`; every dialect is compiled to the same Gamma-plane corner
  grid, so the contour engine and the output contract are identical:
  - `--grid polar` (default): header = rho (|Gamma|), first column = phi in
    degrees, a REGULAR grid (uniform rho and phi steps, no missing rows or
    columns). The phi axis may cover the full circle from 0 or any
    contiguous sector - sector grids yield open arcs ending at the sector
    boundary, full-circle grids close naturally. `--centre "re,im"`
    (default `0,0`) names the disk centre on the Gamma plane when rho was
    swept about a point other than the origin (Gamma = centre +
    rho*exp(j*phi)). A rho = 0 column is ONE grid point: repeat its single
    value down the rows (the script pins the column to the first row and
    rejects a column whose cells disagree). The bundled
    `example/loadpull_example.csv` shows the exact shape.
  - `--grid cartesian`: header = x, first column = y on a RECTANGULAR grid
    (both axes strictly monotonic, ascending or descending; no wrap logic).
    `--plane gamma` (default) reads x/y as Gamma-plane coordinates,
    `--plane z` as zre/zim (normalized impedance). A level that stays
    inside the rectangle closes; one that reaches its edge ends there as
    an open arc. The bundled `example/loadpull_cartesian_example.csv`
    shows the shape.
- Optional: the S22 complex value at the reference frequency for the
  conjugate-match contours (`--s22 "re,im"`, a processed value from the same
  run's sp analysis, the snp tools, or the extraction step). S-parameters do
  not depend on the drive level, so one value serves every load-pull dataset
  of the same bias.

## Workflow

1. Compute the series JSON (rings from the CSV, plus optional S22*
   contours). The script lives in this skill's `scripts/` directory (next to
   this SKILL.md); invoke it by its absolute path:

   ```bash
   python <skill_dir>/scripts/gen_smith_series.py \
       --loadpull <lp.csv> [--grid polar|cartesian] [--centre "re,im"] [--plane gamma|z] \
       --step 0.5 --n 9 \
       [--s22 "0.12,-0.34" --freq 94e9] [--out smith.json]
   ```

2. Write a report spec whose round carries BOTH `points` and `smith`:
   `points` = the script's `points_hint` rows (one per series); `smith` =
   the script's `smith` fragment. Big zre/zim arrays belong in a
   `{"$file": ...}` reference resolved against the output root, not inline.
3. Call `gen_sweep_report {spec: <spec.json>}`. The report renders the
   Smith chart (plus any curve charts of the same round) and registers it
   on the calling session's dashboard.

## Script reference

- `--loadpull CSV` (required): the grid described above.
- `--grid polar|cartesian`, `--plane gamma|z`, `--centre "re,im"`: the CSV
  dialect. `--centre` is polar-only (rho is measured from it), `--plane`
  cartesian-only; the other combination is rejected.
- `--levels "v1,v2,..."` or `--step S --n N`: ring levels; default = 9 rings
  every 0.5 from the grid max (the top ring sits 0.05 below the peak).
- `--value-name Pout` / `--unit dBm`: naming for labels and metrics.
- `--z0 50`: reference impedance (Ohm) behind the Z = z0*z hover values.
- `--s22 "re,im"` (plus `--freq Hz` for the label, `--db-min -20
  --db-max -10 --db-step 1` for the levels): |S22*| conjugate contours in
  the port's own reference (Zref = z0*z(S22)) mapped onto the z0 plane,
  plus the conjugate-match center marker.
- `--out FILE`: JSON output (default stdout). Structure:
  `{"smith": {"series": [...], "markers": [...]}, "points_hint": [...]}`.

## Assembling the report spec

A smith round of the spec looks like:

```json
{
  "id": "LP_pin10", "title": "Load-pull pin=10 dBm",
  "points": [
    {"index": 0, "label": "Pout = 12.45 dBm",
     "params": {"level": 12.45}, "metrics": {"pts": 13, "closed": 1}}
  ],
  "smith": {
    "title": "Load-pull contours (50 Ohm)",
    "series": [
      {"index": 0, "label": "Pout = 12.45 dBm",
       "zre": [0.1708], "zim": [0.4499], "dash": "dot"}
    ],
    "markers": [
      {"label": "load-pull optimum (Pout = 12.95 dBm, Z = 6.9 +26.8j Ohm)",
       "zre": 0.138, "zim": 0.536, "symbol": "star"}
    ]
  }
}
```

- One series = one design point: `series.index` keys into the points table,
  so clicking a table row or legend entry highlights that ring exactly like
  a curve trace. Copy the `points_hint` rows as the `points` array.
- Markers are annotations (any plotly symbol name: circle, square,
  diamond, triangle-*, star, hexagram, asterisk, cross, and the
  `-open`/`-dot` suffixed variants): they never dim and clicks on them
  are ignored.
- A round may carry `curves` AND `smith` together: the report draws the
  curve charts and the Smith chart in the same HTML with one shared
  cross-highlight (e.g. curves = S-parameter sweeps per bias point, smith =
  the load-pull contour rings of the same round).
- `zre`/`zim` are equal-length numeric arrays on the z plane; `dash`
  optionally styles the ring line (plotly dash name, e.g. `dot`).

## Math conventions

- z = (1 + Gamma)/(1 - Gamma), the normalized impedance; Z = z0*z with
  z0 = 50 Ohm by default. The script rounds z to 4 decimals.
- The Smith chart plots the z plane (scattersmith real/imag pairs);
  constant-Gamma circles map to circles and arcs through that
  transformation. A full-circle grid's rings close naturally; a sector
  grid's rings are open arcs that end at the sector boundary rays.
- Every dialect is compiled to the corner coordinates on the Gamma plane
  and a contour vertex is interpolated linearly along the straight
  Gamma-plane chord between two adjacent corners. On the polar and
  cartesian-gamma grids that chord is the grid edge itself; on the z-plane
  dialect the z-space edge maps to an arc, so on a coarse z grid a vertex
  sits slightly off the straight z-space edge (finer rows/columns shrink
  it).

## Pitfalls

- Ring levels must lie inside the grid's value range; a level outside
  yields no ring and the script skips it.
- The peak ring sits 0.05 below the grid max on purpose: a ring exactly at
  the max degenerates to a single grid point.
- Match `--grid` to how the sweep was run: a rectangular x/y sweep fed
  as polar is read as rho x phi degrees and draws a wrong chart without any
  error (y values get degree-converted) - the reader cannot tell the two
  shapes apart.
- The CSV must be a complete rectangular table (every column value x every
  row value present); the polar phi axis may cover the full circle or any
  contiguous sector, and a polar rho = 0 column must repeat one value.
- Script labels and JSON output are pure ASCII by design (the repo content
  rule); keep custom labels ASCII too.
