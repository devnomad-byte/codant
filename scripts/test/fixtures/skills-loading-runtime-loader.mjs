import { compilerEntry, fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import { selectSkillsSource } from "./skills-source-selection.mjs";
import { installCurrentSkillPorts } from "./skills-current-ports.mjs";
// DDD22 S4 NEW: real Worker + tools + resource leaves; no business IO outside finite ports.
import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { finiteLoadingFiles, dataRoot } from "./skills-loading-fs.mjs";
export { dataRoot, workspaceRoot, projectRoot, userRoot } from "./skills-loading-fs.mjs";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repository = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const yamlRoot = new URL(fixtureDependencyRoot("yaml").href);
const zodRoot = new URL(fixtureDependencyRoot("zod").href);
import { installLoadingPorts } from "./skills-loading-ports.mjs";
export const productionPins = Object.freeze({
  "packages/core/src/skills/model.ts":
    "e48d303c93f3d1640d61963b885247f98f81b2c7a2e82642c234a3e311569a67",
  "packages/core/src/skills/parser.ts":
    "9257a512fd11b15a00a128c9a764b0b0cf23eaec5b086e1f453807a9252ddb07",
  "packages/core/src/skills/read.ts":
    "3b25f3222d6ea861ac652f59a79b9009f9137d72d58921b5485b917bad425df3",
  "packages/core/src/skills/discovery.ts":
    "ebf0a9b1fc73727c3a84391ec1f6a35c6f0a9698b392a3a5691019eb2af4c4bf",
  "packages/core/src/skills/inject.ts":
    "dc70e3c86a442d00f2af98e7b73175caa3d81769c59e6f064c6fb49c9d9fe4b7",
  "packages/core/src/skills/builtin.ts":
    "277a88b79dc2f9c7e9c5a046183f9ce6a430fdd7e4d234ec37c460caa9cfdc02",
  "packages/core/src/skills/matcher.ts":
    "38f02f1d7391cd889c17b00d67cca8e8be5de3427213f82c0bbcbef81bb565e4",
  "packages/core/src/skills/execution.ts":
    "7910fa7c4a5828ad3263cc8b91cb9128db2d90bb09aaa27ec48ceab32fbfa203",
  "packages/core/src/skills/skill-tools.ts":
    "22408d56e46aff8dc05cf39fba581418f8fd17934e284a9521842e591950a102",
  "packages/core/src/skills/resource.ts":
    "9ff3d074b1392ca293aaaf9132ac5ad7ff42f15ac49ac7fab3b4f1188be06d57",
  "packages/core/src/platform.ts":
    "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
  "packages/core/src/ant/tool-read.ts":
    "ee6dc541588de2dde809fd63d860b01346238b62dfd253079072eb73d37a5423",
  "packages/core/src/ant/file-version.ts":
    "6d0b6d73025a611605f590a9566c84db8e8a802937508fbdb3f0f4d492b73b6a",
  "packages/core/src/ant/worker.ts":
    "bb272abc6a44b6d1a81311680c4c3e7a33dfba2053275959775d6a200e71cc1a",
  "packages/core/src/ant/worker-message.ts":
    "f29dca5e1784d0eafb102f3316f6528ef0181bbf81ff3b71469a5a6735e7c837",
  "packages/core/src/ant/worker-task.ts":
    "8f074f7f7f099770c68379759f77917859c6d76e87e6d402b197c2ab3071e81f",
  "packages/core/src/ant/worker-role.ts":
    "ba871bc8d43935abb5ae14e86750e2554214a293644c6db5d7d41715d17dd4c0",
  "packages/core/src/ant/scout.ts":
    "23ca2e72774af7d788f33730187045a85a87cfc9e465fbb12afe45dfa7f559ca",
  "packages/core/src/ant/execution-lease.ts":
    "f0cffe0421b88807f9514fb86e3fe9851a46178b6e2fbfbd221c451726fad4a0",
  "packages/core/src/ant/events.ts":
    "af542468a5ebf4d5a76cd92266a1daa380c357986550385ed4b60e8f84af0113",
  "packages/core/src/ant/interrupt.ts":
    "faa005f4b01a2959ba0bf51e9ddd7d04f594a5320814a3bccdafc0a98fd8b710",
  "packages/core/src/ant/model-step.ts":
    "36a0e3098f903c19eb4e055b3b4205e0647ba81b88143276e157caa1228a7553",
  "packages/core/src/ant/memory-tools.ts":
    "b609cc9eefe21466d0758a4d5d9f120eae2015fe8d21e85260675b77e3508b8d",
  "packages/core/src/ant/tool-step.ts":
    "e881dc996ddc72314413f84849d25eddaa7078d410b7e5e080cfddafb643ed29",
  "packages/core/src/ant/context-budget.ts":
    "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "packages/core/src/ant/permission.ts":
    "a90eff0dc6571fdcb3f334e5e56a998178af59928d61f6bb21a907ced2e22e6d",
  "packages/core/src/ant/safe-command.ts":
    "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "packages/core/src/ant/caste.ts":
    "5f15050991cfb576ecd42b4c3d657c51756938aaec4b26511eb6b065b26dcf14",
  "packages/core/src/ant/worker-tool-specs.ts":
    "1e6ce5d3e1b30c9db96decbdd18af816077ce587a5202c3dbad654fc3d9af865",
  "packages/core/src/ant/plan.ts":
    "ee6863820dbcdf6aafcc26f6d18a7ad892622b2c32b96d3705a966799b29b244",
  "packages/core/src/bus/signals.ts":
    "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "packages/core/src/model/types.ts":
    "692b161214d9cb4615d09ba9dcc979119d870a2987ef04d162402e7c6726633c",
  "packages/core/src/model/native-search.ts":
    "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  "packages/core/src/context/request-view.ts":
    "a20ccf28dd0cb147a1cbcf3cae7e58cdeeace79fc9e4b2f8ab1db01da3c29f49",
  "packages/core/src/context/history-view.ts":
    "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "packages/core/src/context/estimate.ts":
    "0903380ae6cdb4b3d94fc3201d9eb9dc8334c0add3134cb3db2ad2e10369d12c",
  "packages/core/src/context/ant-mail-context.ts":
    "6d8b7577cfa829d08b2235aa1fee80e1a5c25e31e49c83172816cab7b2b0dcde",
  "packages/core/src/context/write-domain-context.ts":
    "6f7ffc6107b1ed25e3a35b13af7a43d2eaf3c915c3daa622938a0a7b2e207be2",
  "packages/core/src/context/native-search-schema.ts":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "packages/core/src/context/skill-context.ts":
    "2902183a16bcd96ef9dace28c331e7bccef4b9474a4e08402e4c9c2335e1df63",
  "packages/core/src/ant/worker-tool-execution.ts":
    "bdeed7288050253911c29ca5d5621bd7b6557b37beb67b28b375bbf4da37ed7b",
  "packages/core/src/ant/mcp-round.ts":
    "9be0f5c48d06826fb1abcb58880b93282751351b858f1c769fca56e73a2b5e5a",
  "packages/core/src/ant/mcp-audit.ts":
    "b598f9311a4b9dd719fc6f668e024da0bde30b0824e84ed2b1b7b9755fa247c1",
  "packages/core/src/context/mcp-context.ts":
    "646cdd1e393fd08510348ad41723b938aef45da29a9343b511fc21dc71984d35",
  "packages/core/src/mcp/protocol.ts":
    "7c6de7aa789abd6fee8d97253735adc30a7e28124925b1758b34a39e6192a406",
  "packages/core/src/mcp/redaction.ts":
    "bccfe7ce42e604ce52bdf12d66900c2c16f023cf25dee867d83136b64eb45a88",
  "packages/core/src/mcp/result-view.ts":
    "25386bc1e793782331daa06243549140fe376cd3768fa7273bc3e59675a94db8",
  "packages/core/src/mcp/user-config.ts":
    "8362bbb71a3359245fd8f900552dbc47e147e27370f5d291b7892e6d694e475c",
  "packages/core/src/mcp/http-headers.ts":
    "84ddaa084bf4239aaea1f2c8c57d9aeb353c0a7873093087703e61762503dede",
  "packages/core/src/mcp/request-error.ts":
    "b8c8e1688f0db396fa74e23ed3ff61268cb34cccbd00b2f0f6709a761b521c24",
  "packages/core/src/skills/publication-state.ts":
    "6beaca7a9b3fec613fbb0e1593d8ac5af52b1f418792e34efcfe05bb8638194f",
  "packages/core/src/skills/package-tools.ts":
    "093a5a402f18b98d82f5ddda30becab5adea03dd908c6521cc03fe840e0d1f23",
  "packages/core/src/ant/image-files.ts":
    "b487d5c8d7f1312c5a01cc6d66afde7ad589fec6900844f8c241d2142259af62",
  "packages/core/src/ant/session-history.ts":
    "3e5ed0de00b661f7f27cf466c92642d9101fc05ef23ea533ee1fc0207809168e",
  "packages/core/src/ant/worker-write-authority.ts":
    "53b325ea7d5412324c93f12746bc05bf8d5696b394060140b5dacd9ad50461b1",
  "packages/core/src/ant/worker-execution-root.ts":
    "0989d04a7530622d1a0aae42ac6798b880764f3af88ea722faf2c4f7bf33a29c",
  "packages/core/src/ant/worker-lifecycle-hooks.ts":
    "25c2132fe75cd8bf17d38aec3196e9f2bacb478ced8056bb0e23ab16680ddffa",
  "packages/core/src/ant/worker-turn-hooks.ts":
    "80e931bac3d9187c648448051401312a98c73916ba5c0f2fda57aedb94375f77",
  "packages/core/src/ant/image-history.ts":
    "ccc6edc3e5757ddb1931f5b890dcebafe6e4679241c40dd7fa004ce0cba4f7eb",
  "packages/core/src/ant/mcp-image-history.ts":
    "f052e9456a60021d84b3717937bbe83feb8d21ef2e8c2bfc48cae95918098dcb",
  "packages/core/src/ant/plan-audit.ts":
    "3e3f82a06be99c6ffaaa1f3abd722cb2509e91c94f316e8369148245f8f10e69",
  "packages/core/src/ant/history-manager.ts":
    "189e85889e97b95d3c2c97ac84ae17dbc573a37910b222bb47ca8823353b235f",
  "packages/core/src/ant/session-user-files-consumer.ts":
    "7648e24c101eb4061d03862f94e888de420e77d3f52b8bc5cb5507b4a83bc0ce",
  "packages/core/src/context/user-file-status.ts":
    "65137ea8604cd7c7103188e95a14215ad539c4138bb4f1b424e2033989065f06",
  "packages/core/src/ant/session-init-owner.ts":
    "2c8ac2624391f6888f890ac4179b0a631ac46a28bf545d5199145c4adebc37c5",
  "packages/core/src/ant/session-init-tools.ts":
    "07ffccd3e36ddd08ced5e75fabc50cf9b84175bd7c8fe3dd4414e253685e0085",
  "packages/core/src/ant/task-context.ts":
    "16494fe7e21f5c8699c97576e072da31f803f02c9d526d234c2bd43801d24db4",
  "packages/core/src/ant/collaboration.ts":
    "b0036c78c9c8c24dcb059e4acade08d5c78f60623441676fc4adf1dd2d6d10b3",
  "packages/core/src/context/git-context.ts":
    "dc6b79aeb83772e38f5a652d2780185869fefdb816ac6a319feca76498a663ae",
  "packages/core/src/context/skill-package-context.ts":
    "00c3a4f482ccda8a2a8cb76e1c10d8725158af91baf9e3a95fb4d9705dbcb22b",
  "packages/core/src/context/user-file-view.ts":
    "0db62619a3b289dd10ca8b0f2045e9f39a66cb74cd35bd35d0a66d010349288f",
  "packages/core/src/context/user-file-projection.ts":
    "4a81ec11bc2cf35a3a8cf4a10e6e3936e3c5ee4ab0b4d0e21773b8a56f5e15ed",
  "packages/core/src/ant/worker-read-only.ts":
    "bb2aa2182c7cca0331ec0c08b09e2d23da8092d42d5af3ea6e4081c27042cba8",
  "packages/core/src/ant/plan-updates.ts":
    "52e66aaacd1d17f2d0295873b0049f7859250e99b29d427c986fa5a6476f8c96",
  "packages/core/src/ant/worker-tool-observations.ts":
    "f1e46d697645fc860e9842c8d9e36e5b6fb1722d34f12c50d65c34b316684bdb",
  "packages/core/src/ant/worker-hook-payload.ts":
    "a1136bcba5ef4d42289304058e91063915460876245df0fe129471c0be25986a",
  "packages/core/src/model/capacity-config.ts":
    "c9dc0692b0470aba0dee1f17b74f6da8601691b8f8c6bf3692780da8f9cd1e04",
  "packages/core/src/skills/bundle-read.ts":
    "1b1ce7e1a7ec4c528e1d03b96303e1c05ae3c3c516d53f83e987533e786f1e7b",
  "packages/core/src/skills/bundle-modes.ts":
    "511e0d94e0fc0253a9683ce07b04fa80871788f6a1737ac9f2e8f41ef8b773d1",
  "packages/core/src/skills/bundle.ts":
    "18808f0287959d0e08dc525c6d04aff738a8b0c483a7932e590b2d26e56dd3d9",
  "packages/core/src/skills/github-package.ts":
    "3fc041618af72b51f66ee0cba68416cfc1073e63f0a65fe095e0ca13ca812ee1",
  "packages/core/src/model/image.ts":
    "624d40f7161df53b2fb5c4b47304ddab2ce587af0d0c0f922061142cdc547cc0",
  "packages/core/src/context/image-reference-schema.ts":
    "7778299d8cbc15a91e55c332d83605990dd46b73c158ed36807a8e37cd262a89",
  "packages/core/src/model/image-validation.ts":
    "487bb32823d304d7bf2ac6b945188a86d1a955d9f20f7c18aaf28a3b1e60cb80",
  "packages/core/src/ant/session-history-identity.ts":
    "e63e742e34ffd64f763fa8b906b16e5871e4027fc12e7c6c3b631bb2146c57ac",
  "packages/core/src/context/user-file-history.ts":
    "bf991525510a9333cc5444885750095822008cae4ff44dc3fd00467a666fd3e7",
  "packages/core/src/context/task-context-schema.ts":
    "9196d8524ff9b5bd51c2a9119b271a334d943c8e01bd1f5c966897e04e5de33f",
  "packages/core/src/context/collaboration-tool-schema.ts":
    "11fe516c901969589d28daec4d3bfd8552cf9772472a925d3cbe5577bdab7e05",
  "packages/core/src/context/file-attachment-schema.ts":
    "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  "packages/core/src/context/plan-fact-schema.ts":
    "e703a2c708c6154cd4c519201bf4cb3b8aab15a7b3e66b13000b750402d6b87b",
  "packages/core/src/context/plan-confirmation.ts":
    "ca302d837de961953f940854854c4410c3ede6b63321acd4021d39300b1ca5fc",
  "packages/core/src/model/model-endpoint.ts":
    "368446cfd00796207a3ea19fee0efe01b65103ce715c24bd3b7c6ed84bcceeaf",
});
const fixturePins = {
  "./skills-runtime-fs.mjs": "91154ec9a5640ba01d42c77cde9b87d1281fe3d77bcbceda63774ce2390888b9",
  "./skills-loading-fs.mjs": "669fe18db5b1247f113625ceb80b129eeef83e8c3a390596572f899add01ebad",
  "./skills-loading-ports.mjs": "1377464035fa4fb6698d39c14437736f8ae164ec6691bcf7d4a49ae2e66ec9ca",
  "./skills-source-selection.mjs":
    "d0294976dff5d68980a500f960119fc831b37fec61a24bdeb36dd308b9092c16",
  "./skills-current-ports.mjs": "0d6e8ea14804272c8516e0feece492562995e416be29b25ba4f88c2685e1f5f7",
};

function parserDependencies(context, deny) {
  const manifestBytes = readFileSync(new URL("../yaml-2.9.1-extracted.json", yamlRoot));
  assert.equal(
    hash(manifestBytes),
    "1e910fbf1ea4c8ef88c826787a8ff8ab745bd232cfbec3d40c45bf7eb3aba8d1",
  );
  const manifest = JSON.parse(manifestBytes),
    yamlCode = new Map(),
    yamlModules = new Map();
  assert.equal(manifest.version, "2.9.1");
  assert.equal(manifest.fileCount, 233);
  assert.equal(manifest.manifest.length, 233);
  for (const row of manifest.manifest) {
    assert.ok(row.path.startsWith("package/") && !row.path.includes(".."));
    const url = new URL(row.path.slice(8), yamlRoot);
    assert.ok(url.href.startsWith(yamlRoot.href));
    const raw = readFileSync(url);
    assert.equal(raw.length, row.bytes);
    assert.equal(hash(raw), row.sha256);
    if (row.path.startsWith("package/dist/") && row.path.endsWith(".js"))
      yamlCode.set(url.href, raw.toString("utf8"));
  }
  const requireYaml = (identifier) => {
    if (yamlModules.has(identifier)) return yamlModules.get(identifier).exports;
    const source = yamlCode.get(identifier);
    if (source === undefined) return deny("unreviewed YAML module");
    const value = { exports: {} };
    yamlModules.set(identifier, value);
    const require = (specifier) => {
      if (specifier === "process")
        return Object.freeze({ env: Object.freeze({}), emitWarning: () => deny("YAML warning") });
      if (specifier === "buffer") return Object.freeze({ Buffer });
      if (!specifier.startsWith(".")) return deny(`YAML native ${specifier}`);
      return requireYaml(new URL(specifier, identifier).href);
    };
    new Script(`(function(exports,require,module){\n${source}\n})`, {
      filename: identifier,
    }).runInContext(context, { timeout: 1000 })(value.exports, require, value);
    return value.exports;
  };
  const yaml = requireYaml(new URL("dist/index.js", yamlRoot).href),
    zodCode = new Map();
  const readZod = (identifier) => {
    if (zodCode.has(identifier)) return;
    assert.ok(
      identifier.startsWith(zodRoot.href) && identifier.endsWith(".js") && zodCode.size < 128,
    );
    const raw = readFileSync(new URL(identifier), "utf8");
    assert.ok(Buffer.byteLength(raw) < 512 * 1024);
    zodCode.set(identifier, raw);
    for (const match of raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm)) {
      assert.ok(match[1].startsWith("."));
      readZod(new URL(match[1], identifier).href);
    }
  };
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
  readZod(new URL("index.js", zodRoot).href);
  assert.equal(zodCode.size, 95);
  assert.equal(
    hash(
      [...zodCode]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([url, raw]) => url.slice(zodRoot.href.length) + "\0" + hash(raw) + "\n")
        .join(""),
    ),
    "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
  );
  return { yaml, zodCode };
}

export async function createSkillToolFixture() {
  const state = {
    denied: 0,
    loaded: new Set(),
    closed: false,
    timers: new Set(),
    requests: [],
    plans: [],
    events: [],
    hooks: [],
    busCalls: [],
  };
  const deny = (label) => {
    state.denied++;
    throw new Error("S4 denied: " + label);
  };
  const context = createContext(
    {
      Buffer,
      URL,
      TextDecoder,
      AbortController,
      AbortSignal,
      process: Object.freeze({
        platform: process.platform,
        env: Object.freeze({ CODANT_DATA_DIR: dataRoot }),
        stderr: { write: () => deny("diagnostic") },
      }),
      console: Object.freeze({
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      }),
      fetch: () => deny("network"),
      setTimeout: () => deny("timeout"),
      setInterval(callback, duration) {
        assert.equal(duration, 30_000);
        assert.ok(state.timers.size < 8);
        const timer = { callback, unref() {} };
        state.timers.add(timer);
        return timer;
      },
      clearInterval(timer) {
        state.timers.delete(timer);
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const RealmError = new Script("Error").runInContext(context);
  const fs = finiteLoadingFiles(deny, (code) => Object.assign(new RealmError(code), { code }));
  for (const [relative, pin] of Object.entries(fixturePins))
    assert.equal(hash(readFileSync(new URL(relative, import.meta.url))), pin, relative);
  const sources = new Map(),
    modules = new Map(),
    ports = new Map(),
    owners = new Set(),
    pending = new Set(),
    controllers = new Set();
  assert.equal(hash(readFileSync(compiler)), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  const previous = new Map();
  try {
    for (const key of ["writeFile", "deleteFile", "createDirectory"]) {
      previous.set(key, ts.sys[key]);
      ts.sys[key] = () => deny("compiler " + key);
    }
    for (const [relative, pin] of Object.entries(productionPins)) {
      const url = new URL(relative, repository),
        raw = readFileSync(url, "utf8");
      assert.equal(hash(raw), pin, relative);
      const result = ts.transpileModule(selectSkillsSource(ts, relative, raw), {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      assert.equal(
        result.diagnostics?.filter((entry) => entry.category === ts.DiagnosticCategory.Error)
          .length ?? 0,
        0,
      );
      sources.set(url.href, result.outputText);
    }
  } finally {
    for (const [key, value] of previous) ts.sys[key] = value;
  }
  const { yaml, zodCode } = parserDependencies(context, deny);
  for (const [name, values] of [
    ["node:fs/promises", fs.fs],
    ["node:path", { ...path }],
    ["node:crypto", { createHash, createHmac, timingSafeEqual, randomUUID }],
    ["node:string_decoder", { StringDecoder }],
    ["node:os", { homedir: () => deny("homedir") }],
    ["yaml", yaml],
  ])
    ports.set(name, values);
  const replace = (relative, values) => {
    assert.ok(
      !Object.hasOwn(productionPins, relative),
      "Real tested source must not be replaced: " + relative,
    );
    ports.set(new URL(relative, repository).href, values);
  };
  const actuators = installLoadingPorts({ state, deny, replace, RealmError });
  installCurrentSkillPorts({ replace, deny, RealmError });
  const unitFor = (identifier) => {
    if (modules.has(identifier)) return modules.get(identifier);
    let unit;
    if (ports.has(identifier)) {
      const values = ports.get(identifier);
      unit = new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier },
      );
    } else {
      const code = sources.get(identifier) ?? zodCode.get(identifier);
      if (code === undefined) return deny("module " + identifier);
      if (sources.has(identifier)) state.loaded.add(identifier.slice(repository.href.length));
      unit = new SourceTextModule(code, {
        context,
        identifier,
        importModuleDynamically: () => deny("dynamic import"),
      });
    }
    modules.set(identifier, unit);
    return unit;
  };
  const link = (specifier, parent) => {
    if (ports.has(specifier)) return unitFor(specifier);
    if (specifier === "zod") return unitFor(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      let identifier = new URL(specifier, parent.identifier).href;
      if (sources.has(parent.identifier)) identifier = identifier.replace(/\.js$/, ".ts");
      return unitFor(identifier);
    }
    return deny("import " + specifier);
  };
  const load = async (name) => {
    const relative = "packages/core/src/" + name + ".ts";
    assert.ok(Object.hasOwn(productionPins, relative));
    const unit = unitFor(new URL(relative, repository).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    return unit.namespace;
  };
  const worker = await load("ant/worker"),
    toolExecution = await load("ant/worker-tool-execution");
  const execution = await load("skills/execution"),
    skillTools = await load("skills/skill-tools");
  const reads = await load("ant/tool-read"),
    scout = await load("ant/scout");
  const skillContext = await load("context/skill-context"),
    request = await load("context/request-view");
  const estimate = await load("context/estimate");
  const authority = await load("ant/worker-write-authority");
  return {
    state,
    fs,
    ...actuators,
    worker,
    toolExecution,
    execution,
    skillTools,
    reads,
    scout,
    skillContext,
    request,
    estimate,
    authority,
    deny,
    hash,
    load,
    error: (message) => new RealmError(message),
    owner() {
      const owner = new reads.ToolReadOwner();
      owners.add(owner);
      return owner;
    },
    controller() {
      const value = new AbortController();
      controllers.add(value);
      return value;
    },
    own(promise) {
      pending.add(promise);
      void promise.then(
        () => pending.delete(promise),
        () => pending.delete(promise),
      );
      return promise;
    },
    async close() {
      const failures = [];
      actuators.release();
      fs.onIO(undefined);
      for (const controller of controllers) controller.abort(new RealmError("fixture closing"));
      await Promise.allSettled([...pending]);
      fs.clearCloseFaults();
      for (const owner of owners) {
        try {
          failures.push(...(await owner.drain()));
        } catch (error) {
          failures.push(error);
        }
      }
      for (const check of [
        () => fs.assertSettled(),
        () => assert.equal(state.denied, 0),
        () => assert.equal(state.timers.size, 0),
        () => assert.equal(pending.size, 0),
        () => assert.equal(state.plans.length, 0),
        () => assert.deepEqual([...state.loaded].sort(), Object.keys(productionPins).sort()),
      ]) {
        try {
          check();
        } catch (error) {
          failures.push(error);
        }
      }
      state.closed = true;
      if (failures.length)
        throw new AggregateError(failures, "S4 original resource owners did not settle");
    },
  };
}
