/** Pure decoded State/records enter the actual stats, screen fitter and Ink string renderer. */
import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToString } from "ink";
import stringWidth from "string-width";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceDiffDecodedRecord } from "@codant/api/workspace-diff-decoder";
import { createWorkspaceDiffClient } from "@codant/api/workspace-diff-client";
import {
  sessionWorkspaceDiffParamsSchema,
  WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE,
} from "@codant/api/workspace-diff-protocol";
import type { SessionWorkspaceDiffParams } from "@codant/api/workspace-diff-protocol";
import { deriveWorkspaceDiffStats } from "@codant/api/workspace-diff-stats";

import { computeLayout } from "../../src/tui/layout.js";
import { WorkspaceDiffBrowser } from "../../src/tui/workspace-diff-browser.js";
import type { WorkspaceDiffBrowserState } from "../../src/tui/workspace-diff-browser.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ScreenProps } from "../../src/tui/view.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
const flags = {
  skipWorktree: false,
  assumeUnchanged: false,
  intentToAdd: false,
  sparseInherited: false,
};
const indexed = { kind: "blob" as const, mode: "100644" as const, oid: "1".repeat(40) };
const unknown: WorkspaceDiffDecodedRecord = {
  record: 0,
  metadata: {
    path: "unknown.txt",
    repositoryPath: "unknown.txt",
    view: "staged",
    stage: 0,
    conflicted: false,
    flags,
    from: { kind: "unsupported" },
    to: indexed,
    complete: false,
    status: "partial",
    reason: "git-budget",
  },
  patch: undefined,
  stderr: undefined,
};
const patch = new TextEncoder().encode(
  "diff --git a/text.txt b/text.txt\n--- a/text.txt\n+++ b/text.txt\n@@ -1 +1,2 @@\n-old\n+new\n+tail\n",
);
const text: WorkspaceDiffDecodedRecord = {
  record: 1,
  metadata: {
    path: "text.txt",
    repositoryPath: "text.txt",
    view: "staged",
    stage: 0,
    conflicted: false,
    flags,
    from: indexed,
    to: { ...indexed, oid: "2".repeat(40) },
    complete: true,
    status: "changed",
    comparison: {
      kind: "raw-bytes",
      equal: false,
      patch: {
        encoding: "utf8",
        bytes: patch.length,
        sha256: createHash("sha256").update(patch).digest("hex"),
      },
      stderr: {
        encoding: "utf8",
        bytes: 0,
        sha256: createHash("sha256").digest("hex"),
      },
    },
  },
  patch,
  stderr: new Uint8Array(0),
};
function state(
  records: readonly WorkspaceDiffDecodedRecord[],
  view: WorkspaceDiffBrowserState["view"],
  confirmed: boolean,
): WorkspaceDiffBrowserState {
  const counts = (rows: readonly WorkspaceDiffDecodedRecord[]) => ({
    records: rows.length,
    compared: rows.filter((row) => row.metadata.comparison !== undefined).length,
    equal: 0,
    changed: rows.filter((row) => row.metadata.complete).length,
    partial: rows.filter((row) => !row.metadata.complete).length,
  });
  return {
    revision: 1,
    open: true,
    phase: "ready",
    error: undefined,
    path: undefined,
    snapshot: {
      kind: "page",
      sessionId: "ram-session",
      queryId: "00000000-0000-4000-8000-000000000001",
      version: "00000000-0000-4000-8000-000000000002",
      capturedAt: 1700000000,
      summary: {
        kind: "raw-bytes",
        complete: confirmed,
        inventoryComplete: confirmed,
        sourceVersionsConfirmed: confirmed,
        head: { kind: "unborn" },
        reasons: confirmed ? [] : ["inventory", "git-budget"],
        counts: { ...counts(records), paths: records.length },
        views: {
          staged: counts(records),
          worktree: counts([]),
          untracked: counts([]),
        },
        provenance: {
          stageGraphSHA256: "3".repeat(64),
          sourceRecordCount: 0,
          sourceRecordSHA256: "4".repeat(64),
        },
      },
      chunks: [],
    },
    scope: { workspaceRoot: "C:/ram/project" },
    conversionHints: undefined,
    records,
    view,
    selected: 0,
    detail: false,
    scroll: 0,
    pages: 1,
    finished: true,
    retained: false,
  };
}
function props(workspaceDiff: WorkspaceDiffBrowserState, columns: number): ScreenProps {
  return {
    layout: computeLayout({ columns, rows: 28, hasMessages: false }),
    ascii: false,
    accent: undefined,
    brandFrame: 0,
    cwd: "C:/ram/project",
    version: "fixture",
    probe: { status: "ok" },
    approval: undefined,
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    workspaceDiff,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    compactCount: 0,
    contextData: undefined,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
  };
}

type DiffPage = NonNullable<WorkspaceDiffBrowserState["snapshot"]>;
const diffPath = "text.txt";

function diffPage(last: "3" | "4", changed: boolean): DiffPage {
  const base = state(changed ? [text] : [], "staged", true).snapshot;
  if (base === undefined) throw new Error("Expected a fixture page");
  const chunk = (
    kind: "scope" | "file" | "patch",
    data: Uint8Array,
  ): DiffPage["chunks"][number] => ({
    kind,
    record: 0,
    offset: 0,
    bytes: data.length,
    totalBytes: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    body: Buffer.from(data).toString("base64"),
  });
  return {
    ...base,
    queryId: `00000000-0000-4000-8000-00000000000${last}`,
    version: `10000000-0000-4000-8000-00000000000${last}`,
    capturedAt: base.capturedAt + Number(last),
    chunks: [
      chunk(
        "scope",
        Buffer.from(JSON.stringify({ workspaceRoot: "C:/ram/project", path: diffPath })),
      ),
      ...(changed
        ? [chunk("file", Buffer.from(JSON.stringify(text.metadata))), chunk("patch", patch)]
        : []),
    ],
  };
}

function diffRefreshFixture() {
  const first = diffPage("3", false);
  const second = diffPage("4", true);
  const pages = [first, second];
  const sent: SessionWorkspaceDiffParams[] = [];
  let failClose = false;
  const reader = createWorkspaceDiffClient({
    supported: true,
    isCurrent: () => true,
    async call(method, input) {
      expect(method).toBe("session/workspaceDiff");
      const params = sessionWorkspaceDiffParamsSchema.parse(input);
      sent.push(params);
      if (params.kind === "close") {
        if (failClose) throw new Error("原查询关闭未确认。");
        return { kind: "closed", queryId: params.queryId };
      }
      expect(params.kind).toBe("open");
      return pages.shift();
    },
  });
  const transport = {
    owner: {},
    sessionId: first.sessionId,
    supported: true,
    isCurrent: () => true,
    query: reader.query,
  };
  return {
    first,
    second,
    sent,
    transport,
    refuseClose(refused: boolean) {
      failClose = refused;
    },
    browser: new WorkspaceDiffBrowser(() => undefined),
  };
}

it("DDD30 refreshes the original path on an explicit reopen", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const { first, second, sent, transport, browser } = diffRefreshFixture();
  try {
    await browser.open(transport, diffPath);
    expect(browser.state.snapshot?.queryId).toBe(first.queryId);
    browser.hide();
    expect(sent.map(({ kind }) => kind)).toEqual(["open"]);

    await browser.open(transport, diffPath);
    expect(sent).toEqual([
      { kind: "open", sessionId: first.sessionId, path: diffPath },
      { kind: "close", sessionId: first.sessionId, queryId: first.queryId },
      { kind: "open", sessionId: first.sessionId, path: diffPath },
    ]);
    expect(browser.state.snapshot?.queryId).toBe(second.queryId);
    expect(browser.state.finished).toBe(true);
    const model = fitScreenModel(props(browser.state, 80));
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 80,
    });
    expect(frame).toContain("已统计1项文本 +2/-1行");
    expect(frame).toMatchSnapshot("80-column refreshed original diff");
  } finally {
    await browser.dispose();
  }
  expect(sent.at(-1)).toEqual({
    kind: "close",
    sessionId: first.sessionId,
    queryId: second.queryId,
  });
});

it("DDD30 keeps the original query for an invalid path or an unconfirmed refresh close", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const { first, second, sent, transport, browser, refuseClose } = diffRefreshFixture();
  try {
    await browser.open(transport, diffPath);
    await browser.open(transport, "文".repeat(1366));
    expect(sent.map(({ kind }) => kind)).toEqual(["open"]);
    expect(browser.state.snapshot?.queryId).toBe(first.queryId);
    expect(browser.state.error).toContain("4 KiB");

    refuseClose(true);
    await browser.open(transport, diffPath);
    expect(sent.map(({ kind }) => kind)).toEqual(["open", "close"]);
    expect(browser.state.snapshot?.queryId).toBe(first.queryId);
    const model = fitScreenModel(props(browser.state, 80));
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 80,
    });
    expect(frame).toContain("旧快照");
    expect(frame).toContain("关闭未确认");
    expect(frame).toMatchSnapshot("80-column refresh awaiting original close");

    refuseClose(false);
    await browser.open(transport, diffPath);
    expect(browser.state.snapshot?.queryId).toBe(second.queryId);
  } finally {
    refuseClose(false);
    await browser.dispose();
  }
});

it("renders four honest partial/empty/text frames through the actual screen and Ink", () => {
  const noFetch = vi.fn((): never => {
    throw new Error("No network in RAM view rendering");
  });
  vi.stubGlobal("fetch", noFetch);
  vi.stubEnv("NO_COLOR", "1");
  expect(deriveWorkspaceDiffStats(unknown)).toEqual({ kind: "unknown", reason: "git-budget" });
  expect(deriveWorkspaceDiffStats(text)).toEqual({ kind: "text", added: 2, deleted: 1 });
  const frames = [
    {
      name: "wide unknown row",
      columns: 100,
      state: state([unknown], "staged", false),
      expected: "文本增删行未知",
    },
    {
      name: "narrow unconfirmed empty untracked",
      columns: 40,
      state: state([unknown], "untracked", false),
      expected: "清单未确认；记录是否存在未知。",
    },
    {
      name: "wide confirmed empty",
      columns: 100,
      state: state([], "untracked", true),
      expected: "本视图已确认无记录。",
    },
    {
      name: "narrow loaded text and unknown",
      columns: 40,
      state: state([unknown, text], "staged", false),
      expected: "已统计1项文本 +2/-1行",
    },
  ];
  for (const item of frames) {
    const input = props(item.state, item.columns),
      model = fitScreenModel(input);
    const plain = model.lines
      .map((line) => line.map((segment) => segment.text).join(""))
      .join("\n");
    expect(plain.replace(/\s/gu, "")).toContain(item.expected.replace(/\s/gu, ""));
    expect(plain).not.toContain("已确认 +0");
    if (!item.state.snapshot?.summary.inventoryComplete)
      expect(plain).not.toContain("本视图已确认无记录");
    expect(model.lines.length).toBeLessThanOrEqual(input.layout.maxFrameRows);
    expect(
      model.lines.every(
        (line) =>
          stringWidth(line.map((segment) => segment.text).join("")) <= input.layout.usableColumns,
      ),
    ).toBe(true);
    expect(
      renderToString(createElement(TuiView, { model, accent: undefined }), {
        columns: item.columns,
      }),
    ).toMatchSnapshot(item.name);
  }
  expect(noFetch).not.toHaveBeenCalled();
});

it("shows the verified external ignore action in a narrow partial diff", () => {
  vi.stubEnv("NO_COLOR", "1");
  const base = state(
    [{ ...unknown, metadata: { ...unknown.metadata, reason: "source-unavailable" } }],
    "staged",
    false,
  );
  const snapshot = base.snapshot;
  if (snapshot === undefined) throw new Error("Expected a partial diff page");
  const conversionHints = {
    kind: "not-compared",
    complete: false,
    conversionExecuted: false,
    matchingEvaluated: false,
    sources: [],
    unresolved: [WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE],
  } as const;
  const partial: WorkspaceDiffBrowserState = {
    ...base,
    snapshot: {
      ...snapshot,
      summary: {
        ...snapshot.summary,
        conversionHints: "captured",
        reasons: ["inventory", "source-unavailable"],
      },
    },
    conversionHints,
  };
  const frame = (next: WorkspaceDiffBrowserState) => {
    const model = fitScreenModel(props(next, 40));
    return renderToString(createElement(TuiView, { model, accent: undefined }), { columns: 40 });
  };
  const rendered = frame(partial);
  expect(rendered.replace(/\s/gu, "")).toContain(
    WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE.replace(/\s/gu, ""),
  );
  expect(rendered).toContain("部分结果");
  expect(rendered).toContain("文本增删行未知");
  expect(rendered).toContain("Esc");
  expect(rendered).toMatchSnapshot("40-column external ignore authorization");
  for (const next of [
    { ...partial, snapshot: base.snapshot },
    {
      ...partial,
      conversionHints: { ...conversionHints, unresolved: ["unrecognized hint"] },
    },
    { ...partial, retained: true, phase: "stale" as const },
  ]) {
    const other = frame(next);
    expect(other).not.toContain("metadata_read_files");
    expect(other).not.toContain("unrecognized hint");
  }
});
