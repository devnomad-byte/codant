import { createElement } from "react";
import { renderToString, Text } from "ink";
import { expect, it, vi } from "vitest";
import { SandboxDiagnostics } from "../../api/src/sandbox-diagnostics.js";
import { sandboxStatusResponseSchema } from "../../api/src/sandbox-protocol.js";
import { sandboxStatusText } from "../src/sandbox-status-view.js";

// Exercise the real API projection and Ink text with installation and resource IO in memory.
const fixture = vi.hoisted(() => ({ overlap: undefined as "workspace" | "process" | undefined }));
vi.mock("@codant/core/sandbox", () => ({
  SandboxNativeCloseError: class extends Error {},
  sandboxInstallationDirectory: () => null,
  inspectSandboxInstallation: () => ({
    platform: "linux",
    available: false,
    detail: "只读安装与布局信息；未执行原生验收。",
    helper: {
      state: fixture.overlap === undefined ? "missing" : "unavailable",
      version: "2.0.0",
      reason: fixture.overlap === undefined ? "bwrap_missing" : "inspected_overlap",
    },
    layout: { state: "inspected", reason: "canonical_metadata_inspected" },
    setup: { state: "not_required", reason: "no_privileged_setup" },
    treeClosure: "native_required",
    nativeVerification: "not_verified",
    ...(fixture.overlap === undefined ? {} : { linuxOverlap: fixture.overlap }),
  }),
}));
vi.mock("../../api/src/sandbox-resources.js", () => ({
  SandboxResources: class {
    async close() {}
  },
}));

async function project(source: "daemon" | "offline", overlap?: "workspace" | "process") {
  fixture.overlap = overlap;
  const diagnostics = new SandboxDiagnostics("/home/test/.codant", source);
  try {
    return await diagnostics.status({ workspace: "/work/project" });
  } finally {
    await diagnostics.drain();
  }
}

function statusFrame(status: Awaited<ReturnType<typeof project>>): string {
  const rendered = renderToString(createElement(Text, null, sandboxStatusText(status)), {
    columns: 500,
  });
  return rendered
    .split("\n")
    .filter((line) => /^(沙箱诊断|执行器|下一步)：?/u.test(line))
    .join("\n");
}

it("renders the online process-overlap guidance and keeps the internal category out of RPC", async () => {
  const status = await project("daemon", "process");
  expect(status.nextStep).toContain("所有任务结束");
  expect(status.nextStep).toContain("在宿主终端手动运行 codant stop");
  expect(status.nextStep).toContain("确认项目不包含安装目录");
  expect(status.nextStep).toContain("若仍失败请查看状态");
  expect(status.nativeVerification).toBe("not_verified");
  expect(status).not.toHaveProperty("linuxOverlap");
  expect(status.helper).not.toHaveProperty("linuxOverlap");
  expect(sandboxStatusResponseSchema.parse(status)).toEqual(status);
  expect(() => sandboxStatusResponseSchema.parse({ ...status, linuxOverlap: "process" })).toThrow();
  expect(() =>
    sandboxStatusResponseSchema.parse({
      ...status,
      helper: { ...status.helper, linuxOverlap: "process" },
    }),
  ).toThrow();
  expect(statusFrame(status)).toMatchInlineSnapshot(`
    "沙箱诊断 · 当前 daemon · linux · workspace-write
    执行器：unavailable · 版本 2.0.0 · inspected_overlap
    下一步：后台工作目录包含沙箱安装位置；请先确认项目不包含安装目录及所有任务结束，在宿主终端手动运行 codant stop，确认停止后进入独立项目目录重新启动；若仍失败请查看状态。"
  `);
});

it("renders the offline next step without recommending a daemon stop", async () => {
  const status = await project("offline", "process");
  expect(status.nextStep).toContain("切换到独立项目目录后重试");
  expect(status.nextStep).toContain("查询在线状态确认已有后台");
  expect(status.nextStep).not.toContain("codant stop");
  expect(statusFrame(status)).toMatchInlineSnapshot(`
    "沙箱诊断 · 离线只读，实时状态未确认 · linux · workspace-write
    执行器：unavailable · 版本 2.0.0 · inspected_overlap
    下一步：本次离线检查的工作目录包含沙箱安装位置；请确认项目不包含安装目录，切换到独立项目目录后重试，并查询在线状态确认已有后台。"
  `);
});

it("prefers a reported workspace overlap to restart advice", async () => {
  const status = await project("daemon", "workspace");
  expect(status.nextStep).toContain("工作区包含沙箱安装位置");
  expect(status.nextStep).toContain("不包含安装目录的独立项目工作区");
  expect(status.nextStep).not.toContain("codant stop");
  expect(sandboxStatusText(status)).toContain(status.nextStep);
});

it("keeps unrelated installation failures on the general guidance", async () => {
  const status = await project("offline");
  expect(status.helper).toMatchObject({ state: "missing", reason: "bwrap_missing" });
  expect(status.nextStep).toContain("检查或重新安装随包 bubblewrap");
  expect(status.nextStep).not.toContain("codant stop");
  expect(status.nextStep).not.toContain("工作区包含沙箱安装位置");
  expect(sandboxStatusText(status)).toContain(status.nextStep);
});
