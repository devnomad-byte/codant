import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { readMemoryResidual } from "@codant/api/client";

vi.mock("@codant/api/client", async () => {
  const core = await import("../../core/src/memory/residual.js");
  return {
    listMemoryResiduals: core.listMemoryResiduals,
    readMemoryResidual: vi.fn(core.readMemoryResidual),
  };
});

import { listMemoryResiduals } from "../../core/src/memory/residual.js";
import { memoryRecoveryOutput, memoryRecoveryText } from "../src/memory-recovery.js";
import { appendMessage } from "../src/tui/messages.js";
import { computeLayout } from "../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../src/tui/view.js";
import { runRootMemoryCommand } from "../src/tui/root-memory-command.js";

afterEach(() => vi.unstubAllEnvs());

it("renders a bounded escaped local preview using the real memory reader", async () => {
  const root = await mkdtemp(join(tmpdir(), "codant-recovery-view-"));
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("NO_COLOR", "1");
  const topics = join(root, "memory", "user", "topics");
  await mkdir(topics, { recursive: true });
  const original = Buffer.concat([
    Buffer.from([0]),
    Buffer.from("fixture\u001b[31m\u200f\u{e0001}\n中文 \\u200f"),
  ]);
  const path = join(topics, "fixture-中文\u200f.md");
  await writeFile(path, original);
  const page = await listMemoryResiduals({ cwd: root, dataDirectory: root, scope: "user" });
  const token = page.data[0]?.token;
  if (!token) throw new Error("Missing fixture token");
  const { text, commands } = await memoryRecoveryOutput(["show", token], root, "ascii");
  expect(commands).toEqual([]);
  expect(text).toContain("\\u001b");
  expect(text).toContain("\\u200f");
  expect(text).toContain("\\u{e0001}");
  expect(text).toContain("fixture-\\u4e2d\\u6587\\u200f.md");
  expect(text).toContain("\n\\u4e2d\\u6587 \\\\u200f");
  expect(text).not.toMatch(/[^\x20-\x7e\n]/u);
  const normal = await memoryRecoveryText(["show", token], root);
  expect(normal).toContain("疑似未完成");
  expect(normal).toContain("中文 \\u200f");
  expect(await readFile(path)).toEqual(original);

  const frame = renderRecoveryFrame(text);
  expect(frame).toContain("The file may be incomplete");
  expect(frame).toContain("\\u001b");
  const evidence = join(root, "recovery-ink-frame.txt");
  await writeFile(evidence, frame);
});

function renderRecoveryFrame(text: string): string {
  const props: ScreenProps = {
    layout: computeLayout({ columns: 100, rows: 28, hasMessages: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages: appendMessage([], text),
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: undefined,
  };
  return renderToString(
    createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
    {
      columns: 100,
    },
  );
}

it("renders recovery instructions for a changed candidate and cursor", async () => {
  const root = await mkdtemp(join(tmpdir(), "codant-recovery-expired-"));
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("NO_COLOR", "1");
  const topics = join(root, "memory", "user", "topics");
  await mkdir(topics, { recursive: true });
  const candidatePath = join(topics, "candidate.md");
  await writeFile(candidatePath, Buffer.from([0, 65]));
  await writeFile(join(topics, "other.md"), Buffer.from([0, 66]));
  const page = await listMemoryResiduals({
    cwd: root,
    dataDirectory: root,
    scope: "user",
    limit: 1,
  });
  const token = page.data[0]?.token;
  if (!token || !page.nextCursor) throw new Error("Missing fixture token or cursor");
  const changed = Buffer.from([0, 65, 67]);
  await writeFile(candidatePath, changed);

  const invoke = (command: string, ascii: boolean) =>
    new Promise<string>((resolve) => {
      runRootMemoryCommand(
        command,
        {} as never,
        {} as never,
        resolve,
        () => {},
        () => {},
        ascii,
      );
    });
  const show = "/memory recovery show " + token;
  const notice = await invoke(show, true);
  expect(notice).toMatchInlineSnapshot(
    `"Memory recovery query unconfirmed: The candidate changed. Run /memory recovery list again in the original scope, data directory and workspace."`,
  );
  const frame = renderRecoveryFrame(notice);
  expect(frame).toContain("The candidate changed. Run /memory recovery list again");
  await writeFile(join(root, "recovery-error-ink-frame.txt"), frame);
  expect(await invoke(show, false)).toBe("记忆候选查询未确认：记忆候选已变化，请重新列出");
  expect(
    await invoke("/memory recovery list --scope user --cursor " + page.nextCursor, true),
  ).toContain(
    "The candidate list changed or the cursor does not match. Run /memory recovery list again",
  );
  expect(await readFile(candidatePath)).toEqual(changed);

  vi.mocked(readMemoryResidual).mockRejectedValueOnce(
    new Error("记忆候选已变化，请重新列出\u001b"),
  );
  const diagnostic = await invoke(show, true);
  expect(diagnostic).toContain("\\u8bb0\\u5fc6");
  expect(diagnostic).toContain("\\u001b");

  vi.mocked(readMemoryResidual).mockRejectedValueOnce(new Error("记忆只读句柄关闭未确认"));
  expect(await invoke(show, true)).toBe(
    "Memory recovery query unconfirmed: Closure of the read-only handle is unconfirmed.",
  );
});

it.each([
  [false, "查看命令见下方。", "下一页命令见下方。"],
  [true, "See the preview command below.", "See the next-page command below."],
] as const)(
  "exposes exact copyable recovery commands (ASCII=%s)",
  async (ascii, showHint, nextHint) => {
    const root = await mkdtemp(join(tmpdir(), "codant-recovery-copy-"));
    vi.stubEnv("CODANT_DATA_DIR", root);
    const topics = join(root, "memory", "user", "topics");
    await mkdir(topics, { recursive: true });
    await writeFile(join(topics, "fixture-1.md"), Buffer.from([0, 65]));
    await writeFile(join(topics, "fixture-2.md"), Buffer.from([0, 66]));
    const page = await listMemoryResiduals({
      cwd: process.cwd(),
      dataDirectory: root,
      scope: "user",
      limit: 1,
    });
    const token = page.data[0]?.token;
    if (!token || !page.nextCursor) throw new Error("Missing fixture token or cursor");
    const messages: string[] = [];
    await new Promise<void>((resolve) => {
      runRootMemoryCommand(
        "/memory recovery list --scope user --limit 1",
        {} as never,
        {} as never,
        (message) => {
          messages.push(message);
          if (message.startsWith("/memory recovery list ")) resolve();
        },
        () => {},
        () => {},
        ascii,
        () => () => true,
      );
    });
    expect(messages[0]).toContain("/copy select");
    expect(messages[0]).toContain(showHint);
    expect(messages[0]).toContain(nextHint);
    expect(messages.slice(1)).toEqual([
      "/memory recovery show " + token,
      "/memory recovery list --scope user --cursor " + page.nextCursor + " --limit 1",
    ]);
  },
);

it("keeps memory controls and rollback acknowledgements legible in ASCII", async () => {
  const memorySet = vi
    .fn()
    .mockResolvedValueOnce({ read: false, write: true })
    .mockResolvedValueOnce({ read: false, write: false })
    .mockRejectedValueOnce(new Error("回执\u001b"));
  const memoryRollback = vi.fn().mockResolvedValueOnce({
    ok: true,
    action: "removed",
    restoredId: "卡",
    reason: "该原变更已完成撤销，未再次修改记忆",
  });
  const load = vi.fn().mockResolvedValue(undefined);
  const messages: string[] = [];
  const invoke = (command: string, ascii = true) =>
    runRootMemoryCommand(
      command,
      { memorySet, memoryRollback } as never,
      { load } as never,
      (message) => messages.push(message),
      () => {},
      () => {},
      ascii,
    );

  invoke("/memory rollback");
  expect(messages.at(-1)).toContain("Usage: /memory rollback <card-id>");
  expect(memoryRollback).not.toHaveBeenCalled();
  invoke("/memory read off");
  await vi.waitFor(() => expect(messages.at(-1)).toContain("Existing context is retained."));
  invoke("/memory write on");
  await vi.waitFor(() => expect(messages.at(-1)).toContain("It remains off."));
  invoke("/memory write off");
  expect(messages.at(-1)).toContain("Waiting for accepted writes");
  await vi.waitFor(() => expect(messages.at(-1)).toContain("unconfirmed: \\u56de\\u6267\\u001b"));
  expect(memorySet.mock.calls).toEqual([[{ read: false }], [{ write: true }], [{ write: false }]]);
  invoke("/memory rollback fixture");
  await vi.waitFor(() => expect(messages.at(-1)).toContain("already rolled back."));
  expect(messages.at(-1)).toContain("No further change was made. Original card ID: \\u5361.");
  expect(memoryRollback).toHaveBeenCalledExactlyOnceWith("fixture");
  expect(load).toHaveBeenCalledOnce();
  expect(messages.join("\n")).not.toMatch(/[^\x20-\x7e\n]/u);

  invoke("/memory rollback", false);
  expect(messages.at(-1)).toBe("用法：/memory rollback <卡id>（/memory 面板详情页可复制 id）");
});
