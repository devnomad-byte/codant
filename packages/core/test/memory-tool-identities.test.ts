import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { executeMemoryToolV2, memoryToolSpecsV2 } from "../src/ant/memory-tools.js";
import { MemoryStore, projectScope } from "../src/memory/store.js";
import { memoryRoot, ownStore } from "./fixtures/memory-retained-fixture.js";

describe("DDD14 model memory identity", () => {
  it("reads the requested real card by ID and refuses duplicate titles across allowed scopes", async () => {
    const root = memoryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const store = ownStore(new MemoryStore(root));
    const project = await store.save({
      scope: projectScope(workspace),
      type: "project",
      title: "交付约定",
      content: "项目正文",
      manual: true,
    });
    const user = await store.save({
      scope: "user",
      type: "user",
      title: "交付约定",
      content: "用户正文",
      manual: true,
    });
    const other = await store.save({
      scope: projectScope(join(root, "other")),
      type: "project",
      title: "交付约定",
      content: "其他项目正文",
      manual: true,
    });

    const list = await executeMemoryToolV2("memory_list", "{}", store, workspace);
    expect(list).toContain(JSON.stringify(project.id));
    expect(list).toContain(JSON.stringify(user.id));
    expect(list).not.toContain(other.id);
    const search = await executeMemoryToolV2(
      "memory_search",
      '{"query":"交付约定"}',
      store,
      workspace,
    );
    expect(search).toContain(JSON.stringify(project.id));
    expect(search).toContain(JSON.stringify(user.id));
    expect(search).not.toContain(other.id);

    const ambiguous = await executeMemoryToolV2(
      "memory_read",
      '{"title":"交付约定"}',
      store,
      workspace,
    );
    expect(ambiguous).toContain("找到多张匹配记忆");
    expect(ambiguous).toContain(JSON.stringify(project.id));
    expect(ambiguous).toContain(JSON.stringify(user.id));
    expect(ambiguous).not.toContain("项目正文");
    expect(ambiguous).not.toContain("用户正文");
    expect(
      await executeMemoryToolV2(
        "memory_read",
        JSON.stringify({ id: project.id }),
        store,
        workspace,
      ),
    ).toBe("项目正文");
    expect(
      await executeMemoryToolV2("memory_read", JSON.stringify({ id: user.id }), store, workspace),
    ).toBe("用户正文");
    const denied = await executeMemoryToolV2(
      "memory_read",
      JSON.stringify({ id: other.id }),
      store,
      workspace,
    );
    expect(denied).toBe(
      await executeMemoryToolV2("memory_read", '{"id":"does-not-exist"}', store, workspace),
    );
    expect(
      await executeMemoryToolV2("memory_read", JSON.stringify({ id: project.id }), store),
    ).toBe(denied);
  });

  it("prefers exact titles, rejects ambiguity and preserves legacy title-only providers", async () => {
    const root = memoryRoot();
    const workspace = join(root, "workspace");
    const scope = projectScope(workspace);
    const cards = [
      {
        id: "legacy-short",
        scope,
        type: "reference",
        title: "部署",
        content: "短标题正文",
        strength: 3,
      },
      {
        id: 'legacy "quoted"\\id',
        scope,
        type: "reference",
        title: "部署步骤",
        content: "精确标题正文",
        strength: 3,
      },
    ];
    const store = { listActive: async (requested?: string) => (requested === scope ? cards : []) };
    expect(await executeMemoryToolV2("memory_read", '{"title":"部署步骤"}', store, workspace)).toBe(
      "精确标题正文",
    );
    const partial = await executeMemoryToolV2("memory_read", '{"title":"署"}', store, workspace);
    expect(partial).toContain("找到多张匹配记忆");
    expect(partial).toContain(JSON.stringify(cards[1]?.id));
    expect(
      await executeMemoryToolV2(
        "memory_read",
        JSON.stringify({ id: cards[1]?.id }),
        store,
        workspace,
      ),
    ).toBe("精确标题正文");
    expect(
      await executeMemoryToolV2("memory_read", '{"id":"legacy","title":"部署"}', store, workspace),
    ).toContain("只提供一个");
    expect(await executeMemoryToolV2("memory_read", "{", store, workspace)).toContain("错误");

    const legacy = {
      list: async () => [{ type: "user", title: "旧偏好", content: "旧正文", strength: 3 }],
    };
    expect(await executeMemoryToolV2("memory_read", '{"title":"旧偏好"}', legacy)).toBe("旧正文");
    expect(await executeMemoryToolV2("memory_list", "{}", legacy)).toContain("ID 不可用");
    const spaced = {
      list: async () => [
        { type: "user", title: " 交付 ", content: "保留空格", strength: 3 },
        { type: "user", title: "交付", content: "无空格", strength: 3 },
      ],
    };
    expect(await executeMemoryToolV2("memory_read", '{"title":" 交付 "}', spaced)).toBe("保留空格");
    expect(await executeMemoryToolV2("memory_read", '{"title":"交付"}', spaced)).toBe("无空格");
    expect(await executeMemoryToolV2("memory_read", '{"title":"  交付  "}', spaced)).toContain(
      "找到多张",
    );
    expect(
      await executeMemoryToolV2(
        "memory_read",
        JSON.stringify({ title: "x".repeat(10_000) }),
        spaced,
      ),
    ).toBe("没有找到匹配的记忆。");
    const schema = memoryToolSpecsV2().find((tool) => tool.name === "memory_read")?.parameters;
    expect(schema?.properties).toHaveProperty("id");
    expect(schema?.required).toBeUndefined();
  });

  it("keeps identifiers whole within the output budget and honours read shutdown", async () => {
    const ids = Array.from({ length: 30 }, (_, index) => `${"a".repeat(230)}-${index}`);
    const cards = ids.map((id) => ({
      id,
      scope: "user",
      type: "user",
      title: "偏好",
      content: "正文",
      strength: 3,
    }));
    const store = { listActive: async () => cards };
    const output = await executeMemoryToolV2("memory_list", "{}", store);
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(4_096);
    expect(output).toContain("还有记忆未显示");
    for (const line of output.split("\n").filter((line) => line.startsWith("ID "))) {
      const encoded = /^ID ("[^\"]+")/.exec(line)?.[1];
      expect(encoded).toBeDefined();
      if (encoded === undefined) throw new Error("显示的记忆 ID 格式无效");
      expect(ids).toContain(JSON.parse(encoded));
    }
    const sensitive = "sk-" + "A".repeat(24);
    const first = cards[0];
    if (first === undefined) throw new Error("缺少记忆测试数据");
    const sensitiveStore = { listActive: async () => [{ ...first, id: sensitive }] };
    const hidden = await executeMemoryToolV2("memory_list", "{}", sensitiveStore);
    expect(hidden).toContain("ID 不可用");
    expect(hidden).not.toContain(sensitive);

    const longId = `legacy-${"b".repeat(300)}`;
    const unusualId = "legacy-\n\u202equoted";
    const longBody = "中😀".repeat(1_500);
    const longStore = {
      listActive: async () => [
        { ...first, id: longId, title: "长内容", content: longBody },
        { ...first, id: unusualId, title: "特殊ID", content: "特殊正文" },
      ],
    };
    const longList = await executeMemoryToolV2("memory_list", "{}", longStore);
    expect(longList).toContain(JSON.stringify(longId));
    expect(longList).toContain('"legacy-\\n\\u202equoted"');
    expect(
      await executeMemoryToolV2("memory_read", JSON.stringify({ id: unusualId }), longStore),
    ).toBe("特殊正文");
    const body = await executeMemoryToolV2(
      "memory_read",
      JSON.stringify({ id: longId }),
      longStore,
    );
    const marker = "\n…[记忆正文已截断]";
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4_096);
    expect(body.endsWith(marker)).toBe(true);
    expect(longBody.startsWith(body.slice(0, -marker.length))).toBe(true);

    let enabled = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delayed = {
      get readEnabled() {
        return enabled;
      },
      async listActive() {
        await gate;
        return cards;
      },
    };
    const read = executeMemoryToolV2("memory_read", JSON.stringify({ id: ids[0] }), delayed);
    enabled = false;
    release();
    expect(await read).toBe("模型记忆读取已关闭。");
    await expect(
      executeMemoryToolV2("memory_list", "{}", {
        listActive: async () => [{ ...first, scope: "other" }],
      }),
    ).rejects.toThrow("范围不一致");
  });
});
