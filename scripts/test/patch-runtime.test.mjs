// DDD25 NEW finite acceptance; Delete is language data only in group A.
import assert from "node:assert/strict";
import test from "node:test";
import { withPatchRuntime } from "./fixtures/patch-runtime-loader.mjs";

const FORMAT = "packages/core/src/ant/patch-format.ts";
const SEEK = "packages/core/src/ant/patch-seek.ts";
const patch = (...rows) => ["*** Begin Patch", ...rows, "*** End Patch"].join("\n");

test("DDD25 A: actual bounded V4A grammar and ordered seek", async () => {
  await withPatchRuntime(async (f) => {
    const { parsePatch } = await f.load(FORMAT);
    const { seekSequence } = await f.load(SEEK);
    const parse = (text) => f.plain(parsePatch(text));
    const accepted = (text) => {
      const value = parse(text);
      assert.equal("error" in value, false, JSON.stringify(value));
      return value.hunks;
    };
    const rejected = (text) => {
      const value = parse(text);
      assert.ok(value.error, "invalid or over-budget request accepted");
      assert.ok(Number.isInteger(value.error.line) && value.error.line > 0);
      assert.ok(typeof value.error.message === "string" && value.error.message.length > 0);
    };

    // Empty Add, one empty + line, ordinary Unicode and terminal LF are distinct.
    assert.deepEqual(accepted(patch("*** Add File: empty.txt")), [
      { kind: "add", path: "empty.txt", contents: "" },
    ]);
    assert.equal(accepted(patch("*** Add File: blank.txt", "+"))[0].contents, "\n");
    assert.equal(
      accepted(patch("*** Add File: normal.txt", "+é汉😀", "+second"))[0].contents,
      "é汉😀\nsecond\n",
    );
    const ordered = accepted(
      patch(
        "*** Update File: source.bin",
        "*** Move to: target.bin",
        "*** Delete File: retired.bin",
        "*** Add File: last.txt",
        "+last",
      ),
    );
    assert.deepEqual(
      ordered.map((row) => row.kind),
      ["update", "delete", "add"],
    );
    assert.deepEqual(ordered[0], {
      kind: "update",
      path: "source.bin",
      movePath: "target.bin",
      chunks: [],
    });

    // A single leading space preserves an empty context row and its mapping.
    const context = accepted(
      patch(
        "*** Update File: context.txt",
        "@@ anchor",
        " ",
        "-old",
        "+new",
        " keep  ",
        "*** End of File",
      ),
    )[0].chunks[0];
    assert.equal(context.anchor, "anchor");
    assert.deepEqual(context.oldLines, ["", "old", "keep  "]);
    assert.deepEqual(context.newLines, ["", "new", "keep  "]);
    assert.deepEqual(context.contextLines, [
      { oldIndex: 0, newIndex: 0 },
      { oldIndex: 2, newIndex: 2 },
    ]);
    assert.equal(context.endOfFile, true);

    const literal = accepted(
      patch(
        "*** Update File: literal.txt",
        " *** Move to: context-only.txt",
        " *** End Patch",
        " @@ literal",
        "-old",
        "+new",
      ),
    )[0];
    assert.equal(literal.movePath, undefined);
    assert.deepEqual(literal.chunks[0].oldLines, [
      "*** Move to: context-only.txt",
      "*** End Patch",
      "@@ literal",
      "old",
    ]);
    assert.deepEqual(literal.chunks[0].newLines, [
      "*** Move to: context-only.txt",
      "*** End Patch",
      "@@ literal",
      "new",
    ]);
    assert.deepEqual(literal.chunks[0].contextLines, [
      { oldIndex: 0, newIndex: 0 },
      { oldIndex: 1, newIndex: 1 },
      { oldIndex: 2, newIndex: 2 },
    ]);

    const crlf = patch("*** Add File: crlf.txt", "+a", "+b").replaceAll("\n", "\r\n");
    assert.equal(accepted(crlf)[0].contents, "a\nb\n");
    assert.deepEqual(accepted(JSON.stringify({ patch: crlf })), accepted(crlf));
    assert.deepEqual(
      accepted("\n  *** Begin Patch  \n  *** Add File: padded.txt  \n+x\n  *** End Patch  \n"),
      [{ kind: "add", path: "padded.txt", contents: "x\n" }],
    );
    rejected("no markers");
    rejected(patch());
    rejected(patch("*** Update File: no-chunk.txt"));
    rejected(patch("*** Move to: orphan.txt"));
    rejected(patch("*** Add File: x", "+x") + "\ntrailing");
    rejected(patch("*** Update File: x", "???"));
    rejected(JSON.stringify({ patch: patch("*** Add File: x", "+\u0000") }));
    rejected(JSON.stringify({ patch: patch("*** Add File: x", "+\ud800") }));

    // Ordinary finite samples exercise the stated byte, count and path budgets.
    rejected(patch("*** Add File: byte-limit.txt", "+" + "😀".repeat(262_144)));
    const boundaryText = patch("*** Add File: byte-boundary.txt", "+");
    const byteBudget = 1024 * 1024 - Buffer.byteLength(boundaryText, "utf8");
    assert.equal(
      accepted(patch("*** Add File: byte-boundary.txt", "+" + "x".repeat(byteBudget)))[0].contents
        .length,
      byteBudget + 1,
    );
    rejected(patch("*** Add File: byte-boundary.txt", "+" + "x".repeat(byteBudget + 1)));
    const hunkRows = Array.from({ length: 256 }, (_, index) => "*** Add File: f" + index);
    assert.equal(accepted(patch(...hunkRows)).length, 256);
    rejected(patch(...hunkRows, "*** Add File: f256"));
    const chunks = Array.from({ length: 4096 }, () => "@@\n+x").join("\n");
    assert.equal(accepted(patch("*** Update File: chunks.txt", chunks))[0].chunks.length, 4096);
    rejected(patch("*** Update File: chunks.txt", chunks, "@@", "+overflow"));
    const lineRows = Array.from({ length: 32765 }, () => "+x");
    assert.equal(accepted(patch("*** Add File: lines.txt", ...lineRows))[0].contents.length, 65530);
    rejected(patch("*** Add File: lines.txt", ...lineRows, "+overflow"));
    assert.equal(accepted(patch("*** Add File: " + "p".repeat(4096))).length, 1);
    rejected(patch("*** Add File: " + "p".repeat(4097)));
    rejected(patch("*** Add File: " + "汉".repeat(1366)));
    const pathRows = Array.from(
      { length: 8 },
      (_, index) => "*** Add File: " + index + "p".repeat(4095),
    );
    assert.equal(accepted(patch(...pathRows)).length, 8);
    rejected(patch(...pathRows, "*** Add File: overflow"));

    // Search tolerance locates rows; it does not authorize rewriting context.
    const lines = ["exact", "  trim-right  ", "  trim-both  ", "const value = “x”;", "tail"];
    assert.equal(seekSequence(lines, ["exact"], 0, false), 0);
    assert.equal(seekSequence(lines, ["  trim-right"], 0, false), 1);
    assert.equal(seekSequence(lines, ["trim-both"], 0, false), 2);
    assert.equal(seekSequence(lines, ['const value = "x";'], 0, false), 3);
    assert.equal(seekSequence(lines, ["missing"], 0, false), undefined);
    assert.equal(seekSequence(["a", "b", "a"], ["a"], 1, false), 2);
    assert.equal(seekSequence(["a", "b", "c"], ["c"], 0, true), 2);
    assert.equal(seekSequence(["a", "b", "c"], ["b", "c"], 2, true), undefined);
    assert.equal(seekSequence(["a", "b", "c"], ["b"], 0, true), undefined);
    assert.equal(seekSequence(["a"], ["a", "b"], 0, false), undefined);
    assert.equal(seekSequence([], [], 0, false), 0);
    assert.equal(seekSequence(lines, [], 2, false), 2);
    assert.equal(seekSequence(lines, [], 2, true), 5);
    for (const start of [-1, 0.5, 6, NaN])
      assert.equal(seekSequence(lines, ["exact"], start, false), undefined);
    assert.deepEqual(lines, [
      "exact",
      "  trim-right  ",
      "  trim-both  ",
      "const value = “x”;",
      "tail",
    ]);
    assert.equal(f.ports.state.loaded.has(FORMAT), true);
    assert.equal(f.ports.state.loaded.has(SEEK), true);
    assert.equal(f.ports.state.owners.length, 0);
    assert.equal(f.ports.state.timers.size, 0);
  });
});
