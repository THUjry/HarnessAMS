![HarnessAMS：工程师坐在车厢里，机器人驾车，两匹马 —— LLM 与 EDA TOOLS —— 出力拉车](docs/images/cover.png)

# HarnessAMS

**中文** | [English](README.md)

> HarnessAMS实现了一套原生Agentic的AMS设计工作流。核心是将各个EDA工具进行CLI化改造，在原有工作流之外并行操作。将检查、批量提交、监控、取回、报告等确定性环节做成工具，各环节之间由智能体自由编排，通过注册常开安全红线的方式对智能体加以约束。提供了GUI操作界面、html报告、工作流自动化和自检等用户友好的功能。工具与技能面随工作流持续扩展；面向仿真器的一半在 SmartAnaSim。
>
> 当前对外是**预览版（preview）**：插件已实现、测试已通过，npm 包尚未发布；请通过 GitHub 直装。英文版后续另写。

HarnessAMS 不是一个大而全的 EDA 软件，而是一组各管一段的插件：**HarnessAMS** 负责界面、项目配置、扫描通道与自动化；**HarnessAMS-SmartAnaSim** 负责 Spectre 网表预检、S 参数、Virtuoso 原理图往返与数据完整性诊断；远程连接交给 **@linxin666/dsh-ssh**。两个插件可以单独使用，也可以用一个 suite 包一次装齐。

## 1. 核心判断

### 1.1 Harness 是主体，EDA 工具是执行面

模型以月为单位更新，EDA 工具则多年稳定。把适配做在 Harness 层，模型升级就是能力升级；EDA 侧只维护一层薄工具面，不把业务逻辑埋进仿真器或 GUI 的私有状态里。HarnessAMS 因此选择 DSH 作为宿主：插件注册工具、技能、系统提示词与界面，模型换代时不需要重写整条流水线。

### 1.2 GUI 的底层是命令，Agent 直接操作命令与网表

ADE、Calibre 这类 GUI 的点击，最终都会翻译成一条很长的命令；GUI 只是把“工作流编排”和“工具调用”绑在人的手上。HarnessAMS 把这两件事拆开：编排交给模型与技能，执行交给工具与脚本。网表是可读、可 diff、可复现的接口，适合 Agent 与人共同复核。

### 1.3 确定性的交给代码，灵活性的留给模型

检查、调度、解析、渲染是确定性的，写成代码；方案取舍、错误诊断、跨数据点分析是灵活性的，交给模型。这条分界决定了工具面的形状：`spectre_pre_check` 是纯 JS 检查引擎，`batch_submit` 是确定性的提交通道，报告渲染是纯 JS；模型不需要“记住”这些规则，也不会因为上下文波动而漏掉检查。

### 1.4 检查前置，但不把任务边界框死

网表在提交前先过预检：格式、扫描参数、理想 R/C/L 值域、乘数门、保留字与标识符，以及模板长度门，都在装配层拦截。确有需要时留 `no_pre_check` 逃生门——先看失败原因、人工复核，再放行；温度没写只给 warning，worker 自动填 27 ℃。检查是为了让错误早暴露，不是为了让 Agent 无法完成合理的任务。

### 1.5 安全靠隔离与常开红线，不靠审批弹窗

安全不建立在“用户每次都会认真点确认”上。HarnessAMS 的做法是：PDK 硬隔离（装配层是唯一触碰 PDK 的通道）、常开红线（不依赖配置档位）、工作区沙箱、删除进回收站。**读取面保持开放、凭据文件例外**——读取 SSH 配置、主机信息、项目文件有助于 Agent 搭建环境，用户如果愿意可以自己限制得更严；明文凭据文件 `~/.dsh/dsh-ssh.json` 例外：含该字符串的命令或路径一律拒绝，主机事实走 dsh-ssh 面板；**执行面常开红线**——禁止用 bash/pwsh/`local_exec` 直接发起 ssh，避免用任意身份登录，也避免出问题时绕路硬试、浪费时间。

### 1.6 人在回路是必要的

目标用户是具备基本编码能力的 IC 工程师，不是软件开发者，也不是完全不用写代码的人。一句话生成电路不是现阶段的目标：全新设计在开始阶段信息必然不足，模型给不出足够精细的指示；把执行抽出来之后，思考与决策反而成为真正的卡点。HarnessAMS 接管的是“执行”这一段的重复劳动，判断仍在人。

### 1.7 单一入口、插件复用

两个插件加一个 suite：装一次、配一次、升级一次。SSH 用 dsh-ssh 的连接池与主机管理，不重复造轮子；报告、进度卡片、会话、权限都复用宿主能力。单一入口的好处是好装、功能复用、迁移稳定——换模型或换宿主版本时，只需要动 Harness 层。

## 2. 具体做了什么

### 2.1 插件与 suite

| 插件 | 角色 | 工具/技能 |
|---|---|---|
| HarnessAMS（顶层） | 界面、项目配置、扫描通道、自动化 | 9 工具＋5 技能 |
| HarnessAMS-SmartAnaSim | 仿真工具集（纯工具独立可用） | 7 工具＋1 技能 |
| @linxin666/dsh-ssh | 远程连接、主机管理、交互终端 | 运行时依赖，不随 suite 安装 |
| dsh-harnessams-suite | 聚合 bundle（纯 patch 包） | 一次装齐两个第一方插件 |

HarnessAMS 的 9 个工具：`batch_submit`（local/ssh/lsf 三调度）、`batch_poll`（监控/取回）、`gen_sweep_report`、`register_report`、`harnessams_selfcheck`、`safe_trash`、`config_automation`、`run_automation`、`local_exec`。5 个技能：`batch-sweep`（通用扫描方法）、`cluster-setup`（集群工具链核验/覆盖）、`dca-cell-design`、`dca-cascade-analysis`、`automation`（自动化任务列表）。

SmartAnaSim 的 7 个工具：`spectre_pre_check`、`snp_guide`/`snp_read`/`snp_extract`、`gen_vsch_import`/`gen_vsch_export`、`post_check`。1 个技能：`smart-spectre`（根页＋`spectre-cli`/`spectre-grammar`/`virtuoso-import`/`virtuoso-export` 四伴页）。

### 2.2 扫描通道

扫描从一个手写的运行目录开始：`template*.scs`＋`sweep_config.json`。`batch_submit` 在提交前自动跑同一套网表预检，然后把 worker 发到三种调度之一：

- `local`：集群内由 DSH 宿主自己跑；集群外直接在登录节点（远程单机）上运行——与 `ssh` 同一个 detached 启动，无队列、无第二跳；
- `ssh`：在 dsh-ssh 的节点上以 detached 方式启动；
- `lsf`：走 `bsub`/`bjobs`，默认调度。

三种调度共用一份 submit 契约：提交是快速启动（staging、启动 worker、核对启动标记、写 `.batch_job.json`、返回非终态），监控统一走 `batch_poll`。`batch_poll` 支持有界阻塞等待，终态自动取回轻量结果文件；会话里的进度卡片按批次计数与逐点状态刷新。扫描结果由 `gen_sweep_report` 渲染成 HTML 报告，`register_report` 可以把任意已有本地 HTML 挂到当前会话，报告面板支持内嵌、硬刷新、按修改时间自动重载与本地打开。

`harnessams_selfcheck` 是一条自检链：机器、连接、环境、权限、工具、计算六段，用理想 RC 低通/高通测试台（3×3 参数网格，不碰 PDK）走完整条流水线；没有仿真器时用内置的解析黄金数据回放。自检会测出 worker 的解释器与 Spectre 路径，并自动钉到项目配置里；失败时自动起一个诊断会话，把证据留在运行目录里。

### 2.3 项目与会话配置

一个项目就是一个 DSH 工作区。项目状态集中在 `<项目>/.harnessams/`：`workspace_config.json` 保存安装事实与设置（工作环境、运行模式、机器、远端根、调度器、仿真器、计算脚本、工具链钉），`sessions.json` 按会话保存仪表盘报告与确认后的检查参数，自检运行目录在 `selfcheck/<runId>/`。检查参数走三级链：内置缺省←项目 `check_params.json`←会话确认表；子代理沿父会话上溯，报告与检查表落在用户可见会话的条目里。

`AGENTS.md` 的项目配置块是模型可见的配置面：核心约束、插件实测的设置快照、Node/Python 绝对路径、最近一次自检的 id/时间/结论、远端路径、推荐工作流表。插件写的是外部写入，不挂 watcher；配置块在下一次会话或下一次第一方文件调用时作为追加指令增量到达，前缀缓存不被破坏。

### 2.4 自动化任务

`config_automation`/`run_automation` 管理项目里的任务列表：任务档在 `.harnessams/automation.json`，命令库是同目录 `automation/*.txt` 的共享文件。任务有两种模式：`remote` 在指定机器上跑 shell 脚本；`local` 每行一次工具调用，走 `ctx.tools` 的注册面，不套 ssh 壳。`local_exec` 是自动化通道内的本机命令工具（一条命令、官方 shell 缝、项目为 cwd、有超时与输出上限；模型直呼会被拒），命令同样受常开红线约束。

运行状态保存在插件进程内存里（不落盘、宿主重启清零）：空/运行中/成功/失败/中止；点击状态列可以取回完整结果，逐条回显 ok/exit/output。命令文件超过 50 行会告警，建议把重内容上传到服务器按路径引用。新项目默认种一个“清空垃圾桶”的本地示例任务。`safe_trash` 提供回收站式删除：可恢复、可清空，默认不销毁。

### 2.5 UI

插件把自己注入 DSH Web 客户端，不另开页面：

- **控制台页**：DSH 官方设置页的行式观感，两节——核心配置（工作环境开关，经确认后写单个 `cluster_env` 键）与显示设置（会话工具卡片开关、自检新鲜度窗口）。
- **项目总览**：项目设置、自检、自动化子页；设置表按运行模式/仿真器级联显示列，确认后一次写入。
- **会话仪表盘**：报告面板（内嵌 iframe、硬刷新、自动重载、本地打开）、报告图开关、按会话的检查参数表。
- **工具卡片**：`batch_poll` 注册 `tool.call.toolview`，显示状态徽标、进度条、成功/失败/待定计数与项目级批次汇总；首帧来自本地 job 文件的 0/N，终态补逐点摘要。

### 2.6 demo 与正式版计划

**ATT 局部级联**：从 dsh-ssh 配置连接开始，跑自检，批量仿真，跨数据点做计算，最后出级联报告。局部 4bit 级联已跑通；单点约 10 秒，360 点串起来约 1 小时——这个量级账算得过来，但 360 全量没有跑，因为局部已经证明了流程，全量只是把同一件事重复 360 次。ATT 的泛化只改网表：换器件、换顺序、调整连接，都不需要新建 cell 或改原理图。

**Calibre 三模式（正式版计划）**：预览版暂不支持 Calibre/EMX。正式版的设想是一次导出网表/GDS，默认跑 R、C+CC、R+C+CC 三种提取模式，避免每种模式重复提取；比较寄生主导项，给后续优化一个方向。届时走自动化任务列表编排，细节与具体数值以实跑产物为准。

### 2.7 安装与快速开始

预览版请用 GitHub 直装（需要 DSH 0.2.3 及以上、Node.js 24.22.3，另需 pnpm：`npm i -g pnpm`）：

```powershell
dsh plugin --profile web add --save-exact @linxin666/dsh-ssh@0.4.22
dsh plugin --profile web add https://github.com/THUjry/HarnessAMS#path:src https://github.com/THUjry/dsh-harnessams-SmartAnaSim
dsh --profile web
```

装 dsh-ssh 时若提示构建脚本被拦截，选择“允许这些脚本并重试”。也可以装聚合包 `dsh-harnessams-suite` 一次装齐；npm 包发布后改用 `dsh-harnessams`/`dsh-harnessams-smart-ana-sim`/`dsh-harnessams-suite`。开发期用 dev-mount：`dsh --profile web --patch <path-to>\cordis.yml --port 3080 --no-open`。宿主版本按 `docs/compatibility.md` 钉；换版前先看根项目的 `docs/项目依赖关系与升级检查` 消费契约。

## 3. 安全边界

### 3.1 PDK 硬隔离

装配层是唯一触碰 PDK 的通道；模型只操作网表与仿真结果，不直接读模型库。`read`/`ssh_download` 的路径含 PDK 字符串、`local_exec` 的命令含 PDK 字符串，都会被 pre-execute 规则拒绝。模型段与仿真器设置只从用户提供的仿真日志/include 行里来；没有跑过的工艺，先要一份最小无参数仿真的日志。

### 3.2 常开红线：读取面与执行面

- **读取面开放、凭据文件例外**：读取 SSH 配置、主机信息、项目文件有助于 Agent 搭建环境，用户如果愿意可以在自己的环境里限制得更严；唯一按字符串拦下的读取是明文凭据文件 `dsh-ssh.json`——含该字符串的命令或路径（bash/pwsh/local_exec/ssh_exec 命令，read/ssh_upload/ssh_download 路径）一律拒绝，主机事实走 dsh-ssh 面板而不是读原文。
- **执行面常开红线**：`bash`/`pwsh`/`local_exec` 的命令里出现独立 ssh token 即拒绝。理由有两条：避免用任意身份登录；避免出问题时绕路硬试、把时间浪费在试错上。远程执行走 `ssh_exec`、`batch_submit` 这些工具，身份、主机、超时、输出都有明确边界。

红线是 pre-execute 层的常开规则，不依赖配置档位，也没有“关掉红线”的开关；它与工作区沙箱、answerer 白名单是两套独立机制，同时生效。它们都是门槛不是边界：同 uid 的蓄意绕过拦不住（字符串门可被 glob/拼接混淆绕开），SSH 侧也做不到本质安全——同 uid 即同身份，协议里没有“调用者身份、作用域、时效”；唯一的硬边界是凭据与网络地址解耦（专用账号＋密钥制＋VPN/bastion），这也是 HarnessAMS 建议用受限账号、优先密钥、按环境收紧的原因。

### 3.3 沙箱、回收站与审计

工作区走 `workspace-write` 硬沙箱；删除默认进回收站（`safe_trash`，可恢复/清空），不直接销毁；扫描结果逐点落盘，中断或崩溃时已得到的结果不丢。所有工具调用、命令、结果都可审计、可复原——这是选择开源 Harness 的主要原因之一。

### 3.4 不承诺绝对安全

开源项目的模型能看到全部源码，无法实现绝对安全。HarnessAMS 做的是把最危险的路径默认关死，把边界写清楚，把凭据留在 dsh-ssh 里（优先密钥；密码在 `~/.dsh/dsh-ssh.json` 明文存储、权限 0600；当前版本没有 host-key 校验，建议用受限账号＋密钥）。用户仍需要按自己的环境做更严格的限制。

## 4. 开发计划

### 4.1 预览版

预览版先发两个插件＋suite：功能冻结、测试基线 228/228、文档齐全；npm 包后续再发。选择先发预览版，是因为 DSH 已支持 GitHub 安装，不需要一版一版升 npm；先把半成品共享出来，收集真实工程里的问题。

### 4.2 后仿插件（SmartPostLayout）

下一步是后仿：GDS 拼接、DRC/LVS/PEX 编排、寄生反提对比。目标是把最繁琐的后仿链条一键化：dummy 脚本先跑、GDS 层拼接、DRC 报告里删掉可 waive 项、LVS 并行启动、PEX 额外二极管按 rule 过滤、不落 dspf view 而是直接改网表跑仿真；同时提供 R、C+CC、R+C+CC 的对比，比较 R 主导与 C 主导场景。

### 4.3 对齐插件（aligner）

更远一步是多层次对齐：Idea（规格/架构）、Implementation（电路/网表）、Instance（例化/仿真配置）三层描述的一致性检查，demo 用 RO-PLL。目标是让“设计意图—实现—实例”之间的不一致能被自动捕获。

### 4.4 远程与宿主适配

- `dsh-ssh-helper`：无感远程操作，减少手工配置主机与路径；
- DSH 0.2.3 适配：Node 24.22.3、插件注册与工具更新面跟进；
- 启动速度、引导流程、项目 README、`HarnessAMS-intro` 技能；
- npm 页面与发布流程。

### 4.5 文档与引导

- `docs/plugin-index.md`：插件索引、依赖、权限边界、已验证 DSH 版本；
- `docs/compatibility.md`：DSH 版本 × 插件版本兼容矩阵；
- `docs/decisions.md`：决策清单（只写现在成立什么）；
- `CHANGELOG.md`/`SECURITY.md`/`PUBLISH.md`：发布记录、安全边界、发布 runbook；
- 每个插件仓另有自己的 README 与 AGENTS.md。

## 5. 文档指针

- 插件索引：`docs/plugin-index.md`
- 兼容矩阵：`docs/compatibility.md`
- 决策清单：`docs/decisions.md`
- 发布/安全/变更：`CHANGELOG.md`、`SECURITY.md`、`PUBLISH.md`
- 根项目（HarnessAMSproject）文档：`AGENTS.md`、`docs/项目与目录.md`、`docs/项目依赖关系与升级检查.md`

## License

[MIT](LICENSE)
