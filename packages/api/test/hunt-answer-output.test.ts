import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./fixtures/offline.js";
import { runRealHunt } from "../src/chat.js";
import type { HuntOptions, HuntStatus } from "../src/hunt.js";

// Exercise the real wrapper and its stdout writer; only its hunt transport and
// answer reader are in-memory substitutes. No daemon, model, or IO is started.
const ports = vi.hoisted(() => ({ hunt: vi.fn(), answer: vi.fn() }));
vi.mock("../src/hunt.js", () => ({ runHunt: ports.hunt }));
vi.mock("../src/hunt-answer.js", () => ({ readHuntAnswer: ports.answer }));

const taskId = "4d6d536a-ee77-4111-81df-b6a8a0ffc44b";
const rootTaskId = taskId;
type Output = { text: string; complete: (error?: Error) => void };
let writes: Output[];
let errors: string[];
let outputEvents: EventEmitter;
let interrupt: (() => void) | undefined;
let holdAnswer: boolean;
let heldAnswer: Output | undefined;

beforeEach(() => {
  ports.hunt.mockReset();
  ports.answer.mockReset();
  writes = [];
  errors = [];
  outputEvents = new EventEmitter();
  interrupt = undefined;
  holdAnswer = false;
  heldAnswer = undefined;

  // Keep SIGINT registration local to this fixture; no operating-system signal
  // is sent, and unrelated listeners retain their original behavior.
  const on = process.on.bind(process);
  const off = process.off.bind(process);
  vi.spyOn(process, "on").mockImplementation((name, listener) => {
    if (name === "SIGINT") interrupt = listener;
    else on(name, listener);
    return process;
  });
  vi.spyOn(process, "off").mockImplementation((name, listener) => {
    if (name === "SIGINT" && listener === interrupt) interrupt = undefined;
    else off(name, listener);
    return process;
  });
  for (const method of ["once", "off"] as const)
    vi.spyOn(process.stdout, method).mockImplementation(
      (name: string | symbol, listener: (...args: unknown[]) => void) => {
        outputEvents[method](name, listener);
        return process.stdout;
      },
    );
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    const done = typeof encoding === "function" ? encoding : callback;
    const entry: Output = { text: String(chunk), complete: (error) => done?.(error) };
    writes.push(entry);
    if (holdAnswer && entry.text.startsWith("答案：\n")) {
      heldAnswer = entry;
      return false;
    }
    entry.complete();
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    errors.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  try {
    expect(interrupt).toBeUndefined();
    expect(outputEvents.eventNames()).toHaveLength(0);
  } finally {
    vi.restoreAllMocks();
    ports.hunt.mockReset();
    ports.answer.mockReset();
  }
});

function originalHunt(status: HuntStatus): void {
  ports.hunt.mockImplementation(async (options: HuntOptions) => {
    const observation = new AbortController();
    await options.onAccepted?.({ taskId, rootTaskId }, observation.signal);
    return { taskId, status };
  });
}

async function waitForHeldAnswer(): Promise<Output> {
  for (let attempts = 0; attempts < 20 && heldAnswer === undefined; attempts++)
    await Promise.resolve();
  if (heldAnswer === undefined) throw new Error("Answer output was not attempted");
  return heldAnswer;
}

it("prints the original accepted ID, completed answer and terminal status while removing control codes before redaction", async () => {
  originalHunt("completed");
  const secret = "sk-abcdefghijklmnopqrstuv";
  ports.answer.mockResolvedValue(
    "中文🐜\r\n密钥：sk-abcdefgh\u001b[31mijklmnopqrstuv\u001b[0m\n第二行\u0007",
  );

  await expect(runRealHunt("请回答", undefined, { deliverable: "answer" })).resolves.toBe(0);
  expect(ports.hunt).toHaveBeenCalledOnce();
  expect(ports.answer).toHaveBeenCalledOnce();
  expect(ports.answer).toHaveBeenCalledWith(taskId, rootTaskId, expect.any(AbortSignal));
  expect(writes.map((entry) => entry.text)).toEqual([
    "已受理任务 " + taskId + "；查询：codant task show " + taskId + "\n",
    "答案：\n中文🐜\n密钥：[REDACTED_SECRET]\n第二行\n",
    "hunt " + taskId + " completed\n",
  ]);
  const output = writes.map((entry) => entry.text).join("");
  expect(output).not.toContain(secret);
  expect(output).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u);
  expect(errors).toEqual([]);
});

it("reports an already-completed task and original history when answer retrieval fails, without resubmission", async () => {
  originalHunt("completed");
  ports.answer.mockRejectedValue(new Error("private fixture failure"));

  await expect(runRealHunt("请回答", undefined, { deliverable: "answer" })).resolves.toBe(1);
  expect(ports.hunt).toHaveBeenCalledOnce();
  expect(ports.answer).toHaveBeenCalledOnce();
  expect(ports.answer).toHaveBeenCalledWith(taskId, rootTaskId, expect.any(AbortSignal));
  expect(errors.join("")).toContain("原任务 " + taskId + " 已完成");
  expect(errors.join("")).toContain("codant task history " + taskId);
  expect(errors.join("")).toContain("请勿重新提交");
  expect(errors.join("")).not.toContain("private fixture failure");
  expect(writes.map((entry) => entry.text)).toContain("hunt " + taskId + " completed\n");
  expect(writes.some((entry) => entry.text.startsWith("答案："))).toBe(false);
});

it.each([
  ["workspace", "completed", 0],
  [undefined, "completed", 0],
  ["answer", "failed", 1],
  ["answer", "cancelled", 2],
] as const)(
  "does not query an answer for deliverable=%s and terminal status=%s",
  async (deliverable, status, expectedExit) => {
    originalHunt(status);
    const selection = deliverable === undefined ? {} : { deliverable };

    await expect(runRealHunt("任务", undefined, selection)).resolves.toBe(expectedExit);
    expect(ports.hunt).toHaveBeenCalledOnce();
    expect(ports.answer).not.toHaveBeenCalled();
    expect(writes.map((entry) => entry.text)).toContain("hunt " + taskId + " " + status + "\n");
  },
);

it("waits for both stdout callback and drain before reporting a completed answer", async () => {
  originalHunt("completed");
  ports.answer.mockResolvedValue("原回答");
  holdAnswer = true;
  let settled = false;
  const outcome = runRealHunt("请回答", undefined, { deliverable: "answer" });
  void outcome.then(() => {
    settled = true;
  });
  const answerWrite = await waitForHeldAnswer();
  expect(answerWrite.text).toBe("答案：\n原回答\n");
  expect(settled).toBe(false);
  expect(writes.some((entry) => entry.text === "hunt " + taskId + " completed\n")).toBe(false);

  answerWrite.complete();
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(writes.some((entry) => entry.text === "hunt " + taskId + " completed\n")).toBe(false);
  outputEvents.emit("drain");
  await expect(outcome).resolves.toBe(0);
  expect(writes.at(-1)?.text).toBe("hunt " + taskId + " completed\n");
  expect(ports.hunt).toHaveBeenCalledOnce();
  expect(ports.answer).toHaveBeenCalledOnce();
});

it("interrupts the answer query without resubmitting the completed task", async () => {
  originalHunt("completed");
  ports.answer.mockImplementation(
    (_task: string, _root: string, signal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const outcome = runRealHunt("请回答", undefined, { deliverable: "answer" });
  for (let attempts = 0; attempts < 20 && ports.answer.mock.calls.length === 0; attempts++)
    await Promise.resolve();
  expect(ports.answer).toHaveBeenCalledOnce();
  interrupt?.();
  await expect(outcome).resolves.toBe(130);
  expect(ports.hunt).toHaveBeenCalledOnce();
  expect(writes.some((entry) => entry.text.startsWith("答案："))).toBe(false);
  expect(writes.map((entry) => entry.text)).toContain("hunt " + taskId + " completed\n");
});

it("shows the original terminal state when interruption preceded the completed hunt", async () => {
  ports.hunt.mockImplementation(async (options: HuntOptions) => {
    const observation = new AbortController();
    await options.onAccepted?.({ taskId, rootTaskId }, observation.signal);
    interrupt?.();
    return { taskId, status: "completed" };
  });
  await expect(runRealHunt("请回答", undefined, { deliverable: "answer" })).resolves.toBe(130);
  expect(ports.answer).not.toHaveBeenCalled();
  expect(ports.hunt).toHaveBeenCalledOnce();
  expect(writes.map((entry) => entry.text)).toContain("hunt " + taskId + " completed\n");
});
