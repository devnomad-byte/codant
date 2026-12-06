// Only unrelated features are replaced. Session/attachment/compaction/feedback owners stay real.
export function installFeedbackCorePorts(replace, deny) {
  const no = () => deny("unselected feedback core feature");
  const core = (name, values) => replace(`packages/core/src/ant/${name}.ts`, values);
  core("session-file-suggestion-access", {
    SessionFileSuggestionAccess: class {
      hasActiveWork = false;
      workspaceDiffSupported = false;
      query = no;
      workspaceDiff = no;
      async release() {}
      async releaseWorkspaceDiff() {}
      async releaseAll() {}
      async drain() {
        return [];
      }
    },
  });
  core("session-activity-access", {
    SessionActivityAccess: class {
      activity = no;
      guidanceRecoverySource = no;
      interruptActivity = no;
      guidanceStatus = no;
      prepareGuidance = no;
      applyGuidance = no;
      reconcileGuidance = no;
    },
  });
  core("session-headless", {
    SessionHeadless: class {
      start = no;
      resume = no;
      recover = no;
    },
  });
  for (const [name, exports] of [
    ["worker-message", ["stageMailboxDelivery"]],
    ["session-init-owner", ["beginSessionInitialization", "sessionInitialization"]],
    ["session-file-reader", ["readSessionFileReferences"]],
    ["plan-history", ["readPlanHistory"]],
    ["compaction-history", ["readCompactionHistory"]],
    ["task-history-reader", ["TaskHistoryReader"]],
  ])
    core(name, Object.fromEntries(exports.map((name) => [name, no])));
}

export function installFeedbackApiPorts(replace, deny) {
  const no = () => deny("unselected feedback API feature");
  const api = (name, values) => replace(`packages/api/src/${name}.ts`, values);
  const absent = (prefixes) =>
    class {
      supported = false;
      permissionCeilingSupported = false;
      huntPlanSupported = false;
      availableCapabilities = {};
      handle(_id, method) {
        if (prefixes.some((prefix) => method.startsWith(prefix))) return no();
        return false;
      }
      dispose() {}
      select() {}
      notify = no;
    };
  for (const [file, name, prefixes] of [
    ["model-rpc", "ModelRequests", ["model/"]],
    ["desktop-rpc", "DesktopRequests", ["desktop/"]],
    ["command-rule-rpc", "CommandRuleRequests", ["commandRule/"]],
    ["swarm-control-rpc", "SwarmControlRequests", ["swarm/interrupt", "swarm/message"]],
    [
      "file-suggestion-rpc",
      "SessionFileSuggestionRequests",
      ["session/fileSuggestions", "session/workspaceDiff"],
    ],
    [
      "session-queue-rpc",
      "SessionQueueRequests",
      ["session/input", "session/activity", "session/claimInputControl"],
    ],
    ["session-input-rpc", "SessionInputRequests", ["session/input"]],
    ["hunt-artifact-rpc", "HuntArtifactRequests", ["task/artifact"]],
    ["hunt-submit-rpc", "TaskSubmissionRequests", ["task/submit", "hunt/"]],
    ["skills-rpc", "SkillRequests", ["skills/"]],
    ["mcp-rpc", "McpRequests", ["mcp/"]],
    ["exec-rpc", "ExecRequests", ["exec/"]],
    ["network-rpc", "NetworkRequests", ["network/"]],
  ])
    api(file, { [name]: absent(prefixes) });
  api("model-capacity-rpc", {
    connectModelCapacity: () => ({
      handle: new (absent(["model/capacity"]))().handle,
      onInitialized() {},
      refreshActivity() {},
      dispose() {},
    }),
  });
  api("task-query-rpc", {
    connectTaskQueries: () => ({
      availableCapabilities: {},
      handle: new (absent([
        "task/inspect",
        "task/evidence",
        "task/observe",
        "task/history",
        "task/changes",
        "scheduler/",
      ]))().handle,
      dispose() {},
    }),
  });
  api("hook-diagnostics", {
    HookDiagnostics: class {
      refresh() {}
      dispose() {}
      accepted = no;
    },
  });
}

export function installFeedbackClientPorts(replace, deny) {
  const no = () => deny("unselected feedback client feature");
  const tui = (name, values) => replace(`packages/cli/src/tui/${name}.ts`, values);
  // Pure construction and retirement own no resources; all feature actions reject and register.
  const idle = Object.freeze({ reset() {}, dispose() {}, close: async () => {} });
  for (const [file, name, result] of [
    [
      "daemon-computer",
      "useDaemonComputer",
      { state: { phase: "idle" }, command: no, submission: no, handedOff: no, close: idle.close },
    ],
    ["daemon-capacity", "useDaemonCapacity", { command: no, bind: () => () => {} }],
    ["daemon-network", "useDaemonNetwork", no],
    ["daemon-sandbox", "useDaemonSandbox", no],
    ["daemon-suggestions", "useDaemonSuggestions", no],
    [
      "daemon-plans",
      "useDaemonPlans",
      {
        receivePlan(event) {
          if (event.type === "plan/updated") return no();
        },
        disconnectPlan() {},
      },
    ],
    ["daemon-workspace-diff", "useDaemonWorkspaceDiff", no],
    ["daemon-usage", "useDaemonUsage", no],
    ["daemon-parallel-submit", "useDaemonParallelSubmit", no],
    [
      "daemon-input-queue",
      "useDaemonInputQueue",
      {
        ...idle,
        state: { phase: "unsupported" },
        capture: () => undefined,
        check: no,
        refresh: no,
        nextPage: no,
        claim: no,
      },
    ],
    [
      "daemon-scheduler",
      "useDaemonScheduler",
      {
        status: no,
        inspect: no,
        evidence: no,
        catalog: no,
        history: no,
        changeList: no,
        changeRead: no,
        planSource: no,
      },
    ],
  ])
    tui(file, { [name]: () => result });
  tui("connection-feature-clients", {
    createTuiFeatureClients: () =>
      Object.freeze(
        Object.fromEntries(
          [
            "taskChanges",
            "taskHistory",
            "capacity",
            "models",
            "fileSuggestions",
            "skills",
            "network",
            "sandbox",
            "mcp",
            "workspaceDiff",
            "usage",
            "plans",
          ].map((name) => [name, new Proxy({}, { get: no })]),
        ),
      ),
  });
  tui("connection-input-queue", {
    createTuiInputQueue: () =>
      Object.freeze({
        get client() {
          return no();
        },
        get body() {
          return no();
        },
        receive: no,
      }),
  });
  // These clients are lazy getters. Importing them must not create a native clipboard/desktop.
  replace("@codant/api/desktop-client", { createDesktopClient: no });
  replace("@codant/api/command-rule-client", { createCommandRuleClient: no });
}
