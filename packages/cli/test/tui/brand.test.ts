import { describe, expect, it } from "vitest";

import {
  antColony,
  BIG_ANT_POSES,
  BIG_ANT_POSES_ASCII,
  SMALL_ANT_POSES,
  SMALL_ANT_POSES_ASCII,
  toAscii,
  wordmark,
} from "../../src/tui/brand.js";

// DDD 02 附录 A 的字标基线（省略行尾空格）。
const WORDMARK_APPENDIX = [
  "                █               █",
  "                █               █",
  " ████  ███   ████  ███  ████  █████",
  "█     █   █ █   █     █ █   █   █",
  "█     █   █ █   █  ████ █   █   █",
  "█     █   █ █   █ █   █ █   █   █ █",
  " ████  ███   ████  ████ █   █    █",
];

const trimTrailing = (rows: readonly string[]): string[] =>
  rows.map((row) => row.replace(/[ ]+$/, ""));

describe("brand art", () => {
  it("big ant poses keep 11 rows of at most 34 columns", () => {
    expect(BIG_ANT_POSES).toHaveLength(4);
    for (const pose of BIG_ANT_POSES) {
      expect(pose).toHaveLength(11);
      for (const row of pose) expect(row.length).toBeLessThanOrEqual(34);
    }
  });

  it("poses differ (stepping legs)", () => {
    const joined = (pose: readonly string[]): string => pose.join("\n");
    expect(joined(BIG_ANT_POSES[0])).not.toBe(joined(BIG_ANT_POSES[1]));
    expect(joined(BIG_ANT_POSES[1])).not.toBe(joined(BIG_ANT_POSES[2]));
  });

  it("small ant poses keep 6 rows of at most 17 columns", () => {
    expect(SMALL_ANT_POSES).toHaveLength(4);
    for (const pose of SMALL_ANT_POSES) {
      expect(pose).toHaveLength(6);
      for (const row of pose) expect(row.length).toBeLessThanOrEqual(17);
    }
  });

  it("ascii variants use only # and spaces", () => {
    for (const pose of [...BIG_ANT_POSES_ASCII, ...SMALL_ANT_POSES_ASCII]) {
      for (const row of pose) expect(row).toMatch(/^[# ]*$/);
    }
  });

  it("toAscii maps block characters to #", () => {
    expect(toAscii(["▀▄█ ", "x"])).toEqual(["### ", "x"]);
  });

  it("wordmark base matches the DDD appendix baseline", () => {
    expect(trimTrailing(wordmark(false, false))).toEqual(trimTrailing(WORDMARK_APPENDIX));
  });

  it("wide wordmark doubles to 70 columns and ascii keeps shape", () => {
    const wide = wordmark(true, false);
    expect(wide).toHaveLength(7);
    expect(Math.max(...wide.map((row) => row.length))).toBe(70);
    const ascii = wordmark(false, true);
    expect(ascii.join("\n")).not.toContain("█");
    expect(ascii).toHaveLength(7);
  });

  it("colony followers follow the prototype column math", () => {
    expect(antColony(0, 120, false).followers).toBe(3);
    expect(antColony(0, 91, false).followers).toBe(3);
    expect(antColony(0, 80, false).followers).toBe(2);
    expect(antColony(0, 60, false).followers).toBe(1);
    expect(antColony(0, 34, false).followers).toBe(0);
    const full = antColony(0, 120, false);
    expect(full.rows).toHaveLength(11);
    for (const row of full.rows) expect(row.length).toBeLessThanOrEqual(34 + 3 * 19);
  });

  it("compact colony uses a small leader with followers", () => {
    const compact = antColony(0, 80, false, { smallLeader: true });
    expect(compact.rows).toHaveLength(6);
    expect(compact.followers).toBe(3);
  });
});
