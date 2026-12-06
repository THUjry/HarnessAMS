// The non-UI copy dictionary: the counterpart of the L dictionary in
// client.js for product copy that reaches the user from the host side — text
// written into the project for the user (the seeded demo tasks of
// core/automation.js) and text shown in an approval prompt
// (core/safetyrules.js). Same discipline as the client dictionary: stable
// dotted keys, identical zh/en key sets, one entry per line as
// 'key': 'text', — the content gate recognizes that line shape here exactly
// as in client.js, so Chinese lives ONLY on dictionary lines and is never
// written as \uXXXX escapes. Host modules take their copy through noUI(key);
// this file is not a browser entry (package.json exports ./client alone).
// (covered by tests/noui.test.mjs)

export const NOUI = {
  zh: {
    'automation.seed.list.name': '列出回收站',
    'automation.seed.list.description': '示例任务：调用 safe_trash 工具的 list 动作——列出本项目回收站目录中的全部条目（名称、原路径、回收时间、大小）。本地模式：每行命令即一次工具调用，在本机执行，不套 ssh 壳。',
    'automation.seed.empty.name': '清空垃圾桶',
    'automation.seed.empty.description': '示例任务：调用 safe_trash 工具的 empty 动作——清空本项目回收站目录中的全部条目。本地模式：每行命令即一次工具调用，在本机执行，不套 ssh 壳。',
    'safety.pdkAsk': '该 ssh_exec 命令包含 PDK 路径（PDK 硬隔离：装配层是唯一触碰 PDK 内容的通道）。批准后本次执行，拒绝则取消。',
  },
  en: {
    'automation.seed.list.name': 'List project trash',
    'automation.seed.list.description': 'Demo task: runs the safe_trash tool with action=list — prints every entry currently in this project\'s trash directory (name, original path, trashed time, size). Local mode: each command line is a tool call executed on this host, no ssh wrapper.',
    'automation.seed.empty.name': 'Empty project trash',
    'automation.seed.empty.description': 'Demo task: runs the safe_trash tool with action=empty — purges every entry in this project\'s trash directory. Local mode: each command line is a tool call executed on this host, no ssh wrapper.',
    'safety.pdkAsk': 'The ssh_exec command contains a PDK path (PDK hard isolation). Approve to run it once, or reject to cancel.',
  },
}

// The bilingual pair of one entry, as a fresh object each call (a consumer
// may hand it on to the host). The key set is closed and every key is
// exercised by the tests, so an unknown key is a programming error.
export function noUI(key) {
  const en = NOUI.en[key]
  const zh = NOUI.zh[key]
  if (en === undefined || zh === undefined) throw new Error(`noUI: unknown copy key ${JSON.stringify(key)}`)
  return { en, zh }
}
