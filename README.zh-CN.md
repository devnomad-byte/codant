<p align="center">
  <img src="./scripts/windows-distribution/branding/army-ant.png" width="170" alt="码蚁吉祥物，一只举着代码卡片的红色卡通蚂蚁">
</p>

<h1 align="center">Codant · 码蚁</h1>

<p align="center"><strong>一个让蚁群协作完成代码任务的本地群智能体系统。</strong></p>

<p align="center">
  <a href="https://github.com/devnomad-byte/codant/stargazers">★ GitHub 星标 0</a>
</p>

<!-- 仓库公开后，把上方的星标快照文字换成实时徽章。
<img src="https://img.shields.io/github/stars/devnomad-byte/codant?style=social" alt="GitHub 星标">
-->

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="#码蚁的群智能体">群智能体</a> ·
  <a href="#核心设计">核心设计</a> ·
  <a href="#码蚁适合做什么">使用场景</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#架构">架构</a> ·
  <a href="#社区">社区</a> ·
  <a href="https://codantai.org">官网</a>
</p>

## 码蚁的群智能体

**码蚁是一个本地群智能体系统，编码是它的第一项应用。** 你给蚁群一个仓库任务和验收条件，运行时围绕同一项根任务组织工作。每只蚂蚁有自己的角色、执行上下文和工具范围。蚁群共用一棵任务树，在上面记录谁在做什么、发现了什么、哪些成果可以交给下一只蚂蚁接着用。

执行中，蚁群会根据新信息重新组织工作。工蚁碰到不清楚的模块，可以提出一项只读调查。获准通信的同级蚂蚁可以直接把已经找到的文件位置发给侦察蚁。子任务完成或失败时，运行时会把结果记回父任务，并可据此更新影响后续派工的信号。码蚁想验证的就是这种群体行为。每个成员取得的新进展，都可能改变整支蚁群的下一步。

### 蚁群分工

| 蚁种 | 在群体里交付什么 |
| --- | --- |
| **蚁后 Queen** | 启动和注册智能体，协调取消，回收空闲实例。后台通过蚁后管理成员的生命周期。[蚁后运行时](./packages/core/src/ant/queen.ts) |
| **侦察蚁 Scout** | 只读调查代码，把文件位置、实现约束或已有测试交给接续工作的成员。[角色与工具](./packages/core/src/ant/caste.ts) |
| **工蚁 Worker** | 在授权范围内实现改动，也可以把边界明确的工作委派为独立子任务。[委派实现](./packages/core/src/ant/delegate.ts) |
| **兵蚁 Soldier** | 在独立的审查上下文中查看任务与候选差异，交回结构化问题。审查失败或发现严重问题时，可以阻止这份候选通过。[候选审查](./packages/api/src/scout-review.ts) |
| **保育蚁 Nurse** | 执行后台记忆任务，从已结束的会话中提取和合并可复用的知识，供后续工作检索。[记忆调度](./packages/core/src/memory/scheduler.ts) |

### 共享状态与直接通信

任务树是蚁群的共同工作记录。子任务保留根任务和父任务 ID，委派、发现和结果都能追溯到最初的目标。任务卡由具体执行者凭有期限的租约认领。开发者可以在终端查看这棵任务树及其进度和证据。[任务卡结构](./packages/core/src/bus/task.ts) · [子任务准入](./packages/api/src/scout-subtasks.ts)

需要精确交接时，蚂蚁还可以直接发消息。在协作工具开放且权限允许时，智能体可以发现并联系直接父任务、直接子任务或同级成员。消息回执区分了持久受理、实际投递和进入模型请求等阶段，原有工具权限仍由宿主核验。[协作工具](./packages/core/src/ant/collaboration.ts) · [智能体邮箱](./packages/core/src/ant/mailbox.ts)

### 主 Agent 委派与码蚁群智能体的区别

左侧是一种常见的主 Agent 委派流程。主 Agent 派出子任务，接收结果，再决定如何继续。码蚁也由父任务提出委派，同时让共享任务树、本地调度器和成员之间的交接参与协作，让派工能随着任务状态变化。

| 协作环节 | 主 Agent 主导的委派示例 | 码蚁群智能体 |
| --- | --- | --- |
| 谁决定什么时候开工 | 主 Agent 选定子 Agent，发起这项工作。 | 父任务提出蚁种和工作范围。调度器结合当前容量、文件占用、预算和响应阈值，决定派发、排队或拒绝。 |
| 智能体怎么接力 | 子 Agent 把结果交回主 Agent，主 Agent 可以转交给下一个执行者。 | 所有子任务都和共同目标关联。获准的父任务、子任务和同级蚂蚁也能直接传递线索，并查询投递回执。 |
| 一个结果怎样改变下一步 | 主 Agent 读到结果后，决定接下来交给子 Agent 做什么。 | 运行时把结果写回父任务，并可更新线索或疑虑。响应阈值也会按蚁种和任务类型在有界范围内调整，后续派工会读取当时的状态。 |

```mermaid
flowchart LR
    subgraph delegated["主 Agent 主导的一种委派流程"]
        direction TB
        lead["主 Agent 选择并发起工作"]
        helper["子 Agent 执行"]
        summary["结果返回主 Agent"]
        lead --> helper --> summary
        summary -->|"主 Agent 决定下一步"| lead
    end

    subgraph swarm["码蚁群智能体"]
        direction TB
        propose["父任务提出范围明确的子任务"]
        tasks["共享任务树"]
        admit{"调度器读取当前信号<br/>容量、文件范围、预算、阈值"}
        waiting["子任务排队"]
        scout["已派发的侦察蚁<br/>定位代码或测试"]
        worker["已派发的工蚁<br/>准备授权范围内的改动"]
        outcome["子任务完成或失败<br/>分别记录结果"]
        feedback["更新父任务信号和响应阈值"]
        propose --> tasks --> admit
        admit -->|"具备执行条件"| scout
        admit -->|"具备执行条件"| worker
        admit -->|"资源暂时被占用"| waiting
        waiting -->|"资源释放后重新评估"| admit
        scout -.->|"获准通过邮箱交接线索"| worker
        scout --> outcome
        worker --> outcome
        outcome -->|"结果写入记录"| tasks
        outcome --> feedback
        feedback -->|"供后续派工读取"| admit
    end

    classDef state fill:#edf7f3,stroke:#438272,color:#142c26
    classDef step fill:#edf3fc,stroke:#50719d,color:#162b49
    class tasks,outcome,feedback state
    class admit,waiting,scout,worker step
```

例如，侦察蚁可以把找到的测试位置发给正在运行且获准接收的工蚁。另一个需要改动同一份保留文件的子任务会先排队，文件释放后再由调度器评估。侦察任务完成时，还可以在父任务留下线索信号，影响后续派工。[委派请求](./packages/core/src/ant/delegate.ts) · [准入与排队](./packages/api/src/scout-subtasks.ts) · [直接通信](./packages/core/src/ant/collaboration.ts) · [子任务反馈](./packages/api/src/scout-subtask-finalization.ts)

## 核心设计

在源码里，这个闭环从工蚁提出一个有明确范围的子任务开始。宿主根据当前状态决定什么时候让它运行。子任务的结果回到父任务，成为下一轮派工可以使用的信息。

负责父任务的工蚁可以根据调查进展提出范围明确的子任务。调度器根据当时的状态决定派发、排队或拒绝。蚁后管理智能体的生命周期，本地后台持有权威任务状态。模型理解目标并在可用工具的范围内提出工作，运行时按规则判定能否派工与完成。执行中需要多少子任务、哪一个先做，会随任务进展变化。[子任务派发](./packages/api/src/scout-subtasks.ts) · [蚁后生命周期](./packages/core/src/ant/queen.ts)

### 任务卡和信息素

**信息素总线**保存任务卡和信号。信号有类型、来源、强度和有效期。调度器读取父任务当前有效的信号，判断已经提出的子任务能否派发。任务验收需要的证据和仍待处理的阻塞也会留在记录里。

| 信号      | 记录什么                                 |
| --------- | ---------------------------------------- |
| `trail`   | 其他蚂蚁可以沿用的线索或进度。           |
| `intent`  | 正准备执行的动作。                       |
| `doubt`   | 有待核实的判断或不确定之处。             |
| `alarm`   | 需要解决的阻塞。活动告警可以降低并行度。 |
| `success` | 成功的动作或已完成的成果。               |

### 协作结果如何影响下一次派工

1. **任务认领有期限。** 总线发放包含负责人、世代和到期时间的租约。写执行状态时会核对当前租约，接收执行结果时也会核对负责人和租约世代。[任务卡](./packages/core/src/bus/task.ts) · [执行与收尾](./packages/core/src/bus/action-commands.ts)
2. **现场变化会影响调度。** 调度器读取父任务当前的信号。线索提高派工意愿，疑虑降低派工意愿。具体子任务能否启动，还要看容量、文件占用、预算和对应蚁种的响应阈值。活动告警可以压低并行上限，派工结果和原因会留下记录。[生产派发路径](./packages/api/src/scout-subtasks.ts) · [调度规则](./packages/core/src/ant/scheduler.ts)
3. **成果回流到整个任务。** 子任务结束后会向父任务留下结果，并可能沉积线索或疑虑。运行时在有界范围内调整对应蚁种和任务类型的阈值。信号影响会随时间消退，未解决的告警仍会阻止任务完成。[子任务收尾](./packages/api/src/scout-subtask-finalization.ts) · [完成条件](./packages/core/src/bus/lease-commands.ts)

父任务的记录里既有子任务反馈，也有验收证据。只有当前世代通过验收、依赖完成、执行已收束，且本任务及其后代的告警都已处理，任务才会完成。

### 一次从派工到交付的改动

在带验收的改动流程中，运行时可以委派调查和编辑，再汇集候选改动。兵蚁在独立的模型上下文中审查候选，运行时把审查报告和配置的检查结果绑定到同一份候选后再验收。开发者可以在任务视图查看差异和验收证据。[任务入口](./packages/api/src/scout-task-executor.ts) · [审查和检查](./packages/api/src/scout-review.ts)

```mermaid
sequenceDiagram
    actor U as 开发者
    participant D as 本地后台
    participant B as 任务看板
    participant A as 侦察蚁与工蚁
    participant V as 审查与检查

    U->>D: 提交任务和验收要求
    D->>B: 记录任务和范围
    D->>A: 启动负责父任务的工蚁
    A->>B: 认领任务
    opt 父任务委派可独立处理的工作
        D->>A: 执行符合条件的子任务
        A->>B: 记录认领和进度
        A-->>D: 交回发现或候选改动
    end
    D->>V: 审查候选并执行选定检查
    alt 候选满足完成条件
        V-->>D: 返回对应候选的验收证据
        D->>B: 记录结果并收束任务
        D-->>U: 显示改动和验收证据
    else 检查失败或仍有阻塞
        D->>B: 记录失败或阻塞
        D-->>U: 显示待解决的事项
    end
```

想试一项带验收的改动，可以使用你在配置里信任的检查项。假设检查 ID 为 `import-export-tests`，在项目目录运行下面的命令。

```sh
codant hunt --check import-export-tests "修复 CSV 空表头导入失败，保持合法文件的输出不变"
```

用 `/ants <任务 ID>` 看哪些工作已执行、哪些还在等，用 `/ants changes <任务 ID>` 查看记录下来的差异。检查结果与实际送审的那份候选改动对应。

## 码蚁适合做什么

- **调查不熟悉的仓库。** 让码蚁定位某项行为的入口、相关文件和已有测试。用 `plan` 模式开始只读调查。
- **拆开跨文件的改动。** 给任务写清目标和验收条件。写入范围与预算允许时，符合条件的子任务可以并行。在 `/ants` 查看分工、排队原因和结果。
- **在执行中保留人的控制。** 可以将下一条需求排队，也可以给支持指导的运行中对话补充要求。用 `/ants changes <任务 ID>` 查看这一任务记录的差异，用 `/sessions` 回到原会话。

## 快速开始

### 安装发行版

受手头设备和环境限制，这次 **0.0.1** 我先准备了 **Windows 10/11 x64** 和 **Linux x64** 两个安装包。仓库提供 Windows、Linux、macOS 的源码构建入口。其他平台和架构的安装包会在验证后陆续补齐。

- Windows 用户安装 `Codant-Windows-x64.msi`，然后重新打开终端，在项目目录运行 `codant`。
- Linux 用户解压 `codant-linux-x64.tar.gz`，在解压目录运行 `sh install.sh`，按提示设置 PATH。
- Windows x64 上可用 Node.js 22 或更新版本运行 `npm install -g codant`，也可以运行 `pnpm add -g codant@0.0.1`。

[GitHub 发行页](https://github.com/devnomad-byte/codant/releases) · [npm 包](https://www.npmjs.com/package/codant)

### 从源码构建

使用 **Node.js 22.23.4** 和 **pnpm 10.34.5**。先在 Codant 源码根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm codant --version
```

<details>
<summary>从源码构建原生工具</summary>

使用 Rust 1.95.0 和目标平台的构建工具运行 `pnpm build:native`。在 Windows x64 上构建原生组件时，请在可信的 Windows 目录中使用新的源码副本。按清单从 MSI 的安装目录取出四个固定版本的 Git/WASI 输入，把它们放进同一个目录，再让 `CODANT_WINDOWS_GIT_INPUTS` 指向该目录。清单也列出了上游源码归档和校验值。构建后的程序和你要操作的项目应放在不同目录。原生组件就绪后，将 Bun 放到 PATH 上，再用 `pnpm build:binary` 构建独立程序。 [Windows 构建输入清单](./scripts/windows-git-release-inputs.json)

</details>

### 试一项只读调查

在项目目录打开终端，运行 `codant --mode plan`。如果使用源码构建，运行 `node "/absolute/path/to/codant/packages/cli/dist/index.js" --mode plan`，将路径换成实际的源码位置。用 `/model setup` 配置模型提供商和模型之后，可以试试下面的任务。

```text
/task 找出导入和导出命令在哪设置默认编码，列出相关文件和已有测试。
```

| 命令                                 | 用途                                                   |
| ------------------------------------ | ------------------------------------------------------ |
| `/task <目标与验收要求>`             | 提交任务给蚁群。                                       |
| `/ants` 或 `/ants <任务 ID>`         | 查看智能体、子任务和进度。                             |
| `/ants changes <任务 ID>` 或 `/diff` | 查看任务记录的改动或当前工作区的差异。                 |
| `/sessions` 或 `/resume`             | 浏览或恢复会话。                                       |
| `/help`                              | 查看可用命令，包括发送新消息时如何排队或指导当前任务。 |

## 为什么做码蚁

我是个人开发者，做出这个初版花了三个多月。我想验证的是，分工不同的智能体能不能接着彼此留下的线索工作，随着任务进展决定下一步，并把成果和证据留给人检查。

我把这个想法放进一个最小可运行的编码 harness。选择编码，是因为仓库里的文件、差异和测试都能用来核验结果，回头也能看清楚哪一步帮了忙。0.0.1 是第一个跑通这条链路的版本，可靠性、平台适配和日常使用体验还有不少地方要打磨。

每天都有新的 AI 项目出现，码蚁也许很快就会被淹没。能把一个想法做成别人可以下载、运行、挑出问题的东西，对我已经很有意义。有没有人关注，我都会继续维护它，也会继续探索群智能体协作。

## 架构

一个本地后台负责接收会话输入、维护任务队列和推送事件。它通过 SQLite 持久保存共享任务状态，并组装运行时、智能体、模型客户端与沙箱。终端、SDK 和实验性的 VS Code 扩展使用同一个 API。[后台装配](./packages/api/src/default-swarm.ts) · [任务总线](./packages/core/src/bus/bus.ts) · [智能体邮箱](./packages/core/src/ant/mailbox.ts)

```mermaid
flowchart TB
    subgraph clients["客户端"]
        direction LR
        cli["CLI / 终端界面<br/>输入、审批、差异"]
        ide["SDK / VS Code 扩展"]
    end

    subgraph daemon["本地后台"]
        rpc["JSON-RPC API<br/>会话、输入队列、事件"]
        runner["任务运行时与调度器<br/>受理、委派、交接"]
        registry["蚁后与注册表<br/>启动、取消、回收"]
        ants["侦察蚁、工蚁、兵蚁、保育蚁"]
        board["信息素总线<br/>任务关系与执行状态"]
        mail["邮箱<br/>智能体直接通信"]
        check["成果审查与验证<br/>候选差异、选定检查"]
        tool["工作区工具<br/>审批与原生沙箱"]
        disk[("本地持久化<br/>任务、会话、记忆、日志")]

        rpc --> runner
        rpc <--> disk
        runner --> registry
        registry --> ants
        runner <--> board
        ants <--> board
        ants <--> mail
        board <--> disk
        runner --> check
        check --> board
        ants --> tool
        ants --> disk
    end

    cli <--> rpc
    ide <--> rpc
    tool --> workspace["项目与隔离执行目录"]
    ants --> models["已配置的模型端点"]
    ants --> mcp["已授权的 MCP 工具"]

    classDef control fill:#fff1e6,stroke:#b45336,color:#3b2117
    classDef record fill:#edf7f3,stroke:#438272,color:#142c26
    classDef toolpath fill:#edf3fc,stroke:#50719d,color:#162b49
    class rpc,runner,registry,ants control
    class board,mail,disk record
    class tool,check,workspace toolpath
```

| 源码入口                                                                                                   | 职责                                         |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| [CLI 和终端界面](./packages/cli)                                                                           | 命令、任务视图和审批交互。                   |
| [API 装配入口](./packages/api/src/default-swarm.ts)                                                        | 接通后台运行时、持久化、会话队列和事件。     |
| [智能体](./packages/core/src/ant)和[信息素总线](./packages/core/src/bus/bus.ts)                            | 蚁种行为、任务认领、调度和持久任务状态。     |
| [沙箱](./packages/core/src/sandbox)、[模型](./packages/core/src/model)和[记忆](./packages/core/src/memory) | 本地执行边界、模型调用及预算、后台记忆任务。 |

任务状态和会话默认保存在 `~/.codant`，可用 `CODANT_DATA_DIR` 指定其他目录。你配置的模型和外部工具可能收到获准使用的项目上下文。

## 权限

默认使用 `confirm`。进入终端后可以用 `/mode <模式>` 切换，也可以在启动时传入 `--mode <模式>`。

| 模式      | 允许的操作                                                 |
| --------- | ---------------------------------------------------------- |
| `plan`    | 只读分析工作区。                                           |
| `confirm` | 读取工作区，对需要审批的操作请求确认。                     |
| `auto`    | 自动编辑允许的文件，命令遵循审批规则。                     |
| `full`    | 常规操作免逐次确认，同时遵循工作区、命令、沙箱和网络规则。 |

在可信项目中，可用 `codant --mode full` 启动，或在当前会话输入 `/mode full`。用 `/rules list` 查看已保存的命令授权，用 `/rules revoke <ID>` 撤销。屏幕和剪贴板需要单独授权，运行 `/computer help` 可查看选项。

用 `codant sandbox status --offline` 检查原生工具状态。Windows 首次运行 `codant sandbox setup` 时可能需要确认 UAC。

## 社区

欢迎分享问题或建议。反馈时可以附上 Codant 版本、平台和复现步骤。 [GitHub Issues](https://github.com/devnomad-byte/codant/issues)

欢迎有其他平台设备的朋友一起补齐安装包。可以在 Issue 或 PR 中附上系统版本、CPU 架构、源码提交、构建步骤和启动或版本检查结果。如果有编译包，也请附上 SHA-256 校验值。

### 码蚁飞书群

<p align="center">
  <a href="./scripts/windows-distribution/branding/codant.jpg">
    <img src="./scripts/windows-distribution/branding/codant.jpg" width="320" alt="码蚁飞书群邀请二维码">
  </a>
</p>

请用飞书扫码，邀请二维码永久有效。

## 星标趋势

上方星标数于 2026 年 12 月 1 日核对。实时趋势图使用 GitHub 的公开星标数据。

<!-- 仓库公开后显示下方的趋势图。
<a href="https://www.star-history.com/#devnomad-byte/codant&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=devnomad-byte/codant&amp;type=date&amp;theme=dark">
    <img src="https://api.star-history.com/svg?repos=devnomad-byte/codant&amp;type=date" alt="Codant 星标趋势图">
  </picture>
</a>
-->

## 许可证

码蚁使用 [Apache-2.0](./LICENSE)。随包组件的出处和许可证见[第三方许可说明](./THIRD_PARTY_NOTICES.md)。
