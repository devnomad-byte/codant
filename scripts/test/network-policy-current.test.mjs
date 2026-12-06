// DDD27 S1 NEW A/B only. ROOT audits the complete closure before any execution.
import assert from "node:assert/strict";
import test from "node:test";
import { withNetworkPolicySource } from "./fixtures/network-policy-loader.mjs";

test("DDD27 S1 A actual immutable policy and user configuration", async () => {
  await withNetworkPolicySource(async ({ ports, load }) => {
    const policy = await load("packages/core/src/sandbox/network-policy.ts");
    const proxy = await load("packages/core/src/sandbox/network-proxy.ts");
    const config = await load("packages/core/src/model/config.ts");
    const make = policy.createNetworkPolicy,
      decide = policy.decideNetworkTarget;
    const decision = (rules, host, port = 443, ownPort) =>
      decide(rules, host, port, ownPort).decision;
    const empty = make({});
    assert.equal(empty.mode, "proxy");
    for (const host of ["github.com", "localhost", "127.0.0.1", "::1"])
      assert.equal(decision(empty, host), "deny");
    assert.equal(
      proxy.decideDomain("localhost", { allowedDomains: [], allowLoopback: true }).decision,
      "deny",
    );
    assert.equal(policy.normalizeNetworkHost("BÜCHER.Example."), "xn--bcher-kva.example");
    assert.equal(policy.normalizeNetworkHost("GitHub.COM."), "github.com");
    const ipv6 = policy.normalizeNetworkRule("[2001:db8::1]:8443");
    assert.equal(ipv6.host, "2001:db8::1");
    assert.equal(ipv6.port, 8443);
    const allowed = ["github.com", "github.com:8443"],
      denied = ["api.github.com"];
    const rules = make({ allowedDomains: allowed, deniedDomains: denied });
    allowed.push("evil.example");
    denied.length = 0;
    assert.ok(
      Object.isFrozen(rules) && Object.isFrozen(rules.allowed) && Object.isFrozen(rules.denied),
    );
    assert.equal(decision(rules, "api.github.com"), "deny");
    for (const [host, port, expected] of [
      ["GITHUB.COM.", 443, "allow"],
      ["sub.github.com", 80, "allow"],
      ["github.com", 8443, "allow"],
      ["github.com", 22, "deny"],
      ["notgithub.com", 443, "deny"],
      ["evil.example", 443, "deny"],
    ])
      assert.equal(decision(rules, host, port), expected);
    const local = make({ allowedDomains: ["localhost:3000"], deniedDomains: ["localhost:3000"] });
    assert.equal(decision(local, "localhost", 3000), "deny");
    const explicitLocal = make({ allowedDomains: ["localhost:3000"] });
    assert.equal(decision(explicitLocal, "localhost", 3000), "allow");
    assert.equal(decision(explicitLocal, "localhost", 3000, 3000), "deny");
    const publicPolicy = make({ allowedDomains: ["downloads.example"] });
    assert.equal(
      policy.decideNetworkAddress(publicPolicy, "downloads.example", 443, "8.8.8.8").decision,
      "allow",
    );
    for (const address of ["127.0.0.1", "169.254.169.254", "::ffff:127.0.0.1"])
      assert.equal(
        policy.decideNetworkAddress(publicPolicy, "downloads.example", 443, address).decision,
        "deny",
      );
    for (const address of [
      "fd00:ec2::254",
      "169.254.169.254",
      "100.100.100.200",
      "::ffff:169.254.169.254",
    ]) {
      const authority = address.includes(":") ? `[${address}]:443` : `${address}:443`;
      const metadata = make({ allowedDomains: [authority] });
      assert.equal(policy.decideNetworkAddress(metadata, address, 443, address).decision, "deny");
    }
    for (const rule of [
      "https://github.com",
      "user@github.com",
      "github.com/path",
      "*.github.com",
      "github.com:0",
      "github.com:65536",
      "github.com:1.5",
      "github.com..",
      "[fe80::1%lo]:443",
    ])
      assert.throws(() => policy.normalizeNetworkRule(rule));
    assert.throws(() => make({ allowedDomains: Array(257).fill("github.com") }));
    assert.throws(() => make({ allowedDomains: ["a".repeat(1025)] }));
    const long = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(60)].join(".");
    assert.throws(() =>
      make({ allowedDomains: Array(256).fill(long), deniedDomains: Array(8).fill(long) }),
    );
    assert.throws(() => make({ mode: "full", allowedDomains: ["github.com"] }));

    const path = "/network-policy/config.toml";
    for (const [text, mode, expected] of [
      ["", undefined, []],
      ["[sandbox.network]", "off", []],
      ['[sandbox.network]\nmode="proxy"', "proxy", []],
      ['[sandbox.network]\nmode="full"', "full", []],
      ['[sandbox.network]\nmode="off"\nallowed_domains=["github.com"]', "off", ["github.com"]],
    ]) {
      ports.setConfig(text);
      const loaded = await config.loadUserConfig(path);
      assert.equal(loaded.sandboxNetwork?.mode, mode);
      if (mode) assert.deepEqual(Array.from(loaded.sandboxNetwork.allowed_domains), expected);
    }
    for (const text of [
      '[sandbox.network]\nmode="full"\nallowed_domains=["github.com"]',
      '[sandbox.network]\nmode="full"\ndenied_domains=["evil.example"]',
      '[sandbox.network]\nmode="proxy"\nallowed_domains=["*.github.com"]',
    ]) {
      ports.setConfig(text);
      await assert.rejects(
        config.loadUserConfig(path),
        text.includes('mode="full"') ? /清空列表或改用proxy/ : undefined,
      );
    }
    assert.equal(ports.state.fs.length, 8);
    assert.deepEqual(ports.state.platform, []);
  });
});

test("DDD27 S1 B actual OS dispatch rejects legacy proxy env before native IO", async () => {
  await withNetworkPolicySource(async ({ ports, load }) => {
    const actual = await load("packages/core/src/sandbox/execute.ts");
    let guards = 0,
      bounds = 0,
      drains = 0;
    const base = {
      command: "echo finite-fixture",
      workspaceRoot: "/network-policy/workspace",
      tempRoot: "/network-policy/temp",
      mode: "read-only",
      bwrapPath: "/network-policy/bwrap",
      beforeSpawn: () => guards++,
    };
    for (const platform of ["linux", "darwin", "win32"]) {
      for (const proxyEnv of [{}, { HTTPS_PROXY: "http://127.0.0.1:3000", NO_PROXY: "*" }]) {
        let bound;
        const resource = {
          directory: base.tempRoot,
          bind(physical) {
            assert.equal(bound, undefined);
            assert.equal(typeof physical.stop, "function");
            assert.equal(typeof physical.drain, "function");
            bound = physical;
            bounds++;
          },
          async drain() {
            assert.ok(bound);
            await bound.drain();
            drains++;
          },
        };
        const options = { ...base, platform, proxyEnv, resource };
        const resolved = actual.resolvePlatformArgv(options);
        assert.equal(resolved.kind, "unavailable");
        assert.equal(resolved.reason, "network-isolation-unavailable");
        const result = await actual.executeSandboxed(options);
        assert.equal(result.outcome, "failed");
        assert.equal(result.unavailableReason, "network-isolation-unavailable");
        assert.equal(result.exitCode, null);
        assert.equal(result.isError, true);
      }
    }
    assert.equal(guards, 0);
    assert.equal(bounds, 6);
    assert.equal(drains, 6);
    assert.deepEqual(ports.state.fs, []);
    assert.deepEqual(ports.state.platform, []);
    assert.equal(ports.state.spawn, 0);
    // This is an already prepared layout. These calls describe argv; none uses executeSandboxed.
    let layoutChecks = 0;
    const layout = Object.freeze({
      linkedProtectedNames: [],
      missingRoots: [],
      writableRoots: [base.workspaceRoot],
      readOnlyRoots: [],
      assertCurrent: () => layoutChecks++,
    });
    const linux = actual.resolvePlatformArgv({ ...base, platform: "linux", layout });
    assert.equal(linux.kind, "ready");
    assert.equal(linux.native, "linux");
    assert.ok(linux.args.includes("--unshare-net"));
    const mac = actual.resolvePlatformArgv({ ...base, platform: "darwin", layout });
    assert.equal(mac.kind, "ready");
    assert.doesNotMatch(mac.args.join("\n"), /\(allow network-(?:outbound|inbound|bind)/);
    const windows = actual.resolvePlatformArgv({ ...base, platform: "win32", layout });
    // The legacy Windows runner returned unavailable. Current plans defer authentication and
    // execution to the native broker. A ready description conveys neither a proof nor a dispatch.
    assert.equal(windows.kind, "ready");
    assert.equal(windows.native, "win32");
    assert.equal(windows.layout, layout);
    assert.equal(windows.file, "");
    assert.equal(windows.args.length, 0);
    assert.equal(layoutChecks, 3);
    assert.equal(guards, 0);
    assert.equal(ports.state.spawn, 0);
    assert.deepEqual(ports.state.fs, [
      "/proc/version",
      "/proc/version",
      "/run",
      "/run",
      "/run/WSL",
      "/usr/bin/sandbox-exec",
    ]);
    assert.deepEqual(ports.state.platform, [
      "bwrap-installation-fact",
      "optional-macos-tree-absent",
    ]);
  });
});
