/** DDD21 E：[scheduler] 配置表解析（纯文件，零网络）。 */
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
  const root = await mkdtemp(join(tmpdir(), "codant-schedcfg-"));
  roots.push(root);
  const path = join(root, "config.toml");
  await writeFile(path, body);
  return path;
}

describe("W-SC1 [scheduler] 表", () => {
  it("缺省=无表（默认值在引擎侧）；全字段解析透传", async () => {
    const none = await loadUserConfig(
      await configWith('[models.g]\nprovider = "bigmodel"\nmodel = "glm-4.7"\n'),
    );
    expect(none.scheduler).toBeUndefined();
    const loaded = await loadUserConfig(
      await configWith(
        "[scheduler]\nenabled = false\nmax_parallel_ants = 2\nmax_turns_per_subtask = 15\nthreshold_persist = false\n",
      ),
    );
    expect(loaded.scheduler).toEqual({
      enabled: false,
      max_parallel_ants: 2,
      max_turns_per_subtask: 15,
      threshold_persist: false,
    });
  });

  it("非法值拒绝（并行度越界/未知字段）", async () => {
    await expect(
      loadUserConfig(await configWith("[scheduler]\nmax_parallel_ants = 99\n")),
    ).rejects.toThrow(/max_parallel_ants/);
    await expect(
      loadUserConfig(await configWith("[scheduler]\nunknown_key = 1\n")),
    ).rejects.toThrow();
  });
});
