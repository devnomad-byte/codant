import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import type * as Fs from "node:fs/promises";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Model from "@codant/core/model";

import { startDaemon } from "../src/daemon.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";

const faults = vi.hoisted(() => ({
  restore: false,
  write: false,
  replace: false,
  recreate: false,
  stat: false,
  chmod: false,
}));
let lastHandle: Fs.FileHandle | undefined;
vi.mock("@codant/core/memory", () => ({
  MemoryStore: class {
    root = "unused-memory-root";
    restoreSettings(): void {
      if (faults.restore) throw new Error("settings are corrupt");
    }
  },
  // DDD19：daemon 启动会开压缩审计与 jobs 队列（测试桩——不触真库）
  CompactionAudit: class {
    count(): number {
      return 0;
    }
    static open(): unknown {
      return { count: () => 0 };
    }
  },
  JobQueue: class JobQueueStub {
    enqueue(): void {}
    claim(): null {
      return null;
    }
    static open(): unknown {
      return new JobQueueStub();
    }
  },
}));
vi.mock("@codant/core/model", async (original) => ({
  ...(await original<typeof Model>()),
  loadUserConfig: vi.fn().mockResolvedValue(undefined),
  discoverIntoConfig: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/scout.js", () => ({
  ScoutRuntime: class {
    sessions = {
      sweepExpired: async () => 0,
      // DDD23：daemon 会话工蚁 MCP 注入桩
      setMcpManager(): void {},
    };
    setApprovalNotifier(): void {}
    async sweepMemories(): Promise<void> {}
    // DDD21：daemon 会取委派桥（测试桩=未启用调度）
    delegateBridge(): undefined {
      return undefined;
    }
  },
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    chmod: async (...args: Parameters<typeof fs.chmod>) => {
      if (faults.chmod) throw new Error("chmod failed");
      await fs.chmod(...args);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      lastHandle = handle;
      if (faults.stat) vi.spyOn(handle, "stat").mockRejectedValue(new Error("stat failed"));
      if (faults.write) {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementation(async (data) => {
          if (faults.recreate) {
            await fs.unlink(args[0]);
            await fs.writeFile(args[0], String(data));
            throw new Error("lock write failed");
          }
          await write(faults.replace ? "other-owner" : String(data).slice(0, 10));
          throw new Error("lock write failed");
        });
      }
      return handle;
    },
  };
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codant-rollback-"));
  faults.restore = false;
  faults.write = false;
  faults.replace = false;
  faults.recreate = false;
  faults.stat = false;
  faults.chmod = false;
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function expectRestart(): Promise<void> {
  await expect(access(join(root, "run", "daemon.lock"))).rejects.toThrow();
  const daemon = await startDaemon({ dataDirectory: root, swarm: createTestSwarm() });
  await daemon.close();
}

describe("daemon startup rollback", () => {
  it("releases its lock when runtime initialization throws", async () => {
    faults.restore = true;
    const startup = startDaemon(root);
    await expect(startup).rejects.toThrow("settings are corrupt");
    expect(vi.getTimerCount()).toBe(0);
    await expectRestart();
  });

  it("removes only its own partially written lock after a write failure", async () => {
    faults.write = true;
    await expect(startDaemon({ dataDirectory: root, swarm: createTestSwarm() })).rejects.toThrow(
      "lock write failed",
    );
    faults.write = false;
    await expectRestart();
  });

  it("closes the file handle but preserves an unidentifiable lock when stat fails", async () => {
    faults.stat = true;
    await expect(startDaemon({ dataDirectory: root, swarm: createTestSwarm() })).rejects.toThrow(
      "stat failed",
    );
    expect(lastHandle?.fd).toBe(-1);
    expect(await readFile(join(root, "run", "daemon.lock"), "utf8")).toBe("");
  });

  it("preserves unrelated content after a lock write failure", async () => {
    faults.write = true;
    faults.replace = true;
    await expect(startDaemon({ dataDirectory: root, swarm: createTestSwarm() })).rejects.toThrow(
      "lock write failed",
    );
    expect(lastHandle?.fd).toBe(-1);
    expect(await readFile(join(root, "run", "daemon.lock"), "utf8")).toBe("other-owner");
  });

  it("preserves a replacement lock with the same owner but different file identity", async () => {
    faults.write = true;
    faults.recreate = true;
    await expect(startDaemon({ dataDirectory: root, swarm: createTestSwarm() })).rejects.toThrow(
      "lock write failed",
    );
    expect(lastHandle?.fd).toBe(-1);
    expect(await readFile(join(root, "run", "daemon.lock"), "utf8")).toContain('"instanceId"');
  });

  it("stops both runtime timers when listening fails and allows retry", async () => {
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server) {
      queueMicrotask(() => this.emit("error", new Error("listen failed")));
      return this;
    });
    await expect(startDaemon(root)).rejects.toThrow("listen failed");
    expect(vi.getTimerCount()).toBe(0);
    listen.mockRestore();
    await expectRestart();
  });

  it.skipIf(process.platform === "win32")(
    "closes a Unix listener when chmod fails and permits a clean retry",
    async () => {
      faults.chmod = true;
      await expect(startDaemon(root)).rejects.toThrow("chmod failed");
      expect(vi.getTimerCount()).toBe(0);
      await expect(access(join(root, "run", "daemon.sock"))).rejects.toThrow();
      faults.chmod = false;
      await expectRestart();
    },
  );

  it("preserves another owner's content when a listening failure rolls back", async () => {
    const fs = await vi.importActual<typeof Fs>("node:fs/promises");
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server) {
      void fs.writeFile(join(root, "run", "daemon.lock"), "other-owner").then(() => {
        this.emit("error", new Error("listen failed"));
      });
      return this;
    });
    await expect(startDaemon(root)).rejects.toThrow("listen failed");
    expect(await readFile(join(root, "run", "daemon.lock"), "utf8")).toBe("other-owner");
  });
});
