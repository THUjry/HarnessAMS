// HarnessAMS client chunk: the console page's first-run guide. A package-local
// chunk of the dsh-harnessams client (same directory as client.js, named
// client.<name>.js as the host's module loader requires): the guide's zh/en
// dictionary lines, its stylesheet lines and the GuideView component. The entry
// (client.js) lists this file in its registration deps, so the chunk is
// registered before the entry's factory runs and can be required
// synchronously: `const guide = require('./client.guide.js')`. The translator
// is passed in as a prop (the entry owns tr and its locale rebinding). The
// first-run flag, the centered entry and the persistent guide button stay in
// the entry. English + ASCII outside the zh dictionary lines.
window.__ModuleLoader__.load({
  id: 'dsh-harnessams',
  chunk: 'client.guide.js',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const zh = {
      'guide.btn': '使用引导',
      'guide.caption': '第一次使用 HarnessAMS？从工作方式、提交作业到报告查看，一条引导走完。',
      'guide.title': '开始使用 HarnessAMS',
      'guide.back': '返回',
      'guide.done': '开始使用',
      'guide.s1t': '工作方式：本地还是远程',
      'guide.s1': '本地 — spectre 本地闭环（SmartAnaSim 网表预检＋手搓 run 目录＋batch_submit 本机后台扫批＋脚本解析＋报告；需本机自备 Spectre）。远程 — 机器（主机别名与凭据）在 dsh-ssh 插件里配置管理；远端根路径是各项目自己的设置（项目总览设置表「远端根路径」行）。集群外项目固定为远程。',
      'guide.s2t': '提交作业方式',
      'guide.s2': '统一走 batch_submit，调度语义随工作环境（控制台页「核心配置」开关）：集群内 — local 本机后台运行、ssh 到其他节点运行、lsf 本机直接 bsub（共享文件系统，文件不经 ssh）；集群外 — local 在登录节点直接运行（远程单机，无第二跳）、ssh 经第二跳到其他节点运行（跳链走 dsh-ssh 代理配置）、lsf 先经 dsh-ssh 到集群再 bsub。每次提交都会自动起一个后台监视任务报批次结论——等它的通知，batch_poll 只用于在前台占住回合（完成时自动拉回 sweep_progress.json 与 errlog.txt）：批内先失败时先来一条「首败」通知、批结束后再来终态通知；前台阻塞每回合预算 20 分钟，超了调用即失败——写计划收工、靠通知续跑（wait_sec: 0 快照不受限）。',
      'guide.s2slurm': 'slurm —— 暂不支持。',
      'guide.s3t': '工作区位置',
      'guide.s3': '配置＝各工作区自己的 .harnessams/workspace_config.json 单文件（运行设置含远端根路径、脚本目录、plotly、回收站）。远程 — 路径即远端真实路径（dsh-ssh 按别名直达，无本地镜像）。',
      'guide.s4t': '仿真插件套件',
      'guide.s4': '套件合计 15 个工具：SmartAnaSim 6（spectre_pre_check 网表预检＋snp_read/snp_extract 两件＋gen_vsch_import/export 两件＋post_check 按需数据完整性诊断；另随包 smart-spectre 配置技能与可直跑的 worker/解析/诊断脚本）＋HarnessAMS 9（batch_submit 三模式提交（内置网表预检）、batch_poll 轮询/取回、gen_sweep_report 报告、register_report 挂载已有报告、safe_trash 回收站（含清空）、harnessams_selfcheck 自检、config_automation/run_automation 工作流自动化任务的增改删与触发、local_exec 本地任务行宿主命令（仅工作流自动化通道内可用））。全部默认注册；使用引导仅由 HarnessAMS 提供。',
      'guide.s5t': '日常入口速查',
      'guide.s5': 'HarnessAMS 侧栏「项目总览」— 两个子页：「项目配置与自检」＝项目设置表＋项目自检为主入口：保存到AGENTS.md（项目配置表一键落盘）/ 一键自检 / 列出本机环境（node/python 版本＋绝对路径）/ 全部检查并保存，工作目录经 dsh-ssh 远程目录浏览选取；「工作流自动化」＝工作流自动化任务列表（config_automation 工具增/改/删、run_automation 为 agent 调试触发面；行内「运行」＝手工触发：远程任务在项目 machine_id 上顺序执行命令 .txt、本地任务逐行调工具不套 ssh 壳（本机命令用 local_exec 工具），运行结果显示在「状态」列、状态文字右侧的「详情」按钮弹出运行详情；行尾「删除」移除任务条目、命令 .txt 保留在共享库；新项目默认带「列出回收站」「清空垃圾桶」两条示例）；「会话」— 当前会话自己的工作区：「仪表盘」报告面板（gen_sweep_report 生成报告即自动登记进本会话，也可浏览添加已有报告；「打开」经系统默认浏览器以本地文件打开——plotly 与数据走本地相对路径可离线渲染；分支会话首见自动复制上一活跃会话的整份配置）、「参数检查」本会话的检查参数编辑（未确认按内置缺省生效）；交互 shell 用 dsh-ssh 自带的 SSH 终端面板。',
      'guide.s6t': '仿真进度卡片',
      'guide.s6': '会话里的 batch_poll 调用渲染为专属进度卡片：调用瞬间即显示 0/N 首帧，运行中自动刷新（远程批直读远端进度，本机扫批读本地进度文件；wait_sec 阻塞等待期间全程刷新），并汇总已完成几批、多少个仿真、待完成多少；其余工具调用回退为原始 JSON 显示。不需要时可在控制台页「显示设置」关闭（默认开启）。',
    }

    const en = {
      'guide.btn': 'Guide',
      'guide.caption': 'First time here? One guided pass over working modes, job submission and reports.',
      'guide.title': 'Get started with HarnessAMS',
      'guide.back': 'Back',
      'guide.done': 'Get started',
      'guide.s1t': 'Working mode: local or remote',
      'guide.s1': 'Local — the spectre loop runs on this machine (SmartAnaSim netlist pre-check + a hand-written run directory + batch_submit local background sweeps + script parsing + report; Spectre must be installed locally). Remote — hosts (aliases and credentials) are configured and managed in the dsh-ssh plugin; each remote root is a per-project setting (the “Remote root” row of the project overview settings table). Out-of-cluster projects are remote-only.',
      'guide.s2t': 'Job submission',
      'guide.s2': 'Everything goes through batch_submit, with scheduler semantics set by the working environment (the console page\'s Core-configuration switch): in-cluster — local runs in the background on this host, ssh runs on another node, lsf submits bsub locally (shared filesystem; files never cross ssh); out-of-cluster — local runs directly on the login node (a remote single machine, no second hop), ssh runs on another node through a second hop (the dsh-ssh proxy config), lsf submits through dsh-ssh. Every submit starts a background watcher that reports the batch verdict — a failed point gets its own first-failure notice, the final verdict follows later; wait for those notices, batch_poll only to hold the turn in the foreground (a finished batch pulls sweep_progress.json and errlog.txt back automatically). A blocking poll has a 20-minute per-turn budget: past it the call fails on purpose — write the plan and end the turn, the notice resumes the work (wait_sec: 0 snapshots stay free).',
      'guide.s2slurm': 'slurm — not supported yet.',
      'guide.s3t': 'Workspace location',
      'guide.s3': 'Config = each workspace\'s own single file .harnessams/workspace_config.json (run settings incl. the remote root, script dir, plotly, trash). Remote — paths are the real remote paths (dsh-ssh goes by alias, no local mirror).',
      'guide.s4t': 'Simulation plugin suites',
      'guide.s4': 'The suite registers 15 tools in total: SmartAnaSim 6 (spectre_pre_check netlist pre-check, the snp_read/snp_extract pair, the gen_vsch_import/export pair and the on-demand post_check data-integrity diagnostic; the package also ships the smart-spectre configuration skill and directly runnable worker/parser/diagnostic scripts) and HarnessAMS 9 (batch_submit with its three schedulers and the built-in netlist pre-check, batch_poll monitoring/retrieval, gen_sweep_report, register_report for mounting an existing report, safe_trash incl. the empty purge-all, the harnessams_selfcheck self-check, the workflow-automation trio config_automation/run_automation/local_exec over the shared command library and task store — local_exec being the local channel\'s host-command tool, workflow-automation-internal). All tools are registered by default — guidance is provided by HarnessAMS only.',
      'guide.s5t': 'Where things live',
      'guide.s5': 'HarnessAMS sidebar “Project overview” — two sub-tabs: “Config & self-check” — the project-settings table plus project self-check as the single entry: save to AGENTS.md (one-click project-config table), one-click self-check, list local environment (node/python versions + absolute paths), check all & save; the working directory is picked through the dsh-ssh remote directory browser; and “Workflow automation” — the workflow-automation task list (the config_automation tool is the CRUD face, run_automation the agent/debug trigger; the row\'s Run button is the manual trigger — remote tasks execute the referenced .txt sequentially on the project\'s machine_id, local tasks make one tool call per line with no ssh wrapper (host-side commands via the local_exec tool), the run outcome lands in the status column — the Details button beside the status text opens the run details dialog; the row\'s trailing Delete removes the entry and keeps the shared .txt files; a fresh project ships two demos (list project trash / empty project trash)); “Session” — the current session\'s own workspace: “Dashboard”, the report panel (gen_sweep_report registers generated reports into the calling session automatically; existing reports can be browsed in; “Open” launches the report file with the system default browser — plotly and data resolve from relative local paths, offline-capable; a forked session starts from a copy of the previously active session\'s whole config) and “Checks”, the session\'s own check parameters (an unconfirmed session runs on the built-in defaults); for an interactive shell use dsh-ssh\'s own SSH terminal panel.',
      'guide.s6t': 'Simulation progress cards',
      'guide.s6': 'batch_poll calls in a conversation render as dedicated progress cards: a 0/N first frame '
        + 'appears the moment the call starts, live refresh while it runs (remote batches read the remote '
        + 'progress, local scheduler="local" sweeps the local progress file; a wait_sec blocking poll refreshes '
        + 'throughout) plus the cross-batch aggregate; every other tool call falls back to the raw JSON view. '
        + 'Toggle it off in the console page display settings (on by default).',
    }

    // Guide-only rules; the entry appends them to its one <style> element.
    const css = `
/* tier 1 first-run guide: centered entry state + the sectioned guide page */
.hams-guidecenter { min-height: 70vh; display: flex; align-items: center; justify-content: center; }
.hams-guidecenter-box { display: flex; flex-direction: column; align-items: center; gap: 10px; text-align: center; max-width: 560px; }
.hams-guide-p { line-height: 1.55; margin: 0; }`

    // First-run guide (tier 1 console page): short sections chaining the scattered
    // per-feature hints into one read. Text only — no state, no requests.
    function GuideView(props) {
      const tr = props.tr
      const sec = (tk, k, extra) => h('section', { className: 'hams-section' },
        h('h2', null, tr(tk)),
        h('p', { className: 'hams-guide-p' }, tr(k)),
        extra ?? null)
      return h('div', { className: 'hams-page' },
        h('div', { className: 'hams-row', style: { margin: '0 0 4px' } },
          h('h1', { className: 'hams-h1', style: { margin: 0 } }, tr('guide.title')),
          h('button', { className: 'hams-btn hams-btn-sm', style: { marginLeft: 'auto' }, onClick: props.onClose }, tr('guide.back'))),
        sec('guide.s1t', 'guide.s1'),
        sec('guide.s2t', 'guide.s2', h('div', { className: 'hams-faint' }, tr('guide.s2slurm'))),
        sec('guide.s3t', 'guide.s3'),
        sec('guide.s4t', 'guide.s4'),
        sec('guide.s5t', 'guide.s5'),
        sec('guide.s6t', 'guide.s6'),
        h('div', { className: 'hams-row' },
          h('button', { className: 'hams-btn', onClick: props.onClose }, tr('guide.done'))),
      )
    }

    return { zh, en, css, GuideView }
  },
})
