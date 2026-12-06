import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";

import type { ModelViewFiles } from "../src/ant/model-view.js";
import type { NeutralMessage } from "../src/model/types.js";
import { SCOUT_EXECUTION_GUIDANCE } from "../src/memory/project-memory-delegation.js";
import { readMemoryTask } from "../src/memory/task-source.js";

const original = vi.hoisted(() => ({ bytes: Buffer.alloc(0), closed: 0 }));
vi.mock("../src/ant/history-source.js", () => ({
  HistorySource: {
    open: async () => ({
      close: async () => {
        original.closed += 1;
      },
    }),
  },
}));
vi.mock("../src/ant/session-history-source.js", () => ({
  historySourceInfo: async () => ({ size: original.bytes.length }),
  assertHistorySource: () => undefined,
  readHistoryBytes: async (_file: unknown, offset: number, length: number) =>
    original.bytes.subarray(offset, offset + length),
}));

const workspaceRoot = resolve("D:/codant-memory-child-trace-fixture");
const identity = {
  version: 1 as const,
  taskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  rootTaskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  agentId: "scout-ant",
  generation: 1,
  workspaceRoot,
};
const capture = {
  ...identity,
  status: "completed" as const,
  title: "Read the project conventions",
};
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const scope = `v3-project-${digest("directory")}`;
const origin = {
  version: 1,
  scope,
  parentTaskId: capture.rootTaskId,
  parentAgentId: "parent-ant",
  parentGeneration: 3,
  parentArtifactId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  childTaskId: capture.taskId,
  intentId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  callId: "original-delegation",
  argumentsSHA256: digest("spawn arguments"),
};
const path = "notes/约定 file.md";
const args = JSON.stringify({ path });
const sourceText = "Ready\r\n约定\n";
const output = "1\tReady\r\n2\t约定\n3\t";
const answer = "Recorded the project's convention.";
const proof = {
  version: 1,
  path,
  bytes: Buffer.byteLength(sourceText),
  sha256: digest(sourceText),
  artifactId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  baselineSHA256: digest("initial execution snapshot"),
  argumentsSHA256: digest(args),
  outputSHA256: digest(output),
};
const readObservation = {
  kind: "tool-result",
  isError: false,
  projectMemoryRead: proof,
  version: {
    dev: "17",
    ino: "31",
    ctimeNs: "2",
    mtimeNs: "3",
    size: String(proof.bytes),
    bytes: proof.bytes,
    digest: proof.sha256,
  },
};

function row(id: string, message: NeutralMessage, extra: Record<string, unknown> = {}) {
  return {
    ...identity,
    source: "worker-task-history",
    recordId: id,
    ...message,
    envelope: { id, source: message.role, message },
    message,
    ...extra,
  };
}

const title = row(
  "title",
  { role: "user", content: capture.title },
  { childProjectMemorySource: origin },
);
const guidance = row(
  "guidance",
  { role: "system", content: SCOUT_EXECUTION_GUIDANCE },
  {
    observation: { kind: "scout-execution-guidance" },
  },
);
const call = row(
  "assistant-call",
  {
    role: "assistant",
    content: "",
    toolCalls: [{ callId: "original-read", name: "read_file", arguments: args }],
  },
  { observation: { kind: "model-result", finishReason: "tool_use" } },
);
const filed = (content = output, observation: Record<string, unknown> = readObservation) =>
  row(
    "file-reading",
    { role: "tool", name: "read_file", toolCallId: "original-read", content },
    {
      observation,
    },
  );
const terminal = row(
  "answer",
  { role: "assistant", content: answer },
  {
    observation: { kind: "model-result", finishReason: "stop" },
    sharedMemoryScope: scope,
  },
);

async function read(rows: readonly Record<string, unknown>[]) {
  const previouslyClosed = original.closed;
  original.bytes = Buffer.from(rows.map((entry) => JSON.stringify(entry) + "\n").join(""));
  const result = await readMemoryTask(workspaceRoot, capture, {} as ModelViewFiles);
  expect(original.closed).toBe(previouslyClosed + 1);
  return result;
}

it("retains only verified child trace facts for the independent host certificate check", async () => {
  const withRead = await read([title, guidance, call, filed(), terminal]);
  expect(withRead.eligible).toBe(true);
  expect(withRead.sharedMemoryScope).toBeUndefined();
  expect(withRead.childTrace).toEqual({
    delegation: origin,
    reads: [{ ...proof, callId: "original-read" }],
    answerSHA256: digest(answer),
  });
  expect(JSON.stringify(withRead.records)).not.toContain(origin.intentId);
  expect((await read([title, guidance, terminal])).childTrace?.reads).toEqual([]);
});

it.each([
  [
    "unknown title observation",
    [{ ...title, observation: "unknown" }, guidance, call, filed(), terminal],
  ],
  [
    "malformed origin",
    [
      { ...title, childProjectMemorySource: { ...origin, shadow: true } },
      guidance,
      call,
      filed(),
      terminal,
    ],
  ],
  [
    "wrong arguments digest",
    [
      title,
      guidance,
      call,
      filed(output, {
        ...readObservation,
        projectMemoryRead: { ...proof, argumentsSHA256: digest("other raw args") },
      }),
      terminal,
    ],
  ],
  [
    "changed line with rehashed output",
    [
      title,
      guidance,
      call,
      filed(output.replace("Ready", "Later"), {
        ...readObservation,
        projectMemoryRead: { ...proof, outputSHA256: digest(output.replace("Ready", "Later")) },
      }),
      terminal,
    ],
  ],
  [
    "partial descriptor",
    [
      title,
      guidance,
      call,
      filed(output, { ...readObservation, version: { ...readObservation.version, size: "999" } }),
      terminal,
    ],
  ],
  [
    "attempted read without a proof",
    [title, guidance, call, filed(output, { kind: "tool-result" }), terminal],
  ],
  [
    "untrusted fixed-text mail",
    [
      title,
      row("mail", { role: "user", content: SCOUT_EXECUTION_GUIDANCE }, { antMailOrigin: {} }),
      call,
      filed(),
      terminal,
    ],
  ],
  [
    "later assistant row",
    [
      title,
      guidance,
      call,
      filed(),
      terminal,
      row(
        "later",
        { role: "assistant", content: "Late reply" },
        { observation: { kind: "model-result", finishReason: "stop" } },
      ),
    ],
  ],
  [
    "post-answer auxiliary row",
    [
      title,
      guidance,
      call,
      filed(),
      terminal,
      { ...capture, source: "worker-task-context", name: "codant_compaction_attempt" },
    ],
  ],
] as const)("keeps exact extraction with %s", async (_caseName, rows) => {
  const result = await read(rows);
  expect(result.eligible).toBe(true);
  expect(result.childTrace).toBeUndefined();
});
