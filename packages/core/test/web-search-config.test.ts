/** DDD18 §5.1/§5.2：[web_search] 配置面解析 + wire 解锁 + 内置 provider（纯文件，零网络）。 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { BUILTIN_PROVIDERS, loadUserConfig } from "../src/model/index.js";

async function configWith(body: string): Promise<string> {
  // Runner 将 TEMP/TMP 隔离到本轮 D fixture；保留这些微小配置作为原始证据。
  const root = await mkdtemp(join(tmpdir(), "codant-ws-cfg-"));
  const path = join(root, "config.toml");
  await writeFile(path, body);
  return path;
}

describe("W10 [web_search] 表解析", () => {
  it("缺省表 → webSearch undefined（不启用）", async () => {
    const loaded = await loadUserConfig(
      await configWith('[models.g]\nprovider = "bigmodel"\nmodel = "glm-4.7"\n'),
    );
    expect(loaded.webSearch).toBeUndefined();
  });

  it("空表 → 全默认值", async () => {
    const loaded = await loadUserConfig(await configWith("[web_search]\nenabled = true\n"));
    expect(loaded.webSearch).toEqual({
      enabled: true,
      mode: "auto",
      engine: "auto",
      max_uses: 8,
      context_size: "medium",
      count: 5,
      recency: "noLimit",
      content_size: "medium",
      include_content: false,
      allowed_domains: [],
      blocked_domains: [],
    });
  });

  it("全字段 + user_location", async () => {
    const loaded = await loadUserConfig(
      await configWith(`
[models.g]
provider = "bigmodel"
model = "glm-4.7"
web_search = true

[web_search]
enabled = true
mode = "hosted"
engine = "search_pro"
max_uses = 6
context_size = "high"
count = 10
recency = "oneWeek"
content_size = "high"
allowed_domains = ["docs.example.com"]
blocked_domains = ["spam.example.com"]

[web_search.user_location]
country = "CN"
city = "上海"
timezone = "Asia/Shanghai"
`),
    );
    expect(loaded.webSearch?.engine).toBe("search_pro");
    expect(loaded.webSearch?.max_uses).toBe(6);
    expect(loaded.webSearch?.count).toBe(10);
    expect(loaded.webSearch?.recency).toBe("oneWeek");
    expect(loaded.webSearch?.user_location).toEqual({
      country: "CN",
      city: "上海",
      timezone: "Asia/Shanghai",
    });
    expect(loaded.models.g?.web_search).toBe(true);
  });

  it("非法 engine/count → 可行动错误", async () => {
    await expect(
      loadUserConfig(await configWith('[web_search]\nenabled = true\nengine = "bogus"\n')),
    ).rejects.toThrow(/engine/);
    await expect(
      loadUserConfig(await configWith("[web_search]\nenabled = true\ncount = 99\n")),
    ).rejects.toThrow(/count/);
  });

  it("未知字段拒绝（strictObject）", async () => {
    await expect(
      loadUserConfig(await configWith('[web_search]\nenabled = true\napiKey = "x"\n')),
    ).rejects.toThrow(/apiKey|Unknown/i);
  });
});

describe("W11 wire 解锁与内置 provider（DDD18 §5.2）", () => {
  it("anthropic-messages / openai-responses provider 不再被拒", async () => {
    const loaded = await loadUserConfig(
      await configWith(`
[providers.my-anthropic]
type = "anthropic-messages"
base_url = "https://api.anthropic.com"

[providers.my-openai]
type = "openai-responses"
base_url = "https://api.openai.com/v1"

[models.cl]
provider = "my-anthropic"
model = "claude-sonnet-4"

[models.gpt]
provider = "my-openai"
model = "gpt-5.2"
`),
    );
    expect(loaded.providers["my-anthropic"]?.type).toBe("anthropic-messages");
    expect(loaded.providers["my-openai"]?.type).toBe("openai-responses");
  });

  it("BUILTIN_PROVIDERS 含 openai/anthropic（密钥 env 引用）", () => {
    expect(BUILTIN_PROVIDERS.openai).toMatchObject({
      type: "openai-responses",
      api_key_env: "OPENAI_API_KEY",
    });
    expect(BUILTIN_PROVIDERS.anthropic).toMatchObject({
      type: "anthropic-messages",
      api_key_env: "ANTHROPIC_API_KEY",
    });
  });
});
