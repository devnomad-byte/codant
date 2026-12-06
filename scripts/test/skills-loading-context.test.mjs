// DDD22 S4 A NEW: actual context + injection + final request budget, no model or actuator.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createSkillsLoadingFixture,
  dataRoot,
  workspaceRoot,
} from "./fixtures/skills-loading-loader.mjs";

const document = (name, body, description = "可读技能说明") =>
  `\uFEFF---\r\nname: ${name}\r\ndescription: ${description}\r\n---\r\n${body.replaceAll("\n", "\r\n")}`;
const digest = "1".repeat(64);
const bodyContext = (name, text) => ({
  version: 1,
  source: "skill-context",
  kind: "body",
  name,
  scope: "project",
  skillId: digest,
  sourceVersion: digest,
  resourceBase: "skill-relative",
  path: "SKILL.md",
  resourceVersion: digest,
  offset: 0,
  totalBytes: Buffer.byteLength(text),
  text,
  trigger: "explicit",
  status: "loaded",
  note: "技能仅提供可读指引，不改变工具权限。",
});
const asTool = (h, name, text, callId) => {
  const { trigger, ...value } = bodyContext(name, text);
  return {
    role: "tool",
    name: "read_skill",
    toolCallId: callId,
    content: JSON.stringify({ ...value, kind: "tool", action: "read_skill" }),
  };
};
const assertUnicode = (text) => {
  assert.equal(
    Buffer.from(text).toString("utf8"),
    text,
    "projection must not split a surrogate pair",
  );
};

test(
  "DDD22 S4 A: real structured skill budgets preserve identity, feedback and raw history",
  { timeout: 20_000 },
  async () => {
    const h = await createSkillsLoadingFixture();
    let primary;
    try {
      const c = h.skillContext,
        { estimateMessage } = h.estimate;
      const checked = (message, ceiling = 8000) => {
        const value = c.readSkillContext(message);
        assert.ok(value, "complete schema-valid skill JSON must survive");
        assert.ok(estimateMessage(message) <= ceiling);
        assert.ok(estimateMessage(message) <= 10_000);
        if (message.role === "tool") assert.ok(message.content.length <= 8192);
        if (value.kind === "body" || value.kind === "tool") {
          assertUnicode(value.text);
          const end = value.offset + Buffer.byteLength(value.text);
          assert.ok(end <= value.totalBytes);
          if (value.nextOffset !== undefined) assert.equal(value.nextOffset, end);
        }
        return value;
      };
      const large = c.skillContextMessage(
        bodyContext("projection", 'English中文😀"\n'.repeat(7000)),
      );
      const original = large.content;
      const shrunk = c.projectSkillContext(large, 700);
      assert.ok(shrunk);
      const short = checked(shrunk, 700);
      assert.ok(short.text.length > 0 && short.text.length < JSON.parse(original).text.length);
      assert.equal(short.nextOffset, Buffer.byteLength(short.text));
      assert.match(short.note, /read_skill/);
      assert.equal(large.content, original);
      assert.equal(c.projectSkillContext(large, 0), undefined);
      assert.equal(c.projectSkillContext(large, Number.NaN), undefined);
      const malformedRange = c.skillContextMessage({
        ...bodyContext("bad-range", "中"),
        totalBytes: 1,
      });
      assert.equal(c.projectSkillContext(malformedRange, 8000), undefined);
      const tiny = c.skillContextMessage(bodyContext("normalized", "实际正文😀"));
      const noncanonical = {
        ...tiny,
        content: tiny.content.replace('"kind":', '"kind" : ') + " ".repeat(90_000),
      };
      assert.ok(c.readSkillContext(noncanonical));
      const normalized = c.projectSkillContext(noncanonical, estimateMessage(tiny));
      assert.ok(normalized);
      assert.equal(
        normalized.content,
        tiny.content,
        "valid noncanonical JSON must be charged as its actual returned serialization",
      );
      checked(normalized, estimateMessage(tiny));
      assert.ok(noncanonical.content.length > normalized.content.length);
      const longTool = asTool(h, "tool-projection", '中文😀"\n'.repeat(7000), "tool-call");
      const boundedTool = c.projectSkillContext(longTool, 8000);
      const boundedValue = checked(boundedTool);
      assert.ok(boundedValue.nextOffset < boundedValue.totalBytes);
      assert.equal(boundedTool.toolCallId, "tool-call");
      assert.equal(boundedTool.name, "read_skill");

      const readContext = h.readContext();
      const text = 'ABC中😀"\n'.repeat(12_000);
      const rawAlpha = document("alpha", text, "索引元数据".repeat(170));
      h.fs.addSkill("project", "alpha", rawAlpha);
      for (const name of ["beta", "gamma", "delta"])
        h.fs.addSkill("project", name, document(name, text, "索引元数据".repeat(170)));
      h.fs.addSkill("project", "empty", document("empty", ""));
      const unreadablePath = h.fs.addSkill(
        "project",
        "unreadable",
        document("unreadable", "读取会失败"),
      );
      const found = await h.discovery.discoverSkills(workspaceRoot, {
        enabled: true,
        dataDirectory: dataRoot,
        readContext,
      });
      assert.equal(found.complete, true);
      assert.equal(found.diagnostics.length, 0);
      const pick = (name) => {
        const skill = found.skills.find((value) => value.name === name);
        assert.ok(skill);
        return skill;
      };
      const loaded = await h.inject.loadSkillContent(pick("alpha"), readContext);
      assert.equal(loaded.body, text);
      assert.equal(loaded.sourceVersion, h.hash(rawAlpha));
      assert.equal(loaded.resourceVersion, h.hash(text));
      assert.equal(loaded.source.version.bytes, Buffer.byteLength(rawAlpha));
      assert.ok(
        pick("alpha").source.version.bytes < loaded.source.version.bytes,
        "discovery prefix evidence is not the full acquired identity",
      );
      assert.notEqual(pick("alpha").source.version.digest, loaded.sourceVersion);
      const index = { role: "system", content: h.inject.buildSkillIndexSection(found.skills) };
      const indexValue = checked(index, 2000);
      assert.equal(indexValue.kind, "index");
      assert.ok(indexValue.omitted > 0);
      assert.match(indexValue.guide, /load_skill/);
      assert.ok(!index.content.includes("ABC中"));
      assert.equal(h.inject.buildSkillIndexSection([]), undefined);
      h.fs.fail("open", unreadablePath, "EACCES");
      const selected = ["empty", "unreadable", "alpha", "beta", "gamma", "delta"].map((name) => ({
        skill: pick(name),
        kind: "explicit",
      }));
      const injections = await h.inject.buildSkillInjections(selected, readContext, () => digest);
      const injectionMessages = injections.map((value) => ({
        role: "system",
        content: value.content,
      }));
      assert.ok(
        injectionMessages.reduce((sum, value) => sum + estimateMessage(value), 0) <= 16_000,
      );
      const projected = injectionMessages.map((value) => checked(value));
      assert.ok(projected.some((value) => value.kind === "notice" && value.code === "empty-body"));
      assert.ok(projected.some((value) => value.kind === "notice" && value.code === "io"));
      assert.ok(
        projected.some((value) => value.kind === "notice" && value.code === "skill-total-budget"),
      );
      for (const item of injections) {
        assert.equal(
          item.hasBody,
          c.skillContextHasBody({ role: "system", content: item.content }),
        );
        if (item.hasBody) {
          assert.ok(item.loaded?.source);
          assert.equal(item.loaded.sourceVersion, item.loaded.source.version.digest);
        }
      }
      assert.ok(injections.filter((value) => value.hasBody).length < selected.length);
      h.fs.fail("open", unreadablePath, undefined);
      const feedback = h.matcher.matchSkillsWithFeedback(
        "$missing $missing $alpha $beta",
        found.skills,
        { implicit: false, maxActive: 1 },
      );
      assert.equal(feedback.matches.length, 1);
      assert.equal(feedback.matches[0].skill.name, "alpha");
      assert.equal(feedback.notices.filter((value) => value.code === "unavailable").length, 1);
      assert.ok(
        feedback.notices.some((value) => value.name === "beta" && value.code === "active-limit"),
      );
      const many = h.matcher.matchSkillsWithFeedback(
        Array.from({ length: 34 }, (_, i) => "$unknown-" + i).join(" "),
        found.skills,
        { implicit: false, maxActive: 1 },
      );
      assert.ok(many.notices.some((value) => value.code === "request-limit"));
      const implicitSkill = {
        ...pick("alpha"),
        description: "refactor typescript code",
        shortDescription: undefined,
      };
      const implicit = h.matcher.matchSkillsWithFeedback(
        "refactor typescript code",
        [implicitSkill],
        { implicit: true },
      );
      assert.equal(implicit.matches.length, 1);
      assert.equal(implicit.matches[0].kind, "implicit");
      const explicitOnly = { ...implicitSkill, allowImplicit: false };
      assert.equal(
        h.matcher.matchSkillsWithFeedback("refactor typescript code", [explicitOnly], {
          implicit: true,
        }).matches.length,
        0,
      );
      const bare = h.matcher.matchSkillsWithFeedback("please use alpha", [explicitOnly], {
        implicit: false,
      });
      assert.equal(bare.matches.length, 1);
      assert.equal(bare.matches[0].kind, "explicit");

      const current = Object.freeze({ role: "user", content: "当前完整输入😀及附件说明" });
      const settings = {
        bound: { contextWindow: 300_000, maxOutputTokens: 4096 },
        castePrompt: "READ_ONLY_PERMISSION_MUST_SURVIVE",
        modePrompt: "NO_ADDITIONAL_AUTHORITY",
      };
      const build = (history, extras, bound = settings.bound) => {
        const before = JSON.stringify(history);
        const view = h.request.buildRequestView({ ...settings, bound, history, extras });
        assert.equal(JSON.stringify(history), before);
        assert.ok(view.request.messages.includes(current));
        assert.equal(
          view.request.messages[0].content,
          settings.castePrompt + "\n\n" + settings.modePrompt,
        );
        for (const key of ["system", "task", "history", "tool"])
          assert.ok(view.used[key] <= view.limits[key], key);
        const costs = view.request.messages.reduce(
          (sum, value) => sum + c.skillContextCost(value),
          0,
        );
        assert.ok(costs <= 16_000);
        for (const message of view.request.messages) {
          const value = c.readSkillContext(message);
          if (value) checked(message, value.kind === "index" ? 2000 : 8000);
        }
        return view;
      };
      const big = (name) =>
        c.projectSkillContext(c.skillContextMessage(bodyContext(name, "a".repeat(100_000))), 8000);
      const first = big("first"),
        second = big("second");
      assert.equal(estimateMessage(first) + estimateMessage(second), 16_000);
      const exhausted = build([current], [first, second, index]);
      assert.equal(
        exhausted.request.messages.reduce((sum, value) => sum + c.skillContextCost(value), 0),
        16_000,
      );
      assert.ok(
        exhausted.request.messages.some((value) => c.readSkillContext(value)?.kind === "index"),
        "independent index budget must survive complete 16K body exhaustion",
      );
      const pair = (callId, tool) => [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ callId, name: "read_skill", arguments: "{}" }],
        },
        tool,
      ];
      const toolOne = c.projectSkillContext(
        asTool(h, "history-one", "中文".repeat(30_000), "one"),
        8000,
      );
      const toolTwo = c.projectSkillContext(
        asTool(h, "history-two", "中文".repeat(30_000), "two"),
        8000,
      );
      const history = [...pair("one", toolOne), ...pair("two", toolTwo), current];
      const shared = build(history, [first, index]);
      assert.ok(shared.request.messages.some((value) => value.role === "tool"));
      for (const callId of ["one", "two"]) {
        assert.ok(
          shared.request.messages.some(
            (value) =>
              value.role === "assistant" && value.toolCalls?.some((call) => call.callId === callId),
          ),
        );
        assert.ok(
          shared.request.messages.some(
            (value) => value.role === "tool" && value.toolCallId === callId,
          ),
        );
      }
      const badTool = {
        ...asTool(h, "invalid-history", "X", "bad"),
        content: JSON.stringify({
          ...bodyContext("invalid-history", "X"),
          kind: "tool",
          action: "read_skill",
          trigger: undefined,
          totalBytes: 0,
        }),
      };
      const discarded = [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { callId: "one", name: "read_skill", arguments: "{}" },
            { callId: "bad", name: "read_skill", arguments: "{}" },
          ],
        },
        toolOne,
        badTool,
        current,
      ];
      const rejectedBatch = build(discarded, [first, second, index]);
      assert.equal(
        rejectedBatch.request.messages.filter((value) => value.role === "tool").length,
        0,
      );
      assert.equal(
        rejectedBatch.request.messages.reduce((sum, value) => sum + c.skillContextCost(value), 0),
        16_000,
        "discarded paired batch must not consume the surviving extras' skill allowance",
      );
      const narrow = build(history, [large, index], { contextWindow: 8192, maxOutputTokens: 512 });
      assert.ok(narrow.request.messages.some((value) => c.readSkillContext(value) !== undefined));
      assert.ok(
        narrow.request.messages.some(
          (value) => value.role === "system" && value.content.includes("模型视图裁剪"),
        ),
      );
      assert.equal(h.state.denied, 0);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await h.close();
      } catch (cleanup) {
        if (primary !== undefined)
          throw new AggregateError(
            [primary, cleanup],
            "S4 assertion and original owner settlement failed",
            { cause: primary },
          );
        throw cleanup;
      }
    }
  },
);
