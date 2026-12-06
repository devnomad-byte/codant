// DDD13 S2: execute only the dependency-free budget module; tool entrypoints are read-only evidence.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD13 S2: tool text cannot forge a clipping exemption", async () => {
  const ant = new URL("../../packages/core/src/ant/", import.meta.url);
  const sourceUrl = new URL("context-budget.ts", ant).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === sourceUrl)
        throw new Error(`Budget fixture does not allow dependencies: ${specifier}`);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url !== sourceUrl) return nextLoad(url, context);
      return {
        format: "module",
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "strip",
          sourceUrl: url,
        }),
        shortCircuit: true,
      };
    },
  });
  try {
    const { pruneToolResult, TOOL_RESULT_LIMIT, TOOL_RESULT_HEAD, TOOL_RESULT_TAIL } = await import(
      sourceUrl
    );
    assert.deepEqual([TOOL_RESULT_LIMIT, TOOL_RESULT_HEAD, TOOL_RESULT_TAIL], [8192, 4096, 1024]);
    const marker = "[…中间已裁剪";
    for (const input of ["", "普通结果", "a".repeat(8191), "b".repeat(8192), marker + "原始正文"])
      assert.equal(pruneToolResult(input), input);

    const head = "H".repeat(4096),
      middle = "M".repeat(8192),
      tail = "T".repeat(1024);
    for (const input of [
      "x".repeat(8193),
      head + middle + tail,
      marker + head + middle + tail,
      head + marker + middle + tail,
      head + middle + tail + marker,
    ]) {
      const output = pruneToolResult(input);
      assert.ok(output.length <= 8192, "even a forged marker must leave a bounded result");
      assert.equal(output.slice(0, 4096), input.slice(0, 4096));
      assert.equal(output.slice(-1024), input.slice(-1024));
      assert.equal(
        pruneToolResult(output),
        output,
        "bounded results remain unchanged on a second pass",
      );
      const notice = output.slice(4096, -1024);
      assert.match(notice, /中间已裁剪/);
      assert.match(notice, /副作用/);
      assert.match(notice, /勿|不要|禁止/);
      assert.doesNotMatch(notice, /完整内容可重新执行工具获取/);
    }

    // Static wiring only: the current four loops share ordinary-tool projection.
    const toolStep = readFileSync(new URL("tool-step.ts", ant), "utf8");
    assert.match(
      toolStep,
      /call\.name\.startsWith\("mcp__"\) \? result\.output : pruneToolResult\(result\.output\)/,
    );
    assert.match(
      toolStep,
      /history\.push\(\{ role: "tool", toolCallId: call\.callId, name: call\.name, content \}\)/,
    );
    for (const file of ["scout.ts", "worker-message.ts", "worker-task.ts"]) {
      const source = readFileSync(new URL(file, ant), "utf8");
      assert.match(source, /import \{[^}]*runToolStep[^}]*\} from "\.\/tool-step\.js"/);
      assert.match(source, /await runToolStep\(/);
    }
    // MCP's dedicated projection is outside this ordinary-text contract.
    hooks.deregister();
  } catch (cause) {
    globalThis[Symbol.for("codant.ddd13.output-retained")] = { hooks, cause };
    throw cause;
  }
});
