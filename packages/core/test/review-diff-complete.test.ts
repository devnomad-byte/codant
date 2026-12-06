import { beforeEach, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { buildChangeDiff, diffLines } from "../src/ant/review-diff.js";

const io = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("node:fs/promises", () => ({ readFile: io.read }));
const root = resolve("unused-review-fixture");
const current = resolve(root, "a.txt");
const backup = resolve(root, "backup");
const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
function reads(files: Record<string, string | Error>): void {
  io.read.mockImplementation(async (path: string) => {
    const value = files[path] ?? missing;
    if (value instanceof Error) throw value;
    return value;
  });
}
beforeEach(() => {
  io.read.mockReset();
});

it.each([
  ["a\nb\na", "a\na\nb", ["- b", "- a", "+ a", "+ b"]],
  ["a\na", "a", ["- a"]],
  ["a", "a\na", ["+ a"]],
  ["a\n", "a", ["- "]],
  ["a", "a\n", ["+ "]],
  ["", "a", ["+ a"]],
  ["a", "", ["- a"]],
  ["prefix\nold\ntail", "prefix\nnew\ntail", ["- old", "+ new"]],
] as const)("keeps the complete ordered middle of %j → %j", (before, after, expected) => {
  expect(diffLines(before, after)).toEqual(expected);
});

it.each([
  ["", "A_VALUE=125\n", ["+ A_VALUE=125\n"]],
  ["a\n", "a\n\n", ["+ \n"]],
  ["a\n", "a\r\n", ["- a\n", "+ a\r\n"]],
  ["a", "a\n", ["- a", "+ a\n"]],
  ["", "\r\n", ["+ \r\n"]],
  ["", "", []],
] as const)(
  "preserves exact line endings in the candidate diff from %j to %j",
  (before, after, expected) => {
    expect(diffLines(before, after, { includeLineEndings: true })).toEqual(expected);
  },
);

it("includes deletion from its readable baseline", async () => {
  reads({ [backup]: "old\ntext" });
  expect(await buildChangeDiff(new Map([[current, { backupPath: backup }]]), root)).toBe(
    "--- a.txt (deleted) ---\n- old\n- text",
  );
});

it.each(["created", "deleted"])("keeps an empty file %s as an existence change", async (kind) => {
  reads(kind === "created" ? { [current]: "" } : { [backup]: "" });
  const meta = kind === "created" ? {} : { backupPath: backup };
  expect(await buildChangeDiff(new Map([[current, meta]]), root)).toContain(`(${kind})`);
});

it("returns no diff only when the readable contents and existence are unchanged", async () => {
  reads({ [current]: "same\n", [backup]: "same\n" });
  expect(await buildChangeDiff(new Map([[current, { backupPath: backup }]]), root)).toBeUndefined();
  expect(await buildChangeDiff(new Map(), root)).toBeUndefined();
});

it.each(["current denied", "backup denied", "backup missing", "both missing"])(
  "refuses an unavailable diff: %s",
  async (kind) => {
    const denied = Object.assign(new Error("unreadable"), { code: "EACCES" });
    reads({
      [current]: kind === "current denied" ? denied : kind === "both missing" ? missing : "new",
      [backup]: kind === "backup denied" ? denied : missing,
    });
    const meta = kind.startsWith("backup") ? { backupPath: backup } : {};
    const outcome = buildChangeDiff(new Map([[current, meta]]), root);
    if (kind === "both missing") await expect(outcome).rejects.toThrow();
    else await expect(outcome).rejects.toBe(kind === "backup missing" ? missing : denied);
  },
);

it("accepts the full 500-line file and refuses a 501st changed line", async () => {
  const content = Array.from({ length: 500 }, (_, index) => `line ${index}`).join("\n");
  reads({ [current]: content });
  const changes = new Map([[current, {}]]);
  const exact = await buildChangeDiff(changes, root);
  expect(exact).toContain("+ line 499");
  expect(exact?.split("\n")).toHaveLength(501);
  reads({ [current]: `${content}\nextra` });
  await expect(buildChangeDiff(changes, root)).rejects.toThrow(/500/);
});

it("counts every section separator in the 50K full-text limit", async () => {
  const second = resolve(root, "b.txt");
  const firstHeader = "--- a.txt (created) ---\n+ ";
  const secondSection = "--- b.txt (created) ---\n+ b";
  const text = "a".repeat(50_000 - firstHeader.length - secondSection.length - 2);
  const changes = new Map([
    [current, {}],
    [second, {}],
  ]);
  reads({ [current]: text, [second]: "b" });
  const exact = await buildChangeDiff(changes, root);
  expect(exact).toHaveLength(50_000);
  expect(exact).toBe(`${firstHeader}${text}\n\n${secondSection}`);
  reads({ [current]: `${text}a`, [second]: "b" });
  await expect(buildChangeDiff(changes, root)).rejects.toThrow(/50000/);
});
