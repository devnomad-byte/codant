import { describe, expect, it } from "vitest";

import { computeLayout } from "../../src/tui/layout.js";

describe("computeLayout", () => {
  it("120x40 renders the full colony with the wide wordmark", () => {
    const layout = computeLayout({ columns: 120, rows: 40, hasMessages: false });
    expect(layout.tier).toBe("full");
    expect(layout.wordmark).toBe("wide");
    expect(layout.showAnts).toBe(true);
    expect(layout.smallLeader).toBe(false);
    expect(layout.inputRows).toBe(1);
    expect(layout.maxFrameRows).toBe(39);
    expect(layout.usableColumns).toBe(119);
  });

  it("80x24 falls back to a compact small-leader colony with the base wordmark", () => {
    const layout = computeLayout({ columns: 80, rows: 24, hasMessages: false });
    expect(layout.tier).toBe("compact");
    expect(layout.wordmark).toBe("base");
    expect(layout.smallLeader).toBe(true);
    expect(layout.inputRows).toBe(1);
  });

  it("40x24 keeps a reduced colony with the base wordmark", () => {
    const layout = computeLayout({ columns: 40, rows: 24, hasMessages: false });
    expect(layout.tier).toBe("compact");
    expect(layout.wordmark).toBe("base");
    expect(layout.showAnts).toBe(true);
    expect(layout.smallLeader).toBe(true);
  });

  it("80x16 collapses to a single-line brand", () => {
    const layout = computeLayout({ columns: 80, rows: 16, hasMessages: false });
    expect(layout.tier).toBe("minimal");
    expect(layout.wordmark).toBe("inline");
    expect(layout.showAnts).toBe(false);
    expect(layout.inputRows).toBe(1);
  });

  it("windows below 24x10 are critical", () => {
    expect(computeLayout({ columns: 23, rows: 30, hasMessages: false }).tier).toBe("critical");
    expect(computeLayout({ columns: 100, rows: 9, hasMessages: false }).tier).toBe("critical");
    const critical = computeLayout({ columns: 20, rows: 8, hasMessages: false });
    expect(critical.wordmark).toBe("none");
    expect(critical.brandRows).toBe(0);
  });

  it("24x10 exactly is not critical but renders no brand", () => {
    const layout = computeLayout({ columns: 24, rows: 10, hasMessages: false });
    expect(layout.tier).not.toBe("critical");
    expect(layout.wordmark).toBe("none");
    expect(layout.inputRows).toBe(1);
  });

  it("messages reserve a viewport and collapse the large brand", () => {
    const quiet = computeLayout({ columns: 120, rows: 40, hasMessages: false });
    const busy = computeLayout({ columns: 120, rows: 40, hasMessages: true });
    expect(busy.messageRows).toBeGreaterThan(0);
    expect(quiet.messageRows).toBe(0);
    expect(busy.brandRows).toBeLessThanOrEqual(quiet.brandRows);
  });
});
