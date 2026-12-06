/** Retained, bounded files and original read-owner settlement; never removes fixtures. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";

import { ToolReadOwner } from "../../src/ant/tool-read.js";
import type { SkillReadContext } from "../../src/skills/read.js";

interface SkillFixture {
  dataDir: string;
  workspace: string;
  owner: ToolReadOwner;
  readContext: SkillReadContext;
  writeSkill(scope: "user" | "project", name: string, frontmatter: string, body?: string): string;
  settleWith(operation: () => Promise<void>): void;
}

export async function withSkillFixture(
  body: (fixture: SkillFixture) => Promise<void>,
  dataEnvironment = false,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "codant-skills-compat-"));
  const dataDir = join(root, "data");
  const workspace = join(root, "workspace");
  mkdirSync(dataDir);
  mkdirSync(workspace);
  const prior = process.env.CODANT_DATA_DIR;
  const hadPrior = Object.hasOwn(process.env, "CODANT_DATA_DIR");
  const owner = new ToolReadOwner();
  const scope = {};
  const controller = new AbortController();
  const settlement: (() => Promise<void>)[] = [];
  let files = 0,
    bytes = 0;
  const readContext: SkillReadContext = {
    owner,
    scope,
    assertCurrent() {
      controller.signal.throwIfAborted();
      owner.assertSettled(scope);
    },
  };
  if (dataEnvironment) process.env.CODANT_DATA_DIR = dataDir;
  let primary: unknown;
  let failed = false;
  const failures: unknown[] = [];
  try {
    await body({
      dataDir,
      workspace,
      owner,
      readContext,
      writeSkill(kind, name, frontmatter, content = "# 内容\n") {
        assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        const raw = `---\n${frontmatter}---\n${content}`;
        const size = Buffer.byteLength(raw);
        assert.ok(++files <= 8 && size <= 256 * 1024 && bytes + size <= 1024 * 1024);
        bytes += size;
        const dir =
          kind === "user"
            ? join(dataDir, "skills", name)
            : join(workspace, ".codant", "skills", name);
        const inside = relative(root, dir);
        assert.ok(inside && !inside.startsWith("..") && !isAbsolute(inside));
        mkdirSync(dir, { recursive: true });
        const path = join(dir, "SKILL.md");
        writeFileSync(path, raw, { encoding: "utf8", flag: "wx" });
        return path;
      },
      settleWith(operation) {
        assert.ok(settlement.length < 2);
        settlement.push(operation);
      },
    });
  } catch (error) {
    failed = true;
    primary = error;
  } finally {
    // Session draining can append its original history: retain the dedicated data root until done.
    for (const settle of settlement) {
      try {
        await settle();
      } catch (error) {
        failures.push(error);
      }
    }
    controller.abort(new Error("Skill fixture scope ended"));
    try {
      failures.push(...(await owner.drain()));
    } catch (error) {
      failures.push(error);
    }
    if (dataEnvironment) {
      if (hadPrior) process.env.CODANT_DATA_DIR = prior;
      else delete process.env.CODANT_DATA_DIR;
    }
  }
  if (failed && failures.length)
    throw new AggregateError(
      [primary, ...failures],
      "Skill assertion and owner settlement failed",
      { cause: primary },
    );
  if (failed) throw primary;
  if (failures.length) throw new AggregateError(failures, "Skill owner settlement failed");
}
