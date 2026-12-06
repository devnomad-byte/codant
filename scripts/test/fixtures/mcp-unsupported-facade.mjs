// DDD23 S7: shared unavailable MCP boundary for unrelated old Root fixtures.
// No browser/Root replacement, IO, timers, promises with held owners, or model/daemon dispatch.
const facades = new WeakMap();
const methods = [
  "list",
  "listAll",
  "show",
  "tools",
  "allTools",
  "tool",
  "enable",
  "disable",
  "refresh",
  "reconnect",
  "reload",
];
export function createUnsupportedMcpFacade(deny) {
  if (typeof deny !== "function") throw new TypeError("MCP fixture requires its original deny");
  const cached = facades.get(deny);
  if (cached !== undefined) return cached;
  const owner = Object.freeze({});
  const facade = Object.freeze({
    owner,
    availability: "unsupported",
    isCurrent: () => false,
    ...Object.fromEntries(
      methods.map((method) => [
        method,
        async () => {
          deny("unsupported MCP fixture method " + method);
          throw new Error("MCP fixture deny unexpectedly returned");
        },
      ]),
    ),
  });
  facades.set(deny, facade);
  return facade;
}
