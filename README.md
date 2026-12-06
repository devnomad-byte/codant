<p align="center">
  <img src="./scripts/windows-distribution/branding/army-ant.png" width="170" alt="Codant mascot, a red cartoon ant holding a code card">
</p>

<h1 align="center">Codant · 码蚁</h1>

<p align="center"><strong>A terminal coding harness for exploring swarm intelligence.</strong></p>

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
  <a href="#what-you-can-do-with-codant">What it does</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#the-swarm">The swarm</a> ·
  <a href="#coordination-design">Core design</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#community">Community</a> ·
  <a href="https://codantai.org">Website</a>
</p>

Codant is an ant-inspired swarm intelligence harness for coding. Give it a goal for a repository. Agents share a task board, and what one agent discovers or finishes can change the work the swarm takes on next. The terminal shows assignments, queued work, findings, and the evidence behind the final diff. A local daemon keeps that state and enforces file, tool, and concurrency limits.

## What you can do with Codant

Imagine an import command that mishandles a CSV with an empty header. Tell Codant the expected behavior and which existing behavior must stay compatible. A scout can trace the parser while another subtask finds the tests that define the current behavior. Their findings return to the parent task, where a worker can use them to prepare a patch. A soldier can review that candidate and the runtime can run the checks you configured for it.

- **Explore an unfamiliar codebase.** Ask where a behavior comes from, which files may be involved, and what the existing tests cover. Start in `plan` mode for a read-only investigation.
- **Coordinate changes across files.** Give a task an outcome and acceptance criteria. Eligible subtasks can run in parallel when their write scopes and budgets allow it. Follow assignments, wait reasons, and results in `/ants`.
- **Stay in the loop while work runs.** Queue a follow-up from the terminal, or guide an active turn that accepts new input. Use `/ants changes <task ID>` to inspect a task’s recorded diff and `/sessions` to revisit the conversation.

## Why I built Codant

I’m an independent developer, and this first version took me a little over three months. I wanted to see whether agents with different roles could pick up each other’s findings, decide what to do as the task changed, and leave enough evidence for a person to check the result.

I chose coding as the smallest end-to-end setting for that experiment. A repository gives the agents real work to share and gives the developer a diff, test results, and a record of what happened. Codant 0.0.1 is a working first version of that harness. There is still plenty to improve in reliability, platform support, and day-to-day use.

New AI projects appear every day, and Codant could easily pass unnoticed. I’ll keep maintaining it either way. I wanted to put this idea somewhere other people could run it, see where it helps, and point out where it falls short.

## Quick start

### Install a release

For this **0.0.1** preview, I prepared **Windows 10/11 x64** and **Linux x64** installers on the machines available to me. The repository has source build entry points for Windows, Linux, and macOS. I plan to add packages for more platforms and architectures as I can verify them.

- On Windows, install `Codant-Windows-x64.msi`, open a new terminal, and run `codant` in your project.
- On Linux, extract `codant-linux-x64.tar.gz`, run `sh install.sh` in the extracted directory, and follow the PATH instructions.
- On Windows x64 with Node.js 22 or newer, install from npm with `npm install -g codant` or use `pnpm add -g codant@0.0.1`.

[GitHub Releases](https://github.com/devnomad-byte/codant/releases) · [npm package](https://www.npmjs.com/package/codant)

### Build from source

Use **Node.js 22.23.4** and **pnpm 10.34.5**. From the source checkout, run the following.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm codant --version
```

<details>
<summary>Build the native tools from source</summary>

Run `pnpm build:native` with Rust 1.95.0 and the target platform's build tools. For the Windows x64 native build, start from a fresh copy of the source in a trusted Windows directory. Copy the four pinned Git/WASI inputs listed in the manifest from the installed MSI into one directory, and point `CODANT_WINDOWS_GIT_INPUTS` to it. The manifest also lists the upstream source archives and their checksums. Keep the built runtime outside the project you want to work on. With the native helpers ready and Bun on PATH, `pnpm build:binary` builds the standalone program. [Windows input manifest](./scripts/windows-git-release-inputs.json)

</details>

### Try a read-only investigation

Open a terminal in your project and run `codant --mode plan`. With a source checkout, run `node "/absolute/path/to/codant/packages/cli/dist/index.js" --mode plan` using the actual path to that checkout. Set up a provider and model with `/model setup`, then send a task like this.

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

Codant’s unit of collaboration is the task. Agents share the state of the work through task cards, signals, and recorded outcomes. Each role has its own scope within that shared state, so a finding from one agent can affect what the rest of the swarm does next.

The parent worker can propose scoped subtasks as it learns more about the code. The scheduler decides whether each proposed task is ready to run, needs to wait, or must be rejected. The queen owns agent lifecycle, and the local daemon holds the authoritative task state. Models interpret the goal and propose work within the available tools. Runtime rules govern admission and completion. The number and order of subtasks can change with the work. [Subtask admission](./packages/api/src/scout-subtasks.ts) · [Queen lifecycle](./packages/core/src/ant/queen.ts)

### Shared tasks and pheromone signals

Ant colonies can coordinate through signals left in their environment. Codant applies that idea through a shared task board called the **pheromone bus**. The bus holds task cards and short-lived claims. An agent updates execution state through the current claim, which records an owner, a generation, and an expiry time. Agents can also send a direct message through the mailbox.

| Signal    | What it records                                                        |
| --------- | ---------------------------------------------------------------------- |
| `trail`   | A useful lead or progress another agent can follow.                    |
| `intent`  | An action the agent is preparing to take.                              |
| `doubt`   | Uncertainty or a reason to revisit a decision.                         |
| `alarm`   | A blocker that needs resolution. Active alarms can reduce parallelism. |
| `success` | A successful action or completed result.                               |

### How progress changes the next decision

1. **Claim a task.** The bus grants a lease with an owner, generation, and expiry. Updates that require execution authority check that lease. Accepting a result also requires the current owner and generation. [Task cards](./packages/core/src/bus/task.ts) · [Execution and completion](./packages/core/src/bus/action-commands.ts)
2. **Use signals to adjust dispatch.** The scheduler reads active signals on the parent task. Trails raise the stimulus to pick up work, and doubts lower it. Capacity, overlapping file reservations, budgets, and a role-specific response threshold determine whether an individual subtask starts. Active alarms can reduce the parallel limit. The runtime records the decision and its reason. [Live admission](./packages/api/src/scout-subtasks.ts) · [Scheduler](./packages/core/src/ant/scheduler.ts)
3. **Feed the outcome back.** A finished subtask reports its outcome to the parent and can add a trail or doubt. The runtime adjusts the threshold within bounds for that role and task category. Signal influence fades over time. An unresolved alarm still prevents task completion. [Subtask finalization](./packages/api/src/scout-subtask-finalization.ts) · [Completion conditions](./packages/core/src/bus/lease-commands.ts)

The parent task keeps both subtask feedback and acceptance evidence. Completion requires acceptance for the current generation, finished dependencies, settled execution, and resolution of alarms on the task and its descendants.

```mermaid
flowchart TB
    card["Task card<br/>Goal, dependencies, current state"]
    lease["Claim<br/>Owner, generation, expiry"]
    signal["Pheromone signals<br/>Type, strength, expiry"]
    evidence["Acceptance evidence<br/>Results tied to the current generation"]
    writes["Guard task updates<br/>Require a current claim"]
    subtask["Admitted subtask<br/>Scoped work"]
    feedback["Subtask result<br/>Findings or failure recorded on parent"]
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
    scheduler -->|"Ready to run"| subtask
    subtask --> feedback
    feedback -->|"Trail or doubt"| signal
    feedback -->|"Recorded outcome"| card
    lease --> complete
    signal -->|"Unresolved alarms"| complete
    evidence --> complete

    classDef record fill:#edf7f3,stroke:#438272,color:#142c26
    classDef control fill:#fff1e6,stroke:#b45336,color:#3b2117
    class card,lease,signal,evidence,active,feedback record
    class writes,scheduler,subtask,complete control
```

### From a task to a checked change

On the checked-change path, the runtime can delegate investigation and editing, then gather the candidate changes. A soldier reviews the candidate in a separate model context. The runtime ties the review and configured checks to that exact candidate before accepting it. The task view lets you inspect the resulting diff and the evidence behind it. [Task execution](./packages/api/src/scout-task-executor.ts) · [Review and checks](./packages/api/src/scout-review.ts)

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

For a checked change, use a check ID trusted in your own configuration. For example, with a check called `import-export-tests`, try the following in your project.

```sh
codant hunt --check import-export-tests "Handle empty CSV headers without changing the output for valid files"
```

Open the task in `/ants <task ID>` to see what ran or waited. Review the recorded diff with `/ants changes <task ID>`. The check result belongs to the candidate that was actually reviewed.

## Architecture

One local daemon owns session input, the task queue, and event delivery. It keeps the shared task state in SQLite and assembles the runtime, agents, model clients, and sandbox. The terminal, SDK, and experimental VS Code extension use the same API. [Daemon wiring](./packages/api/src/default-swarm.ts) · [Task bus](./packages/core/src/bus/bus.ts) · [Agent mailbox](./packages/core/src/ant/mailbox.ts)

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

### Codant Feishu group

<p align="center">
  <a href="./scripts/windows-distribution/branding/codant.jpg">
    <img src="./scripts/windows-distribution/branding/codant.jpg" width="320" alt="Codant Feishu group invitation QR code">
  </a>
</p>

Scan with Feishu. The invitation QR code is permanent.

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
