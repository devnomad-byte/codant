<p align="center">
  <img src="./scripts/windows-distribution/branding/army-ant.png" width="170" alt="码蚁吉祥物，一只举着代码卡片的红色卡通蚂蚁">
</p>

<h1 align="center">Codant · 码蚁</h1>

<p align="center"><strong>把代码任务交给蚁群，在终端看到每一步分工和改动。</strong></p>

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
  <a href="#快速开始">快速开始</a> ·
  <a href="#蚁群分工">蚁群分工</a> ·
  <a href="#核心设计">核心设计</a> ·
  <a href="#架构">架构</a> ·
  <a href="#社区">社区</a>
</p>

给码蚁一个跨文件的任务，它可以派侦察蚁找出相关代码，再把能独立处理的部分交给工蚁。结果回到同一项任务里，你可以在终端看谁接了哪一部分、遇到了什么阻塞，以及最终改了哪些文件。

- **共享一份任务状态。** 任务卡记录负责人、依赖、进度和成果。智能体留下的线索可以被其他智能体接着用。
- **能并行的工作按边界分开做。** 调度会检查文件是否重叠、蚁群还有多少容量、任务预算是否允许。工蚁可以在独立执行目录里准备改动。
- **交付结果有据可查。** 可以查看子任务、审查意见、选定检查的结果和代码差异。任务执行中也可以排队下一条输入，或发消息指导当前任务。

码蚁是一个探索群智能体协作的个人项目。第一个可运行的实现选在编码场景，因为仓库里的文件、差异和测试能直接检验结果。我们想弄清楚的是，分工、共享线索和成果交接在什么时候能让任务做得更可靠。

## 快速开始

使用 **Node.js 22.23.4** 和 **pnpm 10.34.5**。先在 Codant 源码根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm codant --version
```

在你自己的项目目录打开终端并启动 Codant。用源码构建时，运行 `node "/absolute/path/to/codant/packages/cli/dist/index.js"`，将路径换成实际的 Codant 源码位置。进入终端界面后，用 `/model setup` 配置模型提供商和模型。

模型和原生工具就绪后，可以先用一个只读任务，在自己的仓库里观察分工和结果。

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

### 安装发行版

受手头设备和环境限制，这次 **0.0.1** 我先准备了 **Windows 10/11 x64** 和 **Linux x64** 两个安装包。仓库提供 Windows、Linux、macOS 的源码构建入口。其他平台和架构的安装包会在验证后陆续补齐。

- Windows 用户安装 `Codant-Windows-x64.msi`，然后重新打开终端，在项目目录运行 `codant`。
- Linux 用户解压 `codant-linux-x64.tar.gz`，在解压目录运行 `sh install.sh`，按提示设置 PATH。
- npm 发布后，可以运行 `npm install -g codant@0.0.1` 或 `pnpm add -g codant@0.0.1`。

[GitHub 发行页](https://github.com/devnomad-byte/codant/releases)

<details>
<summary>从源码构建原生工具</summary>

使用 Rust 1.95.0 和目标平台的构建工具运行 `pnpm build:native`。在 Windows x64 上构建原生组件时，请在可信的 Windows 目录中使用新的源码副本。按清单从 MSI 的安装目录取出四个固定版本的 Git/WASI 输入，把它们放进同一个目录，再让 `CODANT_WINDOWS_GIT_INPUTS` 指向该目录。清单也列出了上游源码归档和校验值。构建后的程序和你要操作的项目应放在不同目录。原生组件就绪后，将 Bun 放到 PATH 上，再用 `pnpm build:binary` 构建独立程序。 [Windows 构建输入清单](./scripts/windows-git-release-inputs.json)

</details>

## 蚁群分工

码蚁把负责不同工作的智能体称为不同**蚁种**。代码里有五种内置角色，每种都有实际运行入口。

| 蚁种             | 在码蚁中做什么                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| **蚁后 Queen**   | 注册智能体，处理取消，回收空闲实例。它是后台里的生命周期控制器。 [蚁后运行时](./packages/core/src/ant/queen.ts)       |
| **侦察蚁 Scout** | 用只读工具调查仓库，把文件线索和发现交回父任务。 [角色配置](./packages/core/src/ant/caste.ts)                         |
| **工蚁 Worker**  | 用获准的工具执行改动，也可委派范围明确的子任务。 [执行与交接](./packages/api/src/scout.ts)                            |
| **兵蚁 Soldier** | 在独立的模型上下文里审查任务和差异，把候选改动的问题记录为结构化报告。 [候选审查](./packages/api/src/scout-review.ts) |
| **保育蚁 Nurse** | 执行后台记忆任务，从已结束的会话中提取、合并可复用的知识。 [记忆调度](./packages/core/src/memory/scheduler.ts)        |

## 核心设计

### 任务卡和信息素

码蚁借鉴蚁群通过共享环境传递线索的做法，在程序里用**信息素总线**维护这份共享状态。任务卡记录目标和依赖。智能体认领任务时得到一份记录负责人、世代和到期时间的租约，执行状态的更新要通过当前租约。需要对某只蚂蚁直接说话时，可以走邮箱。

| 信号      | 记录什么                                 |
| --------- | ---------------------------------------- |
| `trail`   | 其他蚂蚁可以沿用的线索或进度。           |
| `intent`  | 正准备执行的动作。                       |
| `doubt`   | 有待核实的判断或不确定之处。             |
| `alarm`   | 需要解决的阻塞。活动告警可以降低并行度。 |
| `success` | 成功的动作或已完成的成果。               |

活跃信号有权重，影响会随时间消退。未解决的告警即使超过活跃期，也会阻止任务完成。调度综合容量、文件占用、预算和响应阈值决定派发。 [信息素类型](./packages/core/src/bus/signals.ts) · [任务卡](./packages/core/src/bus/task.ts) · [调度实现](./packages/core/src/ant/scheduler.ts)

```mermaid
flowchart TB
    card["任务卡<br/>目标、依赖、当前状态"]
    lease["认领租约<br/>负责人、世代、到期时间"]
    signal["信息素信号<br/>类型、强度、到期时间"]
    evidence["验收证据<br/>与本次租约世代对应的结果"]
    writes["约束任务更新<br/>核验当前租约"]
    active["活跃信号视图<br/>优先级与有界影响"]
    scheduler["调度<br/>容量、文件范围<br/>预算、响应阈值"]
    complete["任务完成条件<br/>验收证据通过、依赖完成、<br/>执行已结束、告警已解决"]

    card --> lease
    card --> signal
    card --> evidence
    lease --> writes
    signal --> active
    active --> scheduler
    card --> scheduler
    lease --> complete
    signal -->|"未解决的告警"| complete
    evidence --> complete

    classDef record fill:#edf7f3,stroke:#438272,color:#142c26
    classDef control fill:#fff1e6,stroke:#b45336,color:#3b2117
    class card,lease,signal,evidence,active record
    class writes,scheduler,complete control
```

### 一次从派工到交付的改动

需要修改工作区时，运行时可以委派独立的调查和编辑任务，再汇集候选改动。兵蚁审查候选差异，运行时对同一份候选执行选定的检查。 [任务入口](./packages/api/src/scout-task-executor.ts) · [审查和检查](./packages/api/src/scout-review.ts)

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

如果要试一项带验收的改动，先为项目配置可信检查。假设检查 ID 为 `import-export-tests`，可运行 `codant hunt --check import-export-tests "将导入和导出的默认编码改成 UTF-8"`，再用 `/ants changes <任务 ID>` 查看成果。

## 架构

一个本地后台负责接收会话输入、维护任务队列和推送事件。运行时、蚁种注册表、任务看板和工作区工具在这里组装。终端、SDK 和实验性的 VS Code 扩展使用同一个 API。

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

<details>
<summary>码蚁飞书群（企业内部成员）</summary>

<p align="center">
  <a href="./scripts/windows-distribution/branding/codant.jpg">
    <img src="./scripts/windows-distribution/branding/codant.jpg" width="320" alt="码蚁飞书群邀请二维码">
  </a>
</p>

请用飞书扫码。二维码永久有效，仅限该飞书组织的成员使用。

</details>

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
