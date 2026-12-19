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
      'guide.caption': '第一次使用 HarnessAMS？从启用、提交作业到报告查看，一条引导走完；哪一步卡住，就让 Agent 跑 harnessams-setup 技能。',
      'guide.title': '开始使用 HarnessAMS',
      'guide.back': '返回',
      'guide.done': '开始使用',
      'guide.s1t': '启用：两步',
      'guide.s1': '①在 dsh-ssh 自己的主机面板里配好至少一台主机（别名与凭据）；要在别的节点上跑作业的，第二跳也在那里配。②打开你的项目，进 HarnessAMS 侧栏「项目总览」：选远程节点、浏览选定远程根路径、选调度器，点「确认」，再点「一键自检」——自检按当前设置把整条流水线真跑一遍，全绿即启用完成，远端 python 与 spectre 的绝对路径随之自动钉住。自检不过，或想全程交给 Agent：对它说「跑 harnessams-setup 技能」——它只测量、不猜路径，拿不准就停下来问你。',
      'guide.s2t': '工作方式：本机与集群',
      'guide.s2': '现行工作方式是集群外：运行 DSH 的机器不在集群文件系统上，所有远程操作都经 dsh-ssh 插件按主机别名直达（不建本地镜像，文件经 ssh 上传与取回）。机器（别名与凭据）在 dsh-ssh 里配置管理；远端根路径是各项目自己的设置（项目总览「远程根路径」行，只能浏览选取、不能手输）。集群内（DSH 本身跑在集群节点上）的工作方式暂缓：控制台页的工作环境拨杆只显示当前值、不可拨。',
      'guide.s3t': '提交作业方式',
      'guide.s3': '统一走 batch_submit，三种调度器在集群外的含义：ssh（缺省）——经 dsh-ssh 的第二跳到另一台节点上后台运行（主机条没配第二跳时，就在那台主机上直接运行，并带一条提醒）；local——在登录节点直接运行（远程单机，不排队）；lsf——先经 dsh-ssh 到集群再 bsub 入队。每次提交自动起一个后台监视任务报批次结论：批内先失败先来一条「首败」通知，批结束再来终态通知——等通知即可，batch_poll 只用于在前台占住回合（批结束自动取回 sweep_progress.json 与 errlog.txt）。前台阻塞受回合预算约束：缺省 20 分钟，可在控制台页「执行限制」调整，force_wait 可强行越过；超了调用即失败——把下一步写进计划、结束回合，靠通知续跑（wait_sec: 0 的快照不受限）。',
      'guide.s3slurm': 'slurm —— 暂不支持。',
      'guide.s4t': '五步工作流与技能',
      'guide.s4': '一轮扫描五步：写——手搓 run 目录（template*.scs＋sweep_config.json，网表规则在 SmartAnaSim 的 smart-spectre 技能）；提交——batch_submit（内置网表预检）；盯——batch_poll 与后台监视；析——在数据所在的机器上跑解析、只取回紧凑结果；报——gen_sweep_report。每个项目的 AGENTS.md 里有一张同款工作流表。方法类技能六枚，按需加载：batch-sweep（通用扫描方法）、harnessams-setup（启用引导与工具链核验）、automation（任务列表用法）、dca-cell-design（单元设计）、dca-cascade-analysis（级联分析）、smith-chart（Smith 序列计算）。',
      'guide.s5t': '工作区位置',
      'guide.s5': '配置＝各工作区自己的 .harnessams/workspace_config.json 单文件（运行设置含远端根路径、脚本目录、plotly、回收站）。远程 — 路径即远端真实路径（dsh-ssh 按别名直达，无本地镜像）。',
      'guide.s6t': '仿真插件套件',
      'guide.s6': '套件合计 15 个工具：SmartAnaSim 6（spectre_pre_check 网表预检＋snp_read/snp_extract 两件＋gen_vsch_import/export 两件＋post_check 按需数据完整性诊断；另随包 smart-spectre 配置技能与可直跑的 worker/解析/诊断脚本）＋HarnessAMS 9（batch_submit 三模式提交（内置网表预检）、batch_poll 轮询/取回、gen_sweep_report 报告、register_report 挂载已有报告、safe_trash 回收站（含清空）、harnessams_selfcheck 自检、config_automation/run_automation 工作流自动化任务的增改删与触发、local_exec 本地任务行宿主命令（仅工作流自动化通道内可用））。全部默认注册。',
      'guide.s7t': '界面速查',
      'guide.s7': '控制台页（DSH 设置里的「HarnessAMS 控制台」）：「核心配置」——工作环境拨杆（暂锁）；「显示设置」——会话内仿真进度卡片开关、自检新鲜窗口；「执行限制」与「轮询参数」——全局超时与轮询预算（工具超时、后台观察窗口、前台轮询回合预算等，对本机所有项目生效，留空即缺省值）。侧栏「项目总览」— 两个子页：「项目配置与自检」＝项目设置表＋项目自检为主入口：保存到AGENTS.md（项目配置表一键落盘）/ 一键自检 / 列出本机环境（node/python 版本＋绝对路径）/ 全部检查并保存，远程根路径经 dsh-ssh 远程目录浏览器选取；「工作流自动化」＝工作流自动化任务列表（config_automation 工具增/改/删、run_automation 为 agent 调试触发面；行内「运行」＝手工触发：远程任务在项目 machine_id 上顺序执行命令 .txt、本地任务逐行调工具不套 ssh 壳（本机命令用 local_exec 工具），运行结果显示在「状态」列、状态文字右侧的「详情」按钮弹出运行详情；行尾「删除」移除任务条目、命令 .txt 保留在共享库；新项目默认带「列出回收站」「清空垃圾桶」两条示例）；「会话」— 当前会话自己的工作区：「仪表盘」报告面板（gen_sweep_report 生成报告即自动登记进本会话，也可浏览添加已有报告；「打开」经系统默认浏览器以本地文件打开——plotly 与数据走本地相对路径可离线渲染；分支会话首见自动复制上一活跃会话的整份配置）、「参数检查」本会话的检查参数编辑（未确认按内置缺省生效）；交互 shell 用 dsh-ssh 自带的 SSH 终端面板。',
      'guide.s8t': '仿真进度卡片',
      'guide.s8': '会话里的 batch_poll 调用渲染为专属进度卡片：调用瞬间即显示 0/N 首帧，运行中自动刷新（远程批直读远端进度，本机扫批读本地进度文件；wait_sec 阻塞等待期间全程刷新），并汇总已完成几批、多少个仿真、待完成多少；其余工具调用回退为原始 JSON 显示。不需要时可在控制台页「显示设置」关闭（默认开启）。',
    }

    const en = {
      'guide.btn': 'Guide',
      'guide.caption': 'First time with HarnessAMS? One guided pass from enabling through job submission to reports; stuck at a step, ask the agent to run the harnessams-setup skill.',
      'guide.title': 'Get started with HarnessAMS',
      'guide.back': 'Back',
      'guide.done': 'Get started',
      'guide.s1t': 'Enabling: two steps',
      'guide.s1': '1. In dsh-ssh\'s own host panel configure at least one host (alias and credentials); to run jobs on another node, configure the second hop there too. 2. Open your project and go to the HarnessAMS sidebar “Project overview”: pick the remote node, browse to pick the remote root, pick the scheduler, click “Confirm”, then click “Run self-check” — the self-check runs the whole pipeline for real under the current settings; all green means enabled, and the absolute paths of the remote python and spectre are pinned automatically. If it is not green, or you want the agent to do the whole thing: tell it “run the harnessams-setup skill” — it measures only, never guesses a path, and stops to ask when unsure.',
      'guide.s2t': 'Working mode: this machine or the cluster',
      'guide.s2': 'The current working mode is out-of-cluster: the machine running DSH is outside the cluster filesystem, and every remote operation goes directly by host alias through the dsh-ssh plugin (no local mirror; files go up and down over ssh). Hosts (aliases and credentials) are configured and managed in dsh-ssh; the remote root is a per-project setting (the “Remote root” row of the project overview — picked by browsing, never typed). In-cluster work (DSH itself running on a cluster node) is deferred: the working-environment switch on the console page only shows the current value and cannot be flipped.',
      'guide.s3t': 'Job submission',
      'guide.s3': 'Everything goes through batch_submit; out-of-cluster, the three schedulers mean: ssh (default) — detached on another node through dsh-ssh\'s second hop (when the host entry has no second hop, the job runs directly on that host with a reminder); local — directly on the login node (a remote single machine, no queue); lsf — through dsh-ssh to the cluster, then bsub. Every submit starts a background watcher that reports the batch verdict: a failed point gets a first-failure notice at once, the final verdict follows at the end — wait for the notices; batch_poll only holds the turn in the foreground (a finished batch pulls sweep_progress.json and errlog.txt back automatically). A blocking poll is bounded by the turn budget: 20 minutes by default, adjustable on the console page under “Execution limits”; force_wait overrides it; past it the call fails — write the next step into the plan and end the turn, the notice resumes the work (wait_sec: 0 snapshots stay free).',
      'guide.s3slurm': 'slurm — not supported yet.',
      'guide.s4t': 'Five-step workflow and skills',
      'guide.s4': 'One sweep is five steps: write — hand-write the run directory (template*.scs + sweep_config.json; the netlist rules are the smart-spectre skill of SmartAnaSim); submit — batch_submit (built-in netlist pre-check); watch — batch_poll and the background watcher; analyze — run the parsers on the machine that holds the data and fetch back only compact results; report — gen_sweep_report. Every project\'s AGENTS.md carries the same workflow table. Six method skills, loaded on demand: batch-sweep (the generic sweep method), harnessams-setup (onboarding and toolchain verification), automation (the task-list usage), dca-cell-design (unit-cell design), dca-cascade-analysis (cascade analysis), smith-chart (Smith series computation).',
      'guide.s5t': 'Workspace location',
      'guide.s5': 'Config = each workspace\'s own single file .harnessams/workspace_config.json (run settings incl. the remote root, script dir, plotly, trash). Remote — paths are the real remote paths (dsh-ssh goes by alias, no local mirror).',
      'guide.s6t': 'Simulation plugin suites',
      'guide.s6': 'The suite registers 15 tools in total: SmartAnaSim 6 (spectre_pre_check netlist pre-check, the snp_read/snp_extract pair, the gen_vsch_import/export pair and the on-demand post_check data-integrity diagnostic; the package also ships the smart-spectre configuration skill and directly runnable worker/parser/diagnostic scripts) and HarnessAMS 9 (batch_submit with its three schedulers and the built-in netlist pre-check, batch_poll monitoring/retrieval, gen_sweep_report, register_report for mounting an existing report, safe_trash incl. the empty purge-all, the harnessams_selfcheck self-check, the workflow-automation trio config_automation/run_automation/local_exec over the shared command library and task store — local_exec being the local channel\'s host-command tool, workflow-automation-internal). All tools are registered by default.',
      'guide.s7t': 'UI quick reference',
      'guide.s7': 'Console page (the “HarnessAMS Console” in DSH settings): “Core configuration” — the working-environment switch (locked); “Display settings” — the in-conversation simulation progress cards switch, the self-check freshness window; “Execution limits” and “Polling parameters” — global timeouts and polling budgets (tool timeout, background watch window, foreground poll turn budget and the like; apply to every project on this machine; leave empty for the defaults). Sidebar “Project overview” — two sub-tabs: “Config & self-check” — the project-settings table plus project self-check as the single entry: save to AGENTS.md (one-click project-config table) / one-click self-check / list local environment (node/python versions + absolute paths) / check all & save; the remote root is picked through the dsh-ssh remote directory browser; “Workflow automation” — the workflow-automation task list (the config_automation tool is the CRUD face, run_automation the agent/debug trigger; the row\'s Run button is the manual trigger — remote tasks execute the referenced .txt sequentially on the project\'s machine_id, local tasks make one tool call per line with no ssh wrapper (host-side commands via the local_exec tool), the run outcome lands in the status column — the Details button beside the status text opens the run details dialog; the row\'s trailing Delete removes the entry and keeps the shared .txt files; a fresh project ships two demos (list project trash / empty project trash)); “Session” — the current session\'s own workspace: “Dashboard”, the report panel (gen_sweep_report registers generated reports into the calling session automatically; existing reports can be browsed in; “Open” launches the report file with the system default browser — plotly and data resolve from relative local paths, offline-capable; a forked session starts from a copy of the previously active session\'s whole config) and “Checks”, the session\'s own check parameters (an unconfirmed session runs on the built-in defaults); for an interactive shell use dsh-ssh\'s own SSH terminal panel.',
      'guide.s8t': 'Simulation progress cards',
      'guide.s8': 'batch_poll calls in a conversation render as dedicated progress cards: a 0/N first frame '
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

    // First-run guide (tier 1 console page): eight short sections chaining the
    // scattered per-feature hints into one read. Text only — no state, no requests.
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
        sec('guide.s2t', 'guide.s2'),
        sec('guide.s3t', 'guide.s3', h('div', { className: 'hams-faint' }, tr('guide.s3slurm'))),
        sec('guide.s4t', 'guide.s4'),
        sec('guide.s5t', 'guide.s5'),
        sec('guide.s6t', 'guide.s6'),
        sec('guide.s7t', 'guide.s7'),
        sec('guide.s8t', 'guide.s8'),
        h('div', { className: 'hams-row' },
          h('button', { className: 'hams-btn', onClick: props.onClose }, tr('guide.done'))),
      )
    }

    return { zh, en, css, GuideView }
  },
})
