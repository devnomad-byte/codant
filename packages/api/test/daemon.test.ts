import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { pingDaemon } from "../src/client.js";
import { startDaemon } from "../src/daemon.js";
import type { Daemon } from "../src/daemon.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";

const startIsolatedDaemon = (root: string): Promise<Daemon> =>
  startDaemon({ dataDirectory: root, swarm: createTestSwarm() });

const roots: string[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("daemon lifecycle", () => {
  it.skipIf(process.platform === "win32")(
    "preserves a pre-existing ordinary file at the Unix endpoint",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "codant-"));
      roots.push(root);
      const directory = join(root, "run");
      await mkdir(directory, { mode: 0o700 });
      const endpoint = join(directory, "daemon.sock");
      await writeFile(endpoint, "unrelated-file");
      await expect(startIsolatedDaemon(root)).rejects.toThrow();
      expect(await readFile(endpoint, "utf8")).toBe("unrelated-file");
    },
  );

  it("rejects a linked runtime directory without touching its target", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-"));
    roots.push(root);
    const target = join(root, "target");
    await mkdir(target, { mode: 0o700 });
    await writeFile(join(target, "marker"), "keep");
    await symlink(target, join(root, "run"), "junction");
    await expect(startIsolatedDaemon(root)).rejects.toThrow(/directory|symlink/i);
    expect(await readFile(join(target, "marker"), "utf8")).toBe("keep");
  });

  it("retains one instance across independent clients and permits a clean restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-"));
    roots.push(root);
    const first = await startIsolatedDaemon(root);
    daemons.push(first);
    const clients = await Promise.all([pingDaemon(root), pingDaemon(root)]);
    expect(clients.map((client) => client.instanceId)).toEqual([
      first.instanceId,
      first.instanceId,
    ]);
    expect((await pingDaemon(root)).instanceId).toBe(first.instanceId);
    await first.close();
    const second = await startIsolatedDaemon(root);
    daemons.push(second);
    expect(second.instanceId).not.toBe(first.instanceId);
  });

  it("allows one concurrent owner and preserves another owner's lock on close", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-"));
    roots.push(root);
    const attempts = await Promise.allSettled([
      startIsolatedDaemon(root),
      startIsolatedDaemon(root),
    ]);
    const started = attempts.filter((result) => result.status === "fulfilled");
    for (const result of started) daemons.push(result.value);
    expect(started).toHaveLength(1);
    const winner = started[0];
    expect(winner).toBeDefined();
    if (!winner) throw new Error("Expected one daemon");
    const lock = join(root, "run", "daemon.lock");
    await writeFile(lock, "changed-owner");
    await winner.value.close();
    expect(await readFile(lock, "utf8")).toBe("changed-owner");
  });

  it("refuses an existing stale lock without deleting it", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-"));
    roots.push(root);
    const daemon = await startIsolatedDaemon(root);
    daemons.push(daemon);
    await daemon.close();
    const lock = join(root, "run", "daemon.lock");
    await writeFile(lock, "stale-or-unknown-owner");
    await expect(startIsolatedDaemon(root)).rejects.toThrow(/lock/i);
    expect(await readFile(lock, "utf8")).toBe("stale-or-unknown-owner");
  });
});
