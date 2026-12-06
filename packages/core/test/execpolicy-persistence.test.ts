import { dirname, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";

// Only this manager's file port is replaced. The parser, source ordering,
// serial queue and policy decisions are real; no command executor is loaded.
const ram = vi.hoisted(() => ({
  files: new Map<string, string>(),
  allowed: new Set<string>(),
  readErrors: new Map<string, Error>(),
  appendError: undefined as Error | undefined,
  readPause: undefined as
    { path: string; entered: () => void; released: Promise<void> } | undefined,
  calls: [] as string[],
  writes: [] as string[],
  denied: 0,
  deny: (): never => {
    ram.denied++;
    throw new Error("Unapproved IO in the RAM policy fixture");
  },
}));
vi.mock("node:fs/promises", () => ({
  readFile: async (path: string, encoding: string) => {
    if (!ram.allowed.has(path) || encoding !== "utf8") return ram.deny();
    ram.calls.push(`read:${path}`);
    const pause = ram.readPause;
    if (pause?.path === path) {
      ram.readPause = undefined;
      pause.entered();
      await pause.released;
    }
    const failure = ram.readErrors.get(path);
    if (failure) throw failure;
    const content = ram.files.get(path);
    if (content === undefined)
      throw Object.assign(new Error("RAM file missing"), { code: "ENOENT" });
    return content;
  },
  mkdir: async (path: string, options: { recursive: boolean }) => {
    if (![...ram.allowed].some((file) => dirname(file) === path) || options.recursive !== true)
      return ram.deny();
    ram.calls.push(`mkdir:${path}`);
  },
  appendFile: async (path: string, text: string, encoding: string) => {
    if (!ram.allowed.has(path) || encoding !== "utf8") return ram.deny();
    ram.calls.push(`append:${path}`);
    if (ram.appendError) {
      const failure = ram.appendError;
      ram.appendError = undefined;
      throw failure;
    }
    ram.writes.push(text);
    ram.files.set(path, (ram.files.get(path) ?? "") + text);
  },
  open: ram.deny,
  read: ram.deny,
  writeFile: ram.deny,
  rename: ram.deny,
  unlink: ram.deny,
  rm: ram.deny,
  stat: ram.deny,
  lstat: ram.deny,
  readdir: ram.deny,
}));
vi.mock("node:child_process", () => ({
  spawn: ram.deny,
  spawnSync: ram.deny,
  exec: ram.deny,
  execSync: ram.deny,
  execFile: ram.deny,
  execFileSync: ram.deny,
  fork: ram.deny,
}));

const pending: Promise<void>[] = [];
const releases: (() => void)[] = [];
function track(operation: Promise<void>): Promise<void> {
  pending.push(operation);
  // Attach immediately, including operations deliberately held behind a RAM gate.
  void operation.catch(() => undefined);
  return operation;
}
function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  releases.push(release);
  return { promise, release };
}
function file(name: string, contents?: string): string {
  const path = resolve("ram-policy-fixture", name);
  ram.allowed.add(path);
  if (contents !== undefined) ram.files.set(path, contents);
  return path;
}
function rule(tokens: readonly string[], decision = "allow"): string {
  return `prefix_rule(${JSON.stringify(tokens)}, decision="${decision}")`;
}

afterEach(async () => {
  try {
    for (const release of releases.splice(0)) release();
    await Promise.allSettled(pending.splice(0));
    expect(ram.denied).toBe(0);
  } finally {
    ram.files.clear();
    ram.allowed.clear();
    ram.readErrors.clear();
    ram.appendError = undefined;
    ram.readPause = undefined;
    ram.calls.length = 0;
    ram.writes.length = 0;
    ram.denied = 0;
    vi.restoreAllMocks();
  }
});

it("rejects unreadable, invalid or failed writes without replacing the installed policy", async () => {
  const path = file("failure.rules", rule(["fixture", "protected"], "forbidden"));
  const manager = new ExecPolicyManager(path);
  await track(manager.loadRules(path));
  const installed = manager.policy;
  const original = ram.files.get(path);
  const denied = Object.assign(new Error("RAM permission denied"), { code: "EACCES" });
  ram.readErrors.set(path, denied);
  await expect(track(manager.appendAllowRule(["fixture", "new"]))).rejects.toBe(denied);
  expect(manager.policy).toBe(installed);
  expect(ram.writes).toHaveLength(0);
  expect(ram.calls.some((call) => call.startsWith("mkdir:") || call.startsWith("append:"))).toBe(
    false,
  );
  ram.readErrors.clear();
  ram.files.set(path, `${original}\ninvalid-declaration`);
  await expect(track(manager.appendAllowRule(["fixture", "new"]))).rejects.toThrow("第 2 行无效");
  expect(manager.policy).toBe(installed);
  expect(ram.writes).toHaveLength(0);
  ram.files.set(path, original ?? "");
  const failed = new Error("RAM append failed");
  ram.appendError = failed;
  await expect(track(manager.appendAllowRule(["fixture", "new"]))).rejects.toBe(failed);
  expect(manager.policy).toBe(installed);
  expect(ram.files.get(path)).toBe(original);

  const ioCount = ram.calls.length;
  await expect(track(new ExecPolicyManager().appendAllowRule(["fixture"]))).rejects.toThrow(
    "保存路径",
  );
  for (const invalid of [[], [""], ["fixture", "bad\0value"], ["fixture", 5]]) {
    await expect(track(manager.appendAllowRule(invalid as readonly string[]))).rejects.toThrow();
  }
  expect(ram.calls).toHaveLength(ioCount);
  const absent = file("new.rules");
  const fresh = new ExecPolicyManager(absent);
  await track(fresh.appendAllowRule(["fixture", ""]));
  expect(fresh.checkArgv(["fixture", ""], "confirm").decision).toBe("allow");
});

it("deduplicates exact allow tokens without treating comments, joined tokens or other decisions as approval", async () => {
  const original = [
    "# fixture,a,b is only a comment",
    rule(["fixture", "a,b"]),
    rule(["fixture", "guarded"], "forbidden"),
    rule(["fixture", "prompted"], "prompt"),
    'prefix_rule( ["fixture", "quoted\\\"value", ""], decision="allow")',
  ].join("\r\n");
  const path = file("identity.rules", original);
  const manager = new ExecPolicyManager(path);
  await track(manager.loadRules(path));
  await track(manager.appendAllowRule(["fixture", 'quoted"value', ""]));
  expect(ram.writes).toHaveLength(0);
  await track(manager.appendAllowRule(["fixture", "a", "b"]));
  await track(manager.appendAllowRule(["fixture", "a", "b"]));
  await track(manager.appendAllowRule(["fixture", "guarded"]));
  await track(manager.appendAllowRule(["fixture", "prompted"]));
  expect(ram.writes).toHaveLength(3);
  expect(ram.files.get(path)?.startsWith(original)).toBe(true);
  expect(manager.checkArgv(["fixture", "guarded"], "full").decision).toBe("forbidden");
  expect(manager.checkArgv(["fixture", "prompted"], "full").decision).toBe("prompt");
  expect(
    manager.policy.rulesByProgram.get("fixture")?.filter((entry) => entry.decision === "allow"),
  ).toHaveLength(5);
});

it("replaces a file at its original position while preserving other files and synchronous overlays", async () => {
  const first = file(
    "first.rules",
    [rule(["fixture", "old"]), 'host_executable("fixture", paths=["first"])'].join("\n"),
  );
  const second = file(
    "second.rules",
    [
      rule(["fixture", "protected"], "forbidden"),
      'host_executable("fixture", paths=["second"])',
      'network_rule("example.test", protocol="https", decision="forbidden")',
    ].join("\n"),
  );
  const manager = new ExecPolicyManager(first);
  const loading = track(manager.loadRules(first));
  manager.mergeOverlay(
    parseRulesDsl('host_executable("fixture", paths=["overlay-before-read-completes"])'),
  );
  await loading;
  expect(manager.policy.hostExecutables.get("fixture")?.paths).toEqual([
    "overlay-before-read-completes",
  ]);
  await track(manager.loadRules(second));
  ram.files.set(first, 'host_executable("fixture", paths=["first-reloaded"])');
  await track(manager.loadRules(first));
  expect(manager.policy.hostExecutables.get("fixture")?.paths).toEqual(["second"]);
  expect(
    manager.policy.rulesByProgram.get("fixture")?.some((entry) => entry.tokens[1] === "old"),
  ).toBe(false);
  manager.mergeOverlay(parseRulesDsl(rule(["fixture", "overlay-protected"], "forbidden")));
  await track(manager.appendAllowRule(["fixture", "new"]));
  expect(manager.checkArgv(["fixture", "protected"], "full").decision).toBe("forbidden");
  expect(manager.checkArgv(["fixture", "overlay-protected"], "full").decision).toBe("forbidden");
  expect(manager.policy.networkRules).toEqual([
    { host: "example.test", protocol: "https", decision: "forbidden" },
  ]);
  const installed = manager.policy;
  ram.files.set(first, "invalid-source");
  await expect(track(manager.loadRules(first))).rejects.toThrow();
  expect(manager.policy).toBe(installed);
});

it("serializes load and concurrent appends, snapshots caller tokens and continues after a failed operation", async () => {
  const path = file("queue.rules", rule(["fixture", "initial"]));
  const entered = gate(),
    released = gate();
  ram.readPause = { path, entered: entered.release, released: released.promise };
  const manager = new ExecPolicyManager();
  const initial = track(manager.loadRules(path));
  const tokens = ["fixture", "captured"];
  const first = track(manager.appendAllowRule(tokens));
  const duplicate = track(manager.appendAllowRule(["fixture", "captured"]));
  const reload = track(manager.loadRules(path));
  tokens[1] = "caller-mutated";
  await entered.promise;
  manager.mergeOverlay(parseRulesDsl(rule(["fixture", "late-overlay"], "forbidden")));
  expect(ram.calls).toEqual([`read:${path}`]);
  released.release();
  await Promise.all([initial, first, duplicate, reload]);
  expect(ram.writes).toHaveLength(1);
  expect(manager.checkArgv(["fixture", "captured"], "confirm").decision).toBe("allow");
  expect(manager.checkArgv(["fixture", "caller-mutated"], "confirm").decision).toBe("prompt");
  expect(manager.checkArgv(["fixture", "late-overlay"], "full").decision).toBe("forbidden");
  const failure = new Error("RAM first append failure");
  ram.appendError = failure;
  const rejected = expect(track(manager.appendAllowRule(["fixture", "failed"]))).rejects.toBe(
    failure,
  );
  const next = track(manager.appendAllowRule(["fixture", "after-failure"]));
  await rejected;
  await next;
  expect(ram.writes).toHaveLength(2);
  expect(manager.checkArgv(["fixture", "failed"], "confirm").decision).toBe("prompt");
  expect(manager.checkArgv(["fixture", "after-failure"], "confirm").decision).toBe("allow");
});
