/** DDD22 B: matching plus structured, bounded model-view skill content. */
import { describe, expect, it } from "vitest";

import { matchExplicit, matchImplicit, matchSkills } from "../src/skills/matcher.js";
import { buildSkillIndexSection, buildSkillInjections } from "../src/skills/inject.js";
import { discoverSkills } from "../src/skills/discovery.js";
import { estimateMessage } from "../src/context/estimate.js";
import {
  readSkillContext,
  SKILL_CONTEXT_INDEX,
  SKILL_CONTEXT_ITEM,
  SKILL_CONTEXT_TOTAL,
} from "../src/context/skill-context.js";
import type { SkillRecord } from "../src/skills/model.js";
import { withSkillFixture } from "./fixtures/skills-test-fixture.js";

function record(
  name: string,
  description: string,
  overrides: Partial<SkillRecord> = {},
): SkillRecord {
  return {
    name,
    description,
    allowImplicit: true,
    bodyPath: `builtin://${name}/SKILL.md`,
    scope: "builtin",
    ...overrides,
  };
}

describe("W-K3 触发匹配", () => {
  it("$显式精确命中；裸名无歧义也命中；歧义裸名不命中", () => {
    const skills = [record("build-fast", "b"), record("build-slow", "b"), record("release", "r")];
    const explicit = matchExplicit("帮我 $release 一下", skills);
    expect(explicit.map((m) => m.skill.name)).toEqual(["release"]);
    // 裸名无歧义
    const bare = matchExplicit("按 release 流程走", skills);
    expect(bare.map((m) => m.skill.name)).toContain("release");
    // 歧义（build-fast 与 build-slow 互不包含但 build 前缀不构成；用包含场景）
    const ambiguousSkills = [record("build", "b"), record("build-fast", "b")];
    const ambiguous = matchExplicit("跑 build", ambiguousSkills);
    expect(ambiguous.map((m) => m.skill.name)).not.toContain("build");
  });

  it("隐式：Jaccard 过阈值命中；policy 关闭不参与；implicit 开关全关", () => {
    const release = record("release-flow", "项目发布流程：版本号 打包 上线 检查清单");
    const debug = record("debug-net", "网络抓包 排查 端口 连通性", { allowImplicit: false });
    const skills = [release, debug];
    const hits = matchImplicit("按发布流程做版本号和上线检查", skills);
    expect(hits.map((h) => h.skill.name)).toContain("release-flow");
    expect(hits.map((h) => h.skill.name)).not.toContain("debug-net"); // policy 关
    const allOff = matchSkills("按发布流程做版本号和上线检查", skills, { implicit: false });
    expect(allOff).toHaveLength(0); // 无 $ 显式且隐式关
  });

  it("matchSkills：显式优先排序+max_active 硬顶", () => {
    const skills = [
      record("skill-a", "发布 流程 版本"),
      record("skill-b", "发布 流程 清单"),
      record("skill-c", "发布 版本"),
      record("skill-d", "发布"),
    ];
    const matched = matchSkills("先 $skill-d，再走发布 流程 版本 清单", skills, {
      implicit: true,
      maxActive: 3,
    });
    expect(matched.length).toBeLessThanOrEqual(3);
    expect(matched[0]?.skill.name).toBe("skill-d"); // 显式最前
  });
});

describe("W-K4 注入组装", () => {
  it("L1：空=undefined 零开销；结构化索引；超预算保留省略计数", () => {
    expect(buildSkillIndexSection([])).toBeUndefined();
    const section = buildSkillIndexSection([record("release-flow", "发布流程技能")]);
    const index = readSkillContext({ role: "system", content: section ?? "" });
    expect(index?.kind).toBe("index");
    if (index?.kind !== "index") throw new Error("Expected actual skill index");
    expect(index.records).toEqual([
      expect.objectContaining({ name: "release-flow", description: "发布流程技能" }),
    ]);
    const many = Array.from({ length: 40 }, (_, i) =>
      record(`skill-${i}`, `skill-number-${i} `.repeat(40)),
    );
    const truncated = buildSkillIndexSection(many);
    const message = { role: "system" as const, content: truncated ?? "" };
    const limited = readSkillContext(message);
    expect(limited?.kind).toBe("index");
    if (limited?.kind !== "index") throw new Error("Expected bounded index");
    expect(limited.omitted).toBeGreaterThan(0);
    expect(limited.records.length + limited.omitted).toBe(40);
    expect(estimateMessage(message)).toBeLessThanOrEqual(SKILL_CONTEXT_INDEX);
  });

  it("L2：builtin 来源和触发；文件正文限量并由 read_skill 续读；总量有界", async () => {
    const injections = await buildSkillInjections([
      { skill: record("skill-creator", "创建技能"), kind: "explicit" },
    ]);
    expect(injections[0]?.name).toBe("skill-creator");
    const builtin = readSkillContext({ role: "system", content: injections[0]?.content ?? "" });
    expect(builtin).toMatchObject({
      kind: "body",
      name: "skill-creator",
      scope: "builtin",
      trigger: "explicit",
      status: "loaded",
    });
    if (builtin?.kind !== "body") throw new Error("Expected builtin body");
    expect(builtin.text).toContain("Skill Creator");

    await withSkillFixture(async ({ dataDir, workspace, readContext, writeSkill }) => {
      writeSkill(
        "user",
        "big-skill",
        "name: big-skill\ndescription: big\n",
        "很长的技能正文。".repeat(9000),
      );
      const found = await discoverSkills(workspace, {
        enabled: true,
        dataDirectory: dataDir,
        readContext,
      });
      const skill = found.skills.find((item) => item.name === "big-skill");
      if (!skill?.source) throw new Error("Expected actual verified file source");
      const bigInjections = await buildSkillInjections([{ skill, kind: "implicit" }], readContext);
      const messages = bigInjections.map((item) => ({
        role: "system" as const,
        content: item.content,
      }));
      const body = readSkillContext(messages[0] ?? { role: "system", content: "" });
      expect(body).toMatchObject({
        kind: "body",
        name: "big-skill",
        scope: "user",
        trigger: "implicit",
      });
      if (body?.kind !== "body") throw new Error("Expected verified bounded body");
      expect(body.nextOffset).toBe(Buffer.byteLength(body.text));
      expect(body.totalBytes).toBeGreaterThan(body.nextOffset ?? 0);
      expect(body.note).toContain("read_skill");
      expect(messages.every((message) => estimateMessage(message) <= SKILL_CONTEXT_ITEM)).toBe(
        true,
      );
      expect(
        messages.reduce((total, message) => total + estimateMessage(message), 0),
      ).toBeLessThanOrEqual(SKILL_CONTEXT_TOTAL);
    });
  });
});
