import { beforeEach, expect, it, vi } from "vitest";
import type { ExecClient } from "@codant/api/exec-client";
import type { ExecRequestInput } from "@codant/api/exec-protocol";
import { parseExecArgs } from "../src/exec-arguments.js";
import { runExecCli, runExecResumeCli } from "../src/exec.js";

// Only the original API connection and dangerous IO ports are replaced.
// This covers CLI request admission, not daemon history, SQLite, model or physical FD execution.
const ram = vi.hoisted(() => {
  const requests: ExecRequestInput[] = [];
  const outputs: string[] = [];
  return {
    requests,
    outputs,
    close: vi.fn(async () => undefined),
    stdin: vi.fn(async () => "RAM stdin"),
    images: vi.fn(async () => []),
  };
});
vi.mock("@codant/api/exec", async () => {
  const { ExecClientError } = await import("@codant/api/exec-client");
  const { execRequestSchema, execResultSchema } = await import("@codant/api/exec-protocol");
  return {
    ExecClientError,
    connectExecClient: async () => ({
      client: {
        async run(input: ExecRequestInput, options?: Parameters<ExecClient["run"]>[1]) {
          const request = execRequestSchema.parse(input);
          ram.requests.push(request);
          const taskId = "RAM-task-" + ram.requests.length;
          const receipt = {
            version: 1,
            status: "accepted",
            sessionId: "RAM-session",
            submissionId: request.submissionId,
            taskId,
            rootTaskId: taskId,
            createdAt: 1,
          } as const;
          options?.onAccepted?.(receipt);
          return {
            result: execResultSchema.parse({
              receipt,
              status: "completed",
              answerCompleted: true,
              taskValidation: "not_applicable",
              physicalClosed: true,
              reply: null,
            }),
            reply: undefined,
          };
        },
        async cancel() {
          throw new Error("Unexpected cancellation in bounded request fixture");
        },
      },
      close: ram.close,
    }),
  };
});
vi.mock("../src/exec-input.js", () => ({
  readExecStdin: ram.stdin,
  readExecImages: ram.images,
}));
vi.mock("../src/daemon-spawn.js", () => ({ ensureDaemon: async () => "existing" }));
vi.mock("../src/exec-output.js", () => ({
  writeExecOutput: async (_stream: unknown, text: string) => {
    ram.outputs.push(text);
  },
  writeExecOutputFile: async () => {
    throw new Error("No output-file IO in this fixture");
  },
}));

beforeEach(() => {
  ram.requests.length = 0;
  ram.outputs.length = 0;
  ram.close.mockClear();
  ram.stdin.mockClear();
  ram.images.mockClear();
});

it("actual parsed resume and exported resume share the original API path with fresh submissions", async () => {
  const cwd = "/RAM/original-workspace";
  const main = parseExecArgs([
    "resume",
    "--last",
    "--mode",
    "confirm",
    "--model",
    "main-model",
    "--json",
    "-",
    "main question",
  ]);
  expect(await runExecCli(main, cwd)).toBe(0);
  const wrapped = parseExecArgs([
    "--mode",
    "auto",
    "--model",
    "wrapper-model",
    "--json",
    "-",
    "wrapper question",
  ]);
  expect(wrapped.command).toBe("run");
  expect(await runExecResumeCli(wrapped, cwd)).toBe(0);
  expect(wrapped.command).toBe("run");
  expect(ram.requests).toHaveLength(2);
  const [first, second] = ram.requests;
  if (first === undefined || second === undefined) throw new Error("Missing original API requests");
  expect(first).toMatchObject({
    cwd,
    text: "main question\n\nRAM stdin",
    mode: "confirm",
    modelAlias: "main-model",
    ephemeral: false,
    resumeLast: true,
    skipGitRepoCheck: false,
  });
  expect(second).toMatchObject({
    cwd,
    text: "wrapper question\n\nRAM stdin",
    mode: "auto",
    modelAlias: "wrapper-model",
    ephemeral: false,
    resumeLast: true,
    skipGitRepoCheck: false,
  });
  expect(first.submissionId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(second.submissionId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(second.submissionId).not.toBe(first.submissionId);
  expect(first).not.toHaveProperty("initialHistory");
  expect(second).not.toHaveProperty("initialHistory");
  expect(ram.stdin).toHaveBeenCalledTimes(2);
  expect(ram.images).toHaveBeenCalledTimes(2);
  expect(ram.close).toHaveBeenCalledTimes(2);
});
