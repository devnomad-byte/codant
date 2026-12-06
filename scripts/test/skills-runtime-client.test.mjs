// Actual CLI getter -> shared reader -> real Connection/provider; two protocol-only consumers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createSkillsRuntimeFixture,
  workspaceRoot,
  dataRoot,
} from "./fixtures/skills-runtime-loader.mjs";

test(
  "DDD22 S3: three clients share bounded typed skill operations and exact negotiation",
  { timeout: 20_000 },
  async () => {
    const h = await createSkillsRuntimeFixture();
    let primary;
    try {
      const name = "client-proof";
      h.fs.addSkill("project", name, `---\nname: ${name}\ndescription: Client proof\n---\nbody\n`);
      const provider = h.service(
        new h.provider.ScoutSkills(
          { enabled: true, implicit: false, maxActive: 4, disabled: [] },
          {
            readResources: h.owner(),
            signal: new AbortController().signal,
            dataDirectory: dataRoot,
          },
        ),
      );
      const { acceptConnection } = await h.load("packages/api/src/connection.ts");
      const { TuiDaemonClient } = await h.load("packages/cli/src/tui/connection.ts");
      const wire = h.connectionPorts.runtime(provider),
        server = h.connectionPorts.socket();
      acceptConnection(server, "fixture-instance", {
        bus: {},
        modelClient: {},
        scoutRuntime: wire.owner,
        taskQueries: wire.queries,
      });
      const transport = h.connectionPorts.prepareClient(server),
        client = new TuiDaemonClient("fixture://skills");
      h.connectionPorts.trackClient(client);
      await client.connect();
      await client.initialize();
      await client.busSubscribe();
      assert.equal(client.connected, true);
      assert.equal(client.supportsSubmissions, true);
      assert.equal(transport.frames[0].params.protocolVersion, "0.14");
      const actualReader = client.skills,
        page = await actualReader.catalog({ workspaceRoot });
      const row = page.data.find((item) => item.kind === "skill" && item.name === name);
      assert.equal(row.status, "active");
      assert.equal(
        (
          await actualReader.set({
            workspaceRoot,
            name,
            recordId: row.recordId,
            version: page.version,
            enabled: false,
          })
        ).ok,
        true,
      );
      assert.equal(provider.executionConfig.disabled.includes(name), true);
      assert.equal(
        (await client.skillsList(workspaceRoot)).skills.find((item) => item.name === name).enabled,
        false,
      );
      assert.equal((await client.skillsToggle(name, true)).ok, true);
      const api = await h.load("packages/api/src/skill-client.ts"),
        ui = await h.load("packages/ui/src/index.ts"),
        sdk = await h.load("packages/sdk/src/index.ts");
      assert.equal(ui.createSkillClient, api.createSkillClient);
      assert.equal(sdk.createSkillClient, api.createSkillClient);
      for (const adapter of [ui, sdk]) {
        const reader = adapter.createSkillClient({
          call: client.call.bind(client),
          supported: true,
          isCurrent: () => client.connected,
        });
        assert.equal((await reader.catalog({ workspaceRoot })).complete, true);
      }

      const { negotiateSessionProtocol } = await h.load("packages/api/src/session-handshake.ts");
      const versions = [],
        rejection = Object.assign(h.error("explicit unsupported"), { code: -32001 });
      const old = await negotiateSessionProtocol(
        {
          async call(method, params) {
            assert.equal(method, "daemon/initialize");
            versions.push(params.protocolVersion);
            if (params.protocolVersion !== "0.1") throw rejection;
            return {
              protocolVersion: "0.1",
              instanceId: "old",
              serverVersion: "old",
              capabilities: ["bus/subscribe", "skills/list", "skills/toggle"],
            };
          },
        },
        () => true,
        (error) => error === rejection,
      );
      assert.deepEqual(versions, [
        ...Array(16).fill("0.14"),
        "0.13",
        "0.12",
        "0.11",
        "0.10",
        "0.9",
        "0.8",
        "0.7",
        "0.6",
        "0.5",
        "0.4",
        "0.2",
        "0.1",
      ]);
      assert.equal(old.supportsSkills, false);
      for (const outcome of ["timeout", "malformed", "owner"]) {
        let count = 0,
          current = true;
        const call = async () => {
          count++;
          if (outcome === "timeout") throw h.error("timeout");
          if (outcome === "owner") current = false;
          return {};
        };
        await assert.rejects(
          negotiateSessionProtocol(
            { call },
            () => current,
            (error) => error === rejection,
          ),
        );
        assert.equal(count, 1, `${outcome} must never attempt fallback`);
      }
      const partial = await negotiateSessionProtocol(
        {
          async call(_method, params) {
            if (params.protocolVersion !== "0.11") throw rejection;
            return {
              protocolVersion: "0.11",
              instanceId: "partial",
              serverVersion: "v",
              capabilities: ["skills/catalog"],
            };
          },
        },
        () => true,
        (error) => error === rejection,
      );
      assert.equal(partial.supportsSkills, false, "both new capabilities are required");
      let calls = 0,
        current = true;
      const unsupported = api.createSkillClient({
        supported: false,
        isCurrent: () => current,
        call: async () => {
          calls++;
          return { ok: true };
        },
      });
      await assert.rejects(unsupported.catalog({ workspaceRoot }), /0.7/);
      assert.equal(calls, 0);
      assert.equal((await unsupported.legacyToggle(name, false)).ok, true);
      assert.equal(calls, 1);
      const invalid = api.createSkillClient({
        supported: true,
        isCurrent: () => true,
        call: async () => {
          calls++;
          return { ok: false };
        },
      });
      await assert.rejects(
        invalid.set({
          workspaceRoot,
          name,
          recordId: row.recordId,
          version: page.version,
          enabled: false,
        }),
      );
      assert.equal(calls, 2, "a malformed receipt is never retried");
      const late = api.createSkillClient({
        supported: true,
        isCurrent: () => current,
        call: async () => {
          calls++;
          current = false;
          return { ok: true, configVersion: "3" };
        },
      });
      await assert.rejects(
        late.set({
          workspaceRoot,
          name,
          recordId: row.recordId,
          version: page.version,
          enabled: false,
        }),
        /结果未知/,
      );
      assert.equal(calls, 3);

      // Actual CLI captures one socket. A disposed reader cannot silently write through a later one.
      const sent = transport.frames.length;
      client.disconnect();
      await assert.rejects(actualReader.catalog({ workspaceRoot }), /连接已变化/);
      assert.equal(transport.frames.length, sent);
      assert.equal(client.connected, false);
      for (const suffix of ["skill-client.ts", "session-handshake.ts", "skills-protocol.ts"])
        assert.ok([...h.state.loaded].some((value) => value.endsWith(`/api/src/${suffix}`)));
      assert.ok([...h.state.loaded].some((value) => value.endsWith("/cli/src/tui/connection.ts")));
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await h.close();
      } catch (cleanup) {
        if (primary)
          throw new AggregateError([primary, cleanup], "assertion and client settlement failed", {
            cause: primary,
          });
        throw cleanup;
      }
    }
  },
);
