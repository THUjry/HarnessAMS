// Linux bash executable resolution, for the Linux interaction layer under
// channel/linux/. The conventional locations are checked first; a user's
// $SHELL counts only when it actually names bash, then the PATH directories
// are scanned. Every candidate must be a regular executable file (stat isFile
// plus access X_OK), and a bare 'bash' is the last resort so the child-process
// PATH lookup decides. FHS layouts that keep bash outside /bin and PATH (NixOS
// store paths, custom prefixes) are covered by the $SHELL / PATH steps.
import fs from 'node:fs'
import path from 'node:path'

const COMMON_BASH_PATHS = ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash']

export function resolveBash(env = process.env, {
  accessSync = fs.accessSync,
  statSync = fs.statSync,
  pathDirs = (typeof env.PATH === 'string' ? env.PATH.split(':') : []),
} = {}) {
  const executableFile = (candidate) => {
    if (!candidate) return false
    try {
      if (!statSync(candidate).isFile()) return false
      accessSync(candidate, fs.constants.X_OK)
      return true
    } catch { return false }
  }
  for (const candidate of COMMON_BASH_PATHS) {
    if (executableFile(candidate)) return candidate
  }
  const shell = typeof env.SHELL === 'string' ? env.SHELL.trim() : ''
  if (shell && path.basename(shell) === 'bash' && executableFile(shell)) return shell
  for (const dir of pathDirs) {
    if (!dir) continue
    const candidate = `${dir.replace(/[\\/]+$/, '')}/bash`
    if (executableFile(candidate)) return candidate
  }
  return 'bash'
}
