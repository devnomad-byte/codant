import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

describe("actual offline model list credential output", () => {
  it.each([false, true])("does not leak malformed auth source, noAuth=%s", async (noAuth) => {
    const root = await mkdtemp(join(tmpdir(), "codant-credential-cli-"));
    const config = join(root, "config.toml");
    const auth = join(root, "auth.toml");
    const secret = "dummy-cli-sensitive-key";
    await writeFile(
      config,
      'default_model = "current"\n[providers.fixture]\ntype = "openai-chat-completions"\n' +
        'base_url = "http://127.0.0.1:11434/v1"\n' +
        (noAuth ? 'auth = "none"\n' : "") +
        '[models.current]\nprovider = "fixture"\nmodel = "current"\n',
    );
    await writeFile(auth, `[fixture]\napi_key = "${secret}" trailing\n`, { mode: 0o600 });
    // Fixed offline command: no daemon, model request, execution tool, or deletion.
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../dist/index.js", import.meta.url)), "model", "list"],
      {
        cwd: root,
        env: { ...process.env, CODANT_CONFIG_FILE: config, CODANT_AUTH_FILE: auth },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    expect(stdout + stderr).not.toContain(secret);
    if (noAuth) {
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toMatchInlineSnapshot(`
        "* current  fixture/current  [openai-chat-completions]  配置为无需密钥；来源未记录，能力未实测；本地保守预算4096 tokens，服务窗口未验证；连接本机地址，实际推理位置未知
        "
      `);
    } else {
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr.replace(auth, "<auth-file>")).toMatchInlineSnapshot(`
        "codant: auth.toml 语法或 UTF8 编码无效；请检查原文件
        "
      `);
    }
  });
});
