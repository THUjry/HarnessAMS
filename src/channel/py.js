// The host python channel. HarnessAMS resolves no interpreter of its own: the
// SmartAnaSim plugin owns the suite's one resolver (its python_path config,
// else the system python) and publishes it as a cordis service; every spawn
// this package makes on the host takes the interpreter from there.
import fs from 'node:fs'
import path from 'node:path'

export const SAS_SERVICE = 'dshSmartAnaSim'

export const NO_HOST_PYTHON = 'no python on this host: enable the SmartAnaSim plugin '
  + '(it owns the python path — its python_path config, else the system python)'

// The SmartAnaSim resolver's answer, trusted as is: { command, version,
// executable, numpy }, or { command: null } = no python here. Never throws —
// an absent service or a refused configuration comes back as command null
// with the reason in .error.
export async function sasPython(ctx) {
  try {
    const svc = typeof ctx?.get === 'function' ? ctx.get(SAS_SERVICE) : null
    if (!svc || typeof svc.pythonFallback !== 'function') return { command: null, error: NO_HOST_PYTHON }
    return await svc.pythonFallback()
  } catch (e) {
    return { command: null, error: String(e?.message ?? e) }
  }
}

// The interpreter for one host spawn: the first of the caller's own explicit
// values (a per-call argument, a project pin — each already validated where it
// comes from) beats the SmartAnaSim answer. null = no interpreter at all.
export async function hostPython(ctx, ...priors) {
  const explicit = priors.find((p) => typeof p === 'string' && p)
  if (explicit) return explicit
  return (await sasPython(ctx)).command
}

export function resolveDir(dir) {
  if (!dir || typeof dir !== 'string') throw new Error('a directory path is required')
  const abs = path.resolve(dir)
  if (!fs.existsSync(abs)) throw new Error(`directory does not exist: ${abs}`)
  return abs
}
