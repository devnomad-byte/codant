// S3 reads inert ELF bytes and drives the actual native control parser on a memory pipe.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { createNetworkTransportPorts } from "./network-transport-ports.mjs";
import { createNetworkPlatformFs } from "./network-platform-fs.mjs";

export function createNetworkPlatformPorts({ bundled = false, image = [] } = {}) {
  const base = createNetworkTransportPorts(),
    { deny } = base;
  const fs = createNetworkPlatformFs(deny, image);
  const elf = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(elf);
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  const blocked = (name) => () => deny(name);
  const assertBwrap = (fd, arch) => {
    assert.equal(arch, "x64");
    assert.equal(fs.handles.get(fd)?.node.name, "/usr/bin/bwrap");
  };
  return {
    ...base,
    fs,
    native: {
      ...base.native,
      "node:fs": fs.native,
      "node:child_process": { spawn: blocked("S3 spawn"), spawnSync: blocked("S3 spawnSync") },
      "node:crypto": { createHash },
      "node:path": { ...path.posix, posix: path.posix, win32: path.win32 },
      "node:stream": { Duplex },
      "node:url": {
        ...base.native["node:url"],
        fileURLToPath: (url) => fileURLToPath(url, { windows: false }),
      },
    },
    peripheral: {
      "packages/core/src/sandbox/linux-bwrap-artifact.ts": { assertPinnedLinuxBwrap: assertBwrap },
      "packages/core/src/sandbox/macos-tree-launch.ts": { hasMacosTreeInstallation: () => false },
      "packages/core/src/sandbox/linux-read-scope.ts": {
        LinuxReadScope: function LinuxReadScope() {
          deny("S3 Linux read scope");
        },
      },
      "packages/core/src/sandbox/macos-read-scope.ts": {
        MacosReadScope: function MacosReadScope() {
          deny("S3 macOS read scope");
        },
      },
      "packages/core/src/sandbox/windows-git-read-scope.ts": {
        WindowsGitReadScope: function WindowsGitReadScope() {
          deny("S3 Windows read scope");
        },
      },
      "packages/core/src/ant/hunt-check-execution.ts": {
        HuntCheckExecution: Object.freeze({
          workspaceRoot: blocked("S3 fixed checker workspace"),
          readRoots: blocked("S3 fixed checker read roots"),
        }),
      },
    },
    globals: {
      ...base.globals,
      process: Object.freeze({
        platform: "linux",
        arch: "x64",
        versions: Object.freeze(bundled ? { bun: "finite" } : {}),
        execPath: bundled ? "/product/dist/codant-binary-2/codant" : "/usr/bin/node",
        env: Object.freeze({}),
        cwd: () => "/workspace",
      }),
    },
    metaUrl(relative) {
      if (relative === "packages/core/src/sandbox/linux-network.ts" && bundled)
        return "file:///$bunfs/root/linux-network.js";
      return "file:///product/" + relative.replace("/src/", "/dist/").replace(/\.ts$/u, ".js");
    },
    seedInstalled(artifact, assets, directory) {
      assert.ok(
        directory === "/product/packages/core/dist/native/linux-x64" ||
          directory === "/product/dist/codant-binary-2/native/linux-x64",
      );
      fs.add(path.posix.dirname(directory), undefined, 0o700);
      fs.add(directory, undefined, 0o700);
      fs.add(directory + "/codant-linux-network", elf, 0o700);
      fs.add(
        directory + "/manifest.json",
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            name: artifact.LINUX_NETWORK_NAME,
            version: artifact.LINUX_NETWORK_VERSION,
            arch: "x64",
            target: artifact.LINUX_NETWORK_TARGETS.x64,
            sourceSha256: artifact.LINUX_NETWORK_SOURCE_SHA256,
            binarySha256: createHash("sha256").update(elf).digest("hex"),
            bytes: elf.length,
          }),
        ),
        0o600,
      );
      for (const name of ["source-provenance.json", "LICENSE", "NOTICE"])
        fs.add(directory + "/" + name, Buffer.from(assets.get(name)), 0o600);
    },
    async closeControl(stream) {
      const closed = new Promise((resolve) => stream.once("close", resolve));
      stream.destroy();
      base.confirmSocketClose(stream);
      await closed;
    },
    finish() {
      fs.finish();
      base.finish();
    },
  };
}
