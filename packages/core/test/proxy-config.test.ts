/** DDD27 C：[sandbox.network] 配置解析（纯文件）。 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadUserConfig } from "../src/model/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function configWith(body: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codant-npcfg-"));
  roots.push(root);
  const path = join(root, "config.toml");
  await writeFile(path, body);
  return path;
}

describe("W-N4 [sandbox.network] 解析", () => {
  it("缺省=off（现状零变化）；mode=proxy+域名表", async () => {
    const none = await loadUserConfig(
      await configWith('[models.g]\nprovider = "deepseek"\nmodel = "m"\n'),
    );
    expect(none.sandboxNetwork).toBeUndefined();
    const loaded = await loadUserConfig(
      await configWith(
        '[sandbox.network]\nmode = "proxy"\nallowed_domains = ["github.com", "registry.npmjs.org"]\ndenied_domains = ["evil.com"]\n',
      ),
    );
    expect(loaded.sandboxNetwork).toEqual({
      mode: "proxy",
      allowed_domains: ["github.com", "registry.npmjs.org"],
      denied_domains: ["evil.com"],
    });
  });

  it("非法 mode 拒绝", async () => {
    await expect(
      loadUserConfig(await configWith('[sandbox.network]\nmode = "bogus"\n')),
    ).rejects.toThrow(/mode/);
  });
});
