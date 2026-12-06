/** DDD25 A：V4A 解析全形态+错误矩阵+宽容（纯函数）。 */
import { describe, expect, it } from "vitest";

import { parsePatch } from "../src/ant/patch-format.js";
import { seekSequence } from "../src/ant/patch-seek.js";

describe("W-P1 解析全形态", () => {
  it("Add+Update+锚+上下文行+End of File+Move to", () => {
    const result = parsePatch(
      [
        "*** Begin Patch",
        "*** Add File: src/new.ts",
        "+export const a = 1;",
        "+export const b = 2;",
        "*** Update File: src/old.ts",
        "*** Move to: src/renamed.ts",
        "@@ class Foo",
        " context line",
        "-old line",
        "+new line",
        "@@",
        "-another",
        "+replaced",
        "*** End of File",
        "*** Delete File: src/gone.ts",
        "*** End Patch",
      ].join("\n"),
    );
    if ("error" in result) throw new Error(result.error.message);
    expect(result.hunks).toHaveLength(3);
    const add = result.hunks[0];
    expect(add).toMatchObject({ kind: "add", path: "src/new.ts" });
    if (add?.kind === "add")
      expect(add.contents).toBe("export const a = 1;\nexport const b = 2;\n");
    const update = result.hunks[1];
    if (update?.kind !== "update") throw new Error("expect update");
    expect(update.movePath).toBe("src/renamed.ts");
    expect(update.chunks).toHaveLength(2);
    expect(update.chunks[0]?.anchor).toBe("class Foo");
    expect(update.chunks[0]?.oldLines).toEqual(["context line", "old line"]);
    expect(update.chunks[0]?.newLines).toEqual(["context line", "new line"]);
    expect(update.chunks[1]?.anchor).toBe("");
    expect(update.chunks[1]?.endOfFile).toBe(true);
    expect(result.hunks[2]).toMatchObject({ kind: "delete", path: "src/gone.ts" });
  });

  it("错误矩阵：缺 Begin/缺 End/坏行/空 hunk/Move 位置/空 Update；空 Add 合法", () => {
    expect("error" in parsePatch("no markers")).toBe(true);
    expect("error" in parsePatch("*** Begin Patch\n*** End Patch")).toBe(true); // 空 hunk
    const noEnd = parsePatch("*** Begin Patch\n*** Delete File: x\n");
    if ("error" in noEnd) expect(noEnd.error.message).toContain("End Patch");
    else throw new Error("expect error");
    const badLine = parsePatch("*** Begin Patch\n*** Update File: x\n??? weird\n*** End Patch");
    if ("error" in badLine) expect(badLine.error.message).toContain("无法识别");
    else throw new Error("expect error");
    const noAddBody = parsePatch("*** Begin Patch\n*** Add File: x\n*** End Patch");
    expect(noAddBody).toEqual({ hunks: [{ kind: "add", path: "x", contents: "" }] });
    const noChunks = parsePatch("*** Begin Patch\n*** Update File: x\n*** End Patch");
    expect("error" in noChunks).toBe(true);
  });

  it("宽容：CRLF 归一；标记前后空白；JSON 双层壳提取", () => {
    const crlf = parsePatch("*** Begin Patch\r\n*** Delete File: x\r\n*** End Patch\r\n");
    expect("error" in crlf).toBe(false);
    const padded = parsePatch("  *** Begin Patch  \n  *** Delete File: x  \n  *** End Patch  ");
    expect("error" in padded).toBe(false);
    const jsonShelled = parsePatch(
      JSON.stringify({ patch: "*** Begin Patch\n*** Delete File: x\n*** End Patch" }),
    );
    expect("error" in jsonShelled).toBe(false);
  });
});

describe("W-P2 seekSequence 四级模糊", () => {
  const lines = ["const a = 1;", "  const b = 2;  ", "const c = “3”;", "const d = 4;"];

  it("①精确 ②rstrip ③trim ④Unicode 标点归一", () => {
    expect(seekSequence(lines, ["const a = 1;"], 0, false)).toBe(0);
    expect(seekSequence(lines, ["  const b = 2;"], 0, false)).toBe(1); // rstrip
    expect(seekSequence(lines, ["const b = 2;"], 0, false)).toBe(1); // trim
    expect(seekSequence(lines, ['const c = "3";'], 0, false)).toBe(2); // 弯引号归一
    expect(seekSequence(lines, ["const x = 9;"], 0, false)).toBeUndefined();
  });

  it("尾锚定与 start 顺序", () => {
    expect(seekSequence(["a", "b", "c"], ["c"], 0, true)).toBe(2);
    expect(seekSequence(["a", "b", "a"], ["a"], 1, false)).toBe(2); // start 跳过首个
    expect(seekSequence(["a"], ["a", "b"], 0, false)).toBeUndefined(); // 超界
  });
});
