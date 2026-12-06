// WIKI-018: only the three memory-rollback runners use these unselected IO ports.
// Inert construction/closing owns no resources. Every attempted operation records DENY first.
export function rollbackCorePorts(root, deny) {
  const source = (name) => new URL("packages/core/src/" + name + ".ts", root).href;
  class UnselectedModelViewFiles {
    hasUnconfirmedClose = false;
    open = () => deny("model-view open");
    close = () => deny("model-view file close");
    drain = async () => [];
  }
  function UnselectedMemoryUsageLedger() {
    deny("background memory usage ledger");
  }
  function UnselectedSegmentWriter() {
    deny("segmented history writer");
  }
  return new Map([
    [source("ant/model-view"), { ModelViewFiles: UnselectedModelViewFiles }],
    [source("ant/history-segment-writer"), { HistorySegmentWriter: UnselectedSegmentWriter }],
    [source("memory/usage-ledger"), { MemoryUsageLedger: UnselectedMemoryUsageLedger }],
    [source("memory/usage-query"), { queryMemoryUsage: () => deny("memory usage query") }],
    [source("memory/catalog"), { readMemoryCatalog: () => deny("memory catalog") }],
  ]);
}

export function rollbackClientPorts(tui, deny) {
  const method = (label) => () => deny(label);
  const unused = (names) => Object.fromEntries(names.map((name) => [name, method(name)]));
  const owner = Object.freeze({});
  const scene = Object.freeze({ owner, isCurrent: () => true });
  const readonly = Object.freeze({
    owner,
    supported: false,
    isCurrent: () => false,
    query: method("unselected read query"),
  });
  const inputQueue = Object.freeze({
    supported: false,
    state: Object.freeze({ phase: "unsupported", reason: "Not selected by rollback fixture" }),
    ...unused(["capture", "refresh", "check"]),
  });
  const computer = Object.freeze({
    state: Object.freeze({ phase: "idle" }),
    ...unused(["command", "submission", "handedOff"]),
    close: async () => {},
  });
  class LocalImageInputs {
    hasActiveWork = false;
    readFile = method("local image file");
    readClipboard = method("clipboard capture");
    readScreen = method("screen capture");
    screenTargets = method("screen target selection");
    cancelScreen = method("screen cancellation");
    drain = async () => [];
  }
  const copy = Object.freeze({
    state: Object.freeze({ open: false, pending: false, items: [] }),
    subscribe: () => () => {},
    dismiss: () => {},
    close: async () => {},
    ...unused(["sources", "copy", "notice", "move", "history"]),
  });
  const rules = Object.freeze(unused(["list", "get", "revoke"]));
  const plans = Object.freeze({
    receivePlan(event) {
      if (event.type === "plan/updated") deny("plan event");
    },
    disconnectPlan() {},
  });
  const capacity = Object.freeze({ command: method("capacity"), bind: () => () => {} }),
    parallel = method("parallel submit"),
    usage = method("usage");
  const scheduler = Object.freeze(
    unused([
      "catalog",
      "history",
      "changeList",
      "changeRead",
      "planSource",
      "status",
      "inspect",
      "evidence",
    ]),
  );
  const sandbox = Object.freeze(unused(["status", "resources"])),
    network = method("network status");
  const ports = new Map([
    ["@codant/api/local-image-input", { LocalImageInputs }],
    ["node:crypto", { randomUUID: method("unselected mutation identity") }],
  ]);
  const hooks = {
    "daemon-computer": { useDaemonComputer: () => computer },
    "daemon-capacity": { useDaemonCapacity: () => capacity },
    "daemon-parallel-submit": { useDaemonParallelSubmit: () => parallel },
    "daemon-scheduler": {
      useDaemonScheduler: () => scheduler,
    },
    "daemon-network": { useDaemonNetwork: () => network },
    "daemon-sandbox": { useDaemonSandbox: () => sandbox },
    "daemon-suggestions": { useDaemonSuggestions: () => readonly },
    "daemon-plans": { useDaemonPlans: () => plans },
    "daemon-workspace-diff": { useDaemonWorkspaceDiff: () => readonly },
    "daemon-usage": { useDaemonUsage: () => usage },
    "daemon-input-queue": { useDaemonInputQueue: () => inputQueue },
  };
  for (const [name, value] of Object.entries(hooks))
    ports.set(new URL(name + ".ts", tui).href, value);
  return { ports, copy, rules, scene };
}
