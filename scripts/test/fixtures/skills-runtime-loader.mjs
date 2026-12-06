import { compilerEntry, fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import { installSkillsFeaturePorts } from "./skills-feature-ports.mjs";
import { selectSkillsSource } from "./skills-source-selection.mjs";
import { installCurrentSkillPorts } from "./skills-current-ports.mjs";
// DDD22 S3 NEW. No test registration, native business IO, actuator or real timer.
import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { finiteSkillFiles, dataRoot } from "./skills-runtime-fs.mjs";
import { installWorkerPorts } from "./skills-worker-ports.mjs";
import { installConnectionPorts } from "./skills-connection-ports.mjs";
export {
  dataRoot,
  workspaceRoot,
  worktreeRoot,
  projectRoot,
  userRoot,
} from "./skills-runtime-fs.mjs";

const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repository = new URL("../../../", import.meta.url);
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const yamlRoot = new URL(fixtureDependencyRoot("yaml").href);
const zodRoot = new URL(fixtureDependencyRoot("zod").href);

// Exact ROOT r2 production freeze plus observed unchanged pure leaves.
export const productionPins = Object.freeze({
  "packages/api/src/session-event-protocol.ts":
    "389cd6e3f6bc0854be339ee79668d8ec8b9a23f776a4bdceb4738e3825d4d5c8",
  "packages/api/src/image-input-protocol.ts":
    "a77eb77167d5bf0887b2b03f63c25fbc8b08e47e62afd450648a615e4d917a80",
  "packages/api/src/exec-protocol.ts":
    "ad6cd913867b745838ca48d1e83a0da5feab2a453dc0528ca3c3db7e3c993aa3",
  "packages/api/src/exec-client.ts":
    "c107dabb0ed194e806dc81d63d7139b9dc8dcec07a86c5ae9a7482f7ab89eb5c",
  "packages/api/src/exec-rpc.ts":
    "610a59a30a6ba52bf4446488a8b3a2fba3b1e5d4c2e7dcf30652a42830cb8c64",
  "packages/api/src/session-input-protocol.ts":
    "42eeca7c2af56838d0c7246170526c3f142379c927771a8daa99464d8da3c45d",
  "packages/api/src/session-image-client.ts":
    "d85d5dff5849d567e6b5bc5af45d1853e359312b0a918a3393a94c5c8cf94145",
  "packages/api/src/session-input-rpc.ts":
    "fd2d03dab1b26ae01604598fe93c369b0872a7f42b789804dd2908de4b92ab16",
  "packages/api/src/session-input-transfer.ts":
    "b23072863e22de55f4f237d622ab8c107df56051edf8a5ee03fa944a56438cbc",
  "packages/api/src/network-protocol.ts":
    "91b95250285e7eea763d655a6bf514e51b385ddf891f1429cbe5168620d74016",
  "packages/api/src/network-client.ts":
    "b414088926f8812d39d8224dde2b22fb98dc7a1c172bc81b94238a4099c6b558",
  "packages/api/src/network-query.ts":
    "e234d4602a706ae88ea877e9420fee7b843f5a40765d8ff8f4e983d111896079",
  "packages/api/src/network-rpc.ts":
    "66ee458061a8ab8890757c33b17b370aa4fabdd3fe2d5d6847d9e921630e39e8",
  "packages/api/src/event-redaction.ts":
    "5c9172467f4e0446780db1b560560d5c89c42fa6cccbb8b45d412ae26b12ad4f",
  "packages/cli/src/tui/connection-frame.ts":
    "311e6954e4c2e7b393ef907e8582dda897dad01a8552ed7dbcf9edcb39b5a4cb",
  "packages/core/src/skills/index.ts":
    "c853eaaa8430a07c64f10e1cd70cc8523a14709f43692cb9a18ae7c3195dcb21",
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
  "packages/api/src/scout-skills.ts":
    "d54c26a70618ed8a6415f20129afe63392a0c06e499cc6029fea78a450c53374",
  "packages/api/src/skill-catalog.ts":
    "3f066cc411a20680314ebf119cbc5f6d4a752bb50b08ec7086b72ee11e49c643",
  "packages/api/src/skills-protocol.ts":
    "847301f1b3a6e5d44329f8cd13a8373d8db2c36aa251d276d034f6ebef5d49d4",
  "packages/api/src/connection.ts":
    "992f67c626ea40b57fe6ee58c9640d9a6789daa638e6f3f29cf8c73bcb86c68c",
  "packages/api/src/connection-drain.ts":
    "9c409a2a1a581c362b75411cc465d3187d2d72d0874b044defe3b74b9d24e260",
  "packages/api/src/protocol.ts":
    "9022dc9e4f89b311af01e614ed916794d319e0dff8ac1398a536446e3c7d3567",
  "packages/api/src/protocol-initialization.ts":
    "e0828945c89296aa4dd01b47b485366bc10cbfd2c0090f54e79848dd4ab0e033",
  "packages/api/src/skills-rpc.ts":
    "2d2546b1d74645ce20ceb2706a38f60db742ff1d8be47d12e471a87464167397",
  "packages/api/src/framing.ts": "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  "packages/api/src/session-send-rpc.ts":
    "7a3f5563b5b54d0f616970fe71e89344d211b2866d05a1b973014bdbbc8369bc",
  "packages/api/src/task-query-rpc.ts":
    "75a4d6e965f5f1c2a493db05406d50778a622a9758fd85f5b32bd0b3cb30787e",
  "packages/api/src/memory-rpc.ts":
    "93402777c9c23608e3556cef1a116477a1f7ace7c21b975afc3517dd8534a9c8",
  "packages/api/src/history-rpc.ts":
    "13a1c18211f4fa8da278be6cbe383f66f46c3fc499f3d2c0b9418cf6942079a6",
  "packages/api/src/daemon-lifecycle-rpc.ts":
    "fc767e4865617c44dbc39ffef06d692d1328ccfdfdf9ec90cbf1c9ddba59e5fd",
  "packages/api/src/submission-protocol.ts":
    "d3ec3c99fa4753692c878acef45a5b907ed8236d3144abdb8fb6797065f843ff",
  "packages/api/src/scheduler-protocol.ts":
    "aeb9c8b8a03608d1ea4b95f5e3d17820f6feec94d4e607962d442abd63f6c2dc",
  "packages/api/src/skill-client.ts":
    "ef54e7bec05c0e70cf23b3e0e059157da5427b7c1a5c9b4e83bf447090c46e0c",
  "packages/api/src/session-handshake.ts":
    "3ad743c59d94dd596a7da58693df58142442f7bb548705c19fcb029e3044e1c5",
  "packages/cli/src/tui/connection.ts":
    "c13493cb9fc64e80349b7c1b030a3d541b4d4d1be96855c9cbd2fadd517483e5",
  "packages/cli/src/tui/daemon-handshake.ts":
    "b425ea357ac4fe92221ffb1e76a2cf527c674ebf00d029e0e8767ee61be9098d",
  "packages/cli/src/tui/event-pump.ts":
    "34c55a93e03012c02596f2c89e4dddde239d49a2e5ff14bb8c66c79b05be4877",
  "packages/ui/src/index.ts": "033f13306e05fc7d6a03f0967071ba6f4d0bc9e0ba5047af79113181ac051bd8",
  "packages/sdk/src/index.ts": "033f13306e05fc7d6a03f0967071ba6f4d0bc9e0ba5047af79113181ac051bd8",
  "packages/api/src/mcp-client.ts":
    "d585605fdf858cb3a953247296c59b1c68a84b6e9622e69580698d735b676722",
  "packages/api/src/mcp-protocol.ts":
    "6bc97e5ffa5f8936f33aa8d527e225d010527872a29bb5606f2afc0162883a10",
  "packages/api/src/mcp-query.ts":
    "822ac30d847cdc4c0ccd755bae9ed21c28ccd572e237012a4b459b9eb6527bcd",
  "packages/api/src/mcp-rpc.ts": "397b7d2802499bb9b31ff0a675e0abee68b3f6551e0b5b8171cf0466f983264f",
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
  "packages/core/src/mcp/manager-inspection.ts":
    "34bf7aeb7f18c90b49bca3e243f181f101eb42c3c5f14682016c47aa3ee80b32",
  "packages/core/src/mcp/manager-management.ts":
    "0b693badf354d25430f558a7ddbf3b8be9355806eff6786d463fa24927f00e4f",
  "packages/core/src/mcp/http-headers.ts":
    "84ddaa084bf4239aaea1f2c8c57d9aeb353c0a7873093087703e61762503dede",
  "packages/core/src/mcp/request-error.ts":
    "b8c8e1688f0db396fa74e23ed3ff61268cb34cccbd00b2f0f6709a761b521c24",
  "packages/api/src/permission-ceiling-protocol.ts":
    "a414ce41358b01aa81e87aa55ee2d6d059606c55f3f6556e25858acf1d4be9db",
  "packages/api/src/daily-protocol.ts":
    "972e15106924111764fde6aebb4707cdafed112d8fccc0e70edefc9c93bf6fc1",
  "packages/api/src/daily-input-protocol.ts":
    "65c177731129dc55ba3dad9583f1025d6dc76ce56c4b3047b64ca7807a397fba",
  "packages/api/src/sandbox-protocol.ts":
    "ed4ecb07a41413937a0778f5889516d1c846004f7d073bd1bba174e6887a345e",
  "packages/core/src/skills/publication-state.ts":
    "6beaca7a9b3fec613fbb0e1593d8ac5af52b1f418792e34efcfe05bb8638194f",
  "packages/core/src/context/skill-context.ts":
    "2902183a16bcd96ef9dace28c331e7bccef4b9474a4e08402e4c9c2335e1df63",
  "packages/core/src/skills/execution.ts":
    "7910fa7c4a5828ad3263cc8b91cb9128db2d90bb09aaa27ec48ceab32fbfa203",
  "packages/core/src/skills/skill-tools.ts":
    "22408d56e46aff8dc05cf39fba581418f8fd17934e284a9521842e591950a102",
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
  "packages/api/src/connection-error-codes.ts":
    "5b414aa08815bd7b1d106eb0f23f72828c9a8702778be107cb2b5d11cee89ee8",
  "packages/api/src/session-lifecycle-rpc.ts":
    "d2567f2efbb3a37e0fc50f19695d69d30ff48c5e737c3c15a468c3eade1669ff",
  "packages/api/src/approval-notice-protocol.ts":
    "8cdfe96476fd11674056abc6bf316a1d5c14cced41f5e8ed539ced8257d3fe93",
  "packages/api/src/session-history-protocol.ts":
    "9e632296d8b0e76a8dcab2eb5140187de92e5ddc1f95d8bec29735c58d7ea0c9",
  "packages/api/src/hunt-protocol.ts":
    "b76e032c11fbc8bfa0511f0b50c74cdb875f6ab0dcb8cdace6f71e03648a47fe",
  "packages/api/src/memory-usage-protocol.ts":
    "45983366e353dc4bf8d785d083a51c6d06261a47faace8472a78a0ce6a492b7a",
  "packages/api/src/model-capacity-protocol.ts":
    "17c4486631713d52e96fe3c959430e9bf8b2cc6d6272cb510a17507e69c5b9e7",
  "packages/api/src/task-history-protocol.ts":
    "ec04ddbf806c7104b6595879f8223ade56c8e61b0ab29d4b8de4331cb1ce6745",
  "packages/api/src/task-change-protocol.ts":
    "92bbf288b662a6730407e040d602b66729811d572d6329e156cfb9f63bbf034d",
  "packages/api/src/session-queue-protocol.ts":
    "da98cf19a7355b15c2408c3706ea0abd954631478fb1477a0fc22b41b478b657",
  "packages/api/src/hunt-artifact-protocol.ts":
    "f8274bf9d3587129048811905e331054b676b2202d01545826829f0f496a8f2f",
  "packages/api/src/task-plan-protocol.ts":
    "18d46d6ce183abe35e0d6c688879e951fcfb308a9e1de251e5c4aba71ef53515",
  "packages/api/src/session-plan-protocol.ts":
    "4e5aa1388663635b0d537b566faea67315a56ecff8f0b3d37e352df77eff8dab",
  "packages/api/src/session-usage-protocol.ts":
    "7694edb19018f7a9b52d25a1f9171d702c8fb7c714500907be7c6f240fb835b1",
  "packages/api/src/history-attachment-protocol.ts":
    "d62e3703be466f509c94f61fc0a87d9c22c52cdb73ddaacfadcaabbcb527eafe",
  "packages/cli/src/tui/connection-notifications.ts":
    "94848c681556c3ce09316666fce5e8c4854549c2ccefbc8751455387220a619a",
  "packages/cli/src/tui/connection-feature-clients.ts":
    "a7ed8e300ef3c836a4d03e0a20246eddc813b7cba972ae73af0afcacf6159dba",
  "packages/core/src/model/capacity-config.ts":
    "c9dc0692b0470aba0dee1f17b74f6da8601691b8f8c6bf3692780da8f9cd1e04",
  "packages/core/src/context/file-attachment-schema.ts":
    "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  "packages/core/src/skills/bundle-read.ts":
    "1b1ce7e1a7ec4c528e1d03b96303e1c05ae3c3c516d53f83e987533e786f1e7b",
  "packages/core/src/skills/bundle-modes.ts":
    "511e0d94e0fc0253a9683ce07b04fa80871788f6a1737ac9f2e8f41ef8b773d1",
  "packages/core/src/skills/bundle.ts":
    "18808f0287959d0e08dc525c6d04aff738a8b0c483a7932e590b2d26e56dd3d9",
  "packages/core/src/skills/resource.ts":
    "9ff3d074b1392ca293aaaf9132ac5ad7ff42f15ac49ac7fab3b4f1188be06d57",
  "packages/core/src/skills/github-package.ts":
    "3fc041618af72b51f66ee0cba68416cfc1073e63f0a65fe095e0ca13ca812ee1",
  "packages/core/src/model/image.ts":
    "624d40f7161df53b2fb5c4b47304ddab2ce587af0d0c0f922061142cdc547cc0",
  "packages/core/src/ant/worker-hook-payload.ts":
    "a1136bcba5ef4d42289304058e91063915460876245df0fe129471c0be25986a",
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
  "packages/core/src/context/memory-usage-schema.ts":
    "47647465f0cca66a5ab2af3fdc22e9ff6e7b8a558642978635c76a65c1e6ca84",
  "packages/core/src/context/task-history-schema.ts":
    "74196330cc3b3efc67c67cbf957a29d665cd1c11d7dc424ebd5eb1a73589f1de",
  "packages/core/src/context/task-change-schema.ts":
    "d107928ddeb62ea63a64d8b79ba737d75a460ae6f8045cd14e19250399704f3c",
  "packages/core/src/context/history-attachment-schema.ts":
    "d937d9d9afaf7250325d3d3a75a101d2c2f2006ac49432c9ada548c4d6c7f7f7",
  "packages/api/src/task-observe-protocol.ts":
    "060651a53434f6b71965cd0bdb942c3630ed299435bb8ae51c27dfe88f3bafa1",
  "packages/api/src/hook-diagnostic-protocol.ts":
    "a00fd145f20f93f113f5937d6c6e89499ee0e27180e15992ce02283e103477a9",
  "packages/core/src/model/model-endpoint.ts":
    "368446cfd00796207a3ea19fee0efe01b65103ce715c24bd3b7c6ed84bcceeaf",
});
export const sourcePaths = Object.keys(productionPins);

const fixturePins = {
  "./skills-runtime-fs.mjs": "91154ec9a5640ba01d42c77cde9b87d1281fe3d77bcbceda63774ce2390888b9",
  "./skills-worker-ports.mjs": "55b6b6beb6d409f41032335329b8bb62c0a6d9b815961e52a6d0b5f83c321796",
  "./skills-connection-ports.mjs":
    "419f7668b841d46518ca5ccc495318d04d2d6b504aaeb10728b5af12a767bdcb",
  "./skills-source-selection.mjs":
    "d0294976dff5d68980a500f960119fc831b37fec61a24bdeb36dd308b9092c16",
  "./skills-current-ports.mjs": "0d6e8ea14804272c8516e0feece492562995e416be29b25ba4f88c2685e1f5f7",
  "./skills-feature-ports.mjs": "63648e83885c57f722392775457b6d5072507c44492b5d1d0ccaa2e73b544f7e",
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

export async function createSkillsRuntimeFixture() {
  assert.ok(productionPins !== null, "S3 final source pins must be frozen before FIRST");
  const state = {
    denied: 0,
    loaded: new Set(),
    timers: new Set(),
    events: [],
    requests: [],
    plans: [],
    toolConstructions: [],
    toolCalls: [],
    hooks: [],
    configRoots: [],
    gitRoots: [],
    busCalls: [],
    closed: false,
  };
  const owners = new Set(),
    tasks = new Set(),
    gates = new Set(),
    services = new Set();
  const deny = (label) => {
    state.denied++;
    throw new Error(`S3 fixture denied: ${label}`);
  };
  const context = createContext(
    {
      Buffer,
      URL,
      TextDecoder,
      TextEncoder,
      AbortController,
      AbortSignal,
      process: Object.freeze({
        platform: process.platform,
        env: Object.freeze({ CODANT_DATA_DIR: dataRoot }),
        stderr: { write: () => deny("unexpected diagnostic") },
      }),
      console: Object.freeze({
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      }),
      fetch: () => deny("network"),
      setTimeout: (callback, duration) => {
        assert.ok([0, 32, 1000, 2000, 4000, 5000, 8000, 30_000].includes(duration));
        assert.ok(state.timers.size < 128);
        const token = { callback, duration, unref() {} };
        state.timers.add(token);
        return token;
      },
      clearTimeout: (token) => {
        state.timers.delete(token);
      },
      setInterval: (callback, duration) => {
        assert.equal(duration, 30_000);
        assert.ok(state.timers.size < 16);
        const token = { callback, unref() {} };
        state.timers.add(token);
        return token;
      },
      clearInterval: (token) => {
        state.timers.delete(token);
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const RealmError = new Script("Error").runInContext(context);
  for (const [relative, pin] of Object.entries(fixturePins))
    assert.equal(hash(readFileSync(new URL(relative, import.meta.url))), pin, relative);
  const fs = finiteSkillFiles(deny, (code) => Object.assign(new RealmError(code), { code }));
  const sources = new Map(),
    modules = new Map(),
    ports = new Map();
  assert.equal(hash(readFileSync(compiler)), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  const previous = new Map();
  try {
    for (const key of ["writeFile", "deleteFile", "createDirectory"]) {
      previous.set(key, ts.sys[key]);
      ts.sys[key] = () => deny(`compiler ${key}`);
    }
    for (const relative of sourcePaths) {
      const url = new URL(relative, repository),
        raw = readFileSync(url, "utf8");
      assert.equal(hash(raw), productionPins[relative], relative);
      // Only the original error declarations are needed by this non-MCP owner.
      const className = relative.endsWith("/manager-inspection.ts")
        ? "McpInspectionError"
        : relative.endsWith("/manager-management.ts")
          ? "McpManagementError"
          : undefined;
      let interpreted = selectSkillsSource(ts, relative, raw);
      if (className !== undefined) {
        const tree = ts.createSourceFile(relative, raw, ts.ScriptTarget.ES2022, true);
        const declarations = tree.statements.filter(
          (node) => ts.isClassDeclaration(node) && node.name?.text === className,
        );
        assert.equal(declarations.length, 1);
        interpreted = declarations[0].getText(tree);
      }
      const result = ts.transpileModule(interpreted, {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      assert.equal(
        result.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error)
          .length ?? 0,
        0,
      );
      sources.set(url.href, result.outputText);
    }
  } finally {
    for (const [key, value] of previous) ts.sys[key] = value;
  }
  const { yaml, zodCode } = parserDependencies(context, deny);
  for (const [name, exports] of [
    ["node:fs/promises", fs.fs],
    ["node:path", { ...path }],
    ["node:crypto", { createHash, createHmac, timingSafeEqual, randomUUID }],
    ["node:string_decoder", { StringDecoder }],
    ["node:util", { TextDecoder }],
    ["node:os", { homedir: () => deny("homedir") }],
    ["yaml", yaml],
  ])
    ports.set(name, exports);
  const replace = (relative, values) => {
    assert.ok(
      !Object.hasOwn(productionPins, relative),
      "Real tested source must not be replaced: " + relative,
    );
    ports.set(new URL(relative, repository).href, values);
  };
  const workerPorts = installWorkerPorts({ state, deny, replace, RealmError });
  const connectionPorts = installConnectionPorts({ state, deny, replace, ports, RealmError });
  installCurrentSkillPorts({ replace, deny, RealmError });
  installSkillsFeaturePorts({ replace, ports, deny });
  const unitFor = (identifier) => {
    if (modules.has(identifier)) return modules.get(identifier);
    let unit;
    if (ports.has(identifier)) {
      const exports = ports.get(identifier);
      unit = new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        },
        { context, identifier },
      );
    } else {
      const code = sources.get(identifier) ?? zodCode.get(identifier);
      if (code === undefined) return deny(`module ${identifier}`);
      if (sources.has(identifier)) state.loaded.add(identifier);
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
    if (specifier === "@codant/core/skills")
      return unitFor(new URL("packages/core/src/skills/index.ts", repository).href);
    const leaf = {
      "@codant/core/file-attachment": "file-attachment-schema",
      "@codant/core/memory-usage": "memory-usage-schema",
      "@codant/core/task-history": "task-history-schema",
      "@codant/core/task-change": "task-change-schema",
      "@codant/core/history-attachment": "history-attachment-schema",
    }[specifier];
    if (leaf) return unitFor(new URL(`packages/core/src/context/${leaf}.ts`, repository).href);
    if (specifier.startsWith("@codant/api/"))
      return unitFor(new URL(`packages/api/src/${specifier.slice(12)}.ts`, repository).href);
    if (specifier.startsWith(".")) {
      let target = new URL(specifier, parent.identifier).href;
      if (sources.has(parent.identifier)) target = target.replace(/\.js$/, ".ts");
      return unitFor(target);
    }
    return deny(`import ${specifier}`);
  };
  const load = async (relative) => {
    assert.ok(sourcePaths.includes(relative));
    const unit = unitFor(new URL(relative, repository).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    return unit.namespace;
  };
  const inspection = await load("packages/core/src/mcp/manager-inspection.ts");
  const management = await load("packages/core/src/mcp/manager-management.ts");
  ports.set("@codant/core/mcp", {
    McpInspectionError: inspection.McpInspectionError,
    McpManagementError: management.McpManagementError,
  });
  const skills = await load("packages/core/src/skills/index.ts");
  const reads = await load("packages/core/src/ant/tool-read.ts");
  const worker = await load("packages/core/src/ant/worker.ts");
  const scout = await load("packages/core/src/ant/scout.ts");
  ports.set("@codant/core/ant", {
    WorkerAnt: worker.WorkerAnt,
    DEFAULT_SCOUT_LIMITS: scout.DEFAULT_SCOUT_LIMITS,
  });
  const provider = await load("packages/api/src/scout-skills.ts");
  const owner = () => {
    const value = new reads.ToolReadOwner();
    owners.add(value);
    return value;
  };
  const own = (promise) => {
    tasks.add(promise);
    void promise.then(
      () => tasks.delete(promise),
      () => tasks.delete(promise),
    );
    return promise;
  };
  return {
    state,
    fs,
    skills,
    reads,
    worker,
    provider,
    owner,
    own,
    load,
    deny,
    ...workerPorts,
    connectionPorts,
    service(value) {
      services.add(value);
      return value;
    },
    error(message) {
      return new RealmError(message);
    },
    gate() {
      assert.ok(gates.size < 16);
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      const value = {
        promise,
        release() {
          gates.delete(value);
          release();
        },
      };
      gates.add(value);
      return value;
    },
    async close() {
      for (const value of services) value.stop();
      fs.onIO(undefined);
      workerPorts.release();
      for (const gate of [...gates]) gate.release();
      connectionPorts.close();
      await Promise.allSettled([...tasks]);
      const draining = await Promise.allSettled([...services].map((value) => value.drain()));
      fs.clearCloseFaults();
      const failures = (await Promise.all([...owners].map((value) => value.drain()))).flat();
      assert.equal(failures.length, 0);
      fs.assertSettled();
      assert.equal(state.timers.size, 0);
      assert.equal(state.denied, 0);
      assert.equal(state.plans.length, 0);
      assert.ok(draining.every((value) => value.status === "fulfilled"));
      assert.equal(tasks.size, 0);
      assert.equal(gates.size, 0);
      state.closed = true;
    },
  };
}
