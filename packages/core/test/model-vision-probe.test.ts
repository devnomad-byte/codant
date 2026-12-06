import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contentImages, contentText } from "../src/model/image.js";
import { validateImage } from "../src/model/image-validation.js";
import { runSmoke } from "../src/model/smoke.js";
import type { BoundModel, ModelRequest, NeutralResult, WireAdapter } from "../src/model/types.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Only the owned RAM vision adapter may run");
  }),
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
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: ports.denied }));

const bound: BoundModel = {
  alias: "picture",
  provider: "fixture",
  model: "fixture-model",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  capabilities: ["vision"],
  contextWindow: 8192,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const good: NeutralResult = {
  text: "blue,red,yellow",
  finishReason: "stop",
  toolCalls: [],
  usage: {},
  model: "fixture-model",
};
const pending = new Set<Promise<unknown>>();
const releases = new Set<() => void>();

function tracked<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  void promise.then(
    () => pending.delete(promise),
    () => pending.delete(promise),
  );
  return promise;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  ports.denied.mockClear();
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  try {
    for (const release of releases) release();
    await Promise.allSettled([...pending]);
    expect(ports.denied).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
  releases.clear();
  pending.clear();
});

describe("dedicated vision smoke", () => {
  it("uses the exact built-in image and original guard, and rejects wrong or non-final recognition", async () => {
    const complete = vi
      .fn<WireAdapter["complete"]>()
      .mockResolvedValue({ ...good, text: " BLUE , red, yellow\n" });
    const adapter: WireAdapter = { wire: bound.wire, complete, stream: ports.denied };
    const report = await tracked(runSmoke(bound, adapter, { check: "vision" }));
    expect(report.checks).toHaveLength(1);
    expect(report.checks[0]).toMatchObject({ check: "vision", status: "pass" });
    expect(complete).toHaveBeenCalledTimes(1);
    const request = complete.mock.calls[0]?.[1];
    if (request === undefined) throw new Error("Original probe request missing");
    const images = request.messages.flatMap((message) =>
      message.role === "user" ? contentImages(message.content) : [],
    );
    expect(images).toHaveLength(1);
    const image = images[0];
    if (image === undefined) throw new Error("Original image part missing");
    const bytes = Buffer.from(validateImage(image));
    expect(bytes.length).toBe(371);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "b341ad462f215f958fd6b60d153e18145c57607858c49a2af073ae332366f3ff",
    );
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([192, 64]);
    const prompt = request.messages
      .flatMap((message) => (message.role === "user" ? [contentText(message.content)] : []))
      .join("\n");
    expect(prompt).not.toMatch(/\b(?:blue|red|yellow)\b/i);
    expect(request.tools).toBeUndefined();
    for (const result of [
      { ...good, text: "red,blue,yellow" },
      { ...good, text: "not blue,red,yellow" },
      { ...good, toolCalls: [{ callId: "forbidden", name: "echo", arguments: "{}" }] },
      { ...good, finishReason: "length" as const },
    ]) {
      complete.mockResolvedValueOnce(result);
      expect((await tracked(runSmoke(bound, adapter, { check: "vision" }))).checks).toEqual([
        expect.objectContaining({ check: "vision", status: "fail" }),
      ]);
    }
    complete.mockClear();
    const undeclared = await tracked(
      runSmoke({ ...bound, capabilities: [] }, adapter, { check: "vision" }),
    );
    expect(undeclared.checks).toEqual([
      expect.objectContaining({ check: "vision", status: "fail" }),
    ]);
    expect(undeclared.checks[0]?.detail).toContain("model capabilities");
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps timeout pending until the same original complete settles and never accepts its late correct answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const entered = deferred<ModelRequest>();
    const gate = deferred<undefined>();
    const release = () => gate.resolve(undefined);
    releases.add(release);
    let originalSettled = false,
      reportSettled = false;
    let original: Promise<NeutralResult> | undefined;
    let aborted = false,
      prematureOriginal = false,
      prematureReport = false;
    let finalReport: Awaited<ReturnType<typeof runSmoke>> | undefined;
    let timersRemaining: number | undefined;
    const complete = vi.fn<WireAdapter["complete"]>((_model, request) => {
      entered.resolve(request);
      original = tracked(
        gate.promise.then(() => {
          originalSettled = true;
          return good;
        }),
      );
      return original;
    });
    const checking = tracked(
      runSmoke(bound, { wire: bound.wire, complete, stream: ports.denied }, { check: "vision" }),
    );
    void checking.then(
      () => {
        reportSettled = true;
      },
      () => {
        reportSettled = true;
      },
    );
    try {
      const request = await Promise.race([
        entered.promise,
        checking.then((): never => {
          throw new Error("Probe ended before its original complete was acquired");
        }),
      ]);
      await vi.advanceTimersByTimeAsync(30_001);
      aborted = request.signal?.aborted === true;
      prematureOriginal = originalSettled;
      prematureReport = reportSettled;
    } finally {
      release();
      try {
        await original;
        finalReport = await checking;
        timersRemaining = vi.getTimerCount();
      } finally {
        vi.useRealTimers();
      }
    }
    expect(aborted).toBe(true);
    expect(prematureOriginal).toBe(false);
    expect(prematureReport).toBe(false);
    expect(originalSettled).toBe(true);
    expect(finalReport?.checks).toEqual([
      expect.objectContaining({ check: "vision", status: "timeout" }),
    ]);
    expect(timersRemaining).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
