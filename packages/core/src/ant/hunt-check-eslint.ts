import { isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as EslintModule from "eslint";

import type { FrozenHuntCheck } from "./hunt-check-plan.js";
import type { HuntCheckFacts } from "./hunt-check-types.js";
import { readHuntAdapterFile, recordHuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { HuntAdapterInput } from "./hunt-check-adapter-files.js";

/** Fixed real ESLint class, original file results, and no autofix/cache/report-file writes. */
export async function checkHuntEslint(
  check: FrozenHuntCheck,
  root: string,
): Promise<HuntCheckFacts> {
  if (check.definition.checker !== "eslint" || check.runtime.library?.name !== "eslint")
    throw new Error("ESLint adapter缺本次固定linter身份");
  const files = check.definition.files.map((path) => resolve(root, path));
  const inputs = new Map<string, HuntAdapterInput>();
  for (const path of files) {
    const rel = relative(root, path);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
      throw new Error("linter文件越出原候选根");
    recordHuntAdapterInput(inputs, readHuntAdapterFile(path, [root]).input);
  }
  const module = (await import(
    pathToFileURL(check.runtime.library.entry.path).href
  )) as typeof EslintModule;
  const ESLint = module.ESLint;
  if (ESLint.version !== check.runtime.library.version)
    throw new Error("实际linter版本与冻结计划不匹配");
  const lint = new ESLint({
    cwd: root,
    fix: false,
    cache: false,
    concurrency: "off",
    errorOnUnmatchedPattern: true,
    ...(check.definition.config_file === undefined
      ? {}
      : { overrideConfigFile: resolve(root, check.definition.config_file) }),
  });
  for (const path of files) {
    if ((await lint.isPathIgnored(path)) || (await lint.calculateConfigForFile(path)) === undefined)
      throw new Error(`必要Lint文件被忽略或没有配置：${path}`);
  }
  const original = await lint.lintFiles(files);
  const actualFiles = original.map((entry) => resolve(entry.filePath));
  if (
    actualFiles.length !== files.length ||
    new Set(actualFiles).size !== files.length ||
    files.some((path) => !actualFiles.includes(path))
  )
    throw new Error("真实LintResult必要文件范围不完整或包含未选文件");
  const errors = original.reduce(
    (total, entry) => total + entry.errorCount + entry.fatalErrorCount,
    0,
  );
  const warnings = original.reduce((total, entry) => total + entry.warningCount, 0);
  if (original.some((entry) => entry.output !== undefined))
    throw new Error("固定ESLint checker产生了autofix输出，不能采用本次回执");
  for (const path of files) {
    recordHuntAdapterInput(inputs, readHuntAdapterFile(path, [root]).input);
  }
  const passed = errors === 0 && warnings <= check.definition.max_warnings;
  return {
    checker: "eslint",
    passed,
    actualFiles,
    actualInputs: [...inputs.values()],
    results: original.map((entry) => ({
      filePath: entry.filePath,
      errorCount: entry.errorCount,
      fatalErrorCount: entry.fatalErrorCount,
      warningCount: entry.warningCount,
      messages: entry.messages,
      suppressedMessages: entry.suppressedMessages,
    })),
    counts: {
      total: files.length,
      passed: passed ? files.length : 0,
      failed: errors,
      skipped: 0,
      pending: 0,
    },
    ...(!passed ? { reason: "真实LintResult错误或警告超过已选条件" } : {}),
  };
}
