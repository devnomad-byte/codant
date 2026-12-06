/** RAM environment boundary only; no Git/guest/child execution is claimed. */
import type * as FsModule from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { fixedGitEnvironment } from "../src/ant/git-read.js";

const forbidden = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("External IO forbidden in fixed Git environment RAM unit");
  }),
);
vi.mock("node:child_process", () => ({
  spawn: forbidden,
  spawnSync: forbidden,
  exec: forbidden,
  execSync: forbidden,
  execFile: forbidden,
  execFileSync: forbidden,
  fork: forbidden,
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof FsModule>()),
  accessSync: forbidden,
  lstatSync: forbidden,
  realpathSync: forbidden,
  statSync: forbidden,
  readFileSync: forbidden,
  readdirSync: forbidden,
  openSync: forbidden,
  closeSync: forbidden,
  writeFileSync: forbidden,
  mkdirSync: forbidden,
  rmSync: forbidden,
  unlinkSync: forbidden,
}));
vi.mock("node:fs/promises", () => ({
  access: forbidden,
  lstat: forbidden,
  realpath: forbidden,
  stat: forbidden,
  readFile: forbidden,
  readdir: forbidden,
  open: forbidden,
  writeFile: forbidden,
  mkdir: forbidden,
  mkdtemp: forbidden,
  opendir: forbidden,
  rm: forbidden,
  rmdir: forbidden,
  unlink: forbidden,
  rename: forbidden,
  copyFile: forbidden,
}));
vi.mock("node:net", () => ({
  createConnection: forbidden,
  connect: forbidden,
  createServer: forbidden,
}));
afterEach(() => {
  try {
    expect(forbidden).not.toHaveBeenCalled();
  } finally {
    forbidden.mockClear();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("disables system attributes regardless of ambient value or a previous returned object mutation", () => {
  vi.stubGlobal("fetch", forbidden);
  for (const ambient of [undefined, "0"]) {
    vi.stubEnv("GIT_ATTR_NOSYSTEM", ambient);
    const first = fixedGitEnvironment();
    expect(first.GIT_ATTR_NOSYSTEM).toBe("1");
    expect(process.env.GIT_ATTR_NOSYSTEM).toBe(ambient);
    first.GIT_ATTR_NOSYSTEM = "0";
    expect(fixedGitEnvironment().GIT_ATTR_NOSYSTEM).toBe("1");
    delete first.GIT_ATTR_NOSYSTEM;
    expect(fixedGitEnvironment().GIT_ATTR_NOSYSTEM).toBe("1");
    expect(process.env.GIT_ATTR_NOSYSTEM).toBe(ambient);
  }
});
