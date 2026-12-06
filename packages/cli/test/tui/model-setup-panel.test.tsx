import type * as Files from "node:fs/promises";
import type * as Fs from "node:fs";
import type * as Net from "node:net";
import type * as Crypto from "node:crypto";
import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import stringWidth from "string-width";
import { ModelSetupController } from "../../src/tui/model-setup-controller.js";
import { TuiView } from "../../src/tui/view.js";
import { mountSetup, own, setupFailures, setupWork } from "./model-setup-harness.js";

const io = vi.hoisted(() => {
  let nonce = 0;
  const failures: unknown[] = [];
  const deny = (): never => {
    const error = new Error("External setup panel IO forbidden");
    failures.push(error);
    throw error;
  };
  const block = (source: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
  return {
    failures,
    deny,
    block,
    uuid: () => `00000000-0000-4000-8000-${String(++nonce).padStart(12, "0")}`,
    reset: () => {
      nonce = 0;
    },
  };
});
vi.mock("node:crypto", async (original) => ({
  ...(await original<typeof Crypto>()),
  randomUUID: io.uuid,
}));
vi.mock("node:fs/promises", async (original) => {
  const blocked = io.block(await original<typeof Files>());
  return { ...blocked, default: blocked };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>(),
    blocked = io.block(actual);
  Object.assign(blocked.realpath as object, { native: io.deny });
  blocked.promises = io.block(actual.promises);
  return { ...blocked, default: blocked };
});
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  connect: io.deny,
  createConnection: io.deny,
  createServer: io.deny,
}));
vi.mock("node:child_process", () => ({
  spawn: io.deny,
  spawnSync: io.deny,
  exec: io.deny,
  execSync: io.deny,
  execFile: io.deny,
  execFileSync: io.deny,
  fork: io.deny,
}));

const fixtures: ReturnType<typeof mountSetup>[] = [];
const expected = new Set<unknown>();
let retained: unknown;
const realAct = ModelSetupController.prototype.act,
  realShow = ModelSetupController.prototype.show;
const realQuery = ModelSetupController.prototype.recheck,
  realDismiss = ModelSetupController.prototype.dismiss;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  io.reset();
  vi.stubEnv("DEV", false);
  vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
  vi.spyOn(ModelSetupController.prototype, "act").mockImplementation(function (
    this: ModelSetupController,
    id,
  ) {
    return own(realAct.call(this, id), "controller-act");
  });
  vi.spyOn(ModelSetupController.prototype, "show").mockImplementation(function (
    this: ModelSetupController,
  ) {
    return own(realShow.call(this), "controller-show");
  });
  vi.spyOn(ModelSetupController.prototype, "recheck").mockImplementation(function (
    this: ModelSetupController,
  ) {
    return own(realQuery.call(this), "controller-query");
  });
  vi.spyOn(ModelSetupController.prototype, "dismiss").mockImplementation(function (
    this: ModelSetupController,
  ) {
    return own(realDismiss.call(this), "controller-cancel");
  });
});
afterEach(async () => {
  const unsettled = setupWork.filter(
    (job) =>
      (!job.done && job.label !== "stream-close" && job.label !== "ink-exit") ||
      job.reason !== undefined,
  );
  const peers = fixtures
    .flatMap((f) => f.peer.jobs)
    .filter((job) => !job.done || (job.reason !== undefined && !expected.has(job.reason)));
  if (unsettled.length || peers.length || setupFailures.length || io.failures.length) {
    retained = { fixtures, unsettled, peers, setupFailures, failures: io.failures };
    throw new Error("Original setup panel graph retained", { cause: retained });
  }
  try {
    for (const f of fixtures) await f.close();
  } catch (cause) {
    retained = { cause, fixtures, setupWork };
    throw cause;
  }
  expect(setupWork.every((job) => job.done)).toBe(true);
  for (const reason of expected)
    expect(
      fixtures.flatMap((f) => f.peer.jobs).filter((job) => job.reason === reason),
    ).toHaveLength(1);
  fixtures.length = 0;
  setupWork.length = 0;
  expected.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const mount = (explicit = true, ascii = false, chrome?: Parameters<typeof mountSetup>[4]) => {
  const f = mountSetup(explicit, 80, 24, ascii, chrome);
  fixtures.push(f);
  return f;
};
type Harness = ReturnType<typeof mount>;
async function step(f: Harness, name: string) {
  await f.rendered(
    () => f.get().panel.controller.open && f.get().view.step === name && !f.get().view.busy,
  );
}
async function provided(f: Harness) {
  await step(f, "providers");
  await f.choose("provider:0");
  await step(f, "target");
  await f.choose("targetConfirmed");
  await step(f, "credential");
  await f.choose("newKey");
  await step(f, "secret");
}
async function model(f: Harness, id: string, vision = false) {
  await step(f, "models");
  await f.choose("manual");
  await step(f, "model");
  await f.enter(id);
  await step(f, "context");
  await f.enter("64000");
  await step(f, "output");
  await f.enter("1024");
  if (f.get().view.step === "chat") await f.choose("max_completion_tokens");
  await step(f, "vision");
  await f.choose(vision ? "visionYes" : "visionNo");
  await step(f, "review");
}
async function tested(f: Harness) {
  await f.choose("test");
  await step(f, "review");
  await f.wait(() => f.peer.snapshot?.canCommit === true);
  await f.choose("tested");
  await step(f, "alias");
  await f.enter("my-alias", true);
  await step(f, "default");
}

it("renders readonly guidance after the matching setup commit fails", async () => {
  const f = mount();
  await provided(f);
  await f.enter("public-dummy-secret");
  await model(f, "fixture-model");
  await tested(f);
  await f.choose("defaultNo");
  await step(f, "storage");
  await f.choose("keyring");
  await step(f, "save");
  expect(f.get().view.details).toContain("新凭证存储：系统凭证库（不可用则失败，不降级）");
  f.peer.failCommitReadonly = true;
  await f.choose("commit");
  await step(f, "result");
  const chinese = renderToString(
    createElement(TuiView, { model: f.get().model, accent: undefined }),
    {
      columns: 80,
    },
  );
  expect(chinese).toContain("保存失败：认证文件为只读。");
  expect(chinese).toContain("本次未修改凭证或配置。");
  expect(chinese).not.toContain("public-dummy-secret");
  const writes = f.peer.calls.filter((call) => call.action === "commit").length;
  await f.press("\x0c");
  await f.rendered(() => f.get().view.ascii);
  const english = renderToString(
    createElement(TuiView, { model: f.get().model, accent: undefined }),
    { columns: 80 },
  );
  expect(english).toContain("Save failed. The auth file is read-only.");
  expect(english).toContain("Credentials and configuration were unchanged.");
  expect(english).not.toContain("public-dummy-secret");
  expect(f.peer.calls.filter((call) => call.action === "commit")).toHaveLength(writes);
  process.stdout.write(
    "DDD32_READONLY_RENDER_BEGIN\n" + chinese + "\n" + english + "\nDDD32_READONLY_RENDER_END\n",
  );
});

it("opens from the authoritative empty model list, pages services and models, hides a new key and completes tested auth-file setup without changing the draft", async () => {
  const f = mount(false);
  await step(f, "providers");
  expect(f.visible()).toContain("Ctrl+L English");
  f.frame("welcome provider directory");
  await f.choose("providerNext");
  await f.wait(() => f.get().view.details.some((line) => line.includes("本页3项")));
  await f.choose("providerPrev");
  await step(f, "providers");
  await f.choose("provider:0");
  await step(f, "target");
  expect(f.visible()).toContain("https://fixture.invalid/v1");
  f.frame("normalized destination before credential");
  await f.choose("targetConfirmed");
  await step(f, "credential");
  await f.choose("newKey");
  await step(f, "secret");
  await f.reveal(() => f.get().model.setupInput === f.get().view.field?.owner);
  await f.press("public-dummy-secret");
  await f.rendered(() => f.get().view.field?.display === "（已输入，隐藏）");
  f.frame("hidden credential");
  expect(f.bytes()).not.toContain("public-dummy-secret");
  expect(JSON.stringify(f.get().view)).not.toContain("public-dummy-secret");
  await f.choose("field");
  await step(f, "models");
  await f.choose("discover");
  await step(f, "models");
  await f.choose("modelNext");
  await f.wait(() => f.peer.modelPages === 2);
  await f.choose("model:0");
  await step(f, "context");
  await f.enter("64000");
  await step(f, "output");
  await f.reveal(() => f.visible().includes("输出可能含思考"));
  f.frame("output budget guidance");
  await f.enter("1024");
  await f.choose("chatDefault");
  await f.choose("visionNo");
  await step(f, "review");
  await tested(f);
  await f.choose("defaultNo");
  await step(f, "storage");
  await f.reveal(() => f.visible().includes("明文"));
  expect(f.frame("credential storage warning")).toContain("明文");
  await f.choose("auth-file");
  await step(f, "save");
  expect(f.get().view.details).toContain("新凭证存储：认证文件（明文；请保护文件及旧备份）");
  await f.reveal(
    () =>
      f.get().model.setupSelection?.action === "commit" && f.visible().includes("别名：my-alias"),
  );
  f.frame("tested save confirmation");
  await f.choose("commit");
  await step(f, "result");
  await f.press("\u001b[F");
  await f.rendered(() => f.visible().includes("配置已发布"));
  f.frame("committed original configuration");
  expect(f.saved).toHaveBeenCalledOnce();
  expect(f.peer.calls.filter((p) => p.action === "commit")).toMatchObject([
    { alias: "my-alias", makeDefault: false, storage: "auth-file" },
  ]);
  expect(f.peer.calls.find((p) => p.action === "test")).toMatchObject({
    model: { id: "model-20", contextWindow: 64000, maxOutputTokens: 1024 },
    vision: false,
  });
  expect(
    f.peer.calls
      .filter((p) => p.action === "models")
      .map((p) => ("cursor" in p ? p.cursor : undefined)),
  ).toEqual([undefined, "20"]);
  await f.choose("another");
  await step(f, "providers");
  await f.press("\u001b");
  await f.rendered(() => !f.get().panel.controller.open);
  expect(f.composer.text).toBe("原草稿与图片保留");
  expect(f.frame("cancel returns to original welcome")).toContain("original.png");
});

it("keeps ASCII first model setup readable from provider selection to an explicitly saved credential", async () => {
  const f = mount(false, true);
  await step(f, "providers");
  expect(f.frame("ASCII provider selection")).toContain("Choose a provider");
  f.resize(52, 24);
  await f.rendered(() => f.get().model.setupSelection?.action === "provider:0");
  expect(f.visible()).toContain("Ctrl+L Chinese");
  expect(f.visible()).toContain("PgDn");
  f.resize(80, 24);
  await provided(f);
  const secret = "public-ascii-dummy-secret";
  await f.reveal(() => f.get().model.setupInput === f.get().view.field?.owner);
  await f.press(secret.slice(0, 1));
  await f.rendered(() => f.get().view.field?.display === "[entered, hidden]");
  await f.press(secret.slice(1));
  await f.rendered(() => f.get().view.field?.display === "[entered, hidden]");
  expect(f.frame("ASCII fixed credential mask")).toContain("[entered, hidden]");
  expect(f.bytes()).not.toContain(secret);
  expect(JSON.stringify(f.get().view)).not.toContain(secret);
  await f.choose("field");
  await model(f, "fixture-model");
  await tested(f);
  await f.choose("defaultYes");
  await step(f, "storage");
  await f.choose("auth-file");
  await step(f, "save");
  await f.reveal(
    () =>
      f.get().model.setupSelection?.action === "commit" &&
      f.visible().includes("protect this file and old backups"),
  );
  expect(f.frame("ASCII credential storage and save")).toContain("plaintext");
  await f.choose("commit");
  await step(f, "result");
  expect(f.peer.snapshot?.commit?.status).toBe("committed");
  expect(f.get().view.details).toContain("Configuration published");
  expect(f.saved).toHaveBeenCalledOnce();
});

it("switches model setup language in place without resending or losing a typed credential", async () => {
  const f = mount(false, false, { computer: { phase: "ready" }, sendMode: "排队发送" });
  await step(f, "providers");
  f.resize(24, 24);
  await f.rendered(() => f.visible().includes("Ctrl+L EN Esc Enter r"));
  const before = f.get();
  expect(before.model.setupSelection).toBeDefined();
  const reads = f.peer.calls.length;
  await f.press("\x0c");
  await f.rendered(() => f.get().view.ascii && f.visible().includes("Ctrl+L ZH Esc Enter r"));
  expect(f.get().view.owner).not.toBe(before.view.owner);
  type PanelKey = Parameters<typeof before.panel.handleKey>[1];
  before.panel.handleKey("", { return: true } as PanelKey, before.model);
  expect(f.peer.calls).toHaveLength(reads);
  f.resize(80, 24);
  await f.rendered(() => f.visible().includes("Choose a provider"));
  const english = f.frame("switch same provider panel to English");
  expect(english).toContain("Host access: revoked");
  expect(english).not.toContain("排队发送");

  await provided(f);
  await f.reveal(() => f.get().model.setupInput === f.get().view.field?.owner);
  const secret = "public-toggle-dummy-secret";
  await f.press(secret);
  await f.rendered(() => f.get().view.field?.display === "[entered, hidden]");
  const original = f.get();
  const draft = original.panel.controller.requests.draftId;
  const calls = f.peer.calls.length;
  await f.press("\x0c");
  await f.rendered(() => !f.get().view.ascii && f.get().view.field?.display === "（已输入，隐藏）");
  await f.press("\x0c");
  await f.rendered(() => f.get().view.ascii && f.get().view.field?.display === "[entered, hidden]");
  expect(f.get().panel.controller).toBe(original.panel.controller);
  expect(f.get().view.field?.owner).toBe(original.view.field?.owner);
  expect(f.get().panel.controller.requests.draftId).toBe(draft);
  expect(f.peer.calls).toHaveLength(calls);
  expect(f.frame("English after toggling with a masked credential")).toContain("[entered, hidden]");
  expect(f.bytes()).not.toContain(secret);
  expect(f.composer.text).toBe("原草稿与图片保留");
});

it("uses custom auth-none and manual model fields, explicitly tests vision and chooses the global default without credential writes", async () => {
  const f = mount();
  await step(f, "providers");
  await f.choose("custom");
  await step(f, "wire");
  await f.choose("anthropic-messages");
  await step(f, "endpoint");
  await f.enter("https://custom.invalid/v1/");
  await step(f, "auth");
  await f.choose("authNone");
  await step(f, "target");
  expect(f.get().view.details).toContain("目的端点：https://custom.invalid/v1");
  await f.choose("targetConfirmed");
  await model(f, "manual-real-id", true);
  await tested(f);
  await f.choose("defaultYes");
  await step(f, "save");
  await f.choose("commit");
  await step(f, "result");
  expect(f.peer.calls.filter((p) => p.action === "credential")).toMatchObject([
    { credential: { kind: "none" } },
  ]);
  expect(f.peer.calls.find((p) => p.action === "test")).toMatchObject({
    vision: true,
    model: { id: "manual-real-id" },
  });
  expect(f.peer.snapshot?.checks).toHaveLength(5);
  expect(f.peer.calls.find((p) => p.action === "commit")).toMatchObject({ makeDefault: true });
  await f.choose("done");
  await f.rendered(() => !f.get().panel.controller.open);
});

it("reuses the original configured credential and refuses save after failed fixed checks until an explicit fresh test passes", async () => {
  const f = mount();
  await step(f, "providers");
  await f.choose("provider:1");
  await step(f, "target");
  await f.choose("targetConfirmed");
  await step(f, "credential");
  await f.choose("configured");
  await model(f, "configured-model");
  f.peer.failTest = true;
  await f.choose("test");
  await step(f, "review");
  expect(f.get().view.choices.some((item) => item.id === "tested")).toBe(false);
  expect(f.peer.calls.some((p) => p.action === "commit")).toBe(false);
  await f.press("\u001b[F");
  await f.rendered(() => f.visible().includes("plain: fail"));
  f.frame("failed fixed checks keep original config");
  f.peer.failTest = false;
  await tested(f);
  await f.choose("defaultNo");
  await step(f, "save");
  await f.choose("commit");
  await step(f, "result");
  const tests = f.peer.calls.filter((p) => p.action === "test");
  expect(tests).toHaveLength(2);
  expect(tests[0]?.operationId).not.toBe(tests[1]?.operationId);
  expect(f.peer.calls.filter((p) => p.action === "credential")).toMatchObject([
    { credential: { kind: "configured" } },
  ]);
});

it("shows the original unknown commit ID and queries that ID without replaying keyring save", async () => {
  const f = mount();
  await provided(f);
  await f.enter("public-dummy-secret");
  await model(f, "unknown-model");
  await tested(f);
  await f.choose("defaultNo");
  await step(f, "storage");
  await f.choose("keyring");
  await step(f, "save");
  f.peer.loseCommit = true;
  await f.choose("commit");
  await step(f, "result");
  const commit = f.peer.calls.find((p) => p.action === "commit");
  if (commit?.action !== "commit") throw new Error("Original commit missing");
  expect(f.get().view.details.some((line) => line.includes(commit.operationId))).toBe(true);
  expect(f.get().view.details.some((line) => line.includes("配置发布结果未知"))).toBe(true);
  expect(f.get().view.details.some((line) => line.includes("原配置保留"))).toBe(false);
  expect(f.get().view.details).not.toContain("本次未修改凭证或配置。");
  await f.press("\u001b[H");
  await f.rendered(() => f.visible().includes(commit.operationId));
  f.frame("unknown original commit ID");
  await f.press("\u001b[F");
  await f.rendered(() => f.get().model.setupSelection?.action === "query");
  f.frame("unknown retains original commit ID");
  const calls = f.peer.calls.length;
  await f.press("\x0c");
  await f.rendered(() => f.get().view.ascii);
  expect(f.get().view.details.some((line) => line.includes("Result unconfirmed."))).toBe(true);
  expect(f.get().view.details).not.toContain("Credentials and configuration were unchanged.");
  expect(f.get().view.details.some((line) => line.includes(commit.operationId))).toBe(true);
  expect(f.peer.calls).toHaveLength(calls);
  await f.press("\u001b");
  await f.rendered(() => !f.get().panel.controller.open);
  expect(f.saved).toHaveBeenCalledOnce();
  expect(f.peer.calls.filter((p) => p.action === "commit")).toHaveLength(1);
  expect(f.peer.calls.some((p) => p.action === "cancel")).toBe(false);
  expect(f.peer.calls.filter((p) => p.action === "query").at(-1)).toMatchObject({
    operationId: commit.operationId,
  });
  expect(commit.storage).toBe("keyring");
  expected.add(f.peer.lostCause);
});

it("keeps secret input private across narrow resize and approval, then cancels the actual held test before returning to the draft", async () => {
  const f = mount();
  await provided(f);
  f.resize(24, 10);
  await f.reveal(() => f.get().model.setupInput === f.get().view.field?.owner);
  f.frame("narrow hidden input");
  expect(f.get().model.lines.length).toBeLessThanOrEqual(9);
  expect(
    f.get().model.lines.every((line) => stringWidth(line.map((s) => s.text).join("")) <= 23),
  ).toBe(true);
  f.approve({ approvalId: "approval-first", tool: "write_file", path: "owned.txt" });
  await f.wait(() => f.get().model.approvalActionVisible === true);
  f.frame("approval supersedes setup input");
  await f.press("\u001b[200~must-not-enter\u001b[201~");
  expect(f.peer.calls.some((p) => p.action === "credential")).toBe(false);
  f.approve(undefined);
  f.resize(80, 24);
  await f.enter("public-dummy-secret");
  await model(f, "cancelled-test");
  f.peer.holdTest = true;
  await f.choose("test");
  await f.wait(() => f.peer.snapshot?.operation?.status === "running");
  const original = f.peer.calls.find((p) => p.action === "test");
  await f.press("\u001b");
  await f.rendered(() => !f.get().panel.controller.open && f.peer.jobs.every((job) => job.done));
  expect(f.peer.calls.find((p) => p.action === "cancel")).toMatchObject({
    targetOperationId: original?.action === "test" ? original.operationId : "missing",
  });
  expect(f.peer.calls.some((p) => p.action === "commit")).toBe(false);
  expect(f.bytes()).not.toContain("public-dummy-secret");
  expect(f.bytes()).not.toContain("must-not-enter");
  expect(f.composer.text).toBe("原草稿与图片保留");
  f.frame("cancelled original test preserves draft and task");
});

it("starts a fresh draft after saving and reopening, with empty model input, a new alias and accurate configured-credential save details", async () => {
  const f = mount();
  await provided(f);
  await f.enter("public-dummy-secret");
  await model(f, "model-A", true);
  await tested(f);
  await f.choose("defaultYes");
  await step(f, "storage");
  await f.choose("keyring");
  await step(f, "save");
  await f.choose("commit");
  await step(f, "result");
  const controller = f.get().panel.controller,
    firstDraftId = controller.requests.draftId;
  await f.choose("done");
  await f.rendered(() => !controller.open);
  expect(controller.requests.draftId).toBeUndefined();
  expect(f.saved).toHaveBeenCalledOnce();

  f.get().panel.show();
  await step(f, "providers");
  expect(f.get().panel.controller).toBe(controller);
  await f.choose("provider:1");
  await step(f, "target");
  expect(controller.requests.draftId).not.toBe(firstDraftId);
  expect(f.get().view.details).toContain("服务：provider-1 · configured");
  await f.choose("targetConfirmed");
  await step(f, "credential");
  await f.choose("configured");
  await step(f, "models");
  await f.choose("manual");
  await step(f, "model");
  await f.reveal(() => f.get().model.setupInput === f.get().view.field?.owner);
  expect(f.get().view.field?.display).toBe("▏");
  await f.enter("model-B");
  await step(f, "context");
  await f.enter("");
  await step(f, "output");
  await f.enter("");
  await f.choose("chatDefault");
  await f.choose("visionNo");
  await step(f, "review");
  await f.choose("test");
  await step(f, "review");
  await f.wait(() => f.peer.snapshot?.canCommit === true);
  await f.choose("tested");
  await step(f, "alias");
  await f.reveal(() => f.get().model.setupInput === f.get().view.field?.owner);
  expect(f.get().view.field?.display).toBe("model-B▏");
  await f.enter("");
  await step(f, "default");
  await f.choose("defaultNo");
  await step(f, "save");
  expect(f.get().view.details).toContain("凭证：复用原连接已有受保护来源，不写新凭证。");
  expect(f.get().view.details).toContain("发布结果不明不重放。");
  expect(f.get().view.details.some((line) => line.includes("新凭证存储"))).toBe(false);
  expect(f.get().view.details.some((line) => line.includes("新连接使用新ID"))).toBe(false);
  await f.reveal(
    () =>
      f.get().model.setupSelection?.action === "commit" &&
      f.visible().includes("复用原连接已有受保护来源，不写新凭证"),
  );
  f.frame("reopened draft reuses the configured credential without rewriting it");
  await f.choose("commit");
  await step(f, "result");
  expect(f.peer.calls.filter((p) => p.action === "create")).toHaveLength(2);
  const lastTest = f.peer.calls.filter((p) => p.action === "test").at(-1),
    lastCommit = f.peer.calls.filter((p) => p.action === "commit").at(-1);
  expect(lastTest).toMatchObject({ model: { id: "model-B" }, vision: false });
  expect(lastTest?.model.contextWindow).toBeUndefined();
  expect(lastTest?.model.maxOutputTokens).toBeUndefined();
  expect(lastTest?.model.chatMaxTokensField).toBeUndefined();
  expect(lastCommit).toMatchObject({ alias: "model-B", makeDefault: false });
  expect(lastCommit?.storage).toBeUndefined();
  expect(f.saved).toHaveBeenCalledTimes(2);
  await f.choose("done");
  await f.rendered(() => !controller.open);
  expect(f.composer.text).toBe("原草稿与图片保留");
});
