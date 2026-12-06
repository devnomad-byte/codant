import { describe, expect, it } from "vitest";
import {
  constrainPermissionMode,
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  type PermissionMode,
} from "../src/ant/permission.js";

describe("permission mode public leaf", () => {
  it("keeps the original order and default for existing consumers", () => {
    expect([...PERMISSION_MODES]).toEqual(["plan", "confirm", "auto", "full"]);
    expect(DEFAULT_PERMISSION_MODE).toBe("confirm");
  });

  it("never exceeds either valid mode and preserves the no-ceiling behavior", () => {
    for (const [currentIndex, mode] of PERMISSION_MODES.entries()) {
      expect(constrainPermissionMode(mode)).toBe(mode);
      for (const [ceilingIndex, ceiling] of PERMISSION_MODES.entries()) {
        expect(constrainPermissionMode(mode, ceiling)).toBe(
          PERMISSION_MODES[Math.min(currentIndex, ceilingIndex)],
        );
      }
    }
  });

  it("retains the existing invalid-input behavior", () => {
    const invalid = "invalid" as PermissionMode;
    expect(constrainPermissionMode(invalid)).toBe(invalid);
    expect(() => constrainPermissionMode(invalid, "confirm")).toThrow(
      "Invalid execution permission mode",
    );
    expect(() => constrainPermissionMode("confirm", invalid)).toThrow(
      "Invalid execution permission mode",
    );
  });
});
