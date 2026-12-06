// Unselected feature owners have no resources and reject their own methods, never fake results.
export function installSkillsFeaturePorts({ replace, ports, deny }) {
  const no = () => deny("unselected feature");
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
    };
  for (const [file, name, prefixes] of [
    ["model-rpc", "ModelRequests", ["model/"]],
    ["file-suggestion-rpc", "SessionFileSuggestionRequests", ["session/fileSuggestions"]],
    [
      "session-control-rpc",
      "SessionControlRequests",
      ["mode/", "approval/", "session/interrupt", "session/context"],
    ],
    [
      "session-queue-rpc",
      "SessionQueueRequests",
      ["session/input", "session/activity", "session/claimInputControl"],
    ],
    ["session-compaction-rpc", "SessionCompactionRequests", ["session/compact"]],
    ["hunt-artifact-rpc", "HuntArtifactRequests", ["task/artifact"]],
    ["hunt-submit-rpc", "TaskSubmissionRequests", ["task/submit", "hunt/"]],
    ["sandbox-rpc", "SandboxRequests", ["sandbox/"]],
    ["log-rpc", "LogRequests", ["log/"]],
    ["task-observe-rpc", "TaskObservationRequests", ["task/observe", "task/unobserve"]],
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
  api("hook-diagnostics", {
    HookDiagnostics: class {
      refresh() {}
      dispose() {}
      accepted = no;
    },
  });
  api("connection-session-events", { connectionSessionWriter: () => no });
  for (const [file, name] of [
    ["sandbox", "createSandboxClient"],
    ["file-suggestion-client", "createFileSuggestionClient"],
    ["plan-client", "createPlanClient"],
    ["workspace-diff-client", "createWorkspaceDiffClient"],
    ["model-status-client", "createModelStatusClient"],
    ["usage-client", "createUsageClient"],
    ["model-capacity-client", "ModelCapacityClient"],
    ["task-history-client", "createTaskHistoryClient"],
    ["task-change-client", "createTaskChangeClient"],
  ])
    ports.set(`@codant/api/${file}`, { [name]: no });
  replace("packages/cli/src/tui/connection-input-queue.ts", {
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
}
