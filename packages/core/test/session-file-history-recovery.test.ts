import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loadModelHistory } from "../src/ant/history-manager.js";
import { readSessionGuidance } from "../src/ant/session-guidance-reader.js";

const sessionId = "fixture-session";
const taskId = "fixture-task";
const agentId = "fixture-agent";
const userId = "11111111-1111-4111-8111-111111111111";
const submissionId = "22222222-2222-4222-8222-222222222222";
const text = "saved file content\n";
const digest = createHash("sha256").update(text).digest("hex");
const size = Buffer.byteLength(text);

function fixture() {
  const user = {
    ts: 1,
    recordId: userId,
    role: "user",
    content: "Use the selected file",
    files: [{ path: "saved.txt" }],
    version: 1,
    source: "session-task-history",
    sessionId,
    taskId,
    agentId,
    generation: 1,
    submissionId,
  };
  const fact = {
    kind: "file-attachment",
    version: 1,
    recordId: "file-fact",
    userRecordId: userId,
    sessionId,
    taskId,
    rootTaskId: taskId,
    submissionId,
    requestedPath: "saved.txt",
    status: "included",
    text,
    source: {
      workspaceRoot: "/saved-workspace",
      logicalPath: "/saved-workspace/saved.txt",
      realPath: "/saved-workspace/saved.txt",
      version: {
        dev: "1",
        ino: "2",
        size: String(size),
        mtimeNs: "3",
        ctimeNs: "4",
        bytes: size,
        digest,
      },
    },
    read: { startByte: 0, endByte: size, sha256: digest },
    prefix: { startByte: 0, endByte: size, sha256: digest, complete: true },
    projection: { startByte: 0, endByte: size, sha256: digest },
  };
  return {
    user,
    fact,
    sidecar: {
      ts: 2,
      role: "system",
      name: "codant_user_file_attachments",
      version: 1,
      sessionId,
      userRecordId: userId,
      files: user.files,
      facts: [fact],
    },
  };
}

describe("session file history task identity", () => {
  it("restores the saved file through real history loading and preserves valid legacy records", async () => {
    const root = await mkdtemp(
      join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "file-history-"),
    );
    let sequence = 0;
    const load = async (rows: readonly object[], expected: "accept" | "reject") => {
      const dir = join(root, String(sequence++));
      await mkdir(dir);
      const path = join(dir, sessionId + ".jsonl");
      const raw = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
      await writeFile(path, raw, { flag: "wx" });
      if (expected === "reject") await expect(loadModelHistory(dir, sessionId)).rejects.toThrow();
      else {
        const history = await loadModelHistory(dir, sessionId);
        const selected = history.items.find((item) => item.id === userId)?.message;
        expect(selected?.role).toBe("user");
        if (selected?.role !== "user") throw new Error("user history missing");
        expect(selected.files).toEqual([{ path: "saved.txt" }]);
        expect(selected.fileAttachments?.[0]?.text).toBe(text);
      }
      expect(await readFile(path, "utf8")).toBe(raw);
    };
    const current = fixture();
    await load([current.user, current.sidecar], "accept");
    const old = {
      ts: current.user.ts,
      recordId: current.user.recordId,
      role: current.user.role,
      content: current.user.content,
      files: current.user.files,
      sessionId,
      taskId,
      submissionId,
    };
    await load([{ ...old, executionOrigin: "exec" }, current.sidecar], "accept");
    for (const change of [
      { source: "unknown" },
      { version: 2 },
      { sessionId: "another-session" },
      { taskId: "" },
      { agentId: "" },
      { generation: -1 },
    ])
      await load([{ ...current.user, ...change }, current.sidecar], "reject");
    for (const change of [
      { taskId: "another-task" },
      { rootTaskId: "another-root" },
      { submissionId: "33333333-3333-4333-8333-333333333333" },
    ])
      await load(
        [current.user, { ...current.sidecar, facts: [{ ...current.fact, ...change }] }],
        "reject",
      );
    await load([current.user, current.sidecar, current.sidecar], "reject");
  });

  it("reads attributed file guidance with the same session and task boundary", async () => {
    const { user, sidecar } = fixture();
    const source = {
      kind: "codant-guidance" as const,
      version: 1 as const,
      inputId: "44444444-4444-4444-8444-444444444444",
      revision: 1,
      contentSha256: digest,
      userRecordId: userId,
      activity: { sessionId, taskId, agentId, generation: 1 },
    };
    const base = { sessionId, bytes: 0, sha256: createHash("sha256").digest("hex") };
    const recover = (userChange: object = {}, sidecarChange: object = {}) => {
      const bytes = Buffer.from(
        JSON.stringify({ ...user, ...userChange, guidance: source }) +
          "\n" +
          JSON.stringify({ ...sidecar, ...sidecarChange }) +
          "\n",
      );
      const reader = {
        async read(buffer: Uint8Array, offset: number, length: number, position: number) {
          const part = bytes.subarray(position, position + length);
          buffer.set(part, offset);
          return { bytesRead: part.length };
        },
      };
      return readSessionGuidance(reader, bytes.length, { source, base });
    };
    await expect(recover()).resolves.toEqual({ state: "historySaved" });
    for (const change of [{ taskId: "other" }, { agentId: "other" }, { generation: 2 }])
      await expect(recover(change)).rejects.toThrow();
    await expect(
      recover(
        {},
        { facts: [{ ...sidecar.facts[0], submissionId: "33333333-3333-4333-8333-333333333333" }] },
      ),
    ).rejects.toThrow();
  });
});
