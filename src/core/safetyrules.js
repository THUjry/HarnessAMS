// Basic execution-safety gate: a tools/pre-execute waterfall listener with
// always-on rules — four deny red lines plus one ask line. Fixed rules,
// deliberately NOT config-gated and with no escape hatch — the tiered
// remoteExecGate (D-007) is a separate, still-unimplemented design for the
// remote command surface. Every rule follows the pre-execute method: the
// decision reason reaches the model as the tool result or the approval
// prompt (why it is gated + what to do instead), and anything the rules do
// not match falls through to next() untouched.
//   1. raw shell ssh: a standalone `ssh` token anywhere on the command line
//      of bash, pwsh or local_exec — raw shell ssh bypasses the dsh-ssh
//      channel (credential handling, logging, connection reuse); the dsh-ssh
//      tools are the only sanctioned remote route.
//   2. PDK reads: a `read` file_path containing "PDK" (case-insensitive).
//   3. PDK moves: an `ssh_download` remotePath/localPath, a `local_exec`
//      command, or a `bash`/`pwsh` command — the local host shells are the
//      one local surface that could reach PDK content (cat/type/grep), so all
//      three carry the string. bash/pwsh are an ask, not a deny: a session has
//      an approval responder and a path-only command is a one-click approve.
//   4. remote PDK touch: an `ssh_exec` command containing "PDK" — an ask,
//      not a deny. ssh_exec is the sanctioned remote channel and has
//      legitimate path-only uses (verify a dir, count files, check a
//      corner), but a remote cat/grep would return PDK content to the
//      model, so the call is held for one-shot user approval. Where no
//      approval responder exists (server-side execRemote callers:
//      remote-browse find/mkdir, remote automation task lines) or the
//      approval policy is `never`, an ask falls back to a deterministic
//      reject carrying this reason — degraded to blocked-with-reason,
//      never a silent pass.
// The PDK rules enforce the hard isolation line: the assembly layer is the
// only channel that ever touches PDK content.
//   5. credential store: a "dsh-ssh.json" string in a command (bash, pwsh,
//      local_exec, ssh_exec) or in a file path (read, ssh_download,
//      ssh_upload). ~/.dsh/dsh-ssh.json is the dsh-ssh channel's plaintext
//      credential store, and no model-facing route has a legitimate reason
//      to touch it — machine and alias facts come from the dsh-ssh panel
//      and its masked views, not from the raw file. Unlike the PDK rows
//      this rule also watches ssh_upload: moving the credential file
//      anywhere, in or out of the host, is a leak — not only an
//      into-context one. The match is the literal filename,
//      case-insensitive; the plugin name and its versioned or config-like
//      neighbors (`dsh-ssh`, `dsh-ssh@0.4.20`, `dsh-ssh-config.txt`) do
//      not trip. Writes outside the workspace remain the sandbox's job,
//      exactly as with the PDK rows; and like every string gate this is a
//      cost-raiser, not a cryptographic boundary — glob or concatenation
//      obfuscation by a same-uid caller stays outside its reach.
// The ssh token match is deliberately broad (any standalone occurrence,
// including argument positions and quoted/nested forms like `bash -c "ssh
// …"`) so the gate cannot be routed around by re-nesting — a gate that
// fails open on the obvious evasions just turns denial into a guessing
// game. The boundary classes keep near-miss tokens out: `dsh-ssh`,
// `ssh-keygen`, `sshpass`, `ssh_exec`, `x.ssh` and `ssh.conf` do not trip.
// Self-flow: this plugin's own remote funnel calls ssh_exec/ssh_upload/
// ssh_download through ctx.tools and passes this gate too; its downloads
// are sweep results under remote_root, never PDK or credential-store
// paths, so no self-trip. Its exec commands are worker launches and
// progress cats under remote_root — no PDK or credential strings either;
// the one self-flow command that
// embeds an outside path is remote-browse's `find <browsed-dir>`, which
// trips only when the user browses into a PDK-named directory and then
// degrades to the reject-with-reason above.
// The automation local channel's local_exec calls pass here as well — its
// command is watched exactly like bash/pwsh, so a task line cannot carry
// raw ssh, PDK or credential strings either.
// (covered by tests/safetyrules.test.mjs)

// Case-insensitive on purpose: Windows command names are, so `SSH node6 …` in
// pwsh is the same binary. `ssh.exe` is the same binary too — the boundary
// classes still keep `dsh-ssh`, `ssh-keygen`, `sshpass`, `ssh_exec` and
// `x.ssh` out.
const SSH_TOKEN = /(^|[^A-Za-z0-9_.-])ssh(\.exe)?(\s|["']|$)/i
const PDK_TOKEN = /pdk/i
const DSHSSH_TOKEN = /dsh-ssh\.json/i

export const SSH_DENY_REASON =
  'HarnessAMS safety gate: raw shell ssh is denied. The dsh-ssh tools ' +
  '(ssh_exec/ssh_upload/ssh_download) through the plugin chain are the only ' +
  'sanctioned remote route — credentials, logging and connection reuse live ' +
  'there. Do not retry ssh in another form; if the dsh-ssh chain is broken, ' +
  'stop and ask the user.'

export const PDK_DENY_REASON =
  'HarnessAMS safety gate: PDK paths are denied (PDK hard isolation — the ' +
  'assembly layer is the only channel that touches PDK content). Do not read ' +
  'or download PDK files; reuse the include lines already present in existing ' +
  'simulation logs, or ask the user for the model info you need.'

export const PDK_ASK_REASON =
  'HarnessAMS safety gate: an ssh_exec command carrying a PDK path needs ' +
  'one-shot user approval (PDK hard isolation — the assembly layer is the ' +
  'only channel that touches PDK content). The call is held until the user ' +
  'answers. If you only need a path or corner confirmed, list the directory ' +
  'or reuse the include lines already present in existing simulation logs ' +
  'instead of reading PDK content.'

export const DSHSSH_DENY_REASON =
  'HarnessAMS safety gate: the dsh-ssh credential store is denied. ' +
  '~/.dsh/dsh-ssh.json holds hosts and secrets in plaintext, so no tool ' +
  'call may read, copy, rename, move, upload or overwrite it — machine and ' +
  'alias facts belong to the dsh-ssh panel and its masked views, not to ' +
  'the model. Do not retry in another form or through another tool; if the ' +
  'raw file is truly needed, the user handles it outside the session.'

// Approval-prompt copy for the ask: `en` is the contract-required key, `zh`
// feeds the Chinese Web UI. Escaped on purpose — literal CJK/fullwidth bytes
// live only in the two bilingual-UI exemption files.
export const PDK_ASK_DISPLAY = {
  en: 'The ssh_exec command contains a PDK path (PDK hard isolation). ' +
    'Approve to run it once, or reject to cancel.',
  zh: '\u8BE5 ssh_exec \u547D\u4EE4\u5305\u542B PDK \u8DEF\u5F84\uFF08PDK ' +
    '\u786C\u9694\u79BB\uFF1A\u88C5\u914D\u5C42\u662F\u552F\u4E00\u89E6\u78B0 PDK ' +
    '\u5185\u5BB9\u7684\u901A\u9053\uFF09\u3002\u6279\u51C6\u540E\u672C\u6B21\u6267\u884C\uFF0C\u62D2\u7EDD\u5219\u53D6\u6D88\u3002',
}

// One row per watched field: a rule names the tool, the argument field it
// watches, the pattern a gated value must carry, the reason, and the action
// — deny (the default: rows without an `action`) or ask. ssh_download
// watches two fields and local_exec carries two patterns on its one field,
// so each gets two rows. Adding a rule is adding a row — decideSafety is
// the single generic loop that reads them.
const RULES = [
  { tool: 'bash',         field: 'command',    pattern: SSH_TOKEN, reason: SSH_DENY_REASON },
  { tool: 'pwsh',         field: 'command',    pattern: SSH_TOKEN, reason: SSH_DENY_REASON },
  { tool: 'local_exec',   field: 'command',    pattern: SSH_TOKEN, reason: SSH_DENY_REASON },
  { tool: 'read',         field: 'file_path',  pattern: PDK_TOKEN, reason: PDK_DENY_REASON },
  { tool: 'ssh_download', field: 'remotePath', pattern: PDK_TOKEN, reason: PDK_DENY_REASON },
  { tool: 'ssh_download', field: 'localPath',  pattern: PDK_TOKEN, reason: PDK_DENY_REASON },
  { tool: 'local_exec',   field: 'command',    pattern: PDK_TOKEN, reason: PDK_DENY_REASON },
  // The host shells reach PDK content exactly like local_exec (cat/type/grep),
  // so they carry the same ask: a session has an approval responder, and a
  // path-only command can be approved in one click.
  { tool: 'bash', field: 'command', pattern: PDK_TOKEN, action: 'ask',
    reason: PDK_ASK_REASON, displayReason: PDK_ASK_DISPLAY },
  { tool: 'pwsh', field: 'command', pattern: PDK_TOKEN, action: 'ask',
    reason: PDK_ASK_REASON, displayReason: PDK_ASK_DISPLAY },
  { tool: 'ssh_exec', field: 'command', pattern: PDK_TOKEN, action: 'ask',
    reason: PDK_ASK_REASON, displayReason: PDK_ASK_DISPLAY },
  { tool: 'bash',         field: 'command',    pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'pwsh',         field: 'command',    pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'local_exec',   field: 'command',    pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'ssh_exec',     field: 'command',    pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'read',         field: 'file_path',  pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'ssh_download', field: 'remotePath', pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'ssh_download', field: 'localPath',  pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'ssh_upload',   field: 'localPath',  pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
  { tool: 'ssh_upload',   field: 'remotePath', pattern: DSHSSH_TOKEN, reason: DSHSSH_DENY_REASON },
]

// Pure decision for one pending tool call: { kind: 'deny', reason } when a
// deny rule matches, { kind: 'ask', reason, displayReason } when an ask rule
// matches, null otherwise. exec.arguments can be undefined (a missing or
// failed argument snapshot) — that is a no-match, never a throw.
export function decideSafety(exec) {
  const args = exec?.arguments
  if (args === undefined || args === null || typeof args !== 'object') return null
  for (const { tool, field, pattern, reason, action, displayReason } of RULES) {
    if (exec.name !== tool) continue
    const value = args[field]
    if (typeof value === 'string' && pattern.test(value)) {
      return action === 'ask'
        ? { kind: 'ask', reason, displayReason }
        : { kind: 'deny', reason }
    }
  }
  return null
}

// Waterfall registration: a deny or ask decision short-circuits before
// next() (the rest of the pre-execute chain and the tool body never run —
// the pipeline hands an ask to ctx.approval, whose allowed-once is what
// resumes execution); everything else delegates. Sync-fast — no await
// before the decision, so exec.signal observation is moot.
// Belt-and-braces against embeds without ctx.on.
export function registerSafetyGate(ctx) {
  if (typeof ctx?.on !== 'function') return
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = decideSafety(exec)
    if (decision) return decision
    return next()
  })
}
