import { describe, expect, it, vi } from "vitest";
import type { CredentialMutationResult } from "@codant/api/model";
import { reportCredentialResult } from "../src/model-credentials.js";
import { ModelSetupController } from "../src/tui/model-setup-controller.js";
import type { ModelSetupTransport } from "../src/tui/daemon-model-setup.js";
import type { ModelSetupSnapshot } from "@codant/api/model-setup-protocol";

const failure: CredentialMutationResult = {
  provider: "fixture",
  operation: "login",
  storage: "keyring",
  status: "failed",
  phase: "backend-save",
  backendOutcome: "unmodified",
  referenceCommitted: false,
  envOverrides: false,
  error: { code: "readonly", message: "safe fixture message" },
};

describe("readonly credential feedback", () => {
  it("shows a fixed readonly instruction only for a confirmed unchanged credential", () => {
    let output = "";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    try {
      expect(reportCredentialResult(failure)).toBe(1);
      expect(output).toContain("auth.toml 具有只读属性，本次未修改凭证");
      output = "";
      expect(reportCredentialResult({ ...failure, status: "unknown" })).toBe(1);
      expect(output).toContain("原操作结果尚未确认");
      expect(output).not.toContain("本次未修改凭证");
    } finally {
      stderr.mockRestore();
    }
  });

  it("only reports a read-only file for the same confirmed failed setup commit", () => {
    const source = {
      owner: {},
      ready: true,
      supported: true,
      isCurrent: () => true,
      request: () => Promise.reject(new Error("unexpected request")),
      models: { list: () => Promise.reject(new Error("unexpected request")) },
    } as unknown as ModelSetupTransport;
    const controller = new ModelSetupController(source, () => undefined);
    const snapshot: ModelSetupSnapshot = {
      ownerId: "owner",
      draftId: "draft",
      revision: 1,
      target: {
        provider: "fixture",
        source: "configured",
        wire: "openai-chat-completions",
        baseUrl: "https://example.invalid/v1",
        auth: "credential",
        configSource: "D:/fixture/config.toml",
      },
      credential: "provided",
      model: null,
      status: "failed",
      operation: { action: "commit", operationId: "commit-1", status: "failed", settled: true },
      checks: [],
      canCommit: false,
      commit: {
        commitId: "commit-1",
        status: "failed",
        configPublished: false,
        orphanCredential: false,
      },
      error: { code: "auth" },
    };
    const readonly = "保存失败：认证文件为只读。";
    controller.requests.snapshot = snapshot;
    expect(controller.view.details).toContain(readonly);
    expect(controller.view.details).toContain("本次未修改凭证或配置。");
    controller.requests.unknown = true;
    expect(controller.view.details).not.toContain(readonly);
    controller.requests.unknown = false;
    controller.requests.snapshot = {
      ...snapshot,
      operation: { action: "commit", operationId: "commit-1", status: "failed", settled: false },
    };
    expect(controller.view.details).not.toContain(readonly);
    controller.requests.snapshot = {
      ...snapshot,
      operation: { action: "test", operationId: "later-test", status: "completed", settled: true },
    };
    expect(controller.view.details).not.toContain(readonly);
    controller.requests.snapshot = {
      ...snapshot,
      operation: { action: "commit", operationId: "other-commit", status: "failed", settled: true },
    };
    expect(controller.view.details).not.toContain(readonly);
    controller.requests.snapshot = { ...snapshot, error: { code: "unknown" } };
    expect(controller.view.details).not.toContain(readonly);
  });
});
