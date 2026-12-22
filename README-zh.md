![HarnessAMS：工程师坐在车厢里，机器人驾车，两匹马 —— LLM 与 EDA TOOLS —— 出力拉车](docs/images/cover.png)

# HarnessAMS

**中文** | [English](README.md)

<!-- 简介＝插件 locale 的 meta.description（`src/locale/zh.json`）原文，逐字对齐；改文案先改 locale。 -->
**简介**：HarnessAMS实现了一套原生Agentic的AMS设计工作流。核心是将各个EDA工具进行CLI化改造，在原有工作流之外并行操作。将检查、批量提交、监控、取回、报告等确定性环节做成工具，各环节之间由智能体自由编排，通过注册常开安全红线的方式对智能体加以约束。提供了GUI操作界面、html报告、工作流自动化和自检等用户友好的功能。工具与技能面随工作流持续扩展；面向仿真器的一半在 SmartAnaSim。

## 关联文档

| 文档 | 内容 |
|---|---|
| `docs/dependenciesIntro.md` | 依赖组件介绍：DSH 宿主（一切皆插件、Profile/Bundle/Patch、审批与沙箱）、dsh-ssh 远程通道（主机、跳板、连接池）、Windows 工作区权限、SmartAnaSim 分工 |
| `docs/plugin-index.md` | 插件索引：包、row id、依赖、权限边界、已验证 DSH 版本 |
| `docs/compatibility.md` | 兼容矩阵：DSH 版本 × 插件版本 |
| `docs/decisions.md` | 决策与取舍（现行结论，含被替换前的沿革） |
| `CHANGELOG.md` | 变更记录 |
| `PUBLISH.md` | 发布 runbook 与打包检查 |
| `SECURITY.md` | 安全策略与漏洞报告口径 |
| [SmartAnaSim 仓 README](https://github.com/THUjry/dsh-harnessams-SmartAnaSim/blob/main/README-zh.md) | 仿真工具集：预检规则、S 参数、Virtuoso 往返、脚本接口 |

## 1. 设计哲学

### 1.1 起点：老版本 Virtuoso 不适配 Agent

新出的 Agent 驱动模拟设计平台效果还不尽如人意，远没到“一句话生成电路”的程度，但已足以把现有工作流大幅提速。问题是 Virtuoso 26 这类“新车”要钱、要时间、要重新学一遍，多数团队短期内仍得用 IC618 这类“老车”做设计。让 Agent 直接替人操作老版本 Virtuoso，又会撞上五道墙：

- **交互只能串行。** 经 IPC 控制 CIW 的 SKILL 脚本只能串行执行，遇到长任务就卡住整个界面。
- **人机冲突。** SKILL 脚本会和人抢焦点窗口；开两个 Virtuoso 又容易竞争文件锁。
- **没有权限边界。** Virtuoso 不传递调用者信息、不能内置审批，Agent 拿到的权限和用户本人一样。
- **大模型不擅长图形操作。** 图形类任务上，模型仍难以稳定超过工程师 + GUI。
- **cell name 承载索引功能。** 改名要走“解锁-重命名-全局替换-保存”，低效且容易文件互锁，结果只能用 `_v0p4` 这种纯版本号。

但至少在未来一年内，最终设计仍需人工检查，交付物必然是可编辑、可阅读的 `.oa` 设计库；而读写 `.oa` 要经 EDA 软件授权，再叠加 Cadence 的定制参数，实际上绕不开 Virtuoso。

HarnessAMS 的出发点是：**尽可能多地把点工具 CLI 化，由 Agent 在 Virtuoso 外部自主编排；原理图与版图编辑仍留在 Virtuoso 里。** 这样 Agent 既不受老版本功能限制，也不占用原理图 license。它不追求 Agent 能力上限的飞跃，而是把工具面打磨成一把对 Agent 更顺手、更高效的“电动螺丝刀”。

需要说清的是，这**不是把原有 EDA 平台自动化**——不是用脚本模拟点击 GUI、给 Virtuoso 包一层“自动化外壳”；那种做法受限于平台本身的串行交互与权限模型，也拿不到可复现的中间产物。本项目做的是 **agentic-native 改造**：按 Agent 的消费方式重新设计工具面——确定性环节工具化（检查、提交、监控、取回、报告）、失败语义显式、批量任务后台化、危险路径前置拦截——原有 GUI 只服务人。网表、脚本与报告都是可读、可 diff 的纯文本，整个流程在 Virtuoso 之外可完整复现。

### 1.2 四个核心组件

项目的四个核心组件是：**DeepSeek Harness（DSH）基座**、**EDA 接口 SmartAnaSim（SAS）**、**工作流与 UI HarnessAMS（HA）**，以及第三方开发的 **dsh-ssh**。

DSH 是 DeepSeek 开源的 LLM Harness，设计上“一切皆插件”：宿主只保留很小的核心，工具、技能、界面、存储、远程连接都通过插件注册与组合，**用户插件与原生功能同权**。因此自研部分可以很小——会话、工具注册、技能、WebUI、权限这些核心能力官方已经解决，只需在稳定接口上接入自己的东西。浏览器即界面，Windows/macOS/Linux/鸿蒙都能用。

在 DSH 的平台能力之外，HarnessAMS 把 EDA 能力注册成工具面：**HA 顶层插件**管界面、项目、扫描与工作流自动化；**SAS** 管网表预检、S 参数、Virtuoso 往返与数据诊断。两个插件可以单独用，也可以用一个 suite 装齐。确定性的检查、提交、轮询、取回、解析、报告都做成工具或脚本，模型负责流程编排、错误诊断与跨数据点分析；重要决策由人来做，决策之后由 Agent 自主执行。批量任务在后台跑并轮询回报进度，模型不必在前台 `sleep` 傻等，扫描点还能拆到多台机器。

三个依赖各自承担什么、HarnessAMS 怎么消费它们、部署时要配哪些面（主机与跳板、连接池语义、Windows 工作区权限），见 [`docs/dependenciesIntro.md`](docs/dependenciesIntro.md)。

### 1.3 核心判断

**Harness 是主体，EDA 工具是执行面。** 模型以月为单位更新，EDA 工具则多年稳定。把适配做在 Harness 层，模型升级就是能力升级；EDA 侧只维护一层薄工具面，不把业务逻辑埋进仿真器或 GUI 的私有状态里。

**GUI 的底层是命令，Agent 直接操作命令与网表。** ADE、Calibre 这类 GUI 的点击最终都会翻译成一条很长的命令；GUI 只是把“工作流编排”和“工具调用”绑在人的手上。HarnessAMS 把这两件事拆开：编排交给模型与技能，执行交给工具与脚本。网表可读、可 diff、可复现，适合 Agent 与人共同复核。

**确定性的交给代码，灵活性的留给模型。** 检查、调度、解析、渲染是确定性的，写成代码；方案取舍、错误诊断、跨数据点分析是灵活性的，交给模型。这条分界决定了工具面的形状：预检是纯 JS 检查引擎，提交是确定性通道，报告渲染是纯 JS——模型不需要“记住”这些规则，也不会因上下文波动漏掉检查。

**检查前置，但不把任务边界框死。** 网表在提交前先过预检：格式、扫描参数、理想 R/C/L 值域、乘数门、保留字与标识符、模板长度门，都在装配层拦截。确有需要时留 `no_pre_check` 逃生门——先看失败原因、人工复核，再放行；温度没写只给 warning，worker 自动填 27 ℃。同一份预检内置在 `batch_submit` 里（§5.3），工具描述不引导“先跑一遍检查”。

**人在回路，单一入口。** 目标用户是具备基本编码能力的 IC 工程师——不是软件开发者，也不是完全不用写代码的人。一句话生成电路不是现阶段的目标：全新设计在起步阶段信息必然不足，模型给不出足够精细的指示；把执行抽出来之后，思考与决策反而成为真正的卡点。HarnessAMS 接管的是“执行”这一段的重复劳动，判断仍在人。交付形态也据此收敛：两个插件加一个 suite，装一次、配一次、升级一次；SSH 用 dsh-ssh 的连接池与主机管理，报告、进度卡片、会话、权限都复用宿主能力。

这些取舍的完整结论、被替换前的沿革与代价，见 [`docs/decisions.md`](docs/decisions.md)。

### 1.4 概念对齐

传统 EDA 流程按“任务”组织——一个 corner 一个目录、一次尝试一份记录、一个人一个会话。Harness 里不再这样切：**一个会话可以连续做多个 task**，task 不再是独立实体（本仓已退役这个概念），只是会话里的一段工具调用与产物。组织单位变成「项目 → 设计文件夹 → 批次／设计点 → 报告」。

传统概念落在 Harness 里的位置：

| 传统设计流程里的东西 | Harness 内的对应 | 要点 |
|---|---|---|
| 设计项目 / 工程目录 | **项目 ＝ DSH 工作区** | 磁盘上是 `<project>/`，宿主侧是注册的工作区；根下只放 `.harnessams/`、`AGENTS.md` 与设计文件夹，没有“子工作区”，`project` 参数与调用会话的映射解析到同一层 |
| 一套设计（cell / 电路） | **设计文件夹** | 一个设计一个文件夹：运行目录直接在它下面，另有 `RawResults/`、`SimResults/`、`Figs/` 与报告 HTML |
| 一次仿真任务（task） | **会话里的一段工具调用** | 没有独立实体，可以连续做多个；状态不按任务键，按会话键 |
| 实验记录 / 工作日志 | **会话** | 唯一的工作单元：报告、检查参数、自动化条目都挂在会话上；子代理沿父链上溯到最顶层用户可见会话，委派运行的报告因此登记在你看到的会话里 |
| 参数扫描表 / corner 列表 | **运行目录**：`template*.scs`＋`sweep_config.json` | 参数网格的唯一契约；总点数超过会话的 `max_points_per_scan`（缺省 100）必须在铺底与上传之前拆批 |
| 一次提交 / 一批作业 | **批次** `Sim<N>_<YYYYMMDD>_batch<M>` | 调度、监控与取回的单位；批目录缺省在 `<remote_root>/RawResults` 下取下一个空闲名 |
| 一个参数组合的结果 | **设计点** | 报告里的一条曲线＝一个设计点；同报的曲线与 Smith 图共享联动 |
| 结果目录 / 数据归档 | **`RawResults/`（原始）＋ `SimResults/`（紧凑）** | 原始 psf/sp 与深度分析留在执行主机，只有轻量结果文件回本地，数据不进上下文 |
| 仿真报表 | **HTML 报告 ＋ 会话仪表盘登记** | 每份报告独占自己的数据目录，两份报告不会互相覆盖数据 |
| 环境脚本 / 初始化配置 | **项目设置 ＋ `AGENTS.md` 受管块** | 存储按范围分三类：全局 `~/.dsh/harnessams.json`、插件内部 `<project>/.harnessams/`、全项目共用的 `AGENTS.md`；读宽松、写严格 |

Harness 自身的词汇：

| 概念 | 含义 |
|---|---|
| Harness（驾驭层） | 承载模型、工具、会话与权限的运行时；本项目＝DSH |
| 插件 | 向宿主注册工具/技能/界面/路由的 npm 包；HA 与 SAS 都是 |
| 工具（tool） | 模型可调用的确定性函数，有 schema 与明确的失败语义 |
| 技能（skill） | 按需加载的说明书，不执行、不注册能力；正文经宿主 `skill` 工具取 |
| 常开红线 | pre-execute 层的硬规则，无档位、无逃生口 |
| 逃生门 | `no_pre_check` 这类显式豁免参数，用前须人工复核 |

## 2. 安装与环境要求

### 环境要求

- **本机**：Python 3；Node.js 与 Git；pnpm 与 DSH（宿主钉 `0.3.0-rc.4`）。
- **集群侧**：可 SSH 连接；有 Spectre 及其 license；有 Python 3。
- **集群内运行 DSH** 需要 glibc ≥ 2.28：老的 CentOS 7 不行，至少要 CentOS 8 / RHEL 8 及以上；不升级系统时单独升级 glibc 也是选项。

### 安装

npm 包尚未发布，预览版插件通过 GitHub 直装。下面四步以 Windows 为例；已装好 Python / Node.js / Git / DSH 的机器可以直接跳到对应步骤。

**Step 0 · 确认 Python**：在终端里执行 `python`，确认 PATH 里的 `python` 指向可用的 Python 3 解释器。

**Step 1 · 安装 Node.js 与 Git**：从官网下载安装；或者用管理员终端：

```powershell
winget install --id OpenJS.NodeJS.24 -e --accept-source-agreements --accept-package-agreements
winget install --id Git.Git -e -s winget --accept-package-agreements --accept-source-agreements
```

**Step 2 · 装 pnpm 与 DSH**：另开一个管理员终端：

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned   # 脚本执行被策略拦住时才需要
npm i -g pnpm
npm i -g @deepseek-ai/dsh@0.3.0-rc.4
```

**Step 3 · 启动 DSH，在插件页添加插件**：再开一个终端：

```powershell
dsh --profile web
```

DSH 启动后（跳过登录），点插件页右上角的「添加插件」，依次输入下面三条：

```
@linxin666/dsh-ssh@0.4.29
https://github.com/THUjry/dsh-harnessams-SmartAnaSim
https://github.com/THUjry/HarnessAMS#path:src
```

安装 dsh-ssh 时会弹出脚本执行警告，选择「允许这些脚本并重试」。三条装完，确认下方三个插件都处于开启状态。

**运行中注意**：

- DSH 启动耗时约 10 秒，期间浏览器没反应是正常的。
- 浏览器网页只是壳：只要启动 DSH 的进程还在，关掉网页不会中止正在跑的流程，重新打开就能接着看。
- 千万不要关掉启动 DSH 的那个 PowerShell 窗口——窗口关闭等于 DSH 退出，正在进行的任务与后台作业会一起中断。

## 3. 插件分工

### 3.1 HarnessAMS：界面与工作流

| 功能块 | 做什么 | 对应工具 / 技能 |
|---|---|---|
| 扫描通道 | 运行目录的快速启动与监控：`local` / `ssh` / `lsf` 三调度，提交前自动跑网表预检；模型调用的远程提交是后台任务，前台立即返回类型化句柄；`batch_poll` 为带预算的前台等待（批内首败单独通知、终态随后） | `batch_submit`、`batch_poll` |
| 报告 | 吃模型写的 spec JSON，出 HTML 报告（曲线图、Smith 圆图、数据表、辅助图、Ctrl 多选、可选 PNG）并登记到会话仪表盘；也可把任意已有本地 HTML 挂上去 | `gen_sweep_report`、`register_report` |
| 项目自检 | 机器、连接、环境、权限、工具、计算六段，用理想 RC 测试台（3×3 网格、不碰 PDK）走完整条流水线，全程无 LLM；没有仿真器时回放内置黄金数据。也是项目设置的唯一写入面 | `harnessams_selfcheck` |
| 工作流自动化 | 任务档在 `.harnessams/automation.json`，命令库是同目录 `automation/*.txt`；`remote` 在指定机器跑 shell，`local` 每行一次工具调用、本机命令走 `local_exec` | `config_automation`、`run_automation`、`local_exec` |
| 回收站 | 移入、列出、恢复、清除与清空；默认不销毁 | `safe_trash` |
| 界面 | 控制台页（工作环境开关、显示设置）、项目总览（设置与自检）、会话仪表盘（报告面板、按会话检查参数）、`batch_poll` 的实时进度卡片 | 由上述工具承载，无独立工具 |
| 方法 | 通用扫描方法、启用引导、单元设计、级联分析、任务列表用法、Smith 序列计算 | 技能 `batch-sweep`、`harnessams-setup`、`dca-cell-design`、`dca-cascade-analysis`、`automation`、`smith-chart` |

扫描的机制细节（调度与工作环境、终态判定、机器与工具链解析）在 [`docs/dependenciesIntro.md`](docs/dependenciesIntro.md) 与本仓技能页里；Windows 新建工作区报 `windows-acl workspace grant failed (Win32 5)` 的处置也在那里。

### 3.2 SmartAnaSim：仿真工具集

| 功能块 | 做什么 | 对应工具 / 技能 |
|---|---|---|
| 网表预检 | 纯 JS 检查，不执行、不写盘：格式、扫描参数、理想 R/C/L 值域、乘数门、保留字与标识符、模板长度门 | `spectre_pre_check` |
| S 参数 | 先转换后提取：Touchstone / psfascii / params CSV → 逐频 S/Z/Y 曲线 CSV＋摘要；再从那份 CSV 提取变压器、电感、传输线、耦合线参数 | `snp_read`、`snp_extract` |
| Virtuoso 往返 | 只拼装可运行的命令/SKILL 文本，不执行、不落盘；失败时把原文粘进已开 CIW 作为回退 | `gen_vsch_import`、`gen_vsch_export` |
| 运行后诊断 | 收集式数据完整性扫描，分类出报告，不修数据 | `post_check` |
| 脚本面 | 扫描 worker 与 psfascii 解析器用普通 Python 直接跑，数据不搬进上下文 | `scripts/spectre/*.py` |
| 配置技能 | 根页＋六个伴页：CLI 用法、语法与保留字、导入导出配方、PCell CDF 调用、ADE setup 直读 | 技能 `smart-spectre` |

它不依赖本仓、工具独立可用；本仓只在提交扫描时消费它分发的 worker 脚本。工具规则、脚本接口与技能页见 [该仓 README](https://github.com/THUjry/dsh-harnessams-SmartAnaSim/blob/main/README-zh.md)。

### 3.3 依赖

DSH 是宿主；dsh-ssh 提供远程连接，运行时经工具壳消费（不是包依赖）；聚合包 `dsh-harnessams-suite` 可一条命令装齐两个第一方插件（纯 patch 包，dsh-ssh 刻意不在其中）。三者关系与配置面见 [`docs/dependenciesIntro.md`](docs/dependenciesIntro.md)。

## 4. 安全边界

对权限（SSH）与数据（PDK）两道安全面，本项目做了三层围栏：

| 围栏 | SSH 权限限制 | PDK 保密 |
|---|---|---|
| 系统提示词 | 身份与主机只留在 dsh-ssh 里，不裸连 | 只 include 用户给定的模型段，不读 PDK 目录 |
| 工具引导 | 远程执行走 dsh-ssh，模型只看到别名，看不到真实配置 | 模型只操作仿真结果；装配层是唯一 PDK 通道 |
| 安全规则 | `bash`/`pwsh`/`local_exec` 里的裸 ssh token 拒；含 `dsh-ssh.json` 字符串的命令与路径一律拒 | `read`/`ssh_download`/`local_exec` 带 PDK 字符串拒 |

利用 DSH 的平权能力，HA 作为第三方插件也能改系统提示词：Agent 看到任何用户消息之前，先看到插件的安全要求。安全规则则硬编码在 `src/core/safetyrules.js`，挂在执行前的拦截层（pre-execute），不依赖配置档位——即使包内源码被 Agent 篡改，本次会话也绕不开，须等 DSH 重启后才可能成为漏洞。

常开红线完整表（无分档、无逃生口，拒绝理由是模型可见的工具结果）：

| 情形 | 判定 |
|---|---|
| `bash` / `pwsh` / `local_exec` 命令里出现独立 `ssh` token（大小写不敏感，认 `ssh.exe` 与全路径形式；`dsh-ssh`、`ssh-keygen`、`sshpass`、`ssh_exec` 不误伤） | 拒绝 |
| `read` 路径、`ssh_download` 路径、`local_exec` 命令里含 PDK 字符串 | 拒绝 |
| 任何命令（`bash` / `pwsh` / `local_exec` / `ssh_exec`）或任何路径（`read` / `ssh_upload` / `ssh_download`）里含 `dsh-ssh.json` 字符串 | 拒绝 |
| `bash` / `pwsh` / `ssh_exec` 命令里含 PDK 字符串 | 交 `ctx.approval` 一次性审批；没有审批应答者（服务端插件调用）或审批策略为 `never` 时，确定性落拒并带理由 |

其余边界：

- **远程连接完全交给 @linxin666/dsh-ssh。** 凭据、认证与连接处理都在 dsh-ssh 内（`~/.dsh/dsh-ssh.json`，明文 0600；不做 host-key 校验——优先密钥、受限账号与网络层访问控制），本插件不读、不存、不传凭据。主机、跳板与连接池语义见 [依赖组件介绍](docs/dependenciesIntro.md)。
- **删除默认不销毁。** 破坏性操作把路径移进项目回收站（`safe_trash`）；元数据写失败会回滚，且只删空目录。
- **报告查看跑在插件自己的监听上**，不在 DSH web 服务器里：每进程随机 token 领在报告 URL 最前，报告文档带 `Content-Security-Policy: sandbox allow-scripts`（不透明 origin，脚本够不到 cookie 与路由），监听只应答 GET/HEAD。
- **不承诺绝对安全。** 开源项目的模型能看到全部源码，做不到绝对安全。关于电路知识本身的保护同样不是保密承诺：上下文里必然包含全部过程与设计结果，风险取决于用法——只有写明了操作逻辑的数据（网表、脚本、报告、失败分析）才可能被模型学去。OpenSSH 侧的硬边界也不是本项目能给的：同 uid 即同身份，真正的边界是把凭据与网络地址解耦（专用账号＋密钥＋VPN/堡垒机）。用户仍需要按自己的环境做更严格的限制。

### 支持的版本

| 版本 | 是否支持 |
|---|---|
| 0.1.x（预览） | 是 |

漏洞请使用本仓的 GitHub 私密报告（Security ▸ Report a vulnerability）。

## 5. 引用（Citation）

如在学术工作中使用 HarnessAMS，请引用：

```bibtex
@software{jiang2026harnessams,
  title   = {HarnessAMS: A Native Agentic AMS Design Workflow},
  author  = {Jiang, Ruiyang and Jia, Haikun},
  year    = {2026},
  url     = {https://github.com/THUjry/HarnessAMS},
  note    = {School of Electrical and Information Engineering, Tsinghua University; MIT License}
}
```

**作者单位：** School of Electrical and Information Engineering, Tsinghua University。

**Contact:** [jiangruiyang@bupt.cn](mailto:jiangruiyang@bupt.cn)

许可证：[MIT](LICENSE)
