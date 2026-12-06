// Current S3 tests reuse the original artifact and control assertions with bounded memory IO.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { withNetworkPlatformSource } from "./fixtures/network-platform-loader.mjs";

const turn = async () => {
  await new Promise((resolve) => process.nextTick(resolve));
  for (let count = 0; count < 8; count++) await Promise.resolve();
};
const installed = "/product/packages/core/dist/native/linux-x64";
const bundled = "/product/dist/codant-binary-2/native/linux-x64";
const helper = installed + "/codant-linux-network";
const manifest = installed + "/manifest.json";
const bytesWritten = (socket) => Buffer.concat(socket.record.writes).toString("ascii");

test("DDD27 S3 B installed artifact identity and packaged layout preserve the original sidecar", async () => {
  let installedDigest;
  const installedImage = await withNetworkPlatformSource(async ({ ports, load, native }) => {
    const source = await load("packages/core/src/sandbox/linux-network-source.ts");
    assert.equal(source.PINNED_NATIVE_SOURCES.length, native.size);
    for (const row of source.PINNED_NATIVE_SOURCES) {
      assert.ok(native.has(row.name));
      assert.equal(createHash("sha256").update(native.get(row.name)).digest("hex"), row.sha256);
    }
    const provenance = JSON.parse(native.get("source-provenance.json"));
    assert.equal(provenance.license, "Apache-2.0");
    assert.equal(provenance.compilationVerified, false);
    assert.equal(provenance.nativeExecutionVerified, false);

    // The old one-stage Cargo/Bun entry was replaced by build-linux-native and a staged
    // binary packager. linux-sidecar-publish.test.mjs covers producer publication.
    // The synthetic ELF here exercises only the actual installed and bundled readers.
    const artifact = await load("packages/core/src/sandbox/linux-network-artifact.ts");
    ports.seedInstalled(artifact, native, installed);
    const runtime = await load("packages/core/src/sandbox/linux-network.ts");
    const original = runtime.openInstalledLinuxNetwork("/workspace");
    assert.equal(original.directory, installed);
    assert.equal(original.manifest.sourceSha256, artifact.LINUX_NETWORK_SOURCE_SHA256);
    assert.equal(original.manifest.bytes, 64);
    assert.equal(ports.fs.handles.has(original.fd), true);
    installedDigest = original.manifest.binarySha256;
    original.close();
    assert.equal(ports.fs.handles.size, 0);

    const originalManifest = Buffer.from(ports.fs.nodes.get(manifest).bytes);
    const valid = JSON.parse(originalManifest);
    for (const delta of [
      { version: "0.0.0" },
      { arch: "arm64" },
      { sourceSha256: "0".repeat(64) },
    ]) {
      ports.fs.add(manifest, Buffer.from(JSON.stringify({ ...valid, ...delta })));
      assert.throws(() => runtime.openInstalledLinuxNetwork("/workspace"), /版本、源码或目标架构/u);
      assert.equal(ports.fs.handles.size, 0);
    }
    ports.fs.add(manifest, originalManifest);
    const originalBytes = Buffer.from(ports.fs.nodes.get(helper).bytes),
      changedBytes = Buffer.from(originalBytes);
    changedBytes[63] ^= 1;
    ports.fs.add(helper, changedBytes, 0o700);
    assert.throws(() => runtime.openInstalledLinuxNetwork("/workspace"), /ELF、架构或原文件SHA/u);
    assert.equal(ports.fs.handles.size, 0);
    ports.fs.add(helper, originalBytes, 0o700);
    assert.throws(() => runtime.openInstalledLinuxNetwork("/product"), /项目或当前目录/u);

    ports.seedInstalled(artifact, native, bundled);
    const packaged = artifact.inspectLinuxNativeArtifact(bundled, "x64", installedDigest);
    assert.equal(packaged.manifest.binarySha256, installedDigest);
    packaged.close();
    return ports.fs.image();
  });
  await withNetworkPlatformSource(
    async ({ ports, load }) => {
      const runtime = await load("packages/core/src/sandbox/linux-network.ts");
      const original = runtime.openInstalledLinuxNetwork("/workspace");
      assert.equal(original.directory, bundled);
      assert.equal(original.manifest.binarySha256, installedDigest);
      original.close();
      assert.equal(ports.state.spawn, 0);
    },
    { bundled: true, image: installedImage },
  );
});

test("DDD27 S3 B actual binding plans, Linux control and failed descriptor retain their original authority", async () => {
  await withNetworkPlatformSource(async ({ ports, load, native }) => {
    const artifact = await load("packages/core/src/sandbox/linux-network-artifact.ts");
    ports.seedInstalled(artifact, native, installed);
    const { HttpConnectProxy } = await load("packages/core/src/sandbox/network-proxy.ts");
    const { SandboxNetworkBinding } = await load("packages/core/src/sandbox/sandbox-network.ts");
    const { resolvePlatformArgv } = await load("packages/core/src/sandbox/platform-launch.ts");
    const { prepareLinuxNativeLaunch } = await load(
      "packages/core/src/sandbox/linux-native-launch.ts",
    );
    const policy = { mode: "proxy", allowedDomains: ["approved.example"] };
    const proxy = new HttpConnectProxy({ policy, port: 4321 });
    const originalListen = proxy.listen();
    await turn();
    const server = ports.state.servers[0].server;
    ports.readyServer(server);
    await originalListen;
    let authorized = true;
    const binding = new SandboxNetworkBinding(
      policy,
      () => {
        if (!authorized) throw new Error("original authorization revoked");
      },
      proxy,
    );
    const options = {
      command: ["/bin/true"],
      workspaceRoot: "/workspace",
      tempRoot: "/workspace/temp",
      mode: "read-only",
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      network: binding,
    };
    const linux = resolvePlatformArgv(options);
    assert.equal(linux.kind, "ready");
    assert.equal(linux.file, "/usr/bin/bwrap");
    assert.equal(linux.native, "linux");
    for (const token of [
      "--unshare-user",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-net",
      "--cap-drop",
      "--ro-bind",
    ])
      assert.ok(linux.args.includes(token));
    const mac = resolvePlatformArgv({ ...options, platform: "darwin" });
    assert.equal(mac.file, "/usr/bin/sandbox-exec");
    assert.match(mac.args[1], /\(allow network-outbound \(remote ip "localhost:4321"\)\)/u);
    assert.doesNotMatch(
      mac.args[1],
      /network-bind|network-inbound|localhost:\*|\*:53|com\.apple\.(?:networkd|SystemConfiguration)/u,
    );
    for (const mode of ["off", "full"]) {
      const original = new SandboxNetworkBinding({ mode }, () => {});
      const argv = resolvePlatformArgv({ ...options, network: original });
      assert.equal(argv.file, "/usr/bin/bwrap");
      assert.equal(argv.args.includes("--unshare-net"), mode === "off");
      assert.ok(argv.args.includes("--ro-bind"));
      const profile = resolvePlatformArgv({ ...options, platform: "darwin", network: original })
        .args[1];
      assert.equal(profile.includes("(allow network-outbound)"), mode === "full");
      const windows = resolvePlatformArgv({ ...options, platform: "win32", network: original });
      // Current Windows plans delegate verification and launch to the native broker.
      assert.equal(windows.native, "win32");
      assert.equal(windows.file, "");
      assert.equal(windows.args.length, 0);
      await original.drain();
    }

    // Current executor pre-GO cancellation and child settlement are covered by
    // packages/api/test/sandbox-runtime.test.mjs B. Exercise the original network
    // binding and actual Linux framing here, with in-memory descriptors and no spawn.
    const start = (executionId) => {
      const context = {
        ...options,
        cwd: options.workspaceRoot,
        dataDirectory: "/product/data",
        ownerId: "00000000-0000-4000-8000-000000000001",
        executionId,
        tempDir: "/workspace/temp",
        writableRoots: linux.layout.writableRoots,
        readOnlyRoots: linux.layout.readOnlyRoots,
        missingReadOnlyRoots: linux.layout.missingRoots,
        env: binding.environment,
      };
      const launch = prepareLinuxNativeLaunch(context, linux.file, linux.args, []);
      assert.equal(launch.file, "/proc/self/fd/4");
      assert.deepEqual(Array.from(launch.args.slice(0, 8)), [
        "--execution",
        executionId,
        "--network",
        "proxy",
        "--proxy-port",
        "4321",
        "--bwrap",
        "/proc/self/fd/5",
      ]);
      assert.equal(launch.env.HTTP_PROXY, "http://127.0.0.1:4321");
      assert.equal(launch.env.NO_PROXY, "");
      assert.equal(ports.fs.handles.get(launch.stdio[4]).node.name, helper);
      assert.equal(ports.fs.handles.get(launch.stdio[5]).node.name, "/usr/bin/bwrap");
      const stream = ports.socket("original staged Linux control");
      const failures = [],
        observed = [];
      const control = launch.start(
        { stdio: [null, null, null, stream] },
        {
          async authorize() {
            binding.assertCurrent();
          },
          state(...state) {
            observed.push(state);
          },
          fail(error) {
            failures.push(error);
          },
          output: () => assert.fail("unselected framed output"),
          inputComplete: () => assert.fail("unselected native input"),
        },
      );
      launch.closeArtifact();
      assert.equal(ports.fs.handles.size, 0);
      const ready = "READY codant-linux-network " + artifact.LINUX_NETWORK_VERSION + " ";
      stream.feed(Buffer.from(ready));
      return {
        control,
        stream,
        failures,
        observed,
        finishReady: () => stream.feed(Buffer.from(executionId + "\n")),
      };
    };
    const firstId = "00000000-0000-4000-8000-000000000002";
    const first = start(firstId);
    await turn();
    assert.equal(bytesWritten(first.stream), "");
    first.finishReady();
    await turn();
    assert.equal(
      bytesWritten(first.stream),
      "GO codant-linux-network " + artifact.LINUX_NETWORK_VERSION + " " + firstId + "\n",
    );
    first.stream.feed(
      Buffer.from("SPAWNED " + firstId + "\nEXIT " + firstId + " 0\nSETTLED " + firstId + "\n"),
    );
    await turn();
    assert.throws(() => first.control.assertTreeSettled(), /closure unconfirmed/u);
    await ports.closeControl(first.stream);
    await first.control.drain();
    assert.deepEqual(first.observed, [["prepared"], ["spawned"], ["target-exit", 0]]);
    assert.deepEqual(first.failures, []);

    const second = start("00000000-0000-4000-8000-000000000003");
    authorized = false;
    second.finishReady();
    await turn();
    assert.equal(bytesWritten(second.stream), "");
    assert.match(second.failures[0].message, /authorization revoked/u);
    await ports.closeControl(second.stream);
    await second.control.drain();
    authorized = true;

    const original = artifact.inspectLinuxNativeArtifact(installed, "x64");
    ports.fs.failClose(helper);
    let firstCause;
    try {
      original.close();
      assert.fail("the original descriptor must remain unconfirmed");
    } catch (cause) {
      assert.ok(cause instanceof artifact.LinuxNativeCloseError);
      firstCause = cause;
      binding.retainNativeFailure(cause);
    }
    assert.equal(binding.unconfirmedResources, true);
    const pendingFd = original.fd,
      opened = ports.fs.history.length;
    assert.throws(() => resolvePlatformArgv(options), /未确认资源/u);
    assert.equal(ports.fs.history.length, opened);
    const rejectedClose = assert.rejects(binding.drain(), /原网络owner关闭未确认/u);
    ports.completeServerClose(server);
    await rejectedClose;
    assert.equal(ports.fs.handles.has(pendingFd), true);
    assert.equal(
      ports.fs.calls.filter((row) => row[0] === "close-attempt" && row[1] === pendingFd).length,
      1,
    );
    ports.fs.confirmGone(pendingFd);
    await binding.drain();
    assert.equal(
      ports.fs.calls.filter((row) => row[0] === "close-attempt" && row[1] === pendingFd).length,
      1,
    );
    assert.equal(binding.unconfirmedResources, false);
    assert.equal(binding.failure, firstCause);
    assert.throws(() => binding.assertCurrent(), /已关闭/u);
    assert.equal(proxy.snapshot.state, "closed");
    assert.equal(ports.state.spawn, 0);
  });
});
