// Safety-rules gate contract: the four always-on deny red lines (a
// standalone ssh token in a bash/pwsh/local_exec command; a PDK string in a
// read file_path, an ssh_download remote/local path, or a local_exec
// command; a dsh-ssh.json string in any watched command or file path)
// versus the ask line (a PDK string in an ssh_exec command) and
// the passthrough for everything else, plus the waterfall registration
// shape — a deny or ask short-circuits before next(), a non-match
// delegates, and a ctx without .on registers nothing.
// Run: bare `node --test` from the repo root.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideSafety, registerSafetyGate, SSH_DENY_REASON, PDK_DENY_REASON,
  DSHSSH_DENY_REASON, PDK_ASK_REASON, PDK_ASK_DISPLAY,
} from '../src/core/safetyrules.js'

const call = (name, args) => ({ name, arguments: args })

test('safetyrules: a standalone ssh token in a bash/pwsh command is denied in every position and nesting', () => {
  const commands = [
    'ssh op@node6',
    'ssh -n node6 hostname',
    'ls; ssh node6 hostname',
    'echo start && ssh node6 bjobs',
    'echo hi | ssh node6 hostname',
    'out=$(ssh node6 hostname)',
    'bash -c "ssh node6 hostname"',
    'echo first\nssh node6 hostname',
    '(ssh node6 hostname)',
    './ssh node6 hostname',
    'grep ssh dsh-ssh-config.txt',
    'echo use ssh tools instead',
    // Windows command names are case-insensitive and ssh.exe is the same binary
    'SSH node6 hostname',
    'Ssh -n node6 hostname',
    '"SSH" node6 hostname',
    'ssh.exe node6 hostname',
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe node6 hostname',
  ]
  for (const command of commands) {
    for (const name of ['bash', 'pwsh']) {
      const d = decideSafety(call(name, { command }))
      assert.equal(d?.kind, 'deny', `expected deny for ${name}: ${JSON.stringify(command)}`)
      assert.equal(d.reason, SSH_DENY_REASON)
    }
  }
})

test('safetyrules: ssh-shaped tokens that are not the ssh binary do not trip the rule', () => {
  const commands = [
    'ssh-keygen -t ed25519 -f key',
    'sshpass -p secret sshcmd --help',
    'grep -c ssh_exec sessions.jsonl',
    'cat notes.ssh today',
    'less ssh.conf',
    'dsh plugin --profile web add @linxin666/dsh-ssh@0.4.22',
  ]
  for (const command of commands) {
    for (const name of ['bash', 'pwsh']) {
      assert.equal(
        decideSafety(call(name, { command })), null,
        `expected pass for ${name}: ${JSON.stringify(command)}`,
      )
    }
  }
})

test('safetyrules: a PDK string in a read file_path is denied case-insensitively', () => {
  for (const file_path of [
    'D:/proj/OpenPDK/sky130A/models/sky130.scs',
    '/home/op/pdk/sky130A/lib/libsky130.a',
    'D:\\proj\\pdk\\sky130A\\models\\sky130.scs',
    'notes.PDK.md',
  ]) {
    const d = decideSafety(call('read', { file_path }))
    assert.equal(d?.kind, 'deny', `expected deny for ${file_path}`)
    assert.equal(d.reason, PDK_DENY_REASON)
  }
  assert.equal(decideSafety(call('read', { file_path: 'D:/proj/att/tb_att.scs' })), null)
})

test('safetyrules: a local_exec command is denied on a standalone ssh token or a PDK string', () => {
  const ssh = decideSafety(call('local_exec', { command: 'ssh op@node6 hostname' }))
  assert.equal(ssh?.kind, 'deny')
  assert.equal(ssh.reason, SSH_DENY_REASON)
  const pdk = decideSafety(call('local_exec', { command: 'type D:/pdk/sky130A/lib.lib' }))
  assert.equal(pdk?.kind, 'deny')
  assert.equal(pdk.reason, PDK_DENY_REASON)
  assert.equal(decideSafety(call('local_exec', { command: 'node -e "console.log(1)"' })), null)
  assert.equal(decideSafety(call('local_exec', { command: 'grep -c ssh_exec log.txt' })), null, 'ssh-shaped tokens stay clean')
})

test('safetyrules: a PDK string in an ssh_exec command becomes an ask with approval copy, not a deny', () => {
  const base = { alias: 'node6', timeoutMs: 60_000 }
  for (const command of [
    'cat /tools/pdk/sky130A/models/sky130.scs',
    'ls /home/op/PDK',
    'grep -c corner $HOME/pdk/sky130A/lib.lib',
  ]) {
    const d = decideSafety(call('ssh_exec', { ...base, command }))
    assert.equal(d?.kind, 'ask', `expected ask for ${JSON.stringify(command)}`)
    assert.equal(d.reason, PDK_ASK_REASON)
    assert.deepEqual(d.displayReason, PDK_ASK_DISPLAY)
  }
  assert.equal(typeof PDK_ASK_DISPLAY.en, 'string')
  assert.ok(PDK_ASK_DISPLAY.zh.includes('ssh_exec'))
  assert.equal(decideSafety(call('ssh_exec', { ...base, command: 'cat /home/op/runs/att/sweep_progress.json' })), null)
  assert.equal(decideSafety(call('ssh_exec', { alias: 'pdk-node', command: 'hostname' })), null)
})

test('safetyrules: an ssh_download is denied on a PDK remote or local path, not on a PDK-shaped alias', () => {
  const base = {
    alias: 'node6',
    remotePath: '/home/op/runs/att/sweep_progress.json',
    localPath: 'D:/proj/att/SimResults/sweep_progress.json',
  }
  assert.equal(decideSafety(call('ssh_download', base)), null)
  assert.equal(decideSafety(call('ssh_download', { ...base, remotePath: '/tools/pdk/sky130A/lib.lib' }))?.kind, 'deny')
  assert.equal(decideSafety(call('ssh_download', { ...base, localPath: 'D:/proj/PDK/dump.bin' }))?.kind, 'deny')
  assert.equal(decideSafety(call('ssh_download', { ...base, alias: 'pdk-node' })), null)
})

test('safetyrules: a dsh-ssh.json string is denied on every watched command and path surface', () => {
  const cases = [
    ['bash', { command: 'cat ~/.dsh/dsh-ssh.json' }],
    ['pwsh', { command: 'Get-Content $HOME\\.dsh\\dsh-ssh.json' }],
    ['pwsh', { command: 'type D:/cred/DSH-SSH.JSON' }],
    ['local_exec', { command: 'copy ~/.dsh/dsh-ssh.json backup.json' }],
    ['ssh_exec', { alias: 'node6', command: 'grep password ~/.dsh/dsh-ssh.json' }],
    ['read', { file_path: 'C:\\Users\\op\\.dsh\\dsh-ssh.json' }],
    ['ssh_download', { alias: 'node6', remotePath: '~/.dsh/dsh-ssh.json', localPath: 'D:/proj/att/out.json' }],
    ['ssh_download', { alias: 'node6', remotePath: '/home/op/runs/out.json', localPath: 'D:/proj/att/dsh-ssh.json' }],
    ['ssh_upload', { alias: 'node6', localPath: '~/.dsh/dsh-ssh.json', remotePath: '/tmp/cred' }],
    ['ssh_upload', { alias: 'node6', localPath: 'D:/proj/att/tb.scs', remotePath: '/tmp/dsh-ssh.json' }],
  ]
  for (const [name, args] of cases) {
    const d = decideSafety(call(name, args))
    assert.equal(d?.kind, 'deny', `expected deny for ${name}: ${JSON.stringify(args)}`)
    assert.equal(d.reason, DSHSSH_DENY_REASON)
  }
})

test('safetyrules: plugin and file names near dsh-ssh.json do not trip the credential rule', () => {
  for (const command of [
    'dsh plugin --profile web add @linxin666/dsh-ssh@0.4.22',
    'cat dsh-ssh-config.txt',
    'cat ssh.json',
    'ls dsh_ssh.json',
  ]) {
    for (const name of ['bash', 'pwsh', 'local_exec', 'ssh_exec']) {
      const args = name === 'ssh_exec' ? { alias: 'node6', command } : { command }
      assert.equal(
        decideSafety(call(name, args)), null,
        `expected pass for ${name}: ${JSON.stringify(command)}`,
      )
    }
  }
  assert.equal(decideSafety(call('read', { file_path: 'D:/proj/att/dsh-ssh-config.txt' })), null)
})

test('safetyrules: calls outside the rules, and malformed call shapes, pass through', () => {
  assert.equal(decideSafety(null), null)
  assert.equal(decideSafety({ name: 'bash' }), null)
  assert.equal(decideSafety(call('bash', undefined)), null)
  assert.equal(decideSafety({ name: 'bash', arguments: 'not-an-object' }), null)
  assert.equal(decideSafety(call('bash', {})), null)
  // a PDK string in a host shell is an ASK (the session approves once), never
  // a silent pass — the same surface local_exec is denied on
  const pdkBash = decideSafety(call('bash', { command: 'type D:/pdk/sky130A/lib.lib' }))
  assert.equal(pdkBash?.kind, 'ask')
  assert.equal(pdkBash.reason, PDK_ASK_REASON)
  assert.deepEqual(pdkBash.displayReason, PDK_ASK_DISPLAY)
  const pdkPwsh = decideSafety(call('pwsh', { command: 'Get-Content D:/PDK/sky130A/models/sky130.scs' }))
  assert.equal(pdkPwsh?.kind, 'ask')
  assert.equal(decideSafety(call('write', { file_path: 'D:/proj/PDK/notes.md' })), null)
  assert.equal(decideSafety(call('ssh_exec', { alias: 'node6', command: 'hostname' })), null)
  assert.equal(decideSafety(call('ssh_upload', { alias: 'node6', localPath: 'D:/proj/PDK/x', remotePath: '/tmp/x' })), null)
})

test('safetyrules: the waterfall listener short-circuits deny and ask before next() and delegates otherwise', async () => {
  let handler = null
  const ctx = {
    on: (event, fn) => {
      assert.equal(event, 'tools/pre-execute')
      handler = fn
      return () => {}
    },
  }
  const disposer = registerSafetyGate(ctx)
  assert.equal(typeof disposer, 'function')
  assert.ok(handler)

  let nextCalls = 0
  const next = async () => { nextCalls += 1; return { kind: 'allow' } }

  const denied = await handler(call('bash', { command: 'ssh node6 hostname' }), next)
  assert.equal(nextCalls, 0)
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.reason, SSH_DENY_REASON)

  const credDenied = await handler(call('read', { file_path: '~/.dsh/dsh-ssh.json' }), next)
  assert.equal(nextCalls, 0)
  assert.equal(credDenied.kind, 'deny')
  assert.equal(credDenied.reason, DSHSSH_DENY_REASON)

  const asked = await handler(call('ssh_exec', { alias: 'node6', command: 'cat /pdk/model.lib' }), next)
  assert.equal(nextCalls, 0)
  assert.equal(asked.kind, 'ask')
  assert.equal(asked.reason, PDK_ASK_REASON)
  assert.deepEqual(asked.displayReason, PDK_ASK_DISPLAY)

  const passed = await handler(call('bash', { command: 'ls -la' }), next)
  assert.equal(nextCalls, 1)
  assert.deepEqual(passed, { kind: 'allow' })

  assert.equal(registerSafetyGate({}), undefined)
})
