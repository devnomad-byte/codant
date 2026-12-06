import { skillsCatalogResponseSchema } from "@codant/api/skills-protocol";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "ink";
import stringWidth from "string-width";
import { afterEach, expect, it, vi } from "vitest";
import { useDaemonSkills } from "../../src/tui/daemon-skills.js";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import { computeLayout } from "../../src/tui/layout.js";
import { SkillBrowser, type SkillTransport } from "../../src/tui/skill-browser.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";

const catalog = skillsCatalogResponseSchema.parse({
  version: "a".repeat(64),
  configVersion: "1",
  globalEnabled: true,
  complete: true,
  namespaces: [{ scope: "project", enumerated: true }],
  data: [
    {
      kind: "skill",
      recordId: "b".repeat(64),
      name: "project-routine",
      scope: "project",
      description: "保留项目技能描述",
      allowImplicit: false,
      sourcePath: "/fixture/项目/SKILL.md",
      status: "active",
      enabled: true,
      configuredDisabled: false,
    },
  ],
});

function render(browser: SkillBrowser, columns: number) {
  const props: ScreenProps = {
    layout: computeLayout({ columns, rows: 30, hasMessages: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "保留原草稿" }],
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
    skillOpen: true,
    skills: browser.state,
  };
  return renderToString(
    createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
    {
      columns,
    },
  );
}

afterEach(() => vi.unstubAllEnvs());

it.each([40, 80])("renders the ASCII skills catalog and details in %i columns", async (columns) => {
  vi.stubEnv("NO_COLOR", "1");
  const transport: SkillTransport = {
    owner: {},
    isCurrent: () => true,
    catalog: () => Promise.resolve(catalog),
    set: () => Promise.reject(new Error("后台原诊断")),
  };
  const browser = new SkillBrowser(transport, process.cwd(), () => undefined, true);
  await browser.home();
  const list = render(browser, columns);

  browser.open();
  const detail = render(browser, columns);
  await browser.toggle();
  const unconfirmed = render(browser, columns);

  expect(list).toContain("Skills | On");
  expect(list).toContain("> [Enabled] project-routine");
  expect(list).toContain("Enter details");
  expect(detail).toContain("保留项目技能描述");
  expect(detail).toContain("/fixture/项目/SKILL.md");
  expect(unconfirmed).toContain("Toggle outcome unknown");
  expect(unconfirmed).toContain("后台原诊断");
  const directory = await mkdtemp(join(tmpdir(), `codant-skill-ascii-${columns}-`));
  for (const [name, frame] of [
    ["catalog", list],
    ["detail", detail],
    ["unconfirmed", unconfirmed],
  ]) {
    expect(frame).toContain("Esc");
    expect(frame).toContain("保留原草稿");
    expect(frame.replace(/保留原草稿|保留项目技能描述|项目|后台原诊断/gu, "")).not.toMatch(
      /[^\u0000-\u007f]/u,
    );
    expect(frame.split("\n").every((line) => stringWidth(line) <= columns)).toBe(true);
    await writeFile(join(directory, name + ".txt"), frame, { flag: "wx" });
  }
  process.stdout.write("Preserved skills ASCII frames: " + directory + "\n");
});

it("shows a retryable skills state when the original daemon is unavailable", async () => {
  let connected = false;
  const read = vi.fn(() => Promise.resolve(catalog));
  const browser = new SkillBrowser(
    {
      owner: {},
      isCurrent: () => connected,
      catalog: read,
      set: () => Promise.reject(new Error()),
    },
    process.cwd(),
    () => undefined,
    true,
  );

  await browser.home();
  expect(browser.state).toMatchObject({ loading: false, stale: true });
  expect(browser.state.notice).toContain("Daemon unavailable");
  expect(read).not.toHaveBeenCalled();
  connected = true;
  await browser.retry();
  expect(read).toHaveBeenCalledTimes(1);
  expect(browser.state).toMatchObject({ loading: false, stale: false, catalog });
});

it("reports an older skill protocol in ASCII before requesting RPC", async () => {
  let skills: SkillTransport | undefined;
  const unexpectedClient = vi.fn(() => {
    throw new Error("Unexpected skill RPC client");
  });
  const client = {
    connected: true,
    supportsSkillManagement: false,
    get skills() {
      return unexpectedClient();
    },
  } as unknown as TuiDaemonClient;
  function HookHarness() {
    skills = useDaemonSkills(
      { current: client },
      { current: "fixture-session" },
      { current: undefined },
      () => ({ owner: {}, isCurrent: () => true }),
      true,
    ).skills;
    return null;
  }

  renderToString(createElement(HookHarness));
  if (!skills) throw new Error("Fixture did not bind the original skill transport");
  await expect(skills.catalog({ workspaceRoot: process.cwd() })).rejects.toThrow(
    "Skills require protocol 0.7",
  );
  expect(unexpectedClient).not.toHaveBeenCalled();
});
