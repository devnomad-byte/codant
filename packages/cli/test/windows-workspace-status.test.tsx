import { resolve } from "node:path";
import { createElement } from "react";
import { renderToString, Text } from "ink";
import { expect, it, vi } from "vitest";
import { SandboxDiagnostics } from "../../api/src/sandbox-diagnostics.js";
import { sandboxStatusText } from "../src/sandbox-status-view.js";

const fixture = vi.hoisted(() => ({ workspaceOverlap: false }));
vi.mock("@codant/core/sandbox", () => ({
  SandboxNativeCloseError: class extends Error {},
  sandboxInstallationDirectory: () => null,
  inspectSandboxInstallation: () => ({
    platform: "win32",
    helper: {
      state: fixture.workspaceOverlap ? "unavailable" : "missing",
      version: "1.0.0",
      reason: "只读检查",
    },
    layout: { state: "inspected", reason: "canonical_metadata_inspected" },
    setup: { state: "configured", reason: "只读检查" },
    treeClosure: "native_required",
    ...(fixture.workspaceOverlap ? { windowsWorkspaceOverlap: true } : {}),
  }),
}));
vi.mock("../../api/src/sandbox-resources.js", () => ({
  SandboxResources: class {
    async close() {}
  },
}));

async function status(source: "daemon" | "offline", workspaceOverlap: boolean) {
  fixture.workspaceOverlap = workspaceOverlap;
  const diagnostics = new SandboxDiagnostics(resolve("test-profile", ".codant"), source);
  try {
    return await diagnostics.status({ workspace: resolve("test-project") });
  } finally {
    await diagnostics.drain();
  }
}

it.each(["offline", "daemon"] as const)(
  "explains the Windows workspace overlap in %s status",
  async (source) => {
    const result = await status(source, true);
    expect(result.helper.state).toBe("unavailable");
    expect(result.setup.state).toBe("configured");
    expect(result).not.toHaveProperty("windowsWorkspaceOverlap");
    const rendered = renderToString(createElement(Text, null, sandboxStatusText(result)), {
      columns: 240,
    });
    expect(rendered.split("\n").find((line) => line.startsWith("下一步："))).toMatchInlineSnapshot(
      `"下一步：工作区与 Windows 沙箱安装目录重叠。请切换到与安装目录互不包含的独立项目后重新查询。"`,
    );
  },
);

it("keeps the installation guidance when the Windows helper is missing", async () => {
  const result = await status("offline", false);
  expect(result.helper.state).toBe("missing");
  expect(result.nextStep).toContain("安装与当前版本、架构匹配的 Codant 原生产物");
});
