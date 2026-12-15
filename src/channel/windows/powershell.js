// Windows PowerShell 5.1 executable resolution, for the Windows interaction
// layer under channel/windows/. The canonical install path is version-
// independent (%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe),
// but the system root is not a compile-time constant: resolve it from
// SystemRoot, then windir, rejecting blank or relative roots (a relative root
// would resolve against the current directory and open a path-hijack window),
// and verify the candidate is a real file. When neither root yields one, fall
// back to the bare name so the OS PATH lookup decides. PowerShell 7 (pwsh) is
// deliberately not probed: the dialog script needs Windows PowerShell 5.1 and
// the -STA flag pwsh 7 does not accept.
import fs from 'node:fs'
import path from 'node:path'

const POWERSHELL_PARTS = ['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe']

// The environment lookup and the filesystem probe are injectable so the test
// suite drives every branch (missing/relative roots, a non-file candidate)
// without depending on the host's install layout.
export function resolvePowershell(env = process.env, { isAbsolute = path.isAbsolute, statSync = fs.statSync } = {}) {
  for (const key of ['SystemRoot', 'windir']) {
    const root = typeof env[key] === 'string' ? env[key].trim() : ''
    if (!root || !isAbsolute(root)) continue
    const candidate = path.join(root, ...POWERSHELL_PARTS)
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch { /* not there: try the next root */ }
  }
  return 'powershell.exe'
}
