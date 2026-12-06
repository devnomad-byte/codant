import { expect, it } from "vitest";
import {
  assertQueryFrame,
  decodeTaskQueryCursor,
  evidenceRecordPage,
  recordCursor,
} from "../src/task-query-pages.js";
import type { RawQueryRecord } from "../src/task-query-pages.js";
import { queryDigest } from "../src/task-query-source.js";

it("moves a short collaboration record to the next page without breaking old fragment cursors", async () => {
  const rootId = "00000000-0000-4000-8000-000000000001";
  const senderId = "00000000-0000-4000-8000-000000000002";
  const context = {
    prefix: {
      version: 1,
      source: "task-store-journal",
      throughSeq: 13,
      fingerprint: "a".repeat(64),
    },
    id: "task-evidence",
    taskId: rootId,
    rootId,
    scope: "evidence",
    limit: 20,
  } as const;
  const timestamp = 1796145388980;
  const leading: RawQueryRecord = {
    journalSeq: 11,
    factIndex: 0,
    recordedAt: timestamp,
    command: "task.appendEvidence",
    ownerTaskId: rootId,
    observedGeneration: 1,
    source: "appendEvidence",
    version: 1,
    complete: true,
    text: "x".repeat(30_400),
  };
  const mail: RawQueryRecord = {
    ...leading,
    journalSeq: 12,
    command: "task.collaborationEvidence",
    text: JSON.stringify({
      version: 1,
      source: "host-collaboration",
      taskId: rootId,
      fact: {
        kind: "accepted",
        category: "message",
        key: senderId + ":1:00000000-0000-4000-8000-000000000003",
        rootTaskId: rootId,
        senderTaskId: senderId,
        senderGeneration: 1,
        targetTaskId: rootId,
        targetGeneration: 1,
        message: {
          id: "00000000-0000-4000-8000-000000000004",
          from: "/queen/parent/scout",
          to: "/queen/parent",
          content: "固定协作消息。".repeat(70),
          deliveryMode: "queue",
          sentAt: timestamp,
        },
        note: "协作消息已持久受理",
      },
    }),
  };
  const trailing: RawQueryRecord = { ...leading, journalSeq: 13, text: "following record" };
  async function* source() {
    yield leading;
    yield mail;
    yield trailing;
  }
  async function read(nextCursor?: string) {
    const page = await evidenceRecordPage(source(), {
      ...context,
      ...(nextCursor === undefined ? {} : { cursor: decodeTaskQueryCursor(nextCursor) }),
    });
    if (page.status !== "found") throw new Error("The in-memory evidence source must be found");
    assertQueryFrame(context.id, page);
    return page;
  }

  const first = await read();
  expect(first.data.map((row) => row.journalSeq)).toEqual([leading.journalSeq]);
  expect(first.completePage).toBe(false);
  expect(first.nextCursor).toBe(
    recordCursor(context.prefix, rootId, rootId, "evidence", leading, leading.text.length),
  );

  const second = await read(first.nextCursor);
  expect(second.data.map((row) => row.journalSeq)).toEqual([mail.journalSeq, trailing.journalSeq]);
  expect(second.data[0]).toMatchObject({
    factIndex: mail.factIndex,
    offset: 0,
    endOffset: mail.text.length,
    recordLength: mail.text.length,
    fragmentComplete: true,
    recordDigest: queryDigest(mail),
    text: mail.text,
  });
  expect(second.completePage).toBe(true);
  expect(second.nextCursor).toBeUndefined();

  const oldOffset = 48;
  const resumed = await read(
    recordCursor(context.prefix, rootId, rootId, "evidence", mail, oldOffset),
  );
  expect(resumed.data.map((row) => row.journalSeq)).toEqual([mail.journalSeq, trailing.journalSeq]);
  expect(resumed.data[0]).toMatchObject({
    offset: oldOffset,
    endOffset: mail.text.length,
    recordLength: mail.text.length,
    recordDigest: queryDigest(mail),
    text: mail.text.slice(oldOffset),
  });
});
