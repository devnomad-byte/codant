import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SessionHistoryReader } from "../src/ant/session-history-reader.js";
import type { HistoryReadPage } from "../src/ant/session-history-reader.js";
import { HistoryJsonlFilter } from "../src/ant/history-jsonl-filter.js";
import type { HistoryFragment } from "../src/ant/history-jsonl-filter.js";

const memory = vi.hoisted(() => ({
  bytes: Buffer.alloc(0),
  reads: 0,
  opened: 0,
  closed: 0,
  closeAttempts: 0,
  closeFailure: false,
  paths: [] as string[],
}));

// Only the read-only physical source is replaced. The tokenizer, UTF-8 decoder,
// snapshot checks, cursor cache and result packing remain production code.
vi.mock("../src/ant/history-source.js", async (importOriginal) => {
  const { HistorySourceIdentityError } =
    await importOriginal<typeof import("../src/ant/history-source.js")>();
  const stat = () => ({
    dev: 1n,
    ino: 7n,
    size: BigInt(memory.bytes.length),
    isFile: () => true,
  });
  return {
    HistorySourceIdentityError,
    historyLogicalInfo: async (path: string) => {
      memory.paths.push(path);
      return stat();
    },
    HistorySource: {
      async open(path: string) {
        memory.paths.push(path);
        memory.opened++;
        let closed = false;
        return {
          stat: async () => stat(),
          read: async (target: Buffer, offset: number, length: number, position: number) => {
            if (closed) throw new Error("RAM descriptor is closed");
            memory.reads++;
            return {
              bytesRead: memory.bytes.copy(
                target,
                offset,
                position,
                position + Math.min(length, 337),
              ),
              buffer: target,
            };
          },
          close: async () => {
            memory.closeAttempts++;
            if (memory.closeFailure) throw new Error("original close unavailable");
            if (!closed) memory.closed++;
            closed = true;
          },
        };
      },
    },
  };
});

afterEach(() => {
  memory.bytes = Buffer.alloc(0);
  memory.reads = 0;
  memory.opened = 0;
  memory.closed = 0;
  memory.closeAttempts = 0;
  memory.closeFailure = false;
  memory.paths.length = 0;
  vi.restoreAllMocks();
});

describe("WIKI112 saved source observation", () => {
  it("old readers skip dense source fragments before packing and pin each handle's mode", async () => {
    const entry = {
      kind: "source",
      fields: { refer: "r1", link: "https://example.invalid", title: "saved" },
      issues: ["refer", "link", "title", "media", "publish_date", "content", "icon"].map(
        (field) => ({ field, reason: "missing" }),
      ),
    };
    const batch = { kind: "array", omittedEntries: 0, entries: Array(50).fill(entry) };
    const observation = {
      version: 1,
      state: "observed",
      responseComplete: true,
      omittedBatches: 0,
      batches: Array(8).fill(batch),
    };
    memory.bytes = Buffer.from(
      JSON.stringify({
        role: "assistant",
        content: "legacy body",
        zhipuSearchObservation: observation,
      }) + "\n",
    );
    const reader = await SessionHistoryReader.open("RAM-HISTORY", "legacy-source", "sessions");
    try {
      const first = await reader.read(0);
      expect(await reader.read(0, false)).toBe(first);
      await expect(reader.read(0, true)).rejects.toThrow("模式已绑定");
      const pages = [first];
      while (!pages.at(-1)?.done && pages.length < 5) {
        pages.push(await reader.read(pages.length, false));
      }
      expect(pages.at(-1)?.done).toBe(true);
      const all = pages.flatMap((page) => page.fragments);
      expect(
        all.some((item) => item.kind === "zhipuSource" || item.kind === "zhipuSourceEnd"),
      ).toBe(false);
      expect(
        all
          .filter((item) => item.kind === "text" && item.field === "content")
          .map((item) => item.text)
          .join(""),
      ).toBe("legacy body");
    } finally {
      await reader.close();
    }
    const modern = await SessionHistoryReader.open("RAM-HISTORY", "modern-source", "sessions");
    try {
      const first = await modern.read(0, true);
      expect(await modern.read(0, true)).toBe(first);
      await expect(modern.read(0, false)).rejects.toThrow("模式已绑定");
      let page = first;
      let cursor = 1;
      while (
        !page.fragments.some((item) => item.kind === "zhipuSource") &&
        !page.done &&
        cursor < 5
      )
        page = await modern.read(cursor++, true);
      expect(page.fragments.some((item) => item.kind === "zhipuSource")).toBe(true);
    } finally {
      await modern.close();
    }
    expect(memory.opened).toBe(memory.closed);
  });

  it("checks source owner role and counts escaped JSON toward the 256 KiB limit", () => {
    const parse = (role: string, source: unknown): HistoryFragment[] => {
      const raw = JSON.stringify({ role, content: "body", zhipuSearchObservation: source });
      const filter = new HistoryJsonlFilter(0);
      const fragments: HistoryFragment[] = [];
      for (let at = 0; at < raw.length; at += 4096)
        fragments.push(...filter.push(raw.slice(at, at + 4096)));
      fragments.push(...filter.finish());
      return fragments;
    };
    const source = (title: string, count: number) => ({
      version: 1,
      state: "observed",
      responseComplete: false,
      omittedBatches: 0,
      batches: [
        {
          kind: "array",
          omittedEntries: 0,
          entries: Array.from({ length: count }, () => ({
            kind: "source",
            fields: { title },
            issues: [],
          })),
        },
      ],
    });
    for (const role of ["user", "tool"]) {
      const result = parse(role, source("safe", 1));
      expect(result.some((item) => item.kind === "zhipuSource")).toBe(false);
      expect(result).toContainEqual(
        expect.objectContaining({ kind: "zhipuSourceEnd", valid: false }),
      );
      const reversed = JSON.stringify({
        zhipuSearchObservation: source("source before role", 1),
        role,
        content: "body",
      });
      const filter = new HistoryJsonlFilter(0);
      const beforeEnd: HistoryFragment[] = [];
      for (let at = 0; at < reversed.length; at += 17)
        beforeEnd.push(...filter.push(reversed.slice(at, at + 17)));
      expect(beforeEnd.some((item) => item.kind === "zhipuSource")).toBe(false);
      const finished = filter.finish();
      expect(finished.some((item) => item.kind === "zhipuSource")).toBe(false);
      expect(finished).toContainEqual(
        expect.objectContaining({ kind: "zhipuSourceEnd", valid: false }),
      );
    }
    for (const role of ["assistant", "system"]) {
      expect(parse(role, source("a".repeat(12_000), 10))).toContainEqual({
        kind: "zhipuSourceEnd",
        lineOffset: 0,
        valid: true,
      });
    }
    // Decoded scalar bytes are below 256 KiB, but JSON-escaped backslashes exceed it.
    const escaped = parse("assistant", source("\\".repeat(10_000), 20));
    expect(escaped).toContainEqual(
      expect.objectContaining({ kind: "zhipuSourceEnd", valid: false }),
    );
  });

  it("reads long safe links across bounded pages with exact offsets, source order and incomplete status", async () => {
    const longLink = `https://example.invalid/${"a".repeat(14_600)}😀`;
    const observation = {
      version: 1,
      state: "observed",
      responseComplete: false,
      batches: [
        {
          kind: "array",
          omittedEntries: 0,
          entries: [
            {
              kind: "source",
              fields: {
                refer: "ref_1",
                link: longLink,
                title: "来源一",
                content: "PRIVATE_PAGE_BODY",
              },
              issues: [{ field: "media", reason: "missing" }],
            },
          ],
        },
        {
          kind: "array",
          omittedEntries: 2,
          entries: [
            {
              kind: "source",
              fields: { refer: "ref_1", link: "https://other.invalid/", title: "来源二" },
              issues: [],
            },
          ],
        },
      ],
      omittedBatches: 1,
    };
    memory.bytes = Buffer.from(
      JSON.stringify({
        role: "assistant",
        content: "原回答",
        zhipuSearchObservation: observation,
      }) + "\n",
    );
    const reader = await SessionHistoryReader.open("RAM-HISTORY", "session-source", "sessions");
    const pages: HistoryReadPage[] = [];
    try {
      for (let cursor = 0; cursor < 30; cursor++) {
        const page = await reader.read(cursor, true);
        pages.push(page);
        expect(
          Buffer.byteLength(JSON.stringify({ ...page, attachments: true, sourceDetails: true })),
        ).toBeLessThanOrEqual(14 * 1024);
        if (page.done) break;
      }
      expect(pages.at(-1)?.done).toBe(true);
      const all = pages.flatMap((page) => page.fragments);
      const links = all.filter(
        (fragment) =>
          fragment.kind === "zhipuSource" &&
          fragment.field === "link" &&
          fragment.batchIndex === 0 &&
          fragment.entryIndex === 0,
      );
      let restored = "";
      for (const part of links) {
        expect(part.textOffset).toBe(restored.length);
        expect(part.text.isWellFormed()).toBe(true);
        restored += part.text;
      }
      expect(links.length).toBeGreaterThan(1);
      expect(restored).toBe(longLink);
      expect(all).toContainEqual(
        expect.objectContaining({ kind: "zhipuSource", field: "responseComplete", text: "false" }),
      );
      expect(all).toContainEqual(
        expect.objectContaining({
          kind: "zhipuSource",
          field: "refer",
          batchIndex: 1,
          entryIndex: 0,
          text: "ref_1",
        }),
      );
      expect(all).toContainEqual(
        expect.objectContaining({
          kind: "zhipuSource",
          field: "issue.reason",
          batchIndex: 0,
          entryIndex: 0,
          issueIndex: 0,
          text: "missing",
        }),
      );
      expect(all).toContainEqual({ kind: "zhipuSourceEnd", lineOffset: 0, valid: true });
      expect(JSON.stringify(all)).not.toContain("PRIVATE_PAGE_BODY");
    } finally {
      await reader.close();
    }
    expect(memory.opened).toBe(memory.closed);
  });

  it("withholds unsafe historical fields and explicitly marks malformed and out-of-bounds sources", () => {
    const unsafe = "https://example.invalid/path?token=PRIVATE_TOKEN_7291";
    const make = (observation: unknown): HistoryFragment[] => {
      const raw = JSON.stringify({
        role: "assistant",
        content: "normal answer",
        zhipuSearchObservation: observation,
      });
      const filter = new HistoryJsonlFilter(42);
      const output: HistoryFragment[] = [];
      for (let at = 0; at < raw.length; at += 17)
        output.push(...filter.push(raw.slice(at, at + 17)));
      output.push(...filter.finish());
      return output;
    };
    const source = (link: string) => ({
      version: 1,
      state: "observed",
      responseComplete: true,
      omittedBatches: 0,
      batches: [
        {
          kind: "array",
          omittedEntries: 0,
          entries: [{ kind: "source", fields: { refer: "r1", link }, issues: [] }],
        },
      ],
    });
    for (const sample of [
      source(unsafe),
      source(`https://example.invalid/${"a".repeat(16_384)}`),
      { ...source("https://example.invalid"), version: 2 },
      {
        ...source("https://example.invalid"),
        batches: Array(9).fill(source("https://example.invalid").batches[0]),
      },
    ]) {
      const output = make(sample);
      expect(output).toContainEqual(
        expect.objectContaining({ kind: "zhipuSourceEnd", lineOffset: 42, valid: false }),
      );
      expect(JSON.stringify(output)).not.toContain("PRIVATE_TOKEN_7291");
      expect(
        output
          .filter((item) => item.kind === "text" && item.field === "content")
          .map((item) => item.text)
          .join(""),
      ).toBe("normal answer");
    }
  });
});

function field(
  fragments: readonly HistoryFragment[],
  lineOffset: number,
  group: string,
  index: number,
  name: string,
): string {
  let value = "";
  for (const fragment of fragments) {
    if (
      fragment.kind !== "attachment" ||
      fragment.lineOffset !== lineOffset ||
      fragment.group !== group ||
      fragment.index !== index ||
      fragment.field !== name
    )
      continue;
    expect(fragment.textOffset).toBe(value.length);
    expect(fragment.text.isWellFormed()).toBe(true);
    value += fragment.text;
  }
  return value;
}

describe("WIKI018 bounded historical attachment projection", () => {
  it("keeps ordered saved images and full file evidence across pages without touching assets or raw history", async () => {
    const body = "saved 😀 file text\n".repeat(960);
    const digest = createHash("sha256").update(body).digest("hex");
    const longPath = "/source/" + "目录/".repeat(2200) + "captured.txt";
    const byteLength = Buffer.byteLength(body);
    const fact = {
      kind: "file-attachment",
      version: 1,
      recordId: "fact-1",
      userRecordId: "user-1",
      sessionId: "session-1",
      taskId: "task-1",
      rootTaskId: "root-1",
      submissionId: "11111111-1111-4111-8111-111111111111",
      requestedPath: "captured.txt",
      status: "included",
      text: body,
      source: {
        workspaceRoot: "/source",
        logicalPath: longPath,
        realPath: longPath,
        version: {
          dev: "PRIVATE_DEVICE",
          ino: "PRIVATE_INODE",
          size: String(byteLength),
          mtimeNs: "1",
          ctimeNs: "1",
          bytes: byteLength,
          digest,
        },
      },
      read: { startByte: 0, endByte: byteLength, sha256: digest },
      prefix: { startByte: 0, endByte: byteLength, sha256: digest, complete: true },
      projection: { startByte: 0, endByte: byteLength, sha256: digest },
    };
    const user = JSON.stringify({
      role: "user",
      recordId: "user-1",
      content: "compare saved inputs",
      files: [{ path: "captured.txt" }],
      contentParts: [
        { type: "text", text: "before" },
        {
          type: "imageRef",
          image: {
            version: 1,
            sourceSessionId: "original-session",
            mime: "image/png",
            sizeBytes: 123,
            file: "11111111-1111-4111-8111-111111111111.png",
            sha256: "a".repeat(64),
            detail: "high",
          },
        },
        { type: "text", text: "after 😀" },
      ],
      images: [
        {
          file: "12345678.png",
          mime: "image/png",
          sizeBytes: 12,
          dataB64: "PRIVATE_BASE64".repeat(12_000),
        },
      ],
      searchCalls: [{ secret: "PRIVATE_SEARCH" }],
      nativeSearch: { token: "PRIVATE_NATIVE" },
    });
    const sidecar = JSON.stringify({
      role: "system",
      name: "codant_user_file_attachments",
      version: 1,
      sessionId: "session-1",
      userRecordId: "user-1",
      files: [{ path: "captured.txt" }],
      facts: [fact],
    });
    memory.bytes = Buffer.from(user + "\n" + sidecar + "\n");
    const original = Buffer.from(memory.bytes);
    const reader = await SessionHistoryReader.open("RAM-HISTORY", "session-1", "sessions");
    const pages: HistoryReadPage[] = [];
    try {
      for (let cursor = 0; cursor < 30; cursor++) {
        const page = await reader.read(cursor);
        pages.push(page);
        const reads = memory.reads;
        expect(await reader.read(cursor)).toBe(page);
        expect(memory.reads).toBe(reads);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(14 * 1024);
        expect(page.fragments.length).toBeLessThanOrEqual(64);
        if (page.done) break;
        expect(page.nextCursor).toBe(cursor + 1);
      }
      expect(pages.at(-1)?.done).toBe(true);
      expect(pages.length).toBeGreaterThan(3);
      const fragments = pages.flatMap((page) => page.fragments);
      const sideOffset = Buffer.byteLength(user + "\n");
      expect(field(fragments, 0, "contentParts", 0, "text")).toBe("before");
      expect(field(fragments, 0, "contentParts", 1, "image.sourceSessionId")).toBe(
        "original-session",
      );
      expect(field(fragments, 0, "contentParts", 1, "image.sha256")).toBe("a".repeat(64));
      expect(field(fragments, 0, "contentParts", 2, "text")).toBe("after 😀");
      expect(field(fragments, 0, "images", 0, "file")).toBe("12345678.png");
      expect(field(fragments, 0, "images", 0, "sha256")).toBe("");
      expect(field(fragments, 0, "images", 0, "sourceSessionId")).toBe("");
      expect(field(fragments, 0, "files", 0, "path")).toBe("captured.txt");
      expect(field(fragments, sideOffset, "facts", 0, "text")).toBe(body);
      expect(field(fragments, sideOffset, "record", 0, "userRecordId")).toBe("user-1");
      expect(field(fragments, sideOffset, "facts", 0, "source.logicalPath")).toBe(longPath);
      expect(field(fragments, sideOffset, "facts", 0, "prefix.complete")).toBe("true");
      expect(field(fragments, sideOffset, "facts", 0, "source.version.digest")).toBe(digest);
      expect(fragments.filter((part) => part.kind === "record").map((part) => part.valid)).toEqual([
        true,
        true,
      ]);
      expect(JSON.stringify(fragments)).not.toMatch(
        /PRIVATE_(?:BASE64|SEARCH|NATIVE|DEVICE|INODE)/u,
      );
      expect(
        fragments.filter((part) => part.kind === "attachmentEnd").every((part) => part.valid),
      ).toBe(true);
      expect(memory.bytes.equals(original)).toBe(true);
      expect(memory.paths.every((path) => path.endsWith("session-1.jsonl"))).toBe(true);
    } finally {
      await reader.close();
    }
    expect(memory.closed).toBe(memory.opened);
  });

  it("retains the same history descriptor when image-read close is unconfirmed", async () => {
    memory.bytes = Buffer.from(
      JSON.stringify({
        role: "user",
        content: "image",
        contentParts: [
          {
            type: "imageRef",
            image: {
              version: 1,
              sourceSessionId: "session-1",
              file: "11111111-1111-4111-8111-111111111111.png",
              mime: "image/png",
              sizeBytes: 68,
              sha256: "a".repeat(64),
            },
          },
        ],
      }) + "\n",
    );
    const reader = await SessionHistoryReader.open("RAM-HISTORY", "session-1", "sessions");
    try {
      await reader.read(0);
      const opened = memory.opened,
        attempts = memory.closeAttempts;
      memory.closeFailure = true;
      await expect(reader.readImage(0, 0)).rejects.toThrow("关闭历史来源失败");
      expect(memory.opened).toBe(opened + 1);
      expect(memory.closed).toBe(opened);
      await expect(reader.readImage(0, 0)).rejects.toThrow("释放未确认");
      expect(memory.opened).toBe(opened + 1);
      expect(memory.closeAttempts).toBe(attempts + 2);
    } finally {
      memory.closeFailure = false;
      await reader.close();
    }
    expect(memory.closed).toBe(memory.opened);
  });

  it("reports malformed attachment structure separately while preserving ordinary text and record validity", () => {
    const raw =
      '{"role":"user","content":"ordinary text survives","contentParts":[{"type":"imageRef","image":{"file":"bad.png","file":"duplicate.png"}},{"type":"text","text":7}],"files":"wrong-type","nativeSearch":{"content":"PRIVATE_SEARCH"}}';
    const filter = new HistoryJsonlFilter(20);
    const fragments: HistoryFragment[] = [];
    for (let offset = 0; offset < raw.length; offset += 17)
      fragments.push(...filter.push(raw.slice(offset, offset + 17)));
    fragments.push(...filter.finish());
    expect(
      fragments
        .filter((part) => part.kind === "text")
        .map((part) => part.text)
        .join(""),
    ).toBe("ordinary text survives");
    expect(fragments.find((part) => part.kind === "record")).toMatchObject({
      valid: true,
      role: "user",
    });
    expect(
      fragments.filter((part) => part.kind === "attachmentEnd").some((part) => !part.valid),
    ).toBe(true);
    expect(JSON.stringify(fragments)).not.toContain("PRIVATE_SEARCH");
    expect(filter.finish()).toEqual([]);
  });
});
