// Unselected siblings of the real mailbox/Session/Worker owners; no native fallback.
export function mailboxPorts(core, api, deny) {
  const ports = new Map();
  const no = (label) => () => deny(label);
  const put = (base, name, exports) => ports.set(new URL(name + ".ts", base).href, exports);
  const absent = (prefixes) =>
    class {
      supported = false;
      permissionCeilingSupported = false;
      huntPlanSupported = false;
      availableCapabilities = {};
      handle(_id, method) {
        if (prefixes.some((prefix) => method.startsWith(prefix)))
          return deny("unselected " + method);
        return false;
      }
      dispose() {}
      select() {}
    };
  for (const [file, name, methods] of [
    ["model-rpc", "ModelRequests", ["model/"]],
    ["desktop-rpc", "DesktopRequests", ["desktop/"]],
    ["command-rule-rpc", "CommandRuleRequests", ["commandRule/", "approval/rememberCommand"]],
    ["file-suggestion-rpc", "SessionFileSuggestionRequests", ["session/fileSuggestions"]],
    [
      "session-queue-rpc",
      "SessionQueueRequests",
      ["session/input", "session/activity", "session/claimInputControl"],
    ],
    ["session-send-rpc", "SessionSendRequests", ["session/send"]],
    ["session-input-rpc", "SessionInputRequests", ["session/input"]],
    ["session-compaction-rpc", "SessionCompactionRequests", ["session/compact"]],
    ["hunt-artifact-rpc", "HuntArtifactRequests", ["task/artifact"]],
    ["hunt-submit-rpc", "TaskSubmissionRequests", ["task/submit", "hunt/"]],
    ["skills-rpc", "SkillRequests", ["skills/"]],
    ["mcp-rpc", "McpRequests", ["mcp/"]],
    ["exec-rpc", "ExecRequests", ["exec/"]],
    ["network-rpc", "NetworkRequests", ["network/"]],
  ])
    put(api, file, { [name]: absent(methods) });
  put(api, "model-capacity-rpc", {
    connectModelCapacity: () => ({
      handle: new (absent(["model/capacity"]))().handle,
      onInitialized() {},
      refreshActivity() {},
      dispose() {},
    }),
  });
  put(api, "task-query-rpc", {
    connectTaskQueries: () => ({
      availableCapabilities: {},
      handle: new (absent(["task/history", "task/changes", "task/observe", "task/unobserve"]))()
        .handle,
      dispose() {},
    }),
  });
  for (const [file, names] of [
    ["ant/git-read", ["openGitRead", "withGitRead"]],
    ["ant/skill-package-action", ["executeSkillPackageAction", "preflightSkillPackageAction"]],
    ["ant/desktop-tools", ["executeDesktopTool", "preflightDesktopTool"]],
    ["ant/image-session", ["persistImage", "persistedText", "persistMessageImages"]],
    ["ant/ide-context", ["captureIdeContext"]],
  ])
    put(core, file, Object.fromEntries(names.map((name) => [name, no(name)])));
  put(core, "ant/git-read", {
    GitReadError: class extends Error {},
    openGitRead: no("git read"),
    withGitRead: no("git read"),
  });
  put(core, "ant/desktop-tools", {
    executeDesktopTool: no("desktop action"),
    preflightDesktopTool: no("desktop preflight"),
    isDesktopTool: (name) => name === "computer_action" || name === "computer_status",
    desktopToolSpecs: () => [],
    desktopDiagnosticInput: no("desktop input"),
    desktopDiagnosticResult: no("desktop result"),
  });
  // These owners are never acquired by the mailbox scenarios; idle close owns no OS resource.
  put(core, "ant/session-file-suggestion-access", {
    SessionFileSuggestionAccess: class {
      hasActiveWork = false;
      workspaceDiffSupported = false;
      query = no("file suggestions");
      workspaceDiff = no("workspace diff");
      async release() {}
      async releaseWorkspaceDiff() {}
      async releaseAll() {}
      async drain() {
        return [];
      }
      stop() {}
    },
  });
  put(api, "desktop-runtime", {
    DesktopRuntime: class {
      hasActiveWork = false;
      acquire = no("desktop acquire");
      factory = no("desktop factory");
      stop() {}
      async drain() {}
    },
  });
  put(api, "scout-artifact", {
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- An unselected constructor must record DENY.
    ScoutArtifact: class {
      constructor() {
        deny("Hunt artifact");
      }
    },
  });
  put(core, "skills/execution", {
    SkillExecution: class {
      constructor(deps) {
        this.deps = deps;
      }
      check() {
        if (this.deps.getConfig() !== undefined) deny("skills configured");
      }
      async prepare() {
        this.check();
        return [];
      }
      current() {
        this.check();
        return true;
      }
      projectHistory(history) {
        this.check();
        return history;
      }
      observeRequest() {
        this.check();
      }
      used() {
        this.check();
        return [];
      }
    },
  });
  put(core, "skills/skill-tools", {
    isSkillTool: (name) => ["load_skill", "read_skill"].includes(name),
    SkillTools: class {
      specs() {
        return [];
      }
      preflight = no("skill preflight");
      execute = no("skill execute");
    },
  });
  put(core, "skills/package-tools", {
    isSkillPackageTool: (name) => name.startsWith("skill_"),
    SkillPackageTools: class {
      constructor(deps) {
        if (deps.getConfig() !== undefined) deny("skill package configured");
      }
      specs() {
        return [];
      }
      finishScene() {}
      preflight = no("skill package preflight");
      execute = no("skill package execute");
    },
  });
  return ports;
}
