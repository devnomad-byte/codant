import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  activeMention,
  expandMentions,
  filterSuggestions,
  spliceMention,
} from "../../src/tui/mention.js";
import { scanWorkspaceFiles } from "../../src/tui/file-index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

describe("DDD30 C：@提及检测（zcode 规则）", () => {
  it("行首/空白后的 @ 触发；token 到光标无空白", () => {
    expect(activeMention("@", 1)?.token).toBe("");
    expect(activeMention("看下 @src", "看下 @src".length)?.token).toBe("src");
    expect(activeMention("看下 @src/ma", "看下 @src/ma".length)?.token).toBe("src/ma");
  });

  it("非空白后的 @ 不触发（邮箱/路径防误触）；token 含空白失效", () => {
    expect(activeMention("a@b.com", 7)).toBeUndefined();
    expect(activeMention("看下 @src 其他", 11)).toBeUndefined();
  });

  it("无 @ / @ 后回退光标 → 无面板", () => {
    expect(activeMention("普通文本", 4)).toBeUndefined();
  });
});

describe("DDD30 C：过滤与替换", () => {
  const files = [
    "packages/core/src/a.ts",
    "packages/api/src/b.ts",
    "README.md",
    "packages/core/test/a.test.ts",
  ];

  it("子串（大小写不敏感）+ 段前缀匹配（pk/co → packages/core）", () => {
    expect(filterSuggestions(files, "readme")).toEqual(["README.md"]);
    const pk = filterSuggestions(files, "pack");
    expect(pk.length).toBeGreaterThan(1);
    const seg = filterSuggestions(files, "packages/core");
    expect(seg.every((f) => f.startsWith("packages/core"))).toBe(true);
  });

  it("替换：切片拼接 + 光标落在路径后（保留 @——发送期展开按 @ 词匹配）", () => {
    const mention = activeMention("改下 @a", 5);
    expect(mention).toBeDefined();
    if (mention === undefined) throw new Error("mention 未检测到");
    const spliced = spliceMention("改下 @a", mention, "packages/core/src/a.ts");
    expect(spliced.text).toBe("改下 @packages/core/src/a.ts ");
    expect(spliced.cursor).toBe("改下 @packages/core/src/a.ts".length + 1);
  });
});

describe("DDD30 C：发送展开（护栏）", () => {
  it("≤32K 文件全文拼入；>8 个拒；越界拒；读取失败标注", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mn30-"));
    roots.push(ws);
    writeFileSync(join(ws, "small.txt"), "内容 ABC");
    const big = `${"x".repeat(33 * 1024)}尾部标记不应出现`;
    writeFileSync(join(ws, "big.txt"), big);
    const reader = (path: string): string | undefined => {
      if (path.endsWith("small.txt")) return "内容 ABC";
      if (path.endsWith("big.txt")) return big;
      return undefined;
    };
    const ok = expandMentions("看看 @small.txt 谢谢", ws, reader);
    expect(ok.text).toContain("[@文件 small.txt]");
    expect(ok.text).toContain("内容 ABC");
    expect(ok.failures.length).toBe(0);

    const truncated = expandMentions("看 @big.txt", ws, reader);
    expect(truncated.text).toContain("已截断");
    expect(truncated.text).not.toContain("尾部标记不应出现");

    const out = expandMentions("看 @../etc/passwd", ws, reader);
    expect(out.failures.some((f) => f.includes("边界"))).toBe(true);
    expect(out.text).not.toContain("[@文件");

    const missing = expandMentions("看 @nope.bin", ws, reader);
    expect(missing.text).toContain("[@nope.bin 读取失败]");

    const many = expandMentions("@a @b @c @d @e @f @g @h @i @j", ws, () => "x");
    expect(many.failures.some((f) => f.includes("上限"))).toBe(true);
  });

  it("无 @ 消息零变化", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mn30b-"));
    roots.push(ws);
    const result = expandMentions("普通消息", ws, () => undefined);
    expect(result.text).toBe("普通消息");
    expect(result.failures.length).toBe(0);
  });
});

describe("DDD30 C：文件索引", () => {
  it("浅扫描：忽略 node_modules/dist、深度限制、相对正斜杠", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-fi30-"));
    roots.push(ws);
    writeFileSync(join(ws, "root.ts"), "x");
    mkdirSync(join(ws, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(ws, "node_modules/pkg/deep.js"), "x");
    mkdirSync(join(ws, "a/b/c"), { recursive: true });
    writeFileSync(join(ws, "a/b/c/leaf.ts"), "x");
    const index = scanWorkspaceFiles(ws);
    expect(index.files).toContain("root.ts");
    expect(index.files).toContain("a/b/c/leaf.ts");
    expect(index.files.some((f) => f.includes("node_modules"))).toBe(false);
    expect(index.truncated).toBe(false);
  });
});
