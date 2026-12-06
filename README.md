<p align="center">
  <img src="./scripts/windows-distribution/branding/army-ant.png" width="170" alt="Codant mascot, a red cartoon ant holding a code card">
</p>

<h1 align="center">Codant · 码蚁</h1>

<p align="center"><strong>A coding assistant that delegates work and shows how each change was made.</strong></p>

<p align="center">
  <a href="https://github.com/devnomad-byte/codant/stargazers">★ 0 GitHub stars</a>
</p>

<!-- When the repository is public, replace the snapshot label above with the live badge.
<img src="https://img.shields.io/github/stars/devnomad-byte/codant?style=social" alt="GitHub stars">
-->

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#the-swarm">The swarm</a> ·
  <a href="#coordination-design">Core design</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#community">Community</a>
</p>

Give Codant a task that spans several files. It can send scouts to find the relevant code, delegate parts of the change to workers, and bring the results back to the same task. In the terminal, you can follow who took each part, what blocked it, and what the final diff contains.

- **Agents coordinate through shared task state.** Tasks have an owner, dependencies, progress signals, and recorded results. Agents can leave information that another agent can use.
- **Independent work can run in parallel.** The scheduler checks file overlap, agent capacity, and budgets before dispatching. A worker can prepare a change in an isolated execution directory for review.
- **You can inspect the evidence behind a result.** The task view shows subtasks, review findings, selected checks, and file changes. You can also queue new input or steer an active task.

Codant is a personal project exploring swarm intelligence. The first implementation uses coding because a repository provides concrete evidence of work through files, diffs, and tests. The larger question is when agents that share findings and hand off work can produce a more reliable result.

## Quick start

Use **Node.js 22.23.4** and **pnpm 10.34.5**. From the source checkout, run the following.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm codant --version
```

To work on your own project, open a terminal there and run Codant. With a source build, use `node "/absolute/path/to/codant/packages/cli/dist/index.js"` with the actual path to your checkout. In Codant, run `/model setup` to set a provider and model.

Use a read-only task to see the delegation and results in your own repository.

```text
/task Find where import and export choose their default encoding. Report the files and existing tests.
```

| Command                                | What you can do                                                          |
| -------------------------------------- | ------------------------------------------------------------------------ |
| `/task <goal and acceptance criteria>` | Submit work to the swarm.                                                |
| `/ants` or `/ants <task ID>`           | Inspect agents, subtasks, and progress.                                  |
| `/ants changes <task ID>` or `/diff`   | Review a task's recorded changes or the current workspace diff.          |
| `/sessions` or `/resume`               | Browse or resume conversations.                                          |
| `/help`                                | See available commands, including how to queue or steer your next input. |

### Install a release

For this **0.0.1** preview, I prepared **Windows 10/11 x64** and **Linux x64** installers on the machines available to me. The repository has source build entry points for Windows, Linux, and macOS. I plan to add packages for more platforms and architectures as I can verify them.

- On Windows, install `Codant-Windows-x64.msi`, open a new terminal, and run `codant` in your project.
- On Linux, extract `codant-linux-x64.tar.gz`, run `sh install.sh` in the extracted directory, and follow the PATH instructions.
- When the npm release is available, run `npm install -g codant@0.0.1` or `pnpm add -g codant@0.0.1`.

[GitHub Releases](https://github.com/devnomad-byte/codant/releases)

<details>
<summary>Build the native tools from source</summary>

Run `pnpm build:native` with Rust 1.95.0 and the target platform's build tools. For the Windows x64 native build, start from a fresh copy of the source in a trusted Windows directory. Copy the four pinned Git/WASI inputs listed in the manifest from the installed MSI into one directory, and point `CODANT_WINDOWS_GIT_INPUTS` to it. The manifest also lists the upstream source archives and their checksums. Keep the built runtime outside the project you want to work on. With the native helpers ready and Bun on PATH, `pnpm build:binary` builds the standalone program. [Windows input manifest](./scripts/windows-git-release-inputs.json)

</details>

## The swarm

Codant calls each built-in role an **ant caste**. Here is where the five roles show up in the running program.

| Ant         | Role in Codant                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Queen**   | Registers agents, handles cancellation, and reclaims idle workers. This is a lifecycle controller in the daemon. [Queen runtime](./packages/core/src/ant/queen.ts)        |
| **Scout**   | Investigates the repository with read-only tools and hands findings back to its parent task. [Role configuration](./packages/core/src/ant/caste.ts)                       |
| **Worker**  | Implements changes with authorized tools and can delegate scoped subtasks. [Execution and handoff](./packages/api/src/scout.ts)                                           |
| **Soldier** | Reviews a task and its diff in a separate model context. The review records structured findings for the candidate. [Candidate review](./packages/api/src/scout-review.ts) |
| **Nurse**   | Processes background memory jobs that extract and consolidate reusable knowledge from completed sessions. [Memory scheduler](./packages/core/src/memory/scheduler.ts)     |

## Coordination design

### Shared tasks and pheromone signals

Ant colonies can coordinate through signals left in their environment. Codant applies that idea through a shared task board called the **pheromone bus**. The bus holds task cards and short-lived claims. An agent updates execution state through the current claim, which records an owner, a generation, and an expiry time. Agents can also send a direct message through the mailbox.

| Signal    | What it records                                                        |
| --------- | ---------------------------------------------------------------------- |
| `trail`   | A useful lead or progress another agent can follow.                    |
| `intent`  | An action the agent is preparing to take.                              |
| `doubt`   | Uncertainty or a reason to revisit a decision.                         |
| `alarm`   | A blocker that needs resolution. Active alarms can reduce parallelism. |
| `success` | A successful action or completed result.                               |

The bus weighs active signals, whose influence expires over time. An unresolved alarm still blocks completion after its influence expires. The scheduler considers capacity, file reservations, budgets, and response thresholds when deciding which work to start. [Signals](./packages/core/src/bus/signals.ts) · [Task cards](./packages/core/src/bus/task.ts) · [Scheduler](./packages/core/src/ant/scheduler.ts)

```mermaid
flowchart TB
    card["Task card<br/>Goal, dependencies, current state"]
    lease["Claim<br/>Owner, generation, expiry"]
    signal["Pheromone signals<br/>Type, strength, expiry"]
    evidence["Acceptance evidence<br/>Results tied to the current generation"]
    writes["Guard task updates<br/>Require a current claim"]
    active["Active signal view<br/>Priority and bounded influence"]
    scheduler["Scheduler<br/>Capacity and file scope<br/>Budget and response threshold"]
    complete["Completion gate<br/>Evidence accepted, dependencies complete,<br/>execution settled, alarms resolved"]

    card --> lease
    card --> signal
    card --> evidence
    lease --> writes
    signal --> active
    active --> scheduler
    card --> scheduler
    lease --> complete
    signal -->|"Unresolved alarms"| complete
    evidence --> complete

    classDef record fill:#edf7f3,stroke:#438272,color:#142c26
    classDef control fill:#fff1e6,stroke:#b45336,color:#3b2117
    class card,lease,signal,evidence,active record
    class writes,scheduler,complete control
```

### From a task to a checked change

For a workspace change, the runtime can delegate independent investigations and edits, then gather the candidate changes. The soldier reviews the candidate and the runtime runs the selected checks against it. [Task execution](./packages/api/src/scout-task-executor.ts) · [Review and checks](./packages/api/src/scout-review.ts)

```mermaid
sequenceDiagram
    actor U as Developer
    participant D as Local daemon
    participant B as Task board
    participant A as Scouts and workers
    participant V as Review and checks

    U->>D: Submit a task and acceptance criteria
    D->>B: Record the task and scope
    D->>A: Start the parent worker
    A->>B: Claim the task
    opt The parent delegates scoped work
        D->>A: Run admitted subtasks
        A->>B: Record child claims and progress
        A-->>D: Hand back findings or candidate changes
    end
    D->>V: Review the candidate and run selected checks
    alt The candidate satisfies the completion conditions
        V-->>D: Return evidence for the exact candidate
        D->>B: Record the result and close the task
        D-->>U: Show the evidence and changes
    else A check fails or a blocker remains
        D->>B: Record the failure or blocker
        D-->>U: Show what still needs attention
    end
```

To try a checked change, use a check ID that is configured for your project. For example, if you have a check called `import-export-tests`, run `codant hunt --check import-export-tests "Make import and export use UTF-8 by default"`. Use `/ants changes <task ID>` to inspect the recorded changes.

## Architecture

One local daemon owns session input, the task queue, and event delivery. It brings together the runtime, the ant registry, the task board, and the workspace tools. An experimental VS Code client and the SDK use the same API as the terminal.

```mermaid
flowchart TB
    subgraph clients["Client interfaces"]
        direction LR
        cli["CLI / TUI<br/>Input, approvals, diffs"]
        ide["SDK / VS Code extension"]
    end

    subgraph daemon["Local daemon"]
        rpc["JSON-RPC API<br/>Sessions, input queue, events"]
        runner["Task runtime and scheduler<br/>Admission, delegation, handoff"]
        registry["Queen and ant registry<br/>Start, cancel, reclaim"]
        ants["Scout, worker, soldier, nurse"]
        board["Pheromone bus<br/>Task graph and execution state"]
        mail["Mailbox<br/>Direct agent messages"]
        check["Review and verification<br/>Candidate diff, configured checks"]
        tool["Workspace tools<br/>Approvals and native sandbox"]
        disk[("Local storage<br/>Tasks, sessions, memory, logs")]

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
    tool --> workspace["Project and isolated execution directories"]
    ants --> models["Configured model endpoints"]
    ants --> mcp["Authorized MCP tools"]

    classDef control fill:#fff1e6,stroke:#b45336,color:#3b2117
    classDef record fill:#edf7f3,stroke:#438272,color:#142c26
    classDef toolpath fill:#edf3fc,stroke:#50719d,color:#162b49
    class rpc,runner,registry,ants control
    class board,mail,disk record
    class tool,check,workspace toolpath
```

| Where to read                                                                                                         | What it owns                                                                         |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [CLI and terminal UI](./packages/cli)                                                                                 | Commands, task views, and approval prompts.                                          |
| [API composition](./packages/api/src/default-swarm.ts)                                                                | The daemon's live runtime, storage, session queue, and event wiring.                 |
| [Agent implementations](./packages/core/src/ant) and [pheromone bus](./packages/core/src/bus/bus.ts)                  | Role behavior, ownership, scheduling, and durable task state.                        |
| [Sandbox](./packages/core/src/sandbox), [models](./packages/core/src/model), and [memory](./packages/core/src/memory) | Local execution controls, model calls and budgets, and background memory processing. |

Task state and sessions are stored under `~/.codant` by default. Set `CODANT_DATA_DIR` to use another directory. The models and external tools you configure can receive authorized project context.

## Permissions

The default mode is `confirm`. Change it with `/mode <mode>` in the terminal UI or `--mode <mode>` at startup.

| Mode      | What it allows                                                                                                              |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `plan`    | Read-only workspace analysis.                                                                                               |
| `confirm` | Read the workspace and ask before operations that require approval.                                                         |
| `auto`    | Edit allowed files automatically. Commands follow the applicable approval rules.                                            |
| `full`    | Handle routine operations without individual prompts, within the applicable workspace, command, sandbox, and network rules. |

Start a trusted project with `codant --mode full` or enter `/mode full` during a session. Use `/rules list` to see saved command approvals and `/rules revoke <ID>` to withdraw one. Screen and clipboard access have separate grants. Use `/computer help` to see the available options.

Run `codant sandbox status --offline` to check the native tools. On Windows, first-time initialization with `codant sandbox setup` may require UAC approval.

## Community

Share a bug or suggestion with the Codant version, your platform, and steps to reproduce it. [GitHub Issues](https://github.com/devnomad-byte/codant/issues)

Builds for more platforms are welcome. If you can provide one, open an issue or pull request with your OS version, CPU architecture, source commit, build steps, and a startup or version check. Include the package SHA-256 if you share a compiled installer.

<details>
<summary>Codant Feishu group for organization members</summary>

<p align="center">
  <a href="./scripts/windows-distribution/branding/codant.jpg">
    <img src="./scripts/windows-distribution/branding/codant.jpg" width="320" alt="Codant Feishu group invitation QR code">
  </a>
</p>

This QR code is permanent and can be used by members of the Feishu organization.

</details>

## Star history

The star count above was checked on December 1, 2026. The live chart uses public GitHub star data.

<!-- Show this chart when the repository is public.
<a href="https://www.star-history.com/#devnomad-byte/codant&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=devnomad-byte/codant&amp;type=date&amp;theme=dark">
    <img src="https://api.star-history.com/svg?repos=devnomad-byte/codant&amp;type=date" alt="Star history chart for Codant">
  </picture>
</a>
-->

## License

Codant uses [Apache-2.0](./LICENSE). The [third-party notices](./THIRD_PARTY_NOTICES.md) identify the source and license terms for bundled components.
