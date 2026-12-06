import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { runModelCommand } from "../src/model.js";

const ports = vi.hoisted(() => ({
  test: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("Only this RAM vision-test API may run");
  }),
}));
vi.mock("@codant/api/model", () => ({
  testModel: ports.test,
  listModelsLocal: ports.denied,
  listModelProviders: ports.denied,
  discoverModels: ports.denied,
  getModelSuggestions: ports.denied,
  modelConfigPaths: ports.denied,
  useModel: ports.denied,
  createModelCredentials: ports.denied,
  configureModelVision: ports.denied,
  readModelVision: ports.denied,
}));
vi.mock("../src/model-prompt.js", () => ({ askModelQuestion: ports.denied }));
vi.mock("../src/daemon-spawn.js", () => ({ ensureDaemon: ports.denied }));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  readFile: ports.denied,
  writeFile: ports.denied,
  open: ports.denied,
  mkdir: ports.denied,
  rename: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));

const pending = new Set<Promise<unknown>>();
let output = "";
const report = {
  model: "fixture-model",
  checks: [{ check: "vision", status: "pass", latencyMs: 1 }],
};

function tracked<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  void promise.then(
    () => pending.delete(promise),
    () => pending.delete(promise),
  );
  return promise;
}

beforeEach(() => {
  output = "";
  ports.denied.mockClear();
  ports.test.mockReset().mockResolvedValue(report);
  vi.stubGlobal("fetch", ports.denied);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
});
afterEach(async () => {
  try {
    await Promise.allSettled([...pending]);
    expect(ports.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
  pending.clear();
});

it("routes only explicit vision checks with strict flag/alias parsing and truthful results", async () => {
  for (const args of [["picture", "--vision"], ["--vision", "picture"], ["--vision"]]) {
    ports.test.mockClear();
    expect(await tracked(runModelCommand(["test", ...args]))).toBe(0);
    expect(ports.test).toHaveBeenCalledTimes(1);
    expect(ports.test).toHaveBeenCalledWith(
      args.includes("picture") ? { model: "picture", check: "vision" } : { check: "vision" },
    );
  }
  expect(output).toContain("vision");
  expect(output).toContain("固定无用户内容图片");
  expect(output).toContain("不自动授予能力");
  for (const args of [
    ["--vision", "--vision"],
    ["picture", "other", "--vision"],
    ["picture", "--unknown"],
    ["--vision=on"],
    [""],
  ]) {
    ports.test.mockClear();
    expect(await tracked(runModelCommand(["test", ...args]))).toBe(1);
    expect(ports.test).not.toHaveBeenCalled();
  }
  expect(output).toContain("用法");
  ports.test.mockResolvedValueOnce({
    ...report,
    checks: [{ check: "vision", status: "fail", latencyMs: 1, detail: "色序不符" }],
  });
  expect(await tracked(runModelCommand(["test", "picture", "--vision"]))).toBe(1);
  expect(output).toContain("存在失败项");
});
