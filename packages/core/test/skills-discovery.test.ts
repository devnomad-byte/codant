/** DDD22 A: parser and real bounded discovery; fixtures remain available after settlement. */
import { describe, expect, it } from "vitest";

import { parseSkillMd } from "../src/skills/parser.js";
import { discoverSkills } from "../src/skills/discovery.js";
import { builtinSkills } from "../src/skills/builtin.js";
import { withSkillFixture } from "./fixtures/skills-test-fixture.js";

describe("W-K1 frontmatter 解析", () => {
  it("合法：name/description/metadata.short/policy 关闭隐式", () => {
    const parsed = parseSkillMd(
      `---\nname: my-skill\ndescription: 发布流程技能\nmetadata:\n  short-description: 发布\npolicy:\n  allow-implicit-invocation: false\n---\n正文`,
    );
    expect(parsed).toMatchObject({
      name: "my-skill",
      description: "发布流程技能",
      shortDescription: "发布",
      allowImplicit: false,
    });
    expect(parsed?.body).toContain("正文");
  });

  it("非法：缺 name/description、name 大写或超长、缺闭合 ---、无 frontmatter", () => {
    expect(parseSkillMd("---\ndescription: x\n---\nb")).toBeUndefined();
    expect(parseSkillMd("---\nname: x\n---\nb")).toBeUndefined();
    expect(parseSkillMd("---\nname: BadName\ndescription: x\n---\nb")).toBeUndefined();
    expect(parseSkillMd("---\nname: x\ndescription: d\n")).toBeUndefined();
    expect(parseSkillMd("no frontmatter")).toBeUndefined();
  });
});

describe("W-K2 发现与优先级", () => {
  it("三 scope 发现；同名 project>user>builtin；disabled 过滤；损坏跳过计数", async () => {
    await withSkillFixture(async ({ dataDir, workspace, readContext, writeSkill }) => {
      writeSkill("user", "release-flow", "name: release-flow\ndescription: 发布流程\n");
      writeSkill("project", "release-flow", "name: release-flow\ndescription: 项目级发布流程\n");
      writeSkill("user", "debug-tips", "name: debug-tips\ndescription: 调试套路\n");
      writeSkill("user", "broken-one", "name: mismatch\ndescription: x\n");
      const options = { enabled: true, dataDirectory: dataDir, readContext };
      const result = await discoverSkills(workspace, options);
      const names = result.skills.map((s) => s.name);
      expect(names).toContain("release-flow");
      expect(names).toContain("debug-tips");
      expect(names).toContain("skill-creator");
      expect(names).toContain("skill-installer");
      expect(names).not.toContain("broken-one");
      expect(result.skipped).toBeGreaterThanOrEqual(1);
      const release = result.skills.find((s) => s.name === "release-flow");
      expect(release?.scope).toBe("project");
      expect(release?.description).toContain("项目级");
      expect(result.all.filter((s) => s.name === "release-flow")).toHaveLength(2);
      const filtered = await discoverSkills(workspace, { ...options, disabled: ["debug-tips"] });
      expect(filtered.skills.map((s) => s.name)).not.toContain("debug-tips");
    });
  });

  it("enabled=false 空集；空目录零负担；内置注册表恒在", async () => {
    await withSkillFixture(async ({ dataDir, workspace, readContext }) => {
      const disabledResult = await discoverSkills(workspace, { enabled: false });
      expect(disabledResult.skills).toHaveLength(0);
      const empty = await discoverSkills(workspace, {
        enabled: true,
        dataDirectory: dataDir,
        readContext,
      });
      expect(empty.skipped).toBe(0);
      expect(builtinSkills().map((s) => s.name)).toEqual(["skill-creator", "skill-installer"]);
      expect(empty.skills.map((s) => s.name).sort()).toEqual(["skill-creator", "skill-installer"]);
    });
  });
});
