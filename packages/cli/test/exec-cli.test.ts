import { expect, it } from "vitest";
import { parseExecArgs } from "../src/exec-arguments.js";

it("parses the real complete token list without swallowing flags or prompt whitespace", () => {
  const value = parseExecArgs([
    "first line\nsecond line",
    "--json",
    "-o",
    "answer.txt",
    "--mode",
    "auto",
    "--model",
    "configured-alias",
    "--ephemeral",
    "--skip-git-repo-check",
    "--image",
    "one.png",
    "--image",
    "two.png",
    "-",
    "tail",
    "--",
    "--literal",
    "-",
  ]);
  expect(value).toEqual({
    command: "run",
    prompt: "first line\nsecond line tail --literal -",
    stdin: true,
    json: true,
    outputFile: "answer.txt",
    mode: "auto",
    model: "configured-alias",
    ephemeral: true,
    skipGitRepoCheck: true,
    images: ["one.png", "two.png"],
  });
  expect(Object.isFrozen(value)).toBe(true);
  expect(Object.isFrozen(value.images)).toBe(true);
});

it("uses the current safe default, explicit modes and resume --last syntax", () => {
  expect(parseExecArgs([])).toEqual({
    command: "run",
    stdin: false,
    json: false,
    mode: "confirm",
    ephemeral: false,
    skipGitRepoCheck: false,
    images: [],
  });
  for (const mode of ["plan", "confirm", "auto", "full"])
    expect(parseExecArgs(["--mode", mode, "prompt"]).mode).toBe(mode);
  expect(parseExecArgs(["resume", "--last", "continue", "--json"])).toMatchObject({
    command: "resume",
    prompt: "continue",
    json: true,
    mode: "confirm",
  });
});

it("rejects malformed real argv before execution", () => {
  const invalid = [
    ["--mode", "bogus"],
    ["--mode"],
    ["--model", "--json"],
    ["--json", "--json"],
    ["-o", "one", "--output-last-message", "two"],
    ["-", "-"],
    ["--unknown"],
    ["resume"],
    ["--last"],
    ["--image", ""],
    ["--image", "1", "--image", "2", "--image", "3", "--image", "4", "--image", "5"],
  ];
  for (const tokens of invalid)
    expect(() => parseExecArgs(tokens), JSON.stringify(tokens)).toThrow();
});

it("accepts explicit progress for run and resume without changing literal or default input", () => {
  expect(parseExecArgs(["--json", "--progress", "question"])).toMatchObject({
    command: "run",
    prompt: "question",
    json: true,
    progress: true,
  });
  expect(parseExecArgs(["resume", "--last", "--progress", "continue"])).toMatchObject({
    command: "resume",
    prompt: "continue",
    progress: true,
  });
  expect(parseExecArgs(["--", "--progress"])).toMatchObject({ prompt: "--progress" });
  expect(parseExecArgs(["--", "--progress"])).not.toHaveProperty("progress");
  expect(parseExecArgs([])).not.toHaveProperty("progress");
  expect(() => parseExecArgs(["--progress", "--progress", "question"])).toThrow();
});

it("keeps exec help separate from prompts and existing validation", () => {
  expect(parseExecArgs(["--help"])).toMatchObject({ command: "run", help: true });
  expect(parseExecArgs(["resume", "-h"])).toMatchObject({ command: "resume", help: true });
  expect(parseExecArgs(["--json", "-", "--help"])).toMatchObject({ help: true, stdin: true });
  expect(parseExecArgs(["--", "--help"])).toMatchObject({ prompt: "--help" });
  expect(parseExecArgs(["resume", "--last", "--", "--help"])).toMatchObject({
    command: "resume",
    prompt: "--help",
  });
  expect(parseExecArgs(["help"])).toMatchObject({ prompt: "help" });
  expect(parseExecArgs(["--json", "resume"]).command).toBe("run");
  for (const args of [
    ["--model", "--help"],
    ["--help", "--model"],
    ["--help", "--unknown"],
    ["--unknown", "--help"],
    ["--help", "-h"],
    ["--json", "--json", "--help"],
  ])
    expect(() => parseExecArgs(args), JSON.stringify(args)).toThrow();
});
