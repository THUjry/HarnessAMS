#!/usr/bin/env python3
"""gen_smith_series.py -- Smith-chart series data for gen_sweep_report.

gen_sweep_report only draws; this script owns the computation side. It
starts from PROCESSED data -- raw simulator output (the lphb/pss_hb files
and psfascii sp of a load-pull run) is extracted to the CSV elsewhere (the
smart-spectre skill's spectre-grammar.md documents the lphb output -> CSV
recipe); this script never parses raw simulator files:

  - load-pull iso-value contours: from a polar grid CSV (header row = rho
    values, first column = phi in degrees, cells = the swept scalar, e.g.
    Pout in dBm). Contours are marching-squares polylines on the (rho, phi)
    cells mapped onto the Gamma plane. A grid whose phi columns tile the
    full circle yields CLOSED rings; a PARTIAL grid (any contiguous phi
    sector, e.g. one quadrant) yields OPEN arcs that stop at the sector
    boundary -- nothing wraps around and nothing auto-closes, so a partial
    sweep draws exactly the sector it measured.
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
  python gen_smith_series.py --loadpull <csv> [--levels v1,v2,...]
      [--step 0.5] [--n 9] [--value-name Pout] [--unit dBm] [--z0 50]
      [--s22 "re,im"] [--freq Hz] [--db-min -20] [--db-max -10]
      [--db-step 1] [--out smith.json]

The grid CSV must be a REGULAR polar grid (uniform rho and phi steps); the
phi columns may cover the full circle OR any contiguous sector (a partial
grid's rings are open arcs ending at the sector boundary). Levels must lie
inside the grid's value range or the contour simply comes back empty.
"""
import argparse
import csv
import json
import math
import os
import sys

# Grid-topology tolerance: the phi columns count as tiling the full circle
# when one more uniform step closes the gap back to the first column.
WRAP_TOL = 1e-9
# The "max" ring sits just below the peak: at the peak itself the level
# touches the grid at a single point and the ring degenerates.
PEAK_RING_OFFSET = 0.05


def parse_loadpull_csv(csv_path):
    """Return (rho[], phi[], V[iphi][irho]) from a regular polar grid CSV."""
    with open(csv_path, encoding="utf-8") as f:
        rows = list(csv.reader(f))
    rho = [float(x) for x in rows[0][1:]]
    phi = [float(r[0]) for r in rows[1:]]
    V = [[float(v) for v in r[1:]] for r in rows[1:]]
    if len(rho) < 2 or len(phi) < 2:
        raise SystemExit(f"{csv_path}: need at least 2 rho and 2 phi values")
    return rho, phi, V


def z_of(gamma):
    return (1 + gamma) / (1 - gamma)


def gamma_of(z):
    return (z - 1) / (z + 1)


def wrap_columns(phi, V):
    """Topological wrap for FULL-circle grids only: an exclusive layout
    (0..330) gains one wrap column so the last cell connects back to the
    first and contours close; an inclusive layout (0..360, last column =
    first ray) is already connected and passes through. A partial sector
    (any contiguous phi range short of the full circle) gains nothing --
    its contours stay OPEN arcs ending at the sector boundary."""
    dP = phi[1] - phi[0]
    if abs(phi[-1] - (phi[0] + 360.0)) < WRAP_TOL:
        return phi, V
    if abs(phi[-1] + dP - (phi[0] + 360.0)) < WRAP_TOL:
        return phi + [phi[0] + 360.0], V + [V[0]]
    return phi, V


def gamma_xy(r, pv):
    a = math.radians(pv)
    return (r * math.cos(a), r * math.sin(a))


def marching_segments(rho, phi, V, T):
    """Iso-level segments via marching squares on the (rho, phi) cells: each
    cell's four corners (Gamma-plane coordinates) are checked for level
    crossings on their edges, linearly interpolated on the crossing edge.
    Adjacent cells share edges and interpolate on the same corner pair, so
    segment endpoints coincide exactly and chain losslessly."""
    segs = []
    nphi, nrho = len(phi), len(rho)
    for i in range(nphi - 1):
        for j in range(nrho - 1):
            corners = ((j, i), (j + 1, i), (j + 1, i + 1), (j, i + 1))
            vals = [V[ci][cj] for cj, ci in corners]
            pts = []
            for k in range(4):
                (cj, ci), (dj, di) = corners[k], corners[(k + 1) % 4]
                va, vb = vals[k], vals[(k + 1) % 4]
                if (va - T) * (vb - T) < 0.0:
                    t = (T - va) / (vb - va)
                    x1, y1 = gamma_xy(rho[cj], phi[ci])
                    x2, y2 = gamma_xy(rho[dj], phi[di])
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


def contour_polylines(rho, phi, V, T):
    """All polylines of one iso level (longest first). One level may yield
    several disconnected arcs on a partial grid."""
    polys = [p for p in chain_segments(marching_segments(rho, phi, V, T))
             if len(p) >= 2]
    polys.sort(key=len, reverse=True)
    return polys


def polyline_closed(p):
    return len(p) >= 3 and math.hypot(p[0][0] - p[-1][0], p[0][1] - p[-1][1]) < 1e-9


def loadpull_series(rho, phi, V, levels, value_name, unit, z0):
    """Contour series + peak marker + points_hint rows for one grid."""
    vmax = max(V[i][j] for i in range(len(phi)) for j in range(len(rho)))
    ipk, jpk = max((V[i][j], i, j) for i in range(len(phi)) for j in range(len(rho)))[1:]
    wphi, wV = wrap_columns(phi, V)
    series, hints = [], []
    for T in levels:
        polys = contour_polylines(rho, wphi, wV, T)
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
    gpk = complex(rho[jpk] * math.cos(math.radians(phi[ipk])),
                  rho[jpk] * math.sin(math.radians(phi[ipk])))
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
                    help="polar grid CSV: header = rho values, first column = phi (deg), cells = value "
                         "(full circle or any contiguous phi sector)")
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

    rho, phi, V = parse_loadpull_csv(args.loadpull)
    vmax = max(V[i][j] for i in range(len(phi)) for j in range(len(rho)))
    if args.levels:
        levels = [float(x) for x in args.levels.split(",") if x.strip()]
    else:
        levels = auto_levels(vmax, args.step, args.n)

    series, markers, hints = [], [], []
    lp_series, lp_markers, lp_hints, lp_max = loadpull_series(
        rho, phi, V, levels, args.value_name, args.unit, args.z0)
    series += lp_series
    markers += lp_markers
    hints += lp_hints

    if args.s22:
        try:
            s22_re, s22_im = (float(x) for x in args.s22.split(","))
        except ValueError:
            raise SystemExit('--s22 must be a "re,im" comma pair (e.g. "0.5,-0.5")')
        sp_series, sp_markers, sp_hints = s22_series(
            complex(s22_re, s22_im), args.freq,
            args.db_min, args.db_max, args.db_step, args.z0)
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
