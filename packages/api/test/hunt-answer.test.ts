import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "./fixtures/offline.js";
import { readHuntAnswer } from "../src/hunt-answer.js";
import {
  decodeTaskQueryCursor,
  evidenceRecordPage,
  type RawQueryRecord,
} from "../src/task-query-pages.js";
import type { TaskEvidenceResponse } from "../src/scheduler-protocol.js";

// Only the daemon query transport is substituted. The response pages are built
// by the real bounded evidence-page producer over in-memory journal records.
const query = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../src/task-query-client.js", () => ({ requestTaskQuery: query.request }));

const rootId = "4d6d536a-ee77-4111-81df-b6a8a0ffc44b";
const childId = "e3bd32ae-d398-4da0-ae0b-e80828ca4c76";
const artifactId = "f1a5f91b-702e-4a40-9398-edb8fccdc014";
const factId = "8ab81d74-c83e-45f2-a41e-008e398e6b5a";
const parentAgent = "ant-parent";
const childAgent = "ant-child";
const candidateSHA256 = "b".repeat(64);
const checkPlanSHA256 = "c".repeat(64);
const prefix = {
  source: "task-store-journal" as const,
  version: 1 as const,
  throughSeq: 1000,
  fingerprint: "a".repeat(64),
};
type Page = Extract<TaskEvidenceResponse, { status: "found" }>;
type ChangePage = (page: Page, index: number) => Page;

function result(reply: string, generation = 2, agentId = parentAgent): string {
  return JSON.stringify({
    version: 1,
    source: "worker-task-result",
    agentId,
    generation,
    kind: "answer",
    hadToolActivity: true,
    reply,
  });
}

function delivery(taskId = rootId, generation = 2, agentId = parentAgent): string {
  return JSON.stringify({
    version: 1,
    source: "hunt-delivery-confirmed",
    taskId,
    rootTaskId: rootId,
    parentTaskId: taskId === rootId ? null : rootId,
    artifactId,
    agentId,
    generation,
    deliverable: "answer",
    candidateSHA256,
    checkPlanSHA256,
    validation: "actual-safe-answer",
    activity: {
      toolCalls: 2,
      readOnlyCalls: 0,
      localCalls: 2,
      unclassifiedCalls: 0,
      approvalDenied: false,
      effects: [],
      failedEffects: 0,
      unknownEffects: 0,
    },
  });
}

function appended(
  journalSeq: number,
  text: string,
  taskId = rootId,
  generation = 2,
): RawQueryRecord {
  return {
    journalSeq,
    factIndex: 0,
    recordedAt: 1700000000 + journalSeq,
    command: "task.appendEvidence",
    ownerTaskId: taskId,
    version: 1,
    complete: true,
    source: "appendEvidence",
    text,
    observedGeneration: generation,
  };
}

function completion(
  journalSeq: number,
  taskId = rootId,
  generation = 2,
  terminalSeq = journalSeq,
): RawQueryRecord[] {
  const accepted = {
    kind: "task.patch",
    id: taskId,
    clear: ["lease"],
    set: {
      status: "pending",
      acceptanceMet: true,
      acceptanceGeneration: generation,
      acceptanceEvidence: JSON.stringify({
        source: "hunt-delivery-confirmed",
        artifactId,
        candidateSHA256,
        checkPlanSHA256,
        deliverable: "answer",
      }),
      updatedAt: 1700000000 + journalSeq,
    },
  };
  const terminal = {
    kind: "task.patch",
    id: taskId,
    set: { status: "completed", updatedAt: 1700000000 + terminalSeq },
  };
  const base = {
    recordedAt: 1700000000 + journalSeq,
    command: "task.complete",
    ownerTaskId: taskId,
    version: 1 as const,
    complete: true,
    source: "task.patch" as const,
  };
  return [
    { ...base, journalSeq, factIndex: 0, text: JSON.stringify(accepted) },
    { ...base, journalSeq: terminalSeq, factIndex: 1, text: JSON.stringify(terminal) },
  ];
}

function successful(reply: string): RawQueryRecord[] {
  return [appended(10, result(reply)), appended(11, delivery()), ...completion(12)];
}

function chunkedResult(reply: string): { raw: string; records: RawQueryRecord[] } {
  const raw = result(reply);
  const records: RawQueryRecord[] = [];
  for (let offset = 0; offset < raw.length; offset += 65_536) {
    records.push(
      appended(
        10 + records.length,
        JSON.stringify({
          version: 1,
          source: "scout-evidence-chunk",
          factId,
          offset,
          totalCodeUnits: raw.length,
          text: raw.slice(offset, offset + 65_536),
        }),
      ),
    );
  }
  return { raw, records };
}

function serve(records: readonly RawQueryRecord[], change?: ChangePage): Page[] {
  const seen: Page[] = [];
  query.request.mockImplementation(
    async (method: string, params: { taskId: string; limit: number; cursor?: string }) => {
      expect(method).toBe("task/evidence");
      expect(params.taskId).toBe(rootId);
      expect(params.limit).toBe(50);
      const cursor = params.cursor === undefined ? undefined : decodeTaskQueryCursor(params.cursor);
      const source = async function* () {
        yield* records;
      };
      const original = await evidenceRecordPage(source(), {
        prefix,
        taskId: rootId,
        rootId,
        ...(cursor === undefined ? {} : { cursor }),
        id: "task-query",
        limit: 50,
        scope: "evidence",
      });
      if (original.status !== "found") throw new Error("Fixture did not produce an evidence page");
      const page = change?.(original, seen.length) ?? original;
      seen.push(page);
      return page;
    },
  );
  return seen;
}

beforeEach(() => {
  query.request.mockReset();
});
afterEach(() => {
  query.request.mockReset();
});

it("returns the complete original answer after the same task and generation were delivered and completed", async () => {
  const answer = "第一行：42\n第二行：完整答案 🐜";
  const pages = serve(successful(answer));

  await expect(readHuntAnswer(rootId, rootId)).resolves.toBe(answer);
  expect(query.request).toHaveBeenCalledOnce();
  expect(query.request).toHaveBeenCalledWith(
    "task/evidence",
    { taskId: rootId, limit: 50 },
    undefined,
    expect.objectContaining({ timeoutMs: expect.any(Number) }),
  );
  expect(pages[0]?.completePage).toBe(true);
});

it("ignores same-root child and older exhausted or answer generations in favor of the accepted parent generation", async () => {
  const answer = "父任务第三代的最终答复";
  serve([
    appended(
      1,
      JSON.stringify({
        version: 1,
        source: "worker-task-result",
        agentId: parentAgent,
        generation: 1,
        kind: "exhausted",
        hadToolActivity: true,
        reason: "超过最大轮次 6",
      }),
      rootId,
      1,
    ),
    appended(2, result("旧世代答复", 2), rootId, 2),
    appended(3, delivery(rootId, 2), rootId, 2),
    appended(4, result("子蚁答复", 1, childAgent), childId, 1),
    appended(5, delivery(childId, 1, childAgent), childId, 1),
    ...completion(6, childId, 1),
    appended(7, result(answer, 3), rootId, 3),
    appended(8, delivery(rootId, 3), rootId, 3),
    ...completion(9, rootId, 3),
  ]);

  await expect(readHuntAnswer(rootId, rootId)).resolves.toBe(answer);
});

it("rejects contradictory exhausted and accepted answers from the same generation", async () => {
  serve([
    appended(
      9,
      JSON.stringify({
        version: 1,
        source: "worker-task-result",
        agentId: parentAgent,
        generation: 2,
        kind: "exhausted",
        reason: "超过最大轮次",
        hadToolActivity: true,
      }),
    ),
    ...successful("原答案"),
  ]);
  await expect(readHuntAnswer(rootId, rootId)).rejects.toThrow();
});

it("reassembles one original evidence record split across protocol pages", async () => {
  const answer = "长回答 🐜\n".repeat(6000);
  const pages = serve(successful(answer));

  await expect(readHuntAnswer(rootId, rootId)).resolves.toBe(answer);
  const fragments = pages.flatMap((page) => page.data).filter((entry) => entry.journalSeq === 10);
  expect(fragments.length).toBeGreaterThan(1);
  expect(new Set(fragments.map((entry) => entry.recordDigest)).size).toBe(1);
  expect(fragments[0]?.offset).toBe(0);
  expect(fragments.at(-1)?.fragmentComplete).toBe(true);
  for (let index = 1; index < fragments.length; index++)
    expect(fragments[index]?.offset).toBe(fragments[index - 1]?.endOffset);
});

it("reassembles actual 65536-code-unit scout evidence chunks across a split emoji", async () => {
  const placeholder = result("");
  const replyOffset = placeholder.indexOf('"reply":""') + '"reply":"'.length;
  expect(replyOffset).toBeGreaterThan(0);
  const answer = "汉".repeat(65_535 - replyOffset) + "🐜" + "汉".repeat(130_000);
  const { raw, records } = chunkedResult(answer);
  expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(512 * 1024);
  expect(raw.charCodeAt(65_535)).toBe(answer.charCodeAt(65_535 - replyOffset));
  expect(raw.charCodeAt(65_535)).toBeGreaterThanOrEqual(0xd800);
  expect(raw.charCodeAt(65_535)).toBeLessThanOrEqual(0xdbff);
  expect(raw.charCodeAt(65_536)).toBeGreaterThanOrEqual(0xdc00);
  expect(raw.charCodeAt(65_536)).toBeLessThanOrEqual(0xdfff);
  expect(records.length).toBeGreaterThan(2);
  for (const [index, record] of records.entries()) {
    const chunk = JSON.parse(record.text) as {
      offset: number;
      text: string;
      totalCodeUnits: number;
    };
    expect(chunk.offset).toBe(index * 65_536);
    expect(chunk.totalCodeUnits).toBe(raw.length);
    expect(chunk.text.length).toBe(Math.min(65_536, raw.length - chunk.offset));
  }
  const pages = serve([...records, appended(20, delivery()), ...completion(21)]);

  await expect(readHuntAnswer(rootId, rootId)).resolves.toBe(answer);
  expect(pages.length).toBeGreaterThan(1);
}, 30_000);

it("rejects an incomplete scout evidence chunk sequence", async () => {
  const answer = "汉".repeat(180_000);
  const { raw, records } = chunkedResult(answer);
  expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(512 * 1024);
  expect(records.length).toBeGreaterThan(2);
  serve([
    ...records.filter((_record, index) => index !== 1),
    appended(20, delivery()),
    ...completion(21),
  ]);

  await expect(readHuntAnswer(rootId, rootId)).rejects.toThrow();
}, 30_000);

it.each(["missing", "misaligned"] as const)(
  "rejects a %s fragment of an original paginated record",
  async (corruption) => {
    const answer = "完整记录".repeat(8000);
    const pages = serve(successful(answer), (page, index) => {
      if (index !== 0) return page;
      const first = page.data[0];
      if (!first || first.journalSeq !== 10 || first.fragmentComplete)
        throw new Error("Fixture did not split the original evidence record");
      return {
        ...page,
        data:
          corruption === "missing"
            ? page.data.slice(1)
            : [
                { ...first, offset: first.offset + 1, text: first.text.slice(1) },
                ...page.data.slice(1),
              ],
      };
    });

    await expect(readHuntAnswer(rootId, rootId)).rejects.toThrow();
    expect(pages[0]?.completePage).toBe(false);
  },
);

it.each(["worker", "delivery", "terminal"] as const)(
  "rejects when the original %s evidence is missing",
  async (missing) => {
    const records = successful("原答案");
    serve(
      records.filter((record) => {
        if (missing === "worker") return record.journalSeq !== 10;
        if (missing === "delivery") return record.journalSeq !== 11;
        return !(record.journalSeq === 12 && record.factIndex === 1);
      }),
    );

    await expect(readHuntAnswer(rootId, rootId)).rejects.toThrow();
  },
);

it.each(["delivery-generation", "completion-generation", "completion-journal"] as const)(
  "rejects mismatched original %s",
  async (mismatch) => {
    serve([
      appended(10, result("原答案")),
      appended(11, delivery(rootId, mismatch === "delivery-generation" ? 1 : 2)),
      ...completion(
        12,
        rootId,
        mismatch === "completion-generation" ? 1 : 2,
        mismatch === "completion-journal" ? 13 : 12,
      ),
    ]);

    await expect(readHuntAnswer(rootId, rootId)).rejects.toThrow();
  },
);

it.each(["watermark", "fingerprint"] as const)(
  "rejects a changed evidence %s between pages",
  async (changed) => {
    const pages = serve(successful("跨页答案".repeat(8000)), (page, index) => {
      if (index !== 1) return page;
      return changed === "watermark"
        ? { ...page, throughSeq: page.throughSeq + 1 }
        : { ...page, fingerprint: "d".repeat(64) };
    });

    await expect(readHuntAnswer(rootId, rootId)).rejects.toThrow();
    expect(pages.length).toBeGreaterThan(1);
  },
);
