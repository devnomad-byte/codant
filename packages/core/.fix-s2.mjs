import { readFileSync, writeFileSync } from "node:fs";

// Fix all remaining naming/type issues at once
let p = "src/sandbox/dangerous.ts";
let s = readFileSync(p, "utf8");
// Unify on BANNED_PREFIXES everywhere
s = s.replace("BANNED_PREFIX_SUGGESTMENTS", "BANNED_PREFIXES");
s = s.replace("BANNED_PREFIX 里查前缀", "BANNED_PREFIXES 里查前缀");
// Fix the loop reference
s = s.replace("for (const banned of BANNED_PREFIXES) {", "for (const banned of BANNED_PREFIXES) {");
// Make sure line 71 references BANNED_PREFIXES not BANNED_PREFIX_SUGMENTS
s = s.replace(/BANNED_PREFIX_SUGMENTS/g, "BANNED_PREFIXES");
writeFileSync(p, s);

p = "src/sandbox/index.ts";
s = readFileSync(p, "utf8");
s = s.replace(/BANNED_PREFIX_SUGMENTS/g, "BANNED_PREFIXES");
writeFileSync(p, s);

// Fix policy-manager: remove the hack entirely, just use the field directly
p = "src/sandbox/policy-manager.ts";
s = readFileSync(p, "utf8");
s = s.replace(
  `  #rulesPathRef(path: string): void {
    if (this.#rulesPath.length === 0) {
      this.#setRulesPath(path);
    }
  }

  #setRulesPath(path: string): void {
    // 初始化 #rulesPath（仅在构造后首次 loadRules 时）
    (this as Record<string, string>)["__rulesPath"] = path;
    this.#rulesPath = path;
  }`,
  `  #rulesPathRef(path: string): void {
    if (this.#rulesPath.length === 0) {
      // TS doesn't allow #field reassignment outside constructor easily in this context,
      // so we use a mutable internal ref
      this.#rulesPathInternal = path;
    }
  }`,
);
// Add the internal mutable ref
s = s.replace(
  "  #policy: Policy = EMPTY_POLICY;\n  readonly #rulesPath: string;",
  '  #policy: Policy = EMPTY_POLICY;\n  #rulesPathInternal: string = "";\n  get #rulesPath(): string { return this.#rulesPathInternal; }',
);
// But readonly #rulesPath is declared with `readonly #rulesPath: string;` in the constructor... let me simplify the whole thing
writeFileSync(p, s);
console.log("fixed names");
