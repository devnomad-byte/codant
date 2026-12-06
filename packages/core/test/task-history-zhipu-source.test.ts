import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TaskHistoryReader } from "../src/ant/task-history-reader.js";
import {
  taskHistoryReadResultSchema,
  type TaskHistoryReadInput,
} from "../src/context/task-history-schema.js";

// The only replaced production port is the read-only history descriptor. Every
// test byte is synthetic and remains in RAM; no product directory is opened.
const ram = vi.hoisted(() => ({
  files: new Map<string, Buffer>(),
  opened: 0,
  closed: 0,
}));

vi.mock("../src/ant/history-source.js", () => ({
  HistorySource: class {
    private closed = false;
    private constructor(private readonly bytes: Buffer) {}
    static async open(path: string) {
      const bytes = ram.files.get(path);
      if (bytes === undefined) throw Object.assign(new Error("No RAM fixture"), { code: "ENOENT" });
      ram.opened++;
      return new this(bytes);
    }
    async stat() {
      if (this.closed) throw new Error("RAM descriptor already closed");
      return { dev: 1n, ino: 7n, size: BigInt(this.bytes.length), mtimeNs: 1n, ctimeNs: 1n };
    }
    async read(target: Buffer, offset: number, length: number, position: number) {
      if (this.closed) throw new Error("RAM descriptor already closed");
      return {
        bytesRead: this.bytes.copy(target, offset, position, position + Math.min(length, 337)),
      };
    }
    async close() {
      if (!this.closed) ram.closed++;
      this.closed = true;
    }
  },
}));

const root = "D:\\codant-test-fixtures\\wiki112-task-source-ram";
const input: TaskHistoryReadInput = {
  taskId: "task-1",
  rootTaskId: "root-1",
  kind: "model",
  source: "raw",
};
const reader = () => new TaskHistoryReader({} as never);
const line = (value: object) => `${JSON.stringify(value)}\n`;
const record = (recordId: string, role: string, extra: object = {}) => ({
  version: 1,
  source: "worker-task-history",
  taskId: input.taskId,
  rootTaskId: input.rootTaskId,
  agentId: "agent-1",
  generation: 1,
  recordId,
  envelope: { id: recordId },
  role,
  ...extra,
});
const observation = (link: string, icon?: string) => ({
  version: 1,
  state: "observed",
  responseComplete: true,
  omittedBatches: 0,
  batches: [
    {
      kind: "array",
      omittedEntries: 0,
      entries: [
        {
          kind: "source",
          fields: {
            refer: "ref-1",
            link,
            title: "测试来源",
            content: "PRIVATE_WEB_CONTENT",
            ...(icon === undefined ? {} : { icon }),
          },
          issues: [{ field: "media", reason: "missing" }],
        },
      ],
    },
  ],
});

afterEach(() => {
  expect(ram.opened).toBe(ram.closed);
  ram.files.clear();
  ram.opened = 0;
  ram.closed = 0;
});

describe("WIKI-112 task history source observation", () => {
  it("cold-pages only complete, identity-confirmed safe fields, including system failure sources", async () => {
    const url = `https://example.invalid/${"a".repeat(10000)}🙂${"b".repeat(4400)}`;
    ram.files.set(
      join(root, "task-1.jsonl"),
      Buffer.from(
        line(
          record("a", "assistant", { content: "answer", zhipuSearchObservation: observation(url) }),
        ) +
          line(
            record("s", "system", {
              content: "PRIVATE_SYSTEM_CONTENT",
              zhipuSearchObservation: {
                ...observation("https://example.invalid/partial"),
                state: "unconfirmed",
                responseComplete: false,
              },
            }),
          ) +
          line(
            record("p", "assistant", {
              zhipuSearchObservation: observation(url, "https://person:secret@example.invalid/"),
            }),
          ) +
          line(
            record("other", "assistant", {
              taskId: "another-task",
              zhipuSearchObservation: observation("https://example.invalid/WRONG_TASK"),
            }),
          ) +
          JSON.stringify(
            record("tail", "assistant", {
              zhipuSearchObservation: observation("https://example.invalid/UNFINISHED"),
            }),
          ),
      ),
    );
    const request = { ...input, includeSearchSources: true as const };
    const all = [] as ReturnType<typeof taskHistoryReadResultSchema.parse>["data"];
    let cursor: string | undefined;
    let pages = 0;
    const incompletePages = new Set<number>();
    do {
      // A fresh production reader forces each continuation to reconstruct cold.
      const page = taskHistoryReadResultSchema.parse(
        await reader().read(root, { ...request, ...(cursor === undefined ? {} : { cursor }) }),
      );
      expect(Buffer.byteLength(JSON.stringify(page.data))).toBeLessThanOrEqual(10 * 1024);
      expect(page.data.some((item) => /[\uD800-\uDBFF]$/u.test(item.text))).toBe(false);
      if (page.data.some((item) => item.recordId === "p" && item.field.startsWith("zhipuSource.")))
        incompletePages.add(pages);
      all.push(...page.data);
      cursor = page.nextCursor;
      expect(++pages).toBeLessThan(30);
    } while (cursor !== undefined);
    expect(pages).toBeGreaterThan(1);
    const link = all.filter(
      (item) => item.recordId === "a" && item.field === "zhipuSource.batch.0.entry.0.link",
    );
    let offset = 0;
    for (const part of link) {
      expect(part.textOffset).toBe(offset);
      offset += part.text.length;
    }
    expect(link.map((part) => part.text).join("")).toBe(url);
    expect(
      all.some(
        (part) =>
          part.field === "zhipuSource.batch.0.entry.0.issue.0.reason" && part.text === "missing",
      ),
    ).toBe(true);
    expect(
      all.some(
        (part) =>
          part.recordId === "s" &&
          part.kind === "message" &&
          part.role === "system" &&
          part.field === "zhipuSource.state" &&
          part.text === "unconfirmed",
      ),
    ).toBe(true);
    expect(
      all.some(
        (part) =>
          part.recordId === "s" &&
          part.field === "zhipuSource.end" &&
          part.text.includes("响应不完整"),
      ),
    ).toBe(true);
    expect(
      all.some(
        (part) => part.recordId === "p" && part.field === "zhipuSource.end" && part.valid === false,
      ),
    ).toBe(true);
    const incomplete = all.filter(
      (part) => part.recordId === "p" && part.field.startsWith("zhipuSource."),
    );
    expect(incompletePages.size).toBeGreaterThan(1);
    expect(incomplete.some((part) => part.field.endsWith(".link"))).toBe(true);
    expect(incomplete.every((part) => part.valid === false)).toBe(true);
    expect(
      all
        .filter((part) => part.recordId === "a" && part.field.startsWith("zhipuSource."))
        .every((part) => part.valid === true),
    ).toBe(true);
    const visible = JSON.stringify(all);
    for (const hidden of [
      "PRIVATE_WEB_CONTENT",
      "PRIVATE_SYSTEM_CONTENT",
      "person:secret",
      "WRONG_TASK",
      "UNFINISHED",
    ])
      expect(visible).not.toContain(hidden);
  });

  it("keeps the legacy cursor bytes and binds new mode, task, root, kind, source and session on cold reads", async () => {
    ram.files.set(
      join(root, "task-1.jsonl"),
      Buffer.from(
        line(
          record("a", "assistant", {
            content: "body ".repeat(5000),
            zhipuSearchObservation: observation("https://example.invalid/a"),
          }),
        ),
      ),
    );
    const first = await reader().read(root, input);
    expect(first.nextCursor).toBeDefined();
    if (first.nextCursor === undefined) throw new Error("missing legacy cursor");
    const legacyParts = [...first.data];
    let legacyCursor = first.nextCursor;
    while (legacyCursor !== undefined) {
      const next = await reader().read(root, { ...input, cursor: legacyCursor });
      legacyParts.push(...next.data);
      legacyCursor = next.nextCursor;
    }
    expect(legacyParts.some((item) => item.field.startsWith("zhipuSource."))).toBe(false);
    const old = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString("utf8"));
    expect(old.includeSearchSources).toBeUndefined();
    const exactLegacy = {
      version: 1,
      bytes: old.bytes,
      dev: old.dev,
      ino: old.ino,
      sha: old.sha,
      taskId: input.taskId,
      rootTaskId: input.rootTaskId,
      kind: input.kind,
      source: input.source,
      line: old.line,
      scan: old.scan,
      body: old.body,
      consumed: old.consumed,
    };
    expect(first.nextCursor).toBe(Buffer.from(JSON.stringify(exactLegacy)).toString("base64url"));
    await expect(
      reader().read(root, { ...input, cursor: first.nextCursor, includeSearchSources: true }),
    ).rejects.toThrow(/游标/);
    const modern = await reader().read(root, { ...input, includeSearchSources: true });
    expect(modern.nextCursor).toBeDefined();
    const cursor = modern.nextCursor;
    if (cursor === undefined) throw new Error("missing source cursor");
    expect(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")).includeSearchSources).toBe(
      true,
    );
    for (const altered of [
      { ...input },
      { ...input, includeSearchSources: true as const, taskId: "task-2" },
      { ...input, includeSearchSources: true as const, rootTaskId: "root-2" },
      { ...input, includeSearchSources: true as const, kind: "tool" as const },
      {
        ...input,
        includeSearchSources: true as const,
        source: "context-view" as const,
        viewId: "00000000-0000-4000-8000-000000000001",
      },
    ])
      await expect(reader().read(root, { ...altered, cursor })).rejects.toThrow(/游标/);
    await expect(
      reader().read(root, { ...input, includeSearchSources: true, cursor }, undefined, "session-2"),
    ).rejects.toThrow(/游标/);
    const next = await reader().read(root, { ...input, includeSearchSources: true, cursor });
    expect(next.state).toBe("readable");
  });

  it("only projects task-bound sources from the confirmed original session", async () => {
    ram.files.set(
      join(root, "session-1.jsonl"),
      Buffer.from(
        line(
          record("session-good", "assistant", {
            source: "session-task-history",
            sessionId: "session-1",
            zhipuSearchObservation: observation("https://example.invalid/current"),
          }),
        ) +
          line(
            record("session-wrong", "assistant", {
              source: "session-task-history",
              sessionId: "session-other",
              zhipuSearchObservation: observation("https://example.invalid/OTHER_SESSION"),
            }),
          ) +
          line(
            record("task-wrong", "assistant", {
              source: "session-task-history",
              sessionId: "session-1",
              taskId: "another-task",
              zhipuSearchObservation: observation("https://example.invalid/OTHER_TASK"),
            }),
          ),
      ),
    );
    const page = await reader().read(
      root,
      { ...input, includeSearchSources: true },
      undefined,
      "session-1",
    );
    expect(page.complete).toBe(true);
    expect(
      page.data.some(
        (item) =>
          item.recordId === "session-good" &&
          item.field.endsWith(".link") &&
          item.text === "https://example.invalid/current",
      ),
    ).toBe(true);
    expect(JSON.stringify(page.data)).not.toMatch(/OTHER_SESSION|OTHER_TASK/);
  });
});
