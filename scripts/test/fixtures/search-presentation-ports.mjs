// Only unselected siblings of the actual search hook/View. No product loader fallback.
export function searchPresentationPorts(tui, deny) {
  const refuse = (name) => () => deny("unselected search fixture operation: " + name);
  const idle = () => {};
  const methods = (...names) => Object.fromEntries(names.map((name) => [name, refuse(name)]));
  const hooks = [
    [
      "daemon-saved-queries",
      "useDaemonSavedQueries",
      methods("memoryRollback", "memoryForget", "listSessions"),
    ],
    [
      "daemon-computer",
      "useDaemonComputer",
      { state: { phase: "idle" }, ...methods("command", "submission", "handedOff", "close") },
    ],
    ["daemon-capacity", "useDaemonCapacity", { command: refuse("capacity"), bind: () => idle }],
    ["daemon-parallel-submit", "useDaemonParallelSubmit", refuse("parallel submission")],
    [
      "daemon-scheduler",
      "useDaemonScheduler",
      methods(
        "changeList",
        "changeRead",
        "catalog",
        "open",
        "read",
        "close",
        "status",
        "inspect",
        "evidence",
        "cancel",
        "observe",
      ),
    ],
    ["daemon-network", "useDaemonNetwork", refuse("network status")],
    ["daemon-sandbox", "useDaemonSandbox", methods("status", "resources")],
    [
      "daemon-suggestions",
      "useDaemonSuggestions",
      { supported: false, ...methods("isCurrent", "query") },
    ],
    [
      "daemon-workspace-diff",
      "useDaemonWorkspaceDiff",
      { supported: false, ...methods("isCurrent", "query") },
    ],
    ["daemon-usage", "useDaemonUsage", refuse("usage")],
    [
      "daemon-input-queue",
      "useDaemonInputQueue",
      {
        supported: false,
        state: undefined,
        ...methods("check", "capture", "refresh", "nextPage", "claim"),
      },
    ],
    [
      "daemon-plans",
      "useDaemonPlans",
      {
        receivePlan(event) {
          // This sibling receives all actual search events; only its own event may do work.
          if (event.type === "plan/updated") deny("unselected plan event");
        },
        disconnectPlan: idle,
      },
    ],
  ];
  const ports = new Map(
    hooks.map(([file, name, value]) => [tui + file + ".js", { [name]: () => value }]),
  );
  for (const [file, name] of [
    ["swarm-view", "swarmOverlayLayout"],
    ["workspace-diff-view", "workspaceDiffOverlay"],
    ["queue-view", "queueOverlay"],
    ["copy-view", "copyOverlay"],
  ])
    ports.set(tui + file + ".js", { [name]: refuse(name) });
  return ports;
}
