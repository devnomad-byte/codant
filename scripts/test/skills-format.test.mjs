// S1 format only. Actual parser/discovery/body consumers; external IO is finite Map data.
// This does not validate S2 discovery ownership or S4 token budgets/resources.
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import {
  createSkillsFormatFixture,
  projectRoot,
  workspaceRoot,
} from "./fixtures/skills-format-loader.mjs";

const md = (header, body = "# 正文\n只读取，不执行。\n") => `---\n${header}\n---\n${body}`;
const header = (description = "用于格式验证") =>
  `name: format-ok\ndescription: ${JSON.stringify(description)}`;

test(
  "DDD22 S1: unified bounded YAML through actual discovery and body loading",
  { timeout: 10000 },
  async () => {
    const body = "\n# 技能正文 😀\n---oops\nbody delimiter is data\n---\n尾行\n";
    const richHeader = [
      "name: format-ok",
      "description: |-",
      "  第一行：使用‘引号’ 😀",
      "  第二行保留换行",
      "license: Apache-2.0",
      "compatibility: 仅限 Codant",
      "metadata:",
      "  short-description: 简短摘要",
      "  vendor: 'example: 中文'",
      "allowed-tools: read_file bash",
      "policy:",
      "  allow-implicit-invocation: false",
      "external-capability: write-all",
    ].join("\n");
    const raw = "\uFEFF" + `--- \t\n${richHeader}\n---\t \n${body}`.replace(/\n/g, "\r\n");
    const h = await createSkillsFormatFixture([
      { root: projectRoot, directory: "format-ok", raw },
      {
        root: projectRoot,
        directory: "wrong-directory",
        raw: md("name: other-name\ndescription: mismatch"),
      },
      {
        root: projectRoot,
        directory: "bad-yaml",
        raw: md("name: bad-yaml\ndescription: !custom scalar"),
      },
      {
        root: projectRoot,
        directory: "read-error",
        raw: md("name: read-error\ndescription: fixture"),
        error: "EIO",
      },
    ]);
    try {
      const valid = (text) => {
        const result = h.parser.parseSkillDocument(text);
        assert.equal(result.ok, true, result.ok ? "" : result.issue.message);
        assert.deepEqual(h.plain(h.parser.parseSkillMd(text)), h.plain(result.value));
        return result.value;
      };
      const invalid = (text, code) => {
        const result = h.parser.parseSkillDocument(text);
        assert.equal(result.ok, false);
        assert.equal(result.issue.code, code);
        assert.ok(result.issue.message.length > 0 && result.issue.message.length < 512);
        assert.equal(h.parser.parseSkillMd(text), undefined);
        return result.issue;
      };
      const parsed = valid(raw);
      assert.equal(parsed.description, "第一行：使用‘引号’ 😀\n第二行保留换行");
      assert.equal(parsed.body, body);
      assert.equal(parsed.shortDescription, "简短摘要");
      assert.equal(parsed.allowImplicit, false);
      assert.equal(parsed.license, "Apache-2.0");
      assert.equal(parsed.compatibility, "仅限 Codant");
      assert.deepEqual(h.plain(parsed.metadata), {
        "short-description": "简短摘要",
        vendor: "example: 中文",
      });
      assert.equal(parsed.allowedTools, "read_file bash");
      assert.equal(Object.hasOwn(parsed, "permissions"), false);
      assert.equal(Object.hasOwn(parsed, "external-capability"), false);
      assert.equal(
        valid(md("name: format-ok\ndescription: >-\n  folded first\n  folded second")).description,
        "folded first folded second",
      );
      assert.equal(
        valid(md('name: format-ok\ndescription: "quote \\"x\\" and \\u4e2d"')).description,
        'quote "x" and 中',
      );
      assert.equal(
        valid(md("name: format-ok\ndescription: 'it''s literal'\n# comment")).description,
        "it's literal",
      );
      for (const count of [501, 1024])
        assert.equal(Array.from(valid(md(header("😀".repeat(count)))).description).length, count);
      invalid(md(header("😀".repeat(1025))), "fields");
      assert.equal(
        valid(md(header() + `\ncompatibility: ${JSON.stringify("😀".repeat(500))}`)).compatibility,
        "😀".repeat(500),
      );
      invalid(md(header() + `\ncompatibility: ${JSON.stringify("😀".repeat(501))}`), "fields");
      assert.equal(valid(md(`name: ${"a".repeat(64)}\ndescription: valid`)).name.length, 64);
      for (const name of [
        "",
        "a".repeat(65),
        "-name",
        "name-",
        "two--dashes",
        "Upper",
        "under_score",
        "white space",
        " name",
        "name ",
      ])
        invalid(md(`name: ${JSON.stringify(name)}\ndescription: valid`), "fields");
      for (const fields of [
        "name: format-ok",
        "name: format-ok\ndescription: 42",
        "name: format-ok\ndescription: '   '",
        header() + "\nlicense: 1",
        header() + "\nmetadata:\n  key: 2",
        header() + "\nallowed-tools: [read_file]",
        header() + "\npolicy:\n  allow-implicit-invocation: 'false'",
      ])
        invalid(md(fields), "fields");
      const metadata = (keys, value = "v") =>
        "\nmetadata:\n" +
        keys.map((key) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join("\n");
      assert.equal(
        Object.keys(
          valid(md(header() + metadata(Array.from({ length: 32 }, (_, i) => `k${i}`)))).metadata,
        ).length,
        32,
      );
      invalid(md(header() + metadata(Array.from({ length: 33 }, (_, i) => `k${i}`))), "fields");
      assert.equal(
        valid(md(header() + metadata(["😀".repeat(64)], "😀".repeat(1024)))).metadata[
          "😀".repeat(64)
        ],
        "😀".repeat(1024),
      );
      invalid(md(header() + metadata(["😀".repeat(65)])), "fields");
      invalid(md(header() + metadata(["key"], "😀".repeat(1025))), "fields");

      invalid("plain Markdown", "missing-header");
      invalid("---oops\n" + header() + "\n---\nbody", "missing-header");
      invalid("---\n" + header() + "\n---oops\nbody", "unclosed-header");
      invalid("\uFEFF\uFEFF" + md(header()), "missing-header");
      assert.equal(
        valid(md(header(), "---\nsecond document is body\n")).body,
        "---\nsecond document is body\n",
      );
      for (const fields of [
        header() + "\nname: duplicate",
        "name: format-ok\ndescription: [unterminated",
        "name: format-ok\ndescription: !custom text",
        "name: format-ok\ndescription: !!timestamp 2026-10-07",
        "name: format-ok\ndescription: &d anchored\nlicense: *d",
        header() + "\n? [compound, key]\n: value",
        "name: format-ok\ndescription: invalid\u0000control",
      ])
        invalid(md(fields), "yaml");
      // Unknown tag/alias inputs are tiny. No deep nesting or expansion/exhaustion PoC.
      const privateMarker = "PRIVATE_MARKER_NOT_A_CREDENTIAL";
      const issue = invalid(md(header() + `\nlicense: [${privateMarker}]`), "fields");
      assert.equal(issue.message.includes(privateMarker), false);
      const nearHeader = header() + "\n#" + "x".repeat(15 * 1024);
      valid(md(nearHeader));
      invalid(md(header() + "\n#" + "x".repeat(17 * 1024)), "header-limit");
      const prefix = md(header(), "");
      const exactInput = prefix + "x".repeat(256 * 1024 - Buffer.byteLength(prefix));
      assert.equal(Buffer.byteLength(exactInput), 256 * 1024);
      valid(exactInput);
      invalid(exactInput + "x", "input-limit");
      for (const [key, value] of [
        ["merge", "false"],
        ["resolveKnownTags", "false"],
        ["strict", "true"],
        ["stringKeys", "true"],
        ["uniqueKeys", "true"],
        ["maxAliasCount", "0"],
      ])
        assert.match(h.source("parser"), new RegExp(`\\b${key}\\s*:\\s*${value}\\b`));

      const result = await h.discovery.discoverSkills(workspaceRoot, { enabled: true });
      assert.equal(result.skipped, 3);
      const actual = result.skills.find((skill) => skill.name === "format-ok");
      assert.ok(actual);
      assert.equal(actual.scope, "project");
      assert.equal(
        actual.bodyPath.replace(/\\/g, "/"),
        path.join(projectRoot, "format-ok", "SKILL.md").replace(/\\/g, "/"),
      );
      for (const field of [
        "description",
        "shortDescription",
        "license",
        "compatibility",
        "metadata",
        "allowedTools",
        "allowImplicit",
      ])
        assert.deepEqual(h.plain(actual[field]), h.plain(parsed[field]));
      assert.equal(
        result.all.some((skill) => skill.name === "other-name" || skill.name === "bad-yaml"),
        false,
      );
      assert.equal(await h.inject.loadSkillBody(actual), body);
      assert.equal(await h.inject.loadSkillBody({ ...actual, name: "other-name" }), undefined);
      assert.equal(
        await h.inject.loadSkillBody({
          ...actual,
          name: "bad-yaml",
          bodyPath: path.join(projectRoot, "bad-yaml", "SKILL.md"),
        }),
        undefined,
      );
      await assert.rejects(
        h.inject.loadSkillBody({
          ...actual,
          name: "read-error",
          bodyPath: path.join(projectRoot, "read-error", "SKILL.md"),
        }),
        { code: "EIO" },
      );
      for (const skill of h.builtin.builtinSkills()) {
        const document = valid(h.builtin.builtinBody(skill.name));
        const loaded = await h.inject.loadSkillBody(skill);
        assert.equal(loaded, document.body);
        assert.match(loaded, /^\s*# Skill /);
        assert.equal(/^---[ \t]*\n/.test(loaded), false);
      }
      assert.equal(h.state.denied, 0);
      assert.equal(h.state.active, 0);
      assert.ok(h.state.reads.length >= 8);
    } finally {
      // Finalizer only seals the fixture and checks accepted read operations; no IO or deletion.
      await h.close();
    }
  },
);
