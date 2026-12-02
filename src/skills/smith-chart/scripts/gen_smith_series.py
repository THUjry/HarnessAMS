#!/usr/bin/env python3
"""gen_smith_series.py -- Smith-chart series data for gen_sweep_report.

gen_sweep_report only draws; this script owns the computation side. It
starts from PROCESSED data -- raw simulator output (the lphb/pss_hb files
and psfascii sp of a load-pull run) is extracted to the CSV elsewhere (the
smart-spectre skill's spectre-grammar.md documents the lphb output -> CSV
recipe); this script never parses raw simulator files:

  - load-pull iso-value contours: from a grid CSV (header row = the column
    values, first column = the row values, cells = the swept scalar, e.g.
    Pout in dBm). The CSV dialect is chosen by --grid and every dialect is
    compiled to one internal grid -- the corner coordinates on the Gamma
    plane plus the cell values -- so the contour engine (marching squares
    on the cells' edges) is grid-agnostic:
      polar (default): header = rho, first column = phi in degrees,
      Gamma = centre + rho*e^{j phi} (--centre, the origin by default). The
      phi columns may tile the full circle (CLOSED rings) or any contiguous
      sector (PARTIAL grids give OPEN arcs that stop at the sector boundary
      -- nothing wraps around and nothing auto-closes, so a partial sweep
      draws exactly the sector it measured). A rho = 0 column is the single
      polar-axis point: its value must repeat down the rows.
      cartesian: header = x, first column = y on a RECTANGULAR grid, both
      axes strictly monotonic; --plane gamma reads x/y as Gamma-plane
      coordinates, --plane z as zre/zim. There is no wrap: a level that
      stays inside the rectangle closes, one that reaches its edge ends
      there.
  - S22* conjugate contours (optional, --s22 "re,im"): |S22*| circles in
    the port's own reference impedance (Zref = z0*z(S22)) mapped back onto
    the z0 plane, for the conjugate-match cross-check. The S22 value is an
    input from the raw-data step (snp tools or the extraction tool), not a
    file this script reads.

Output JSON: {"smith": {series, markers}, "points_hint": [...], "summary":
"..."}. Paste smith.series/smith.markers into rounds[i].smith; use each
points_hint row as one points-table row (one series = one design point, so
the report's table/legend cross-highlight covers the smith chart too).

Usage:
  python gen_smith_series.py --loadpull <csv> [--grid polar|cartesian]
      [--centre re,im] [--plane gamma|z] [--levels v1,v2,...]
      [--step 0.5] [--n 9] [--value-name Pout] [--unit dBm] [--z0 50]
      [--s22 "re,im"] [--freq Hz] [--db-min -20] [--db-max -10]
      [--db-step 1] [--out smith.json]

Levels must lie inside the grid's value range or the contour simply comes
back empty.
"""
import argparse
import csv
import json
import math
import os
import sys
from collections import namedtuple

# Grid-topology tolerance: the phi columns count as tiling the full circle
# when one more uniform step closes the gap back to the first column.
WRAP_TOL = 1e-9
# The "max" ring sits just below the peak: at the peak itself the level
# touches the grid at a single point and the ring degenerates.
PEAK_RING_OFFSET = 0.05
# A rho value this close to zero is the polar axis.
RHO_ZERO_TOL = 1e-12
# The rho = 0 column repeats ONE grid point: its cells may differ by at most
# this (relative to the column's magnitude) before the CSV is inconsistent.
CENTRE_TOL = 1e-6

# The grid every dialect compiles to: x/y = the corner coordinates on the
# Gamma plane (x[i][j] = corner of row i, column j), v = the cell values,
# rows = how many rows carry distinct grid points (a full-circle polar
# layout's wrap row repeats the first row, so the peak search stops there).
Grid = namedtuple("Grid", "x y v rows")


def read_table(csv_path):
    """Return (u[], v[], V[iv][iu]) from a grid CSV: header row = u (the
    column values), first column = v (the row values), cells = the value.
    The table must be rectangular."""
    with open(csv_path, encoding="utf-8") as f:
        rows = [r for r in csv.reader(f) if r]
    if not rows:
        raise SystemExit(f"{csv_path}: empty file")
    width = len(rows[0])
    for n, r in enumerate(rows[1:], start=2):
        if len(r) != width:
            raise SystemExit(f"{csv_path}: line {n} has {len(r)} fields, the header has {width}")
    try:
        u = [float(x) for x in rows[0][1:]]
        v = [float(r[0]) for r in rows[1:]]
        V = [[float(c) for c in r[1:]] for r in rows[1:]]
    except ValueError as e:
        raise SystemExit(f"{csv_path}: {e}")
    if len(u) < 2 or len(v) < 2:
        raise SystemExit(f"{csv_path}: need at least 2 column values and 2 row values")
    return u, v, V


def z_of(gamma):
    return (1 + gamma) / (1 - gamma)


def gamma_of(z):
    return (z - 1) / (z + 1)


def parse_complex(text, option):
    try:
        re_, im = (float(x) for x in text.split(","))
    except ValueError:
        raise SystemExit(f'{option} must be a "re,im" comma pair (e.g. "0.5,-0.5")')
    return complex(re_, im)


def polar_gamma(r, pv, centre):
    a = math.radians(pv)
    return (centre.real + r * math.cos(a), centre.imag + r * math.sin(a))


def pin_axis_column(rho, V, csv_path):
    """A rho = 0 column is the single polar-axis point, so the CSV repeats
    its value down the rows (a fan cell's inner edge is zero-length and must
    never cross). Pin the column to its first row's value; cells that differ
    by more than CENTRE_TOL make the CSV inconsistent -- fail loudly."""
    for j, r in enumerate(rho):
        if abs(r) >= RHO_ZERO_TOL:
            continue
        col = [row[j] for row in V]
        spread = max(col) - min(col)
        if spread > CENTRE_TOL * max(1.0, abs(col[0])):
            raise SystemExit(f"{csv_path}: the rho = 0 column is ONE grid point and must repeat one "
                             f"value down the rows (rho column {j + 1} spans {min(col)} .. {max(col)}); "
                             f"collapse it to a single value")
        if spread > 0.0:
            print(f"note: rho = 0 column pinned to its first-row value {col[0]!r} "
                  f"(the rows differ by {spread:.1e})", file=sys.stderr)
        for row in V:
            row[j] = col[0]


def wraps_full_circle(phi):
    """Full-circle test on the INPUT phi values: an inclusive layout (0..360,
    last column = first ray) is already connected, an exclusive one (0..330)
    needs one wrap row so the last cell connects back to the first. A partial
    sector (any contiguous phi range short of the full circle) gains nothing
    -- its contours stay OPEN arcs ending at the sector boundary."""
    dP = phi[1] - phi[0]
    if abs(phi[-1] - (phi[0] + 360.0)) < WRAP_TOL:
        return False
    return abs(phi[-1] + dP - (phi[0] + 360.0)) < WRAP_TOL


def compile_polar(rho, phi, V, opts, csv_path):
    """polar dialect: rho/phi -> Gamma = centre + rho*e^{j phi} on the grid
    corners (rho is measured from --centre); pins the rho = 0 column; a
    full-circle phi layout gains the wrap row, computed at phi[0] + 360 so
    it lands on the first ray again."""
    pin_axis_column(rho, V, csv_path)
    centre = parse_complex(opts.centre, "--centre") if opts.centre else 0j

    def row_at(pv):
        corners = [polar_gamma(r, pv, centre) for r in rho]
        return [c[0] for c in corners], [c[1] for c in corners]

    x, y = [], []
    for pv in phi:
        xr, yr = row_at(pv)
        x.append(xr)
        y.append(yr)
    if wraps_full_circle(phi):
        xr, yr = row_at(phi[0] + 360.0)
        x.append(xr)
        y.append(yr)
        V.append(V[0])
    return Grid(x, y, V, len(phi))


def strictly_monotonic(seq):
    steps = [b - a for a, b in zip(seq, seq[1:])]
    return all(s > 0.0 for s in steps) or all(s < 0.0 for s in steps)


def compile_cartesian(xs, ys, V, opts, csv_path):
    """cartesian dialect: a rectangular x/y grid -> Gamma-plane corners, the
    identity on the gamma plane, gamma_of per corner on the z plane. Both
    axes must be strictly monotonic (either direction); no wrap row."""
    for name, axis in (("x", xs), ("y", ys)):
        if not strictly_monotonic(axis):
            raise SystemExit(f"{csv_path}: the {name} values of a cartesian grid must be strictly "
                             f"monotonic in one direction, got {axis}")
    if opts.plane == "z":
        try:
            g = [[gamma_of(complex(xs[j], ys[i])) for j in range(len(xs))] for i in range(len(ys))]
        except ZeroDivisionError:
            raise SystemExit(f"{csv_path}: z = -1 (normalized) maps to infinity and cannot be a "
                             f"grid corner on the z plane")
        x = [[c.real for c in row] for row in g]
        y = [[c.imag for c in row] for row in g]
    else:
        x = [list(xs) for _ in ys]
        y = [[yv] * len(xs) for yv in ys]
    return Grid(x, y, V, len(ys))


# CSV dialect table: how the (column value, row value) pairs turn into
# Gamma-plane corners. Everything past this table is dialect-agnostic.
COMPILERS = {"polar": compile_polar, "cartesian": compile_cartesian}


def marching_segments(grid, T):
    """Iso-level segments via marching squares on the grid's cells: each
    cell's four corners (Gamma-plane coordinates) are checked for level
    crossings on their edges, linearly interpolated on the crossing edge.
    Adjacent cells share edges and interpolate on the same corner pair, so
    segment endpoints coincide exactly and chain losslessly."""
    segs = []
    X, Y, V = grid.x, grid.y, grid.v
    for i in range(len(V) - 1):
        for j in range(len(V[0]) - 1):
            corners = ((j, i), (j + 1, i), (j + 1, i + 1), (j, i + 1))
            vals = [V[ci][cj] for cj, ci in corners]
            pts = []
            for k in range(4):
                (cj, ci), (dj, di) = corners[k], corners[(k + 1) % 4]
                va, vb = vals[k], vals[(k + 1) % 4]
                if (va - T) * (vb - T) < 0.0:
                    t = (T - va) / (vb - va)
                    x1, y1 = X[ci][cj], Y[ci][cj]
                    x2, y2 = X[di][dj], Y[di][dj]
                    pts.append((x1 + t * (x2 - x1), y1 + t * (y2 - y1)))
            for k in range(0, len(pts) - 1, 2):
                segs.append((pts[k], pts[k + 1]))
    return segs


def chain_segments(segs, tol=1e-9):
    """Join segments sharing endpoints into polylines. A contour that loops
    fully ends with its first point repeated (closed); a partial-grid arc
    simply runs out of segments (open)."""

    def near(p, q):
        return math.hypot(p[0] - q[0], p[1] - q[1]) < tol

    pool = list(segs)
    lines = []
    while pool:
        a, b = pool.pop()
        line = [a, b]
        grown = True
        while grown:
            grown = False
            for idx, (c, d) in enumerate(pool):
                if near(line[-1], c):
                    line.append(d)
                elif near(line[-1], d):
                    line.append(c)
                elif near(line[0], c):
                    line.insert(0, d)
                elif near(line[0], d):
                    line.insert(0, c)
                else:
                    continue
                pool.pop(idx)
                grown = True
                break
        lines.append(line)
    return lines


def contour_polylines(grid, T):
    """All polylines of one iso level (longest first). One level may yield
    several disconnected arcs on a partial grid."""
    polys = [p for p in chain_segments(marching_segments(grid, T)) if len(p) >= 2]
    polys.sort(key=len, reverse=True)
    return polys


def polyline_closed(p):
    return len(p) >= 3 and math.hypot(p[0][0] - p[-1][0], p[0][1] - p[-1][1]) < 1e-9


def peak_of(grid):
    """(max value, (row, column)) over the rows that carry distinct grid
    points; ties resolve to the last row and column."""
    v, i, j = max((grid.v[i][j], i, j) for i in range(grid.rows) for j in range(len(grid.v[0])))
    return v, (i, j)


def loadpull_series(grid, levels, value_name, unit, z0):
    """Contour series + peak marker + points_hint rows for one grid."""
    vmax, (ipk, jpk) = peak_of(grid)
    series, hints = [], []
    for T in levels:
        polys = contour_polylines(grid, T)
        if not polys:
            continue
        for arc, poly in enumerate(polys):
            label = f"{value_name} = {T:.2f} {unit}"
            if len(polys) > 1:
                label += f" #{arc + 1}"
            zre, zim = [], []
            for (x, y) in poly:
                z = z_of(complex(x, y))
                zre.append(round(z.real, 4))
                zim.append(round(z.imag, 4))
            series.append({"label": label, "zre": zre, "zim": zim})
            hints.append({
                "index": len(hints),
                "label": label,
                "params": {"level": round(T, 4)},
                "metrics": {"pts": len(poly), "closed": 1 if polyline_closed(poly) else 0},
            })
    gpk = complex(grid.x[ipk][jpk], grid.y[ipk][jpk])
    zpk = z_of(gpk)
    marker = {
        "label": (f"load-pull optimum ({value_name} = {vmax:.2f} {unit}, "
                  f"Z = {z0 * zpk.real:.1f} {z0 * zpk.imag:+.1f}j Ohm)"),
        "zre": round(zpk.real, 4), "zim": round(zpk.imag, 4),
        "symbol": "star",
    }
    return series, [marker], hints, vmax


def auto_levels(vmax, step, n):
    """Levels every `step` down from the peak; the first sits PEAK_RING_OFFSET
    below the peak so the "max" ring does not degenerate to one grid point."""
    return [vmax - PEAK_RING_OFFSET] + [vmax - m * step for m in range(1, n)]


def s22_series(s22, freq, db_min, db_max, db_step, z0):
    """|S22*| conjugate contours + center marker from a processed S22 value."""
    z_ref = z_of(s22)
    Zref = z0 * z_ref
    series, hints = [], []
    for db in range(db_min, db_max + 1, db_step):
        rho_c = 10 ** (db / 20.0)
        n = 181
        zre, zim, g50_mags = [], [], []
        for k in range(n):
            a = 2 * math.pi * k / (n - 1)
            gref = complex(rho_c * math.cos(a), rho_c * math.sin(a))
            zn = z_of(gref)                    # normalized to Zref
            Zc = (Zref * zn).conjugate()       # the conjugate contour
            g50 = (Zc - z0) / (Zc + z0)        # back onto the z0 plane
            z = z_of(g50)
            zre.append(round(z.real, 4))
            zim.append(round(z.imag, 4))
            g50_mags.append(abs(g50))
        label = f"|S22*| = {db} dB"
        series.append({"label": label, "zre": zre, "zim": zim})
        hints.append({
            "index": len(hints),
            "label": label,
            "params": {"db": db},
            "metrics": {"g50_min": round(min(g50_mags), 4),
                        "g50_max": round(max(g50_mags), 4)},
        })
    zc = z_ref.conjugate()
    f_note = f" @ {freq / 1e9:.1f} GHz" if freq else ""
    marker = {
        "label": (f"S22*{f_note} (conjugate-match center, "
                  f"Z = {z0 * zc.real:.1f} {z0 * zc.imag:+.1f}j Ohm)"),
        "zre": round(zc.real, 4), "zim": round(zc.imag, 4),
        "symbol": "cross-thin",
    }
    return series, [marker], hints


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--loadpull", required=True,
                    help="grid CSV: header row = the column values, first column = the row values, "
                         "cells = value; read per --grid")
    ap.add_argument("--grid", choices=sorted(COMPILERS), default="polar",
                    help="CSV dialect: polar (header = rho, first column = phi deg, full circle or "
                         "any contiguous phi sector) or cartesian (header = x, first column = y on a "
                         "rectangular grid, both axes monotonic)")
    ap.add_argument("--centre", default=None, metavar="RE,IM",
                    help="polar only: the disk centre on the Gamma plane, rho being measured from it "
                         "(default 0,0)")
    ap.add_argument("--plane", choices=("gamma", "z"), default="gamma",
                    help="cartesian only: x/y are Gamma-plane coordinates (gamma) or zre/zim (z)")
    ap.add_argument("--levels", default=None,
                    help="comma-separated ring levels (default: --n rings every --step from the max)")
    ap.add_argument("--step", type=float, default=0.5, help="ring spacing for auto levels")
    ap.add_argument("--n", type=int, default=9, help="ring count for auto levels")
    ap.add_argument("--value-name", default="Pout", help="swept scalar's name (labels and metrics)")
    ap.add_argument("--unit", default="dBm", help="swept scalar's unit (labels)")
    ap.add_argument("--z0", type=float, default=50.0, help="reference impedance (Ohm)")
    ap.add_argument("--s22", default=None, metavar="RE,IM",
                    help="S22 complex value (comma pair) at the reference frequency, for "
                         "|S22*| conjugate contours; an input from the raw-data step (the "
                         "sp analysis / snp tools) - this script never parses raw simulator "
                         "output")
    ap.add_argument("--freq", type=float, default=None,
                    help="reference frequency in Hz for the S22 label (e.g. 94e9)")
    ap.add_argument("--db-min", type=int, default=-20)
    ap.add_argument("--db-max", type=int, default=-10)
    ap.add_argument("--db-step", type=int, default=1)
    ap.add_argument("--out", default=None, help="output JSON file (default: stdout)")
    args = ap.parse_args()

    if args.centre and args.grid != "polar":
        raise SystemExit("--centre applies to --grid polar only (rho is measured from it)")
    if args.plane != "gamma" and args.grid != "cartesian":
        raise SystemExit("--plane applies to --grid cartesian only")

    u, v, V = read_table(args.loadpull)
    grid = COMPILERS[args.grid](u, v, V, args, args.loadpull)
    vmax, _ = peak_of(grid)
    if args.levels:
        levels = [float(x) for x in args.levels.split(",") if x.strip()]
    else:
        levels = auto_levels(vmax, args.step, args.n)

    series, markers, hints = [], [], []
    lp_series, lp_markers, lp_hints, lp_max = loadpull_series(
        grid, levels, args.value_name, args.unit, args.z0)
    series += lp_series
    markers += lp_markers
    hints += lp_hints

    if args.s22:
        s22 = parse_complex(args.s22, "--s22")
        sp_series, sp_markers, sp_hints = s22_series(
            s22, args.freq, args.db_min, args.db_max, args.db_step, args.z0)
        # re-index after concatenation so hints stay 0..n-1
        for h in sp_hints:
            h["index"] = len(hints)
        series += sp_series
        markers += sp_markers
        hints += sp_hints

    out = {
        "smith": {"series": series, "markers": markers},
        "points_hint": hints,
        "summary": (f"{len(series)} series, {len(markers)} markers, "
                    f"{args.value_name} max {lp_max:.2f} {args.unit}"),
    }
    text = json.dumps(out, indent=2)
    if args.out:
        out_dir = os.path.dirname(os.path.abspath(args.out))
        os.makedirs(out_dir, exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        print(f"wrote {args.out}: {out['summary']}", file=sys.stderr)
    else:
        print(text)
        print(f"# {out['summary']}", file=sys.stderr)


if __name__ == "__main__":
    main()
