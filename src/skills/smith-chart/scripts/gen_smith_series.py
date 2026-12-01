#!/usr/bin/env python3
"""gen_smith_series.py -- Smith-chart series data for gen_sweep_report.

gen_sweep_report only draws; this script owns the computation side. It
starts from PROCESSED data -- raw simulator output (the lphb/pss_hb files
and psfascii sp of a load-pull run) is extracted to the CSV elsewhere (the
smart-spectre skill's spectre-grammar.md documents the lphb output -> CSV
recipe); this script never parses raw simulator files:

  - load-pull iso-value rings: from a polar grid CSV (header row = rho
    values, first column = phi in degrees, cells = the swept scalar, e.g.
    Pout in dBm). Rings are extracted by per-angle root finding on a
    bilinear interpolant of the regular grid, sorted by centroid angle into
    a closed ring, and deviation-checked against the level.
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

The grid CSV must be a REGULAR polar grid (uniform rho and phi steps, phi
covering the full circle from 0) -- the interpolant assumes it. Levels must
lie inside the grid's value range or the ring simply comes back empty.
"""
import argparse
import csv
import json
import math
import os
import sys

NPHI_SAMP = 720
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
    return rho, phi, V


def z_of(gamma):
    return (1 + gamma) / (1 - gamma)


def gamma_of(z):
    return (z - 1) / (z + 1)


def ring_at(T, rho, phi, V):
    """One closed iso-value ring as a sorted [(rho, phi_deg), ...] list."""
    nphi, nrho = len(phi), len(rho)
    dR, dP = rho[1] - rho[0], phi[1] - phi[0]

    def bilin(rv, pv):
        pv %= 360.0
        i = max(0, min(int((pv - phi[0]) / dP), nphi - 2))
        j = max(0, min(int((rv - rho[0]) / dR), nrho - 2))
        fx = (rv - rho[j]) / dR
        fy = (pv - phi[i]) / dP
        return ((1 - fy) * ((1 - fx) * V[i][j] + fx * V[i][j + 1]) +
                fy * ((1 - fx) * V[i + 1][j] + fx * V[i + 1][j + 1]))

    pts = []
    for k in range(NPHI_SAMP):
        pv = 360.0 * k / NPHI_SAMP
        vals = [bilin(rv, pv) for rv in rho]
        for jn in range(nrho - 1):
            v1, v2 = vals[jn], vals[jn + 1]
            if (v1 - T) * (v2 - T) <= 0 and v1 != v2:
                t = (T - v1) / (v2 - v1)
                if 0 <= t <= 1:
                    pts.append((rho[jn] + t * dR, pv))
    if not pts:
        return None
    gx = [r * math.cos(math.radians(pv)) for r, pv in pts]
    gy = [r * math.sin(math.radians(pv)) for r, pv in pts]
    cx, cy = sum(gx) / len(gx), sum(gy) / len(gy)

    def ang(pt):
        r, pv = pt
        return math.atan2(r * math.sin(math.radians(pv)) - cy,
                          r * math.cos(math.radians(pv)) - cx)

    pts_sorted = sorted(pts, key=ang)
    pts_sorted.append(pts_sorted[0])  # close the ring
    dev = max(abs(bilin(r, pv) - T) for r, pv in pts_sorted)
    return pts_sorted, dev


def loadpull_series(csv_path, levels, value_name, unit, z0):
    """Rings + peak marker + points_hint rows for one load-pull CSV."""
    rho, phi, V = parse_loadpull_csv(csv_path)
    nphi, nrho = len(phi), len(rho)
    vmax = max(V[i][j] for i in range(nphi) for j in range(nrho))
    ipk, jpk = max((V[i][j], i, j) for i in range(nphi) for j in range(nrho))[1:]
    series, hints = [], []
    for m, T in enumerate(levels):
        res = ring_at(T, rho, phi, V)
        if res is None:
            continue
        pts, dev = res
        if dev > 0.1:
            print(f"warning: ring {value_name} = {T:.3f} {unit} deviates {dev:.4f} "
                  f"(grid too coarse?)", file=sys.stderr)
        zre, zim = [], []
        for r, pv in pts:
            g = complex(r * math.cos(math.radians(pv)),
                        r * math.sin(math.radians(pv)))
            z = z_of(g)
            zre.append(round(z.real, 4))
            zim.append(round(z.imag, 4))
        label = (f"{value_name} = {T:.2f} {unit}")
        series.append({"label": label, "zre": zre, "zim": zim})
        hints.append({
            "index": len(hints),
            "label": label,
            "params": {"level": round(T, 4)},
            "metrics": {"ring_dev": round(dev, 4)},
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
                    help="polar grid CSV: header = rho values, first column = phi (deg), cells = value")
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
        args.loadpull, levels, args.value_name, args.unit, args.z0)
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
