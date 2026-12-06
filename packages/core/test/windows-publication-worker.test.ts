import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type * as PatchPlanner from "../src/ant/patch-plan.js";
import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ModelClient } from "../src/model/client.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

const ports = vi.hoisted(() => ({
  fault: "none" as "none" | "source" | "target",
  denied: vi.fn((): never => {
    throw new Error("External or model access is forbidden in this fixture");
  }),
}));

// Only the planner's returned physical string is substituted in the two refusal cases.
vi.mock("../src/ant/patch-plan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof PatchPlanner>();
  return {
    ...actual,
    planPatch: async (...args: Parameters<typeof actual.planPatch>) => {
      const result = await actual.planPatch(...args);
      if (!result.ok || ports.fault === "none") return result;
      return {
        ...result,
        plan: {
          ...result.plan,
          operations: result.plan.operations.map((operation) => {
            if (ports.fault === "target" && operation.kind === "add")
              return {
                ...operation,
                target: { ...operation.target, physical: `${operation.target.physical}-foreign` },
              };
            if (ports.fault === "source" && operation.kind === "move")
              return {
                ...operation,
                source: { ...operation.source, physical: `${operation.source.physical}-foreign` },
              };
            return operation;
          }),
        },
      };
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));

let root = "";
beforeEach(() => {
  const configured = process.env.CODANT_ACCEPTANCE_FIXTURE;
  if (configured === undefined) throw new Error("A dedicated D: fixture base is required");
  const base = realpathSync(resolve(configured));
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("Worker publication fixtures must be placed on D:");
  root = realpathSync(mkdtempSync(join(base, "codant-native-worker-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Fixture root is outside its selected base");
  ports.fault = "none";
  ports.denied.mockClear();
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubGlobal("fetch", ports.denied);
});

afterEach(() => {
  try {
    expect(ports.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Only new D: fixture files are touched; no filesystem cleanup runs.

function fixture(createOnly = false, mode: "auto" | "confirm" = "auto") {
  const owners = new FileExecutionFixtures();
  const bus = new PheromoneBus(new FakeClock(100));
  const task = bus.submit({ title: "native publication worker fixture" });
  const lease = bus.claim(task.id, "writer");
  const execution = owners.create(bus, task.id, "writer", lease.generation, () => mode);
  const readFileState = new ReadFileState();
  const reader = new ToolReadOwner(),
    scope = {};
  const approval = vi.fn(async () => "approved" as const);
  const tools = new WorkerToolExecution({
    modelClient: new Proxy({} as ModelClient, { get: ports.denied }),
    readResources: reader,
    readScope: scope,
    bus,
    id: "writer",
    ...execution,
    workspaceRoot: root,
    readFileState,
    approvalHandler: approval,
    bashPolicy: async () => {
      throw new Error("Commands are forbidden");
    },
    sandbox: () => {
      throw new Error("Sandbox is forbidden");
    },
    sessionApproved: new Set(),
    signal: undefined,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority: new WorkerWriteAuthority(
      bus,
      "writer",
      undefined,
      undefined,
      undefined,
      execution.getExecution,
    ),
    writeContext: {
      workspaceRoot: root,
      readFileState,
      backupDir: join(root, "backup"),
      ...(createOnly ? { createOnly: true as const } : {}),
    },
  });
  return {
    readFileState,
    approval,
    execute: (name: string, args: object) =>
      tools.executeResult(name, JSON.stringify(args), task.id, lease.generation, mode),
    close: async () => {
      const errors = await reader.drain();
      reader.assertSettled(scope);
      owners.close();
      if (errors.length) throw new AggregateError(errors, "Fixture read owner did not close");
    },
  };
}

it.skipIf(process.platform !== "win32")(
  "publishes Add through the real worker without retaining a staging hard link",
  async () => {
    const f = fixture();
    try {
      const result = await f.execute("apply_patch", {
        patch: "*** Begin Patch\n*** Add File: target.txt\n+fixture\n*** End Patch",
      });
      expect(result.isError).not.toBe(true);
      expect(f.approval).not.toHaveBeenCalled();
      expect(readFileSync(join(root, "target.txt"), "utf8")).toBe("fixture\n");
      expect(statSync(join(root, "target.txt"), { bigint: true }).nlink).toBe(1n);
      expect(readdirSync(root).filter((name) => name.endsWith(".patch-staging"))).toEqual([]);
      expect(result.output).not.toContain("暂存与目标为硬链接");
    } finally {
      await f.close();
    }
  },
);

it.skipIf(process.platform !== "win32")(
  "publishes createOnly write_file through the real worker without a staging hard link",
  async () => {
    const f = fixture(true);
    try {
      const result = await f.execute("write_file", { path: "target.txt", content: "fixture\n" });
      expect(result.isError).not.toBe(true);
      expect(f.approval).not.toHaveBeenCalled();
      expect(readFileSync(join(root, "target.txt"), "utf8")).toBe("fixture\n");
      expect(statSync(join(root, "target.txt"), { bigint: true }).nlink).toBe(1n);
      expect(readdirSync(root).filter((name) => name.endsWith(".patch-staging"))).toEqual([]);
      expect(result.output).not.toContain("暂存与目标为硬链接");
    } finally {
      await f.close();
    }
  },
);

it.for(["source", "target"] as const)(
  "rejects a changed planned %s physical path before approval and writing",
  async (fault) => {
    const f = fixture(false, "confirm");
    try {
      ports.fault = fault;
      if (fault === "source") {
        const source = join(root, "source.txt");
        writeFileSync(source, "old\n", { flag: "wx" });
        recordFixtureRead(f.readFileState, source);
      }
      const patch =
        fault === "source"
          ? "*** Begin Patch\n*** Update File: source.txt\n*** Move to: target.txt\n@@\n-old\n+new\n*** End Patch"
          : "*** Begin Patch\n*** Add File: target.txt\n+fixture\n*** End Patch";
      const result = await f.execute("apply_patch", { patch });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("与原审批目标不一致");
      expect(f.approval).not.toHaveBeenCalled();
      expect(existsSync(join(root, "target.txt"))).toBe(false);
      expect(readdirSync(root).filter((name) => name.endsWith(".patch-staging"))).toEqual([]);
      if (fault === "source") expect(readFileSync(join(root, "source.txt"), "utf8")).toBe("old\n");
    } finally {
      await f.close();
    }
  },
);
