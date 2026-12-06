// DDD16 S2: dangerous text is classification data only; there is no execution endpoint.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD16 explicit rules cannot bypass existing dangerous-command restrictions", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const allowed = new Set(
    [
      "sandbox/policy-manager",
      "sandbox/execpolicy",
      "sandbox/dangerous",
      "sandbox/parse-command",
      "sandbox/git-command",
      "ant/worker-policy",
      "ant/permission",
      "ant/safe-command",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const fsURL = "codant:policy-precedence:fs";
  const state = { loaded: new Set(), denied: 0 };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === fsURL) return { url: fsURL, shortCircuit: true };
      if (allowed.has(context.parentURL)) {
        if (specifier === "node:fs/promises") return { url: fsURL, shortCircuit: true };
        if (specifier === "node:path") return nextResolve(specifier, context);
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        state.denied++;
        throw new Error("Unaudited precedence import: " + specifier);
      }
      if (context.parentURL === fsURL) throw new Error("Substitute imports are forbidden");
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === fsURL)
        return {
          format: "module",
          shortCircuit: true,
          source: `export let calls=0;
          const deny=()=>{calls++; throw new Error("Filesystem is forbidden in the precedence fixture");};
          export const readFile=deny, appendFile=deny, mkdir=deny;`,
        };
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited precedence source: " + url);
      state.loaded.add(url);
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
      };
    },
  });
  try {
    const { ExecPolicyManager, parseRulesDsl } = await import(
      new URL("sandbox/policy-manager.ts", core)
    );
    const { isDangerousCommand, isDangerousGitCommand } = await import(
      new URL("sandbox/dangerous.ts", core)
    );
    const { checkBashCommandPolicy } = await import(new URL("ant/worker-policy.ts", core));
    const fsGuard = await import(fsURL);
    const rule = (tokens, decision, justification) =>
      `prefix_rule(${JSON.stringify(tokens)}, decision=${JSON.stringify(decision)}, justification=${JSON.stringify(justification)})`;
    function manager(lines) {
      const policy = new ExecPolicyManager();
      policy.mergeOverlay(parseRulesDsl(lines.join("\n")));
      return policy;
    }
    const general = [
      ["node", "-e", "0"],
      ["curl", "https://fixture.invalid"],
    ];
    const git = ["git", "push", "--mirror"];

    await t.test("allow and prompt cannot override either existing dangerous detector", () => {
      for (const argv of general) assert.equal(isDangerousCommand(argv), true);
      assert.equal(isDangerousCommand(git), true); // Both entry points now share Git classification.
      assert.equal(isDangerousGitCommand(git), true);
      for (const decision of ["allow", "prompt"])
        for (const argv of [...general, git]) {
          const policy = manager([rule([argv[0]], decision, "fixture rule")]);
          const verdict = policy.checkArgv(argv, "full");
          assert.equal(verdict.decision, "forbidden");
          assert.equal(verdict.requiresApproval, undefined);
          assert.equal(
            verdict.reason,
            `${argv === git ? "危险 git 子命令" : "危险命令"}：${argv.join(" ")}`,
          );
        }
    });

    await t.test(
      "preserves ordinary rules, explicit forbidden explanation and composite parsing",
      () => {
        for (const decision of ["allow", "prompt"]) {
          const policy = manager([rule(["echo"], decision, "ordinary fixture reason")]);
          assert.deepEqual(policy.checkArgv(["echo", "fixture"], "full"), {
            decision,
            reason: "ordinary fixture reason",
            requiresApproval: decision === "prompt",
          });
        }
        const explicit = manager([rule(["node"], "forbidden", "explicit forbidden reason")]);
        assert.deepEqual(explicit.checkArgv(general[0], "full"), {
          decision: "forbidden",
          reason: "explicit forbidden reason",
          requiresApproval: false,
        });
        const combined = manager([
          rule(["echo"], "allow", "ordinary fixture"),
          rule(["git"], "allow", "git fixture"),
        ]);
        assert.equal(
          combined.checkCommand("echo fixture && git push --mirror", "full").decision,
          "forbidden",
        );
        assert.equal(combined.checkCommand("echo 'unclosed", "full").decision, "prompt");
        const fallback = new ExecPolicyManager();
        assert.equal(fallback.checkCommand("fixture-tool", "full").decision, "allow");
        assert.equal(fallback.checkCommand("fixture-tool", "auto").decision, "prompt");
      },
    );

    await t.test(
      "actual worker policy refuses before approval even with a cached session grant",
      async () => {
        for (const decision of ["allow", "prompt"])
          for (const command of ["node -e 0", "git push --mirror"]) {
            const program = command.split(" ")[0];
            const policy = manager([rule([program], decision, "fixture rule")]);
            const grants = new Set([`bash:${command}`, "existing-fixture-grant"]);
            const before = [...grants];
            let approvals = 0;
            const result = await checkBashCommandPolicy(command, {
              mode: "full",
              policy,
              sessionApproved: grants,
              approvalHandler: async () => {
                approvals++;
                return "denied";
              },
            });
            assert.match(result, /^命令被安全策略拒绝：危险/);
            assert.equal(approvals, 0);
            assert.deepEqual([...grants], before);
          }
      },
    );
    assert.equal(fsGuard.calls, 0);
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    hook.deregister();
  }
});
