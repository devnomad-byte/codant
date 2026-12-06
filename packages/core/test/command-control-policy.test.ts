import { afterEach, describe, expect, it, vi } from "vitest";

import { checkBashCommandPolicy } from "../src/ant/worker-policy.js";
import { splitSubCommands, tokenize } from "../src/sandbox/parse-command.js";
import { ExecPolicyManager } from "../src/sandbox/policy-manager.js";

const forbiddenIo = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("Command-policy evaluation forbids external IO");
  }),
);
vi.mock("node:fs/promises", () => ({
  readFile: forbiddenIo,
  appendFile: forbiddenIo,
  mkdir: forbiddenIo,
}));
vi.mock("node:child_process", () => ({
  spawn: forbiddenIo,
  spawnSync: forbiddenIo,
  exec: forbiddenIo,
  execSync: forbiddenIo,
  execFile: forbiddenIo,
  execFileSync: forbiddenIo,
  fork: forbiddenIo,
}));

afterEach(() => {
  expect(forbiddenIo).not.toHaveBeenCalled();
});

function policy(): ExecPolicyManager {
  const manager = new ExecPolicyManager();
  manager.mergeOverlay({
    rulesByProgram: new Map([
      ["echo", [{ tokens: ["echo"], decision: "allow" }]],
      [
        "ipconfig",
        [{ tokens: ["ipconfig"], decision: "forbidden", justification: "fixture denied" }],
      ],
    ]),
    networkRules: [],
    hostExecutables: new Map(),
  });
  return manager;
}

describe("DDD16 compound command policy on inert harmless strings", () => {
  it("keeps every unquoted command and the original forbidden reason", () => {
    const manager = policy();
    for (const operator of ["&", "&&", "|", "||", "\n"]) {
      const command = `echo permitted ${operator} ipconfig /all`;
      const parts = splitSubCommands(command);
      expect(parts?.map((part) => part.argv)).toEqual([
        ["echo", "permitted"],
        ["ipconfig", "/all"],
      ]);
      expect(parts?.map((part) => part.source)).toEqual(["echo permitted", "ipconfig /all"]);
      for (const mode of ["plan", "confirm", "auto", "full"]) {
        expect(manager.checkCommand(command, mode)).toMatchObject({
          decision: "forbidden",
          reason: "fixture denied",
        });
      }
    }
    expect(tokenize("echo permitted & ipconfig /all")).toBeUndefined();
    expect(manager.checkCommand("echo permitted", "full").decision).toBe("allow");
  });

  it("uses cmd quoting and caret rules without hiding the next program", () => {
    expect(splitSubCommands('echo "R&D" & ipconfig /all', "cmd")?.map((part) => part.argv)).toEqual(
      [
        ["echo", "R&D"],
        ["ipconfig", "/all"],
      ],
    );
    expect(splitSubCommands("echo 'R & ipconfig /all'", "cmd")?.map((part) => part.argv)).toEqual([
      ["echo", "'R"],
      ["ipconfig", "/all'"],
    ]);
    expect(splitSubCommands("echo R\\&ipconfig /all", "cmd")?.map((part) => part.argv)).toEqual([
      ["echo", "R\\"],
      ["ipconfig", "/all"],
    ]);
    expect(splitSubCommands("echo R^&D & ipconfig /all", "cmd")?.map((part) => part.argv)).toEqual([
      ["echo", "R&D"],
      ["ipconfig", "/all"],
    ]);
    expect(tokenize('echo "" "C:\\folder\\item"', "cmd")).toEqual(["echo", "", "C:\\folder\\item"]);
  });

  it("uses POSIX quotes, escapes, empty words and semicolon boundaries", () => {
    expect(
      splitSubCommands("echo 'R&D' ; ipconfig /all", "posix")?.map((part) => part.argv),
    ).toEqual([
      ["echo", "R&D"],
      ["ipconfig", "/all"],
    ]);
    expect(
      splitSubCommands("echo R\\&D & ipconfig /all", "posix")?.map((part) => part.argv),
    ).toEqual([
      ["echo", "R&D"],
      ["ipconfig", "/all"],
    ]);
    expect(tokenize("echo '' \"\" 'back\\slash' \"back\\slash\"", "posix")).toEqual([
      "echo",
      "",
      "",
      "back\\slash",
      "back\\slash",
    ]);
    expect(splitSubCommands("echo R&D", "posix")?.map((part) => part.argv)).toEqual([
      ["echo", "R"],
      ["D"],
    ]);
  });

  it("decodes a shell script as an outer argument before parsing its POSIX commands", () => {
    expect(
      splitSubCommands("sh -c 'echo \"R&D\" & ipconfig /all'", "posix")?.map((part) => part.argv),
    ).toEqual([
      ["echo", "R&D"],
      ["ipconfig", "/all"],
    ]);
    expect(
      splitSubCommands('sh -c "echo R\\&D & ipconfig /all"', "cmd")?.map((part) => part.argv),
    ).toEqual([
      ["echo", "R&D"],
      ["ipconfig", "/all"],
    ]);
    expect(splitSubCommands('bash -lc "echo R&D" extra', "cmd")).toBeUndefined();
    expect(splitSubCommands("sh -c", "posix")).toBeUndefined();
  });

  it("keeps malformed or dynamic syntax on the existing approval path", () => {
    for (const syntax of ["cmd", "posix"] as const) {
      for (const command of [
        "echo a &&",
        "echo a ||| ipconfig",
        'echo "unclosed',
        "echo a > out",
        "(echo a)",
      ]) {
        expect(splitSubCommands(command, syntax)).toBeUndefined();
      }
    }
    for (const command of [
      '"echo a & ipconfig /all"',
      '^"ipconfig^" /all',
      "echo ^\nipconfig",
      "echo %DYNAMIC%",
      "echo !DYNAMIC!",
    ]) {
      expect(splitSubCommands(command, "cmd")).toBeUndefined();
    }
    for (const command of [
      "echo $DYNAMIC",
      "echo $(ipconfig)",
      "echo `ipconfig`",
      "echo trailing\\",
    ]) {
      expect(splitSubCommands(command, "posix")).toBeUndefined();
    }
    expect(policy().checkCommand('echo "unclosed', "full")).toMatchObject({
      decision: "prompt",
      requiresApproval: true,
    });
  });

  it("does not promote prefixes or nested shell wrappers into ordinary programs", () => {
    for (const command of [
      "X=x ipconfig /all",
      "! ipconfig /all",
      `sh -c 'sh -c "ipconfig /all"'`,
    ]) {
      expect(splitSubCommands(command, "posix")).toBeUndefined();
    }
    expect(splitSubCommands("@ipconfig /all", "cmd")).toBeUndefined();
    const nativeUnknown = process.platform === "win32" ? "@ipconfig /all" : "X=x ipconfig /all";
    expect(policy().checkCommand(nativeUnknown, "full")).toMatchObject({
      decision: "prompt",
      requiresApproval: true,
    });
  });

  it("the production Worker gate rejects before approval or a cached grant can reach dispatch", async () => {
    const command = "echo permitted & ipconfig /all";
    const approval = vi.fn(async () => "approved_for_session" as const);
    const dispatch = vi.fn();
    for (const mode of ["confirm", "auto", "full"] as const) {
      const rejected = await checkBashCommandPolicy(command, {
        mode,
        policy: policy(),
        approvalHandler: approval,
        sessionApproved: new Set([`bash:${command}`]),
      });
      if (rejected === undefined) dispatch();
      expect(rejected).toContain("fixture denied");
    }
    expect(approval).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
