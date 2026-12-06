// S4 extends the unchanged finite S3 schema ports; no business actuator is exposed.
import assert from "node:assert/strict";
import { createSchemaPorts } from "./mcp-schema-ports.mjs";
import { createMcpRuntimeFiles } from "./mcp-runtime-files.mjs";
import { createMcpRuntimeHost } from "./mcp-runtime-host.mjs";

export function createMcpRuntimePorts() {
  const ports = createSchemaPorts();
  const runtimeGates = new Set(),
    originalDefer = ports.defer;
  ports.runtimeGates = runtimeGates;
  ports.defer = ports.guard(() => {
    const gate = originalDefer();
    runtimeGates.add(gate);
    return gate;
  });
  ports.files = createMcpRuntimeFiles(ports);
  ports.host = createMcpRuntimeHost(ports);
  ports.intervals = new Set();
  ports.setInterval = ports.guard((callback, period) => {
    assert.equal(typeof callback, "function");
    assert.ok([100, 1_800_000].includes(period) && ports.intervals.size < 16);
    const token = {
      callback: ports.guard(callback),
      period,
      unref() {
        return this;
      },
    };
    ports.intervals.add(token);
    return token;
  });
  ports.clearInterval = ports.guard((token) => {
    if (token !== undefined) assert.equal(ports.intervals.delete(token), true);
  });
  ports.state.auditOwners = [];
  ports.ownAudit = ports.guard((original) => {
    assert.ok(ports.state.auditOwners.length < 32, "finite audit owner limit");
    ports.state.auditOwners.push(original);
    return original;
  });
  return Object.assign(ports, {
    environment: Object.freeze({
      CODANT_CONFIG_FILE: "/mcp-fixture/config.toml",
      MCP_DEMO_TOKEN: "finite-demo-secret",
      MCP_DEMO_HEADER: "finite-header-secret",
    }),
  });
}
