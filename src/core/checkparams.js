// Check parameters — the built-in table and the per-session validator. A
// session's confirmed table is its own entry in sessions.json, written by the
// sidebar's check sub-view; a session that has not confirmed one runs the
// pre-check on the built-in defaults. The submit side hands the calling
// session's table to the pre-check engine explicitly (tools/batch.js
// sessionCheckParams -> the spectre_pre_check `check_params` argument); the
// engine reads no store itself.

// rcl mirrors the spectre pre-check IDEAL_RCL_RANGES (kind -> [lo, hi] in the
// base unit: ohm / farad / henry), mult the nf/m multiplier ranges (positive
// integers), nf_warn the nf warning threshold (optional key, default 50);
// unit_check gates the geometry-suffix family.
export function defaultCheckParams() {
  return {
    rcl: { r: [0.1, 1e6], c: [1e-15, 1e-6], l: [1e-13, 1e-8] },
    mult: { nf: [1, 128], m: [1, 1000] },
    nf_warn: 50,
    unit_check: true,
  }
}

// One [lo, hi] pair from an untrusted source: finite, positive, ordered.
function validPair(v) {
  return Array.isArray(v) && v.length === 2
    && Number.isFinite(v[0]) && Number.isFinite(v[1])
    && v[0] > 0 && v[0] < v[1]
}

// One [lo, hi] multiplier pair: positive integers, ordered.
function validMultPair(v) {
  return Array.isArray(v) && v.length === 2
    && Number.isInteger(v[0]) && Number.isInteger(v[1])
    && v[0] > 0 && v[0] < v[1]
}

// Validate a full object (used for the per-session table in project.js). Returns { params } or { error }.
// Strict: the session table carries the full new shape (rcl + mult +
// unit_check). Entries from the pre-mult shape fail validation and are
// dropped entry-level on read — existing sessions are explicitly NOT kept
// compatible (2026-11-25 user ruling: new sessions are the bar).
export function validateCheckParams(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'check params must be an object' }
  }
  const out = defaultCheckParams()
  if (!input.rcl || typeof input.rcl !== 'object' || Array.isArray(input.rcl)) {
    return { error: 'rcl must be an object with r/c/l [min, max] pairs' }
  }
  for (const k of ['r', 'c', 'l']) {
    if (!validPair(input.rcl[k])) {
      return { error: `rcl.${k} must be [min, max]: two finite numbers, min > 0, min < max` }
    }
    out.rcl[k] = [Number(input.rcl[k][0]), Number(input.rcl[k][1])]
  }
  if (!input.mult || typeof input.mult !== 'object' || Array.isArray(input.mult)) {
    return { error: 'mult must be an object with nf/m [min, max] pairs' }
  }
  for (const k of ['nf', 'm']) {
    if (!validMultPair(input.mult[k])) {
      return { error: `mult.${k} must be [min, max]: two positive integers, min < max` }
    }
    out.mult[k] = [Number(input.mult[k][0]), Number(input.mult[k][1])]
  }
  // nf_warn is optional: tables written before the key existed stay valid
  // (absent = the built-in default); a present value must be a threshold.
  if (input.nf_warn !== undefined) {
    if (!Number.isInteger(input.nf_warn) || input.nf_warn <= 0) {
      return { error: 'nf_warn must be a positive integer (the nf warning threshold)' }
    }
    out.nf_warn = input.nf_warn
  }
  if (typeof input.unit_check !== 'boolean') return { error: 'unit_check must be a boolean (on/off switch)' }
  out.unit_check = input.unit_check
  return { params: out }
}
