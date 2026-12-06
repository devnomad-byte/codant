// S5 adds guarded same-FD and socket ports to unchanged finite S3 schema ports.
import assert from "node:assert/strict";
import { createSchemaPorts } from "./mcp-schema-ports.mjs";
import { createMcpManagementFiles } from "./mcp-management-files.mjs";
import { createMcpManagementSockets } from "./mcp-management-sockets.mjs";
import { createMcpManagementHost } from "./mcp-management-host.mjs";

export function createMcpManagementPorts() {
  const ports = createSchemaPorts(),
    originalDefer = ports.defer,
    originalIdle = ports.assertIdle;
  ports.runtimeGates = new Set();
  ports.state.microtasks = [];
  ports.queueMicrotask = ports.guard((callback) => {
    assert.equal(typeof callback, "function");
    assert.ok(ports.state.microtasks.length < 4096);
    const row = { original: callback, settled: false, rejected: false };
    ports.state.microtasks.push(row);
    queueMicrotask(
      ports.guard(() => {
        try {
          row.value = callback();
          row.settled = true;
        } catch (cause) {
          row.cause = cause;
          row.rejected = true;
          row.settled = true;
          throw cause;
        }
      }),
    );
  });
  ports.defer = ports.guard(() => {
    const gate = originalDefer();
    ports.runtimeGates.add(gate);
    return gate;
  });
  ports.files = createMcpManagementFiles(ports);
  ports.sockets = createMcpManagementSockets(ports);
  ports.host = createMcpManagementHost(ports);
  ports.environment = Object.seal({
    CODANT_CONFIG_FILE: "/mcp-fixture/config.toml",
    MCP_DEMO_TOKEN: "finite-demo-secret",
    MCP_DEMO_HEADER: "finite-header-secret",
  });
  ports.setEnvironment = ports.guard((name, value) => {
    assert.ok(["MCP_DEMO_TOKEN", "MCP_DEMO_HEADER"].includes(name));
    assert.ok(typeof value === "string" && Buffer.byteLength(value) <= 64 * 1024);
    ports.environment[name] = value;
  });
  ports.state.auditOwners = [];
  ports.intervals = new Set();
  ports.setInterval = ports.guard(() => ports.deny("unexpected interval"));
  ports.clearInterval = ports.guard(() => ports.deny("unexpected interval clear"));
  ports.setArguments = ports.guard((args) => {
    assert.ok(
      Array.isArray(args) &&
        args.length <= 8 &&
        args.every((value) => typeof value === "string" && value.length <= 256),
    );
    ports.host.argv = ["node", "/mcp-fixture/codant", ...args];
    ports.host.exitCode = undefined;
  });
  ports.assertIdle = () => {
    originalIdle();
    assert.ok(ports.state.microtasks.every((row) => row.settled && !row.rejected));
    assert.ok(
      [...ports.state.observations.values()].every((row) => row.settled),
      "Original guarded work must settle before cleanup",
    );
  };
  return ports;
}
