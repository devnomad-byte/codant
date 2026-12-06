import { createElement } from "react";
import { renderToString, Text } from "ink";
import { expect, it, vi } from "vitest";
import { SandboxDiagnostics } from "../../api/src/sandbox-diagnostics.js";
import { sandboxStatusText } from "../src/sandbox-status-view.js";

// The actual API projection and terminal text renderer run; installation and resource IO do not.
const ports = vi.hoisted(() => ({ enhanced: false }));
vi.mock("@codant/core/sandbox", () => ({
  SandboxNativeCloseError: class extends Error {},
  sandboxInstallationDirectory: () => null,
  inspectSandboxInstallation: () => ({
    platform: "darwin",
    helper: {
      state: "verified",
      version: ports.enhanced ? "1.0.0" : null,
      reason: ports.enhanced
        ? "signed_macos_tree_installed_runtime_authorization_unverified"
        : "system_seatbelt_present_tree_unavailable",
    },
    layout: { state: "inspected", reason: "canonical_metadata_inspected" },
    setup: {
      state: ports.enhanced ? "unknown" : "not_required",
      reason: ports.enhanced ? "endpoint_security_runtime_not_probed" : "no_privileged_setup",
    },
    treeClosure: ports.enhanced ? "native_required" : "unavailable",
  }),
}));
vi.mock("../../api/src/sandbox-resources.js", () => ({
  SandboxResources: class {
    async close() {}
  },
}));

it("renders the two actual macOS diagnostic projections without suggesting Windows initialization", async () => {
  for (const enhanced of [false, true]) {
    ports.enhanced = enhanced;
    const diagnostics = new SandboxDiagnostics("/Users/fixture/.codant", "offline");
    try {
      const status = await diagnostics.status({ workspace: "/Users/fixture/project" });
      const text = sandboxStatusText(status);
      expect(text).not.toContain("显式运行 codant sandbox setup");
      expect(text).toContain("macOS 27");
      expect(text).toContain(enhanced ? "原生能力未验证" : "增强整树助手未安装");
      const rendered = renderToString(createElement(Text, null, text), { columns: 100 });
      expect(rendered).toMatchSnapshot(
        enhanced ? "installed-runtime-unverified" : "seatbelt-without-helper",
      );
    } finally {
      await diagnostics.drain();
    }
  }
});
