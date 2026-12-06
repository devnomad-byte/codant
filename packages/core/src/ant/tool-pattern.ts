import { AST, Minimatch } from "minimatch";
import { RE2JS } from "re2js";

const MAX_SOURCE_BYTES = 1024;
const MAX_PROGRAM_SIZE = 4096;
const MAX_GLOB_CELLS = 200_000;
const GLOB_OPTIONS = { dot: true, nonegate: true, nocomment: true, nobrace: true, noext: true };

export class ToolPatternError extends Error {}

export interface ToolGlobMatcher {
  match(path: string): boolean | undefined;
}

function checkSource(pattern: string): void {
  if (Buffer.byteLength(pattern) > MAX_SOURCE_BYTES) {
    throw new ToolPatternError("模式超过1KiB源码预算");
  }
}

function checkProgram(size: number): void {
  if (size > MAX_PROGRAM_SIZE) throw new ToolPatternError("模式程序超过4096指令预算");
}

export function compileToolRegex(pattern: string): RE2JS {
  checkSource(pattern);
  try {
    const regex = RE2JS.compile(pattern);
    checkProgram(regex.programSize());
    return regex;
  } catch (error) {
    if (error instanceof ToolPatternError) throw error;
    throw new ToolPatternError("无效或不支持的RE2正则（不支持环视或回溯引用）");
  }
}

export function compileToolGlob(pattern: string, matchBase = false): ToolGlobMatcher {
  checkSource(pattern);
  let matchers: (RE2JS | undefined)[];
  try {
    const source = matchBase && !pattern.includes("/") ? `**/${pattern}` : pattern;
    const parts = new Minimatch(source, GLOB_OPTIONS).globParts[0] ?? [];
    let size = 0;
    matchers = parts.map((part) => {
      if (part === "**") return undefined;
      // Segment inputs reject traversal; a non-initial AST omits the root lookahead.
      const parent = new AST(null, undefined, GLOB_OPTIONS);
      parent.push("segment-context");
      const ast = AST.fromGlob(part, GLOB_OPTIONS).clone(parent);
      parent.push(ast);
      const [source] = ast.toRegExpSource(true);
      const regex = RE2JS.compile(source);
      size += regex.programSize();
      checkProgram(size);
      return regex;
    });
  } catch (error) {
    if (error instanceof ToolPatternError) throw error;
    throw new ToolPatternError("无效或不支持的文件匹配模式");
  }
  let remainingCells = MAX_GLOB_CELLS;
  return {
    match(path) {
      const parts = path.split("/");
      if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
      const cells = (matchers.length + 1) * (parts.length + 1);
      if (cells > remainingCells) return undefined;
      remainingCells -= cells;
      let row = new Array<boolean>(parts.length + 1).fill(false);
      row[0] = true;
      for (const matcher of matchers) {
        if (matcher === undefined) {
          for (let i = 1; i <= parts.length; i += 1)
            row[i] = row[i] === true || row[i - 1] === true;
          continue;
        }
        const next = new Array<boolean>(parts.length + 1).fill(false);
        for (let i = 1; i <= parts.length; i += 1) {
          next[i] = row[i - 1] === true && matcher.testExact(parts[i - 1] ?? "");
        }
        row = next;
      }
      return row[parts.length] === true;
    },
  };
}
