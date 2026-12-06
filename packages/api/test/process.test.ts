import { execFile, fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const execute = promisify(execFile);

it("keeps one daemon across real competing processes and CLI client exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "codant-"));
  const fixture = fileURLToPath(new URL("./fixtures/daemon.mjs", import.meta.url));
  const cli = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
  const children: ChildProcess[] = [];
  const outcomes: Promise<unknown>[] = [];
  const exits: Promise<unknown[]>[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const child = fork(fixture, [root], {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        windowsHide: true,
        execArgv: [],
        env: { ...process.env, CODANT_DATA_DIR: root },
      });
      children.push(child);
      outcomes.push(
        new Promise((resolve, reject) => {
          const deadline = setTimeout(() => reject(new Error("Daemon startup timed out")), 5000);
          const failed = (): void => {
            clearTimeout(deadline);
            reject(new Error("Daemon exited before reporting readiness"));
          };
          child.once("exit", failed);
          child.on("error", (error) => {
            clearTimeout(deadline);
            reject(error);
          });
          child.once("message", (message: unknown) => {
            clearTimeout(deadline);
            child.removeListener("exit", failed);
            resolve(message);
          });
        }),
      );
      exits.push(
        new Promise((resolve) => {
          child.once("exit", (...args) => resolve(args));
          child.once("error", () => resolve([]));
        }),
      );
    }
    const messages = (await Promise.all(outcomes)) as {
      ready: boolean;
      instanceId?: string;
      rss?: number;
    }[];
    expect(messages.filter((message) => message.ready)).toHaveLength(1);
    const winner = messages.find((message) => message.ready);
    const options = { env: { ...process.env, CODANT_DATA_DIR: root }, windowsHide: true };
    const first = await Promise.all([
      execute(process.execPath, [cli, "ping"], options),
      execute(process.execPath, [cli, "ping"], options),
    ]);
    for (const response of first)
      expect(JSON.parse(response.stdout)).toEqual({ instanceId: winner?.instanceId });
    const next = await execute(process.execPath, [cli, "ping"], options);
    expect(JSON.parse(next.stdout)).toEqual({ instanceId: winner?.instanceId });
    expect(winner?.rss).toBeLessThan(300 * 1024 * 1024);
  } finally {
    try {
      await Promise.all(
        children.map(async (child, index) => {
          if (child.connected)
            child.send("stop", (error) => {
              if (error) child.kill();
            });
          const forceStop = setTimeout(() => child.kill(), 1000);
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              exits[index],
              new Promise((_, reject) => {
                timeout = setTimeout(
                  () => reject(new Error("Child did not exit after kill")),
                  3000,
                );
              }),
            ]);
          } finally {
            clearTimeout(forceStop);
            clearTimeout(timeout);
          }
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
