import { join, resolve } from "node:path";
import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import type {
  SandboxClient,
  SandboxResourcesResponse,
  SandboxStatusResponse,
} from "@codant/api/sandbox";
import { parseSandboxArgs } from "../../src/sandbox-args.js";
import { sandboxStatusText } from "../../src/sandbox-status-view.js";
import { Composer } from "../../src/tui/composer.js";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import { useDaemonSandbox } from "../../src/tui/daemon-sandbox.js";
import { computeLayout } from "../../src/tui/layout.js";
import { appendMessage } from "../../src/tui/messages.js";
import { runSandboxCommand } from "../../src/tui/sandbox-commands.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

afterEach(() => vi.unstubAllEnvs());

it("renders ASCII sandbox diagnostics and preserves read-only pagination", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const workspace = resolve("Sandbox fixture's workspace");
  const dataRoot = resolve("Sandbox fixture data");
  const status: SandboxStatusResponse = {
    version: 1,
    source: "daemon",
    dataRoot,
    workspace,
    platform: "win32",
    mode: "read-only",
    helper: { state: "missing", version: null, reason: "原执行器原因" },
    layout: { state: "inspected", reason: "canonical_metadata_inspected" },
    setup: { state: "unknown", reason: "原初始化说明" },
    network: { mode: "unknown", ownerId: null, policyId: null },
    runtime: { state: "unknown", ownerId: null, active: 0, retained: 0, confirmed: 0 },
    treeClosure: "unknown",
    nativeVerification: "not_verified",
    nextStep: "后台原指引",
  };
  const resources: SandboxResourcesResponse = {
    version: 1,
    source: "daemon",
    dataRoot,
    workspace,
    snapshotId: "a".repeat(64),
    data: [
      {
        id: "original-owner",
        kind: "execution",
        path: join(dataRoot, "retained"),
        purpose: "原用途",
        owner: "owner-1",
        diskState: "unknown",
        phase: "unknown",
        retention: "retained",
        reason: "原未确认原因\u202e",
      },
    ],
    nextCursor: "cursor_abc",
  };
  const original = {
    status: vi.fn<SandboxClient["status"]>().mockResolvedValue(status),
    resources: vi.fn<SandboxClient["resources"]>().mockResolvedValue(resources),
  };
  const client = { connected: true, sandbox: original } as TuiDaemonClient;
  const clientRef = { current: client as TuiDaemonClient | undefined };
  let owner = {};
  let sandbox: SandboxClient | undefined;
  function Probe() {
    sandbox = useDaemonSandbox(
      clientRef,
      () => {
        const captured = owner;
        return { owner: captured, isCurrent: () => owner === captured };
      },
      true,
    );
    return null;
  }
  renderToString(createElement(Probe));
  if (sandbox === undefined) throw new Error("Missing sandbox diagnostic hook");
  const daemon = { sandbox };
  const composer = new Composer();
  const messages: string[] = [];
  const send = (text: string) => {
    composer.clear();
    composer.insert(text);
    expect(
      runSandboxCommand({
        text,
        daemon,
        composerRef: { current: composer },
        ascii: true,
        addMessage: (message) => messages.push(message),
      }),
    ).toBe(true);
  };
  send("/sandbox help");
  expect(messages.at(-1)).toContain("Read-only diagnostics");
  for (const text of [
    "/sandbox setup",
    "/sandbox --offline",
    "/sandbox --json",
    "/sandbox resources --workspace 'unclosed",
    "/sandbox --mode",
  ]) {
    send(text);
    expect(messages.at(-1)).not.toMatch(/[^\x20-\x7e\n]/u);
    expect(composer.text).toBe(text);
  }
  expect(original.status).not.toHaveBeenCalled();
  expect(original.resources).not.toHaveBeenCalled();

  const quoted = "'" + workspace.replaceAll("'", `'"'"'`) + "'";
  send(`/sandbox status --workspace ${quoted} --mode read-only`);
  await vi.waitFor(() => expect(messages.at(-1)).toContain("Sandbox diagnostics"));
  expect(composer.text).toBe("");
  expect(original.status).toHaveBeenCalledExactlyOnceWith({ workspace, mode: "read-only" });
  const diagnostics = messages.at(-1) ?? "";
  expect(diagnostics).toContain("Runtime: unknown");
  expect(diagnostics).toContain("Active unknown | Retained unknown | Confirmed closed unknown");
  expect(diagnostics).toContain("原执行器原因");
  expect(diagnostics).toContain("后台原指引");
  expect(sandboxStatusText(status)).toContain("沙箱诊断");
  expect(() => parseSandboxArgs(["status", "--mode"])).toThrow("沙箱参数缺少值");

  send(`/sandbox resources --workspace ${quoted} --limit 2`);
  await vi.waitFor(() => expect(messages.at(-1)).toContain("Sandbox resources"));
  const rows = messages.at(-1) ?? "";
  expect(rows).toContain("Retained: closure unconfirmed");
  expect(rows).toContain("原未确认原因\\u202e");
  const next = rows.split("\n").find((line) => line.startsWith("/sandbox resources --workspace"));
  if (!next) throw new Error("Missing original next-page command");
  original.resources.mockResolvedValueOnce({ ...resources, data: [], nextCursor: null });
  send(next);
  await vi.waitFor(() => expect(messages.at(-1)).toContain("End of resources"));
  expect(original.resources.mock.calls).toEqual([
    [{ workspace, limit: 2 }],
    [{ workspace, limit: 2, cursor: "cursor_abc" }],
  ]);

  original.status.mockRejectedValueOnce({ code: -32601 });
  send("/sandbox");
  await vi.waitFor(() =>
    expect(messages.at(-1)).toContain("This daemon does not support sandbox diagnostics"),
  );

  let finish!: (value: SandboxStatusResponse) => void;
  original.status.mockReturnValueOnce(
    new Promise((resolveStatus) => {
      finish = resolveStatus;
    }),
  );
  send("/sandbox");
  send("/sandbox resources");
  await vi.waitFor(() =>
    expect(messages.at(-1)).toContain("original sandbox query is still in progress"),
  );
  expect(original.resources).toHaveBeenCalledTimes(2);
  owner = {};
  finish(status);
  await vi.waitFor(() => expect(messages.at(-1)).toContain("connection or session changed"));
  clientRef.current = undefined;
  send("/sandbox");
  await vi.waitFor(() => expect(messages.at(-1)).toContain("Daemon disconnected"));

  const props: ScreenProps = {
    layout: computeLayout({ columns: 112, rows: 44, hasMessages: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages: appendMessage(
      [],
      diagnostics
        .replaceAll(JSON.stringify(dataRoot), '"[data root]"')
        .replaceAll(JSON.stringify(workspace), '"[workspace]"'),
    ),
    messageScroll: 0,
    draftLines: [{ text: "" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    approval: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    compactCount: undefined,
    contextData: undefined,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
  };
  const frame = renderToString(
    createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
    { columns: 112 },
  );
  expect(frame).toContain("Native verification: not verified");
  expect(frame).toMatchSnapshot();
});
