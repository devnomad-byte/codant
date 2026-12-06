// DDD20 S4b only: exactly three NEW groups; root sole FIRST after fixed-SHA FULL gates.
// Actual default factory/executor/connection/Runtime/Worker and original hunt/chat stdout.
// Owned Map configuration+business FS; literal :memory: SQL; finite model adapters; dangerous actuators DENY.
// Original cleanup capabilities only. All stop/drain/append are accepted normal-body product operations.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants, lstatSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import {
  setImmediate as nativeImmediate,
  clearImmediate as clearNativeImmediate,
} from "node:timers";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";
import { budgetWireProfile } from "./root-budget-wire-profile.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compiler = compilerEntry;
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const core = new URL("../../packages/core/src/", import.meta.url);
const api = new URL("../../packages/api/src/", import.meta.url);
const root = new URL("../../", import.meta.url);
const productHashes = {
  "api/mcp-client": "d585605fdf858cb3a953247296c59b1c68a84b6e9622e69580698d735b676722",
  "api/mcp-protocol": "6bc97e5ffa5f8936f33aa8d527e225d010527872a29bb5606f2afc0162883a10",
  "ant/history-catalog": "9559ec2f2bc2a2e654916466d16366b26b0f833877a1a6bb600b4545e1983e5d",
  "ant/image-session": "697b13b74bee2559e8e986c6e8f06de00dfe91ae17b0dfcfb83cef76566cd187",
  "model/image": "07d42c8946d39204b53424549a997e3769bc3d672a3150b5d91046e3c7017921",
  "api/scout-delegate-bridge": "f001a22d39b811e59254be692d80d75edb75c024a1ed3e6eb3397384d37b1a3a",
  "api/scout-subtask-decisions": "874245cffab9e03ace509b8e3c180cb6a24db13ce7cf388fa3d88bda55804395",
  "api/scout-delegation-retirement":
    "a6614d4e8590731f19cdcf4b067b0af0ff6b935f0d65c3fb88969a02c07dbcdf",
  "api/scout-subtask-completion":
    "dfdff15549b927fefd3fe2c7265587ad71dc3c2622b74387624e4a2229489295",
  "ant/write-domain": "ed6d62dc80b5e520af23c096a868dfca6f0fd0d76bbfb2951dc09d488b85de5a",
  "context/write-domain-context":
    "6f7ffc6107b1ed25e3a35b13af7a43d2eaf3c915c3daa622938a0a7b2e207be2",
  "ant/edit-tools": "8ce9625476d194ac07aa5d91bdd6449a9e4de25035c3cce7780a10503a10577a",
  "ant/patch-format": "eee47e87124b41af1388aa094ba9f3b870406057cb2e6b8437b236ee62a6e9e3",
  "ant/file-action": "9de8b76e87b7b4503cfc72949322684d27a6e8d01dc1d8a683ac853b221696ad",
  "ant/command-action": "76b2059b578ef0997abe588c8e5c575ea2226a23780c9daa7821ce50d2da866c",
  "ant/mcp-action": "afdff73b1ee4aee259536033eeaf1897a95e4604030c1d07b2deb795ac29b143",
  "ant/memory-tools": "b609cc9eefe21466d0758a4d5d9f120eae2015fe8d21e85260675b77e3508b8d",
  "ant/worker-role": "263f83dace85f269e0b27825398d0fdc1b223c830bfa7988c6054be345d00784",
  "ant/delegate": "f1c84decbb2eb9d222f97574d7e94039d8bbd39c843a6a495f620f4fe8635014",
  "api/scout-subtask-admission": "5e7cad01c63050dad322da81d384e8677f559f930aafef011ba509ff0bc64051",
  "api/scout-subtask-wait": "1bcc7ce9da7450be3fe62a892cb11e54c81f0499f69ea438984c1cb13bc5e9be",
  "api/scout-worker": "281f5b17aa9e318126abf086b4e85299e2fd0794d670548da7f3a6ed3dac23e0",
  "api/scout-ant-registration": "3971962eedbcd15b683fab3fa92a53fd99fc5f1fc0c96faeb3c3ad83ec75c9fb",
  "api/scout-subtask-authority": "03e54ea8085bcb51707ac7bba2aff2cc258acbd798b66d4f51790aa0e2809447",
  "api/scout-threshold-state": "eb4b43be6ca4626d0d352ff89decf4336097b4e599ba13be8c46b203c7f6764b",
  "api/scout-subtask-queue": "188751ef869bb876fcb338450cdfe733c0673909e01514ee5ba95f15e99f2772",
  platform: "6170dbb1007d727c28397c6a92d5fa8c4cf3a7d25de9c91c8cf780cc8e381cd3",
  "api/scout-task-executor": "194e6f64645db4ca2d984877bfc37246b10c6062500c215c7a7c280c08204ac6",
  "api/hunt": "b9ed31235274244055dd9192a8b1f7035b46280b8d0ac733d557be8f7788fc14",
  "api/chat": "1b8d8214585cae447521d7f425dfeb7d6f4487b49d5eed731c91c6933dcb90d9",
  "api/session-handshake": "d12cb74695e92fe16daef17de8ae714c8ded46037d8c4af99bdf60f089251f91",
  "ant/registry": "30bae09aaef121b5ca11cc6fa13f30ef459a90444e49bb713ba0f092df2ec741",
  "model/config": "3c64fd0314d65323f904dcb2ddd17b28099b1ddc07ef803f56ed7da8f3926192",
  "model/client": "037cae9acd85c98c106eec7c8b0674701a254328e8abede8aab8ab80fa23774a",
  "model/auth": "72713079c4de86d08e3d39c64d2ccdf4f012063f10c49d1f72abc1dab5f632a0",
  "search/plan": "64b26a9214e676f241778e95d16f51442bdb3b5f0a82b0e26b84ae5f01a52316",
  "search/kimi-input": "030511b5b281c741705990c75d972c8b6847520d65c36d3baa09c47abb969ba3",
  "context/project-doc-config": "1d709650139fe387cacecdfd7551fc06f3a71bb339fe86b9b94acc569d159e47",
  "api/connection": "51491641160c12104934192f658bb849e6ff414c6c1d4c3efcbb5bd49fee12f7",
  "api/connection-drain": "81cb357347c3b180031e5a7609c1fe04eb0692f2b6f60ae283df18f0f6facec6",
  "api/framing": "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  "api/protocol": "a4ba156b8151048e504e5890f02321aa91a3e217b5592d84e5a65670a50ecee0",
  "api/scout-approvals": "7dde4f9691ff1093ad467cf4f290b2eaebbbe95e9795daf121e494633b207248",
  "api/session-events": "d96ac1c79462c0b272c0aff4530aeef440b9c9ec3d93fb6d2883ca254b6e01d2",
  "api/event-redaction": "5c9172467f4e0446780db1b560560d5c89c42fa6cccbb8b45d412ae26b12ad4f",
  "api/daemon-lifecycle-rpc": "fc767e4865617c44dbc39ffef06d692d1328ccfdfdf9ec90cbf1c9ddba59e5fd",
  "api/bus-subscription-pump": "eeefda62b4c78a68ad2fbfdc21162e8d95292bfd4734841b9c2c4c06cd2df911",
  "api/session-attach": "ed2c7d7928a850bb431125365025409a941c62bb60913c5a23050c3cb280fa06",
  "api/history-rpc": "574e9fca85f5bf9a86f842cfa2480efee902877ebbb4c2a973335ae74fcd539a",
  "api/session-lifecycle-rpc": "9621c1d0e0bc2df1e79a473c05111f86c52c19e63c88c6aeba758a28c4a08f69",
  "ant/session-residency": "46bd5bee88501ec860f04b4bc13d331776ce091d0657e41ca4e23fec1d67f8ba",
  "api/scout-cancellation": "a9352912963c5123a38e0c62a8b05daf07a95abd2d5c09cba33bc6a8b5fa2159",
  "api/scout-evidence": "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "api/scout-execution": "7dc861a33cf6b5db083f6d9b8d1499d0e2c91b301c1fab7f55227ff856c99ea6",
  "api/scout-review": "f0e8733b37e6523cd71b75adbfa7de9e068e906c0c30a52770f85ccc87747e1e",
  "api/scout-subtasks": "636d19cadac711167a7310eb744a796bb39d2a70c0729b659c4478b65bcfedb9",
  "ant/soldier": "4b01e659bc5c499352db6b3c9e9e008fd71c8ecd547f055480373f88a80b3b7a",
  "ant/review-diff": "a36e28d4dcf1cac0570c2037056019ff39a3033db9d10dfdf1245aae307db529",
  "ant/scheduler": "afcfd6722f8ee8b0c37dc3b553fb6e436be539e138495888421e111fa8e737b2",
  "context/compact-reminder": "5542ffa999d39116d44333e697c555602deea4d9f542c78d2acd304ecab08c83",
  "ant/tools": "4929bc61ee90cb85faa03c35163fc2736f7707e162e1112ef58fdc9b37f96d30",
  "ant/tool-read": "bb01d95b634e96c090dd83faf22be162468ea7db2be345e85ce60ebc6ed6b03f",
  "ant/tool-step": "9beca73b3c0f6b0883ab26db29994d72e93b7a7555f651f017fbd7b171c6c323",
  "ant/history-manager": "e5c5ca7297260206620b2ce38d30de96d5b3e9e29a54a50ded1a0ac8f02bff11",
  "ant/session-history-persistence":
    "1093219ddc93fc75a6da26f94ae2a0b3d2025f09cfebbb5dea02906f2a445750",
  "ant/session-history-writer": "0eea9ddd603b3f7160e9cbc291cdc635ab6212c7b5d3b003d63e7f5e21964d41",
  "ant/session-history-source": "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "model/types": "9b079f6f8de11c97c0125b934a211e2fed388113b19214f6e9c55303d015bb17",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/estimate": "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "ant/session": "81f37bd342f3763f58cb9405c2a7cc1679c989ea52c8212a34242dc7aa225e67",
  "ant/session-turn-supervisor": "d271d66876fa9574af25f2b669e91f5018d6e1c4c9b2bb90a0e2f60e1f1bc211",
  "ant/session-operations": "4b5ecc9ae21115cc1f131d413dd0c0b47381c7437468a8cbc1235525d405acf8",
  "ant/execution-lease": "5e96b641807ea2dcbcfdb79ec562a8c76a526fcbd607cc340c1a05cbe7933814",
  "ant/history-record": "b8ad1dcaf65aeb28ed09fef8a9a2230ce8bc080a3ece53b1004c140e2bc9e6e6",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "bus/command-draft": "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
  "ant/session-history-reader": "acde91801aafb8c9199223df1dc83a40356e8e7c9a87b9d249dbebf1ac4e212d",
  "ant/session-history-access": "981ba3b4fed7088d7af36695958627b46086f99e11e1dc52a32be1d106a0a73b",
  "ant/session-compaction": "cf86ce405abb5434b5ac9ba97fdaf799c76f4931bcba0683588fceffd96bac45",
  "ant/compact-session": "77cf45ecd7986f9a935d04f01de55ce9a224c99e98787c6d207cdae1d5a4b849",
  "ant/compact-enhanced": "8632abeab9f98d68a03500589265ef17517731c20e79b0120d85454a63a7b404",
  "ant/model-view": "826d733971959fbd0bbba50f8f910eb073f9a93994c941eb2c151b1af6f3111b",
  "ant/microcompact": "7e036432c08d9968abe8f50cca5f80d84e69bdbeb6cf87efa4298c017a5332a4",
  "ant/events": "c6280a538378d427c0c0fe640aeb239d51b4e9749781e07eecaedcf594057962",
  "context/model-view-schema": "4132c706cdf4217156c4497b83411cce26ca1c920778242c948da9c899395b47",
  "context/compaction-adoption-schema":
    "25d46b03f779ccf9dec79eec2449f2a81a346e309416c824056f3bce485e6f3b",
  "context/compact-request": "d61c7a8760897d4e87b4c4a743f5163e2610c5ae8e94d0ed7f60f786ea604a43",
  "context/request-view": "939598a6661299280e6c37db662c0401b8b141e3447a5702a2a17767762bc687",
  "memory/compaction-trace": "d298ea8c9ca940196dc4194e47ea0893aea7d5eb3df5362337bcf871267bbfd0",
  "ant/session-compaction-persistence":
    "ed5159f7f6d44e325ade28fd3209e58d6a41cb212524860f55426c2ca5bacfe5",
  "memory/jobs": "be33aadb57a699a77c736dc7d0bb3da61a4c72a1b15628abc651072aeb14f849",
  "context/compaction-attempt-schema":
    "23cf9157b5b45676035d08f8d594edc9f028c2f22054d083c961db5ce2db43b2",
  "ant/session-types": "c0b15cf7369e50066063f2e4d92751721a33f164c00b1c6738d9755c5bb2cc7c",
  "model/native-search": "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  hooks: "e1308e3f3c96678bc5b6221000ac632fdf273a22b587ef115119f7d05d7541d5",
  "ant/worker": "fbedf9cc5c2cfb53d1688b9531a068ad45e44d786410ae2869365b5ee5b912d8",
  "ant/worker-message": "7141f25b202056e396f491096aa8d58e9fc24d530224e51ebf17b58fa46ef482",
  "ant/worker-tool-execution": "b26ddd37b56c8e3358853f25513e66429174b005835d12efdeed294792da0aaa",
  "ant/hook-action": "363c0d5ebc66af1616bc234b06fc98c2d029b0610106e69d201bb443e10dd2dc",
  "ant/worker-write-authority": "b3575bce3a417ce85bed9e9cec8092bc54250040adcef40b3f4a659ff69ae790",
  "ant/worker-policy": "2ca2ac4af7949d41f67eb3187ab5382e8f423d79af8301a2696d4cf1f49ff2b3",
  "ant/permission": "cbd2ae51c1e0b3afe3252ca233c030e9739d2596f2f8e53c5636c61bb94657bd",
  "ant/safe-command": "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "ant/scout": "df3b55bfd402b575abaece46815b179a80d6ac1babbe8cc9b06386546c788398",
  "ant/file-version": "a9074b2f1980e2ddc3b65775d264099cbb026338459442728a1457d542d1a1b3",
  "ant/model-step": "36a0e3098f903c19eb4e055b3b4205e0647ba81b88143276e157caa1228a7553",
  "ant/interrupt": "faa005f4b01a2959ba0bf51e9ddd7d04f594a5320814a3bccdafc0a98fd8b710",
  "memory/antibody-source": "119de220aa2da1497651125434c26213130ab92fe27376ea9db451f60da7d039",
  "bus/bus": "5f02ab2eba4865f58c03372f3bde5ac97e6eb682a3023dc368344233904d305b",
  "bus/action-commands": "593db90800418c4f6b88305aba8a5ca47280525eb50e5ff33285d7e473629e1a",
  "bus/agent-commands": "eec4e0b74d007882848c7b09a1ca5f95f1d47110020c8f2cd0b5b93f54b78c7e",
  "bus/events": "2737c43a1d5d624295c636af7923fb3a6e6b7e293290d10c5c280f13b25c13cb",
  "bus/evidence-commands": "f199b5e58dd3d701594c6a98f180ccc3cbaf82601d532154033ad250f43b36ba",
  "bus/lease-commands": "3b56dd1625c182a71301b97405333b612984a7d15ff8f59632a1bba8d40c5d34",
  "bus/signal-commands": "feb5c8361893dcf7c78379cfd970b930502e392ee6dffb84123693b5ea91eaae",
  "bus/signals": "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "bus/task": "423410a10ee1b7a9e57896a68194114b6f4d84a56774dcb8ac58b393750b9506",
  "bus/views": "df071ac7e3b782f9b5ef5d297d90301c73a976364d2ee468b7c3ee99a2585abe",
  "bus/delegation-commands": "37255a55aa72be1e7dc2347ba00f52bf3c54796a255566c186a625e2c736eec6",
  "bus/delegation-receipts": "04ef3d3b6e2028d6394212ee06636ad10fa8e4ea973dc59a80ff82893d539683",
  "bus/delegation-history": "6d227e677cd01c226172e643eeb99fe83910875d708aff8e3cc05859227c8eaf",
  "bus/delegation-facts": "3c5b452f1ee192b4b71ee5d2bb37145aededaf3bb2434af4e53a7047b679460f",
  "bus/journal": "4dc7ece6dbe14024d5abcadab9da103f854677b1293ae86fa86cc664c2513e34",
  "bus/execution-state": "a9143e77d74e5ade3638098dcb286f40fd312aff86a02100079a05bef5b84458",
  "bus/audit-event": "d3ebd0874b50b5d0e5f19628f24c41fef0cffba634eeac149c5660f6378976c0",
  "ant/write-scope": "362feb3488cb9a0d1acbc974025398a89d7a0005eef4e219d4a8c6d7fbf2a49c",
  "api/scout": "afda996072c6a82f7e0352264e40006492adc78a9d0150035c884022609c065a",
  "api/scout-task-owner": "acb463afb31f6b74853930e271ca25258f101c3a44e29a4fea1bed54fd5cfecd",
  "ant/queen": "231a6c85ac56f9d87540d0265b5492b87bca52444c63c022ec3bbfa50ee652c1",
  "ant/caste": "5f15050991cfb576ecd42b4c3d657c51756938aaec4b26511eb6b065b26dcf14",
  "ant/mailbox": "2cfb76e4a9d6e0e372416e4cef093eae8fbbc5a7bc7cf5630a261a948e7bab54",
  "api/default-swarm-owner": "05ea7bec0d7e10124c164c16e84f5aa0f7142bba7ab92a3c5dea451c9c01f652",
  "api/swarm-hub": "612e410f46004ec368b7282ebd254c96f7a356440264a0559b7718961fad72be",
  "ant/worker-tool-specs": "611df1d7b0de64c4232fdf0dd2399138aa5fb24b9fe6b3628a977d7b0c4be9b3",
  "context/ant-mail-context": "0ad104443b9a774a036521abd17927c59914d9da150e6f3b4c8baf0c9ddfe7ba",
  "ant/plan": "476faaa2ef0904f8e075b97c935fffce24f4548cdb84e6296f2421851584d816",
  "ant/worker-task": "2a0d9afc09ee5483b784b9b5200bff5497925a276be89728c70a139e8c29b58f",
  "api/scout-task-history": "8a293547a1543bd1a07511898da5bff563e4371c81cc94af01d1120237b2fe78",
  "api/default-swarm": "c8235f048f0be835c621415f0ebd8221b863c980525e5907d7b93b9deb8fb4ac",
  "bus/task-store": "e2b6c5a8c08f4fed56d7bc130f256edd33487946fb33ae6fcaf7bacb36edba95",
  "bus/task-store-schema": "177370ce8bb3cfc8f92acef9061cb87d5882a2c5685cf4b0f0a95fc01621bcf6",
  "bus/task-store-read": "a7852278c759814e465890115afa860fecd7b3582087c2b30e4566a2067b4b5a",
  "bus/task-store-verify": "bc8c99ed384a7b8c4dcaf32c5ba197841d2b656b1b1c982957d13b8f39e769c8",
  "bus/task-bootstrap": "62ec1b13d74d41a59c3593abad0b6dc0727a302a96ca65208edd7e0e14da0e5d",
  "bus/task-recovery": "2577d8ecefba23481b7d9f0f947b096abcef2316cb8898dd768719dd0b2883ff",
  "bus/task-store-query": "e631c274b1ca888785126bf5330939b310f1eaed7bd2027410c838777050cce0",
  "model/chat": "cc58e12a03217791c31c46b8d5336797a54955fe0753058e31a9d2b4963af170",
  "model/anthropic": "17172e5e174f1a4944a32ea657afac14c101a562eec8832fabfe72c373762fa2",
  "model/responses": "5e125ce6e5e2af8d4e50774caa47743d64fe40250da0d1fc9f05ab3618559049",
  "model/http": "1824423504205516ac3ffc4af1da6016b93944c89ce75f46caa98c210680455b",
  "model/sse": "4472f2376796fd602b3e94838b30c97a8efcd0d3d3b662d9b6f4239a1acb773d",
  "model/tool-calls": "d7d6b7ff7abfc11c6b537bd6a7e308f6abe75363d8552a630bc8972d666792a8",
  "model/anthropic-search": "4fbbebf9353e23cfc619eed019e4e789fdec3d33fc3adfb4c3fa650ada48eb69",
  "model/anthropic-native": "4049137c03b96caf501143ad5eae78eb532a9176b69b83fe516053b8acdece02",
  "model/responses-search": "69e45232616908b68a0fc465e77447e8e95c3a72c0aa934d15e954ed5d1a8621",
  "model/responses-native": "c221cdb128b211cb59f709c6dbc2e675ab8789228f88ba223fc1085fbba4f68d",
  "model/native-citations": "28691537000aaeabd459b747822b1df6041ceef0292f5348e268f7bf5ec72482",
  "model/token-budget": "904766af9ee4b2c8d5f1ec8989c4b8cbcfbb89741e05c04585f25e957b8501c3",
  "model/budget-usage": "17f9dc96333183d3fe0d752be620f3fc16a69b478de46f9d087fd59c1c86e5fa",
  "model/request-budget": "a07c61f783e7b898f79cc8f9e4a4171aa924240ce5ded6789a5f345337c45ed5",
  "search/kimi": "21b6d8ec48aed5aa68b2ddc02a1a2a8dea8d586f120706273a046be22121e117",
  "api/scout-subtask-budget": "f33ddf009f50ce236e8174ef1f49ba0092737a9da4ac1261e48feaed2e83ed51",
  "bus/session-submission": "2a9198b0d1a41f1d6ba4fc3d2647a2bc83c92aee6bf20e06e96d64b1061172a4",
  "bus/session-submission-commands":
    "5aaa9adcb889010c50fa60f29208d92eb411a40ceebe0fae92486daad65a3869",
  "ant/session-submissions": "e51929cce0f6070de7034196445c11cc0004dfc863bf44bcf3650cf8885b8db0",
  "context/parallel-session-task":
    "aff35d88c51e2e13ee18227980f5974da40d14748b1dd669ff670137ef9a408d",
  "model/budget-facts": "962f279939eba6af36fe342a9a016245925d51a04f67506145c672c6cfb6945e",
  "model/budget-projection": "7d5e40a9e25f66abd3b16e741ac3a20b63662e530263094caeb41d580f2510a9",
  "api/protocol-initialization": "9b7cbcb80c2a2e466420d8f55b46439e32e4b2d5a044a12ed6b08840cb0903b5",
  "api/submission-protocol": "78b84f4226974cd20da61db16df20c2c824a88b326e31f73a9e4f981ad7cb995",
  "api/session-send-rpc": "210a458a5b843ec0e2f337b8961b1cf6973c5b271f22a34e691fd4771abd0537",
  "api/task-query-rpc": "2658705ebe19c83e79ee812f5046db9f32d056893f31d5bf719d6a374da2d5bc",
  "api/scheduler-protocol": "aeb9c8b8a03608d1ea4b95f5e3d17820f6feec94d4e607962d442abd63f6c2dc",
  "api/task-query": "2e3f0de51f37ad210b9c03885ef824f3f0720868f0b2c4ca7a068b5999d620db",
  "api/task-query-source": "015212e917537495cd66e1dab9690c81a15de95c274f7a208cb437a13670d88b",
  "api/task-query-projection": "1c94b2ee69eba0bd10900db9923d4695efb5972028e75a3826c508d866dc1da0",
  "api/task-query-pages": "c96d7c9617dc83350b99d9f2e2b0d3758c2f46c22ec571a1b58c338949b0d3ef",
  "skills/index": "c853eaaa8430a07c64f10e1cd70cc8523a14709f43692cb9a18ae7c3195dcb21",
  "skills/execution": "7910fa7c4a5828ad3263cc8b91cb9128db2d90bb09aaa27ec48ceab32fbfa203",
  "skills/skill-tools": "22408d56e46aff8dc05cf39fba581418f8fd17934e284a9521842e591950a102",
  "skills/package-tools": "093a5a402f18b98d82f5ddda30becab5adea03dd908c6521cc03fe840e0d1f23",
  "skills/model": "e48d303c93f3d1640d61963b885247f98f81b2c7a2e82642c234a3e311569a67",
  "skills/parser": "9257a512fd11b15a00a128c9a764b0b0cf23eaec5b086e1f453807a9252ddb07",
  "skills/discovery": "ebf0a9b1fc73727c3a84391ec1f6a35c6f0a9698b392a3a5691019eb2af4c4bf",
  "skills/github-import-command":
    "4c5112514934f48d531c5adbc48022108136e621867d1f01e9d59469faf5fc65",
  "skills/github-package": "11474ad5bada59bf4b88eb1418d0f2c888f6b2e86bc2c43fc68abd2591cbbd94",
  "skills/builtin": "277a88b79dc2f9c7e9c5a046183f9ce6a430fdd7e4d234ec37c460caa9cfdc02",
  "skills/matcher": "38f02f1d7391cd889c17b00d67cca8e8be5de3427213f82c0bbcbef81bb565e4",
  "skills/inject": "dc70e3c86a442d00f2af98e7b73175caa3d81769c59e6f064c6fb49c9d9fe4b7",
  "skills/read": "3b25f3222d6ea861ac652f59a79b9009f9137d72d58921b5485b917bad425df3",
  "skills/resource": "9ff3d074b1392ca293aaaf9132ac5ad7ff42f15ac49ac7fab3b4f1188be06d57",
  "skills/bundle": "18808f0287959d0e08dc525c6d04aff738a8b0c483a7932e590b2d26e56dd3d9",
  "skills/bundle-read": "1b1ce7e1a7ec4c528e1d03b96303e1c05ae3c3c516d53f83e987533e786f1e7b",
  "skills/publication-state": "6beaca7a9b3fec613fbb0e1593d8ac5af52b1f418792e34efcfe05bb8638194f",
  "skills/bundle-modes": "511e0d94e0fc0253a9683ce07b04fa80871788f6a1737ac9f2e8f41ef8b773d1",
  "skills/bundle-write": "d883ebfd63006d4bcb7e01a003d294925011dbe660bfa54b95755498d23a1a6e",
  "ant/skill-import-action": "b34e505276cfa2edacaa3817e0f5daf41450c69f4572919eced2c78bcc72ea97",
  "ant/skill-publish-action": "a4213fde7e9743e36475277d46d02997f597dd7323844b6d2d74c7de82c7626b",
  "ant/skill-package-action": "29bccc6dc9833e6b5044b28c155042e9b07588630808d1b6ad891d00ccd0869f",
  "ant/skill-publish-state": "fcfb4c3f2b3569d17edac804a58a22df69af2cd95c4e3014dc4a2ecbf33e9148",
  "context/skill-context": "2902183a16bcd96ef9dace28c331e7bccef4b9474a4e08402e4c9c2335e1df63",
  "context/skill-package-context":
    "00c3a4f482ccda8a2a8cb76e1c10d8725158af91baf9e3a95fb4d9705dbcb22b",
  "api/scout-skills": "d54c26a70618ed8a6415f20129afe63392a0c06e499cc6029fea78a450c53374",
  "api/skill-catalog": "3f066cc411a20680314ebf119cbc5f6d4a752bb50b08ec7086b72ee11e49c643",
  "api/skills-protocol": "847301f1b3a6e5d44329f8cd13a8373d8db2c36aa251d276d034f6ebef5d49d4",
  "api/skills-rpc": "fd23c30b1ad9d31e8ae72ecb2ff53f870f9eb43f639823fe42c78bed2df49b5a",
  "api/skill-client": "ef54e7bec05c0e70cf23b3e0e059157da5427b7c1a5c9b4e83bf447090c46e0c",
};
// Same pinned official YAML dependency as DDD22's approved finite loaders.
// The H profile keeps skill discovery/IO unselected; this only supplies the real parser dependency.
function skillYaml(context, deny) {
  const yamlRoot = new URL(fixtureDependencyRoot("yaml").href);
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
  let bytes = 0;
  for (const row of manifest.manifest) {
    assert.ok(row.path.startsWith("package/") && !row.path.includes(".."));
    const url = new URL(row.path.slice(8), yamlRoot);
    assert.ok(url.href.startsWith(yamlRoot.href));
    const raw = readFileSync(url);
    assert.ok(raw.length <= 256 * 1024 && (bytes += raw.length) <= 1024 * 1024);
    assert.equal(raw.length, row.bytes);
    assert.equal(hash(raw), row.sha256);
    if (row.path.startsWith("package/dist/") && row.path.endsWith(".js"))
      yamlCode.set(url.href, raw.toString("utf8"));
  }
  const requireYaml = (identifier) => {
    if (yamlModules.has(identifier)) return yamlModules.get(identifier).exports;
    const source = yamlCode.get(identifier);
    if (source === undefined) return deny();
    const value = { exports: {} };
    yamlModules.set(identifier, value);
    const require = (specifier) => {
      if (specifier === "process")
        return Object.freeze({ env: Object.freeze({}), emitWarning: deny });
      if (specifier === "buffer") return Object.freeze({ Buffer });
      if (!specifier.startsWith(".")) return deny();
      return requireYaml(new URL(specifier, identifier).href);
    };
    new Script(`(function(exports,require,module){\n${source}\n})`, {
      filename: identifier,
    }).runInContext(context, { timeout: 1000 })(value.exports, require, value);
    return value.exports;
  };
  return requireYaml(new URL("dist/index.js", yamlRoot).href);
}
const code = new Map();
for (const [name, expected] of Object.entries(productHashes)) {
  const url = name.startsWith("api/")
    ? new URL(name.slice(4) + ".ts", api)
    : new URL(name + ".ts", core);
  const raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), expected, name);
  const compiled = ts.transpileModule(raw, {
    fileName: url.pathname,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.equal(
    compiled.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error).length ??
      0,
    0,
  );
  code.set(url.href, compiled.outputText);
}
const staticPins = [
  [
    "packages/core/src/bus/index.ts",
    "b44790b88881d551fb18829116e9dc65e8d9c6831af432f464dddda953954c94",
  ],
  [
    "packages/core/src/memory/store.ts",
    "7c75d606e644b16ea613debf75a18494bac0c573234cfa7e305aebc606a697df",
  ],
  [
    "packages/core/src/ant/worker-types.ts",
    "12fbc481e27b41f9456b2394ac37be0defa23e403827e37ec41382e225b04c8a",
  ],
  [
    "packages/core/src/ant/file-action.ts",
    "9de8b76e87b7b4503cfc72949322684d27a6e8d01dc1d8a683ac853b221696ad",
  ],
  [
    "packages/core/src/ant/command-action.ts",
    "76b2059b578ef0997abe588c8e5c575ea2226a23780c9daa7821ce50d2da866c",
  ],
  [
    "packages/core/src/ant/mcp-action.ts",
    "afdff73b1ee4aee259536033eeaf1897a95e4604030c1d07b2deb795ac29b143",
  ],
  [
    "packages/core/src/ant/index.ts",
    "c608bad2ee4c56904e1807104525dc62a08c7d758a212b1072ef761a17bc300a",
  ],
  [
    "packages/api/src/scout-types.ts",
    "343e8caa74d49574e50e0f9928798df5c1915760f9fcf5379e80dbc7f477dfbe",
  ],
  ["packages/cli/src/task.ts", "48b0141194b03f3c3abd217779ef59efc4887eea623460829b05157cd994343d"],
  [
    "packages/core/src/model/index.ts",
    "c4bc813b5c7f03cac72660cadffdcc42e8e380b78f1212cd3c56cf987e8d4629",
  ],
];
for (const [file, expected] of staticPins)
  assert.equal(hash(readFileSync(new URL(file, root))), expected, file);
const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
const zodCode = new Map();
function readZod(identifier) {
  if (zodCode.has(identifier)) return;
  assert.ok(identifier.startsWith(zodRoot) && identifier.endsWith(".js") && zodCode.size < 128);
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.ok(Buffer.byteLength(raw) < 512 * 1024);
  zodCode.set(identifier, raw);
  const imports = [
    ...raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm),
    ...raw.matchAll(/^\s*import\s*"([^"]+)"/gm),
  ];
  for (const match of imports) {
    assert.ok(match[1].startsWith("."));
    readZod(new URL(match[1], identifier).href);
  }
}
readZod(new URL("index.js", zodRoot).href);
assert.equal(zodCode.size, 95);
assert.equal(
  hash(
    [...zodCode]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([url, raw]) => url.slice(zodRoot.length) + "\0" + hash(raw) + "\n")
      .join(""),
  ),
  "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
);
const tomlRoot = new URL("dist/", fixtureDependencyRoot("smol-toml")).href;
const tomlCode = new Map();
const tomlPins = [
  ["index.js", "ded3ee91f3ce1ef746f6b57459b0c68475658eacb8e88fd18336a5408de009a1"],
  ["parse.js", "92d512a52a44f72b3258e817e4cf3e6d576ffc5059666b9fe27341e7871ecead"],
  ["stringify.js", "a96ec2fa840067eff015a38a18849f1e3b2ff2e9cb9ad52cd9266497ad12b3de"],
  ["error.js", "28dbfc2871c0707f97cebb5a8be7e343a9cee58250b5814813d748b90d9e0d3b"],
  ["date.js", "fcc8fcce1a3e8660ac572fb827c20e49d269ad50686c085bb72c3c50771323d5"],
  ["util.js", "332fda936c5d81a493d1a7dfa574221d27d585657b337e5db466cc26aec26302"],
  ["extract.js", "851ddbb4ae8571fda887a03511a6688d9b168c49deceda34243ad77d6f2a39ec"],
  ["primitive.js", "64418c1b056c86d24053caee06ec44bd48187c061b7ff09c21159f2e0e5dd8f5"],
  ["struct.js", "dbd94692ef8225459b29232f23e82fd67ad84002349e67458456a09695f063b0"],
];
for (const [name, sha] of tomlPins) {
  const url = new URL(name, tomlRoot);
  const raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), sha, name);
  tomlCode.set(url.href, raw);
}
const parserRoot = new URL("dist/", fixtureDependencyRoot("eventsource-parser")).href;
const parserCode = new Map();
for (const [name, sha] of [
  ["index.js", "2c04c758a5f07079b20e6e972608fbe9e61ee043c984b55425eb4b290faec717"],
  ["errors.js", "c41fbafe9095c484c8aca86509adb3a8174284f0a6df65ec5347414856546fa4"],
  ["parse.js", "3d86a15865828d1f9baa9d1fede0636eb0709b89780bc90f4e88bcedecbfdc83"],
]) {
  const url = new URL(name, parserRoot),
    raw = readFileSync(url, "utf8");
  assert.equal(hash(raw), sha, name);
  assert.ok(Buffer.byteLength(raw) < 65536);
  parserCode.set(url.href, raw);
}
const dir = path.resolve("/.codant-virtual-ddd20-mailbox-owner");
const workspaceRoot = path.resolve("/.codant-virtual-ddd20-mailbox-workspace");
const writesDir = path.join(dir, ".writes");
const viewsDir = path.join(dir, "views");
const taskDir = path.join(dir, "task-history"),
  taskWritesDir = path.join(taskDir, ".writes");
const taskStorePath = path.join(dir, "task-state.sqlite");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function closed(options = {}) {
  const s6Queries = options.s6Queries === true;
  const s6RootControllerRetention = options.s6RootControllerRetention === true;
  if (s6RootControllerRetention) assert.equal(s6Queries, true);
  // D retains completed query observers across its two mounts until original close.
  const controllerRetentionLimit = s6RootControllerRetention ? 64 : 32;
  let sessionId, rawPath, metadataDir, Lease, bus, hooks, readFileSpec, grepSpec;
  const storage = new Map();
  const ownedOperations = new Set(),
    gates = new Set(),
    localStores = new Set(),
    sockets = new Map(),
    controllers = new Set();
  const nativeStores = new Set(),
    stdoutOwners = new Set();
  let nativeStoreCell;
  const immediates = new Set(),
    processEvents = new EventEmitter();
  stdoutOwners.add(processEvents);
  const immediate = (callback) => {
    assert.ok(immediates.size < 16);
    const handle = nativeImmediate(() => {
      immediates.delete(handle);
      callback();
    });
    immediates.add(handle);
    return handle;
  };
  const clearOwnedImmediate = (handle) => {
    immediates.delete(handle);
    clearNativeImmediate(handle);
  };
  class OwnedAsyncLocalStorage extends AsyncLocalStorage {
    constructor() {
      super();
      localStores.add(this);
    }
  }
  class OwnedAbortController extends AbortController {
    constructor() {
      super();
      assert.ok(controllers.size < controllerRetentionLimit);
      controllers.add(this);
    }
  }
  const configFiles = new Map([
    [
      path.join(dir, "config.toml"),
      `default_model="fixture"
[providers.fixture]
type="openai-responses"
base_url="https://memory.invalid/v1"
auth="none"
[models.fixture]
provider="fixture"
model="actual-fixture-model"
`,
    ],
    [
      path.join(workspaceRoot, "codant.toml"),
      `[castes]
worker="fixture"
scout="fixture"
`,
    ],
  ]);
  const state = {
    files: new Map(),
    taskWriters: [],
    writerCalls: [],
    taskStorage: new Map(),
    factoryModels: 0,
    storeConnections: [],
    storeCommitFault: undefined,
    storeSqlEvents: [],
    factoryStop: new Error("Owned factory after-storage boundary"),
    directories: new Set([dir]),
    allowed: new Set(),
    handles: new Set(),
    events: [],
    faults: [],
    inode: 9_007_199_254_740_993n,
    clock: 1_000_000n,
    now: 21,
    uuids: 0,
    outside: 0,
    danger: 0,
    rawLoads: 0,
    onAppend: undefined,
    onHook: undefined,
    cachePorts: [],
    webDenied: 0,
    cacheDenied: new Error("Owned cache observation: executor remains DENY"),
    messageResults: [],
    plans: [],
    inputs: [],
    workerRuns: 0,
    runningWorkers: 0,
    tasks: new Map(),
    registry: new Map(),
    timers: new Set(),
    submits: 0,
    renewals: 0,
    completes: 0,
    failures: 0,
    cancels: 0,
    workerConstructs: 0,
    hookEvents: [],
    fatal: [],
    executionFailure: undefined,
    terminalFailure: undefined,
    renewalFailure: undefined,
    modelPlans: [],
    modelRequests: [],
    modelCalls: 0,
    binds: 0,
    httpRequests: [],
    runningModels: 0,
    compactEvents: [],
    onIO: undefined,
    viewWrites: 0,
    checkpointCalls: [],
    traceCalls: [],
    adoptedCallbacks: 0,
    legacyCount: 0,
    commandPlans: [],
    commands: [],
    policyReads: [],
    streamRequests: [],
    streamCalls: 0,
    telemetry: [],
    hookLogs: [],
    emittedHooks: [],
    approvals: [],
    projectFiles: new Set(),
    referenceStats: new Set(),
    projectReads: 0,
    streamPlans: [],
    sessionEvents: [],
    preTools: 0,
    postTools: 0,
    runtimeDone: 0,
    runtimeWorkers: [],
    runningTasks: 0,
    leases: new Set(),
    runtimeDrains: 0,
    runtimeDeps: [],
    taskResults: [],
    taskErrors: [],
    deposits: [],
    evidenceWrites: [],
    timeouts: new Set(),
    virtualNow: 0,
    busNow: 1000,
    reviewChanges: new Map(),
    mergeCalls: 0,
    prepareCalls: 0,
    requestedCancels: [],
    registryFailure: undefined,
    configReads: [],
    configGate: undefined,
    workerInitFailure: undefined,
    factoryModelClients: [],
    actualRegistry: undefined,
    roleBindings: [],
    roleMemoryCalls: [],
    roleMemory: undefined,
    roleGitCalls: 0,
    budgetBindings: [],
    budgetOwners: [],
    domainIO: [],
    domainSyncCalls: 0,
    stdoutWrites: [],
    stderrWrites: [],
    transport: undefined,
    transportCreates: 0,
    approvalResults: [],
    resetAborts: 0,
  };
  // S2b: exact derived-state Map ports plus the explicit root's uncreated Task-history discovery.
  const schedulerIO =
    options.schedulerState === true
      ? {
          dataDir: path.join(dir, "scheduler-fixture"),
          files: new Map(),
          events: [],
          onIO: undefined,
        }
      : undefined;
  if (schedulerIO) schedulerIO.path = path.join(schedulerIO.dataDir, "scheduler.json");
  const outside = () => {
    state.outside++;
    throw new Error("Outside DDD20 S2c2b owned memory fixture");
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const missing = () => Object.assign(new Error("Owned entry missing"), { code: "ENOENT" });
  const s6SessionCoordinates = new Set();
  const register = (session) => {
    if (s6Queries) {
      if (!storage.has(session.id)) {
        assert.ok(storage.size < 3);
        if (storage.size > 0) {
          assert.ok(s6SessionCoordinates.size < 2);
          s6SessionCoordinates.add(session.id);
        }
      }
    } else assert.ok(storage.size < 2 || storage.has(session.id));
    assert.match(session.id, /^chat-[a-z0-9]+-[0-9a-f-]{36}$/);
    const value = {
      raw: path.join(dir, session.id + ".jsonl"),
      meta: path.join(writesDir, session.id),
    };
    if (s6Queries && storage.has(session.id)) assert.deepEqual(storage.get(session.id), value);
    storage.set(session.id, value);
    state.allowed.add(value.raw);
    return value;
  };
  const registerTask = (id) => {
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.ok(state.taskStorage.size < 16 || state.taskStorage.has(id));
    const value = { raw: path.join(taskDir, id + ".jsonl"), meta: path.join(taskWritesDir, id) };
    state.taskStorage.set(id, value);
    storage.set(id, value);
    state.allowed.add(value.raw);
    return value;
  };
  const rawFiles = () => [...storage.values()].map((value) => value.raw);
  const metaDirs = () => [...storage.values()].map((value) => value.meta);
  const directory = (name) =>
    [dir, writesDir, viewsDir, taskDir, taskWritesDir, ...metaDirs()].includes(name);
  const project = (name, text) => {
    assert.match(name, /^(?:一|budget|denied|gone|old|a|b)\.txt$/u);
    const filename = path.join(workspaceRoot, name);
    state.projectFiles.add(filename);
    state.allowed.add(filename);
    if (text !== undefined) put(filename, text);
    if (domainFS && !domainFS.nodes.has(filename))
      domainDefine(name, {
        writable: ["a.txt", "b.txt", "old.txt"].includes(name),
        missing: text === undefined,
      });
    return filename;
  };
  const put = (name, bytes, extra = {}) => {
    if (state.projectFiles.has(name)) {
      assert.ok(
        path.dirname(name) === workspaceRoot ||
          (options.writeDomains === true && domainFS.roots.has(path.dirname(name))),
      );
    } else if (path.dirname(name) === viewsDir) {
      const owner = [...storage.keys()].find((id) => path.basename(name).startsWith(id + "."));
      assert.ok(storage.has(owner));
      assert.match(path.basename(name), new RegExp(`^${owner}\\.[0-9a-f-]{36}\\.json$`));
      state.allowed.add(name);
      state.directories.add(viewsDir);
    } else if ([dir, taskDir].includes(path.dirname(name)) && !rawFiles().includes(name)) {
      const owner = [...storage.keys()].find((id) => path.basename(name).startsWith(id + "."));
      assert.ok(storage.has(owner));
      assert.match(path.basename(name), new RegExp(`^${owner}\\.arc-[1-9]\\d*\\.jsonl$`));
      state.allowed.add(name);
    } else if (!rawFiles().includes(name)) {
      assert.ok(metaDirs().includes(path.dirname(name)));
      assert.match(path.basename(name), /^[0-9a-f-]{36}\.(?:json|done)$/);
      const batchId = path.basename(name).slice(0, -5);
      for (const suffix of ["json", "done"])
        state.allowed.add(path.join(path.dirname(name), `${batchId}.${suffix}`));
      state.directories.add(path.dirname(path.dirname(name)));
      state.directories.add(path.dirname(name));
    }
    assert.ok(Buffer.byteLength(bytes) <= 512 * 1024);
    const old = state.files.get(name),
      stamp = ++state.clock;
    state.files.set(name, {
      bytes: Buffer.from(bytes),
      dev: 18_014_398_509_481_985n,
      ino: old?.ino ?? ++state.inode,
      mtimeNs: stamp,
      ctimeNs: stamp,
      ...extra,
    });
  };
  const info = (cell, bigint, directory = false) => ({
    dev: bigint ? (cell?.dev ?? 1n) : Number(cell?.dev ?? 1n),
    ino: bigint ? (cell?.ino ?? 2n) : Number(cell?.ino ?? 2n),
    size: bigint ? BigInt(cell?.bytes.length ?? 0) : (cell?.bytes.length ?? 0),
    mtimeNs: cell?.mtimeNs ?? 1n,
    ctimeNs: cell?.ctimeNs ?? 1n,
    isFile: () => !directory,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  });
  // S3b metadata and business writes are exact Map nodes, never native fallback or an authorization implementation.
  const domainFS =
    options.writeDomains === true
      ? { nodes: new Map(), roots: new Set([workspaceRoot]), writable: new Set() }
      : undefined;
  const domainDefine = (name, config = {}) => {
    assert.ok(domainFS && domainFS.nodes.size < 40);
    const root = config.root ?? workspaceRoot;
    assert.ok(domainFS.roots.has(root));
    assert.ok(/^(?:a|b|old|gone|denied|alias|leaf|other|extra-\d+-x{200})\.txt$/.test(name));
    const filename = path.join(root, name);
    const physical = config.physical ?? filename;
    assert.ok(physical === filename || domainFS.nodes.has(physical));
    assert.ok(
      config.source === undefined ||
        config.source === filename ||
        domainFS.nodes.has(config.source),
    );
    domainFS.nodes.set(filename, {
      physical,
      link: config.link === true,
      missing: config.missing === true,
      source: config.source ?? physical,
      cell: { bytes: Buffer.alloc(0), dev: 1n, ino: ++state.inode },
      unknown: config.unknown === true,
    });
    if (config.writable === true) {
      assert.ok(["a.txt", "b.txt", "old.txt"].includes(name));
      domainFS.writable.add(filename);
    }
    return filename;
  };
  if (domainFS) {
    domainFS.nodes.set(workspaceRoot, {
      physical: workspaceRoot,
      directory: true,
      cell: { dev: 1n, ino: 2n },
    });
    domainFS.nodes.set(path.join(workspaceRoot, ".codant-backup"), {
      physical: path.join(workspaceRoot, ".codant-backup"),
      missing: true,
      directory: true,
    });
  }
  const domainMetadata = (name, lstat = false) => {
    assert.ok(domainFS && ++state.domainSyncCalls <= 4096);
    const node = domainFS.nodes.get(name);
    assert.ok(node, "Only explicitly defined S3b Map metadata nodes may be queried");
    if (node.error !== undefined) throw node.error;
    if (node.missing) {
      const ActualError = Object.getPrototypeOf(
        modules.get(new URL("ant/file-version.ts", core).href).namespace.FileVersionConflict,
      );
      throw Object.assign(new ActualError("Explicit owned Map entry missing"), { code: "ENOENT" });
    }
    const cell = state.files.get(node.source ?? name) ?? node.cell;
    const complete = { ...cell, bytes: cell?.bytes ?? Buffer.alloc(0) };
    const result = info(
      node.unknown ? { ...complete, ino: 0n } : complete,
      true,
      node.directory === true,
    );
    result.isSymbolicLink = () => lstat && node.link === true;
    return result;
  };
  const domainRealpath = (name) => {
    domainMetadata(name, true);
    return domainFS.nodes.get(name).physical;
  };
  const domainEvent = async (event) => {
    assert.ok(state.domainIO.length < 96);
    state.domainIO.push(event);
    await state.onIO?.(event);
  };
  const domainRoot = (name) => {
    assert.ok(domainFS && ["owned-exec", "owned-other"].includes(name));
    const root = path.join(workspaceRoot, name);
    if (domainFS.roots.has(root)) return root;
    domainFS.roots.add(root);
    domainFS.nodes.set(root, {
      physical: root,
      directory: true,
      cell: { bytes: Buffer.alloc(0), dev: 1n, ino: ++state.inode },
    });
    domainFS.nodes.set(path.join(root, ".codant-backup"), {
      physical: path.join(root, ".codant-backup"),
      missing: true,
      directory: true,
    });
    for (const filename of ["a.txt", "b.txt", "old.txt"]) {
      const source = state.files.get(path.join(workspaceRoot, filename));
      if (source) {
        const target = domainDefine(filename, { root, writable: true });
        state.projectFiles.add(target);
        state.allowed.add(target);
        put(target, source.bytes, { ino: ++state.inode });
      }
    }
    return root;
  };
  const fault = (which, op, options = {}) => {
    const error = options.error ?? new Error(`Owned ${which} ${op} failure`);
    state.faults.push({ which, op, remaining: 1, skip: 0, ...options, error });
    return error;
  };
  const hit = (which, op, data) => {
    const rule = state.faults.find(
      (item) =>
        item.which === which && item.op === op && item.remaining && (!item.when || item.when(data)),
    );
    if (!rule) return undefined;
    if (rule.skip) {
      rule.skip--;
      return undefined;
    }
    rule.remaining--;
    return rule;
  };
  const memoryFS = {
    readFile: async (name, encoding) => {
      assert.equal(encoding, "utf8");
      if (configFiles.has(name)) {
        state.configReads.push(name);
        assert.ok(state.configReads.length < 64);
        if (state.configGate !== undefined) {
          const held = state.configGate;
          state.configGate = undefined;
          await held.wait;
        }
        return configFiles.get(name);
      }
      if (
        domainFS &&
        domainFS.roots.has(path.dirname(path.dirname(name))) &&
        path.basename(path.dirname(name)) === ".codant-backup" &&
        /^[0-9a-f]{8}-(?:a|b|old)\.txt$/.test(path.basename(name)) &&
        state.files.has(name)
      ) {
        const backup = state.files.get(name);
        assert.ok(backup.bytes.length <= 16384);
        await domainEvent({ op: "review-backup-read", name });
        return backup.bytes.toString("utf8");
      }
      if (!state.projectFiles.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      assert.ok(cell.bytes.length <= 16384 && state.projectReads < 40);
      state.projectReads++;
      state.events.push({ op: "review-read", name });
      return cell.bytes.toString("utf8");
    },
    stat: async (name, options) => {
      if (domainFS?.nodes.has(name)) {
        await domainEvent({ op: "stat", name });
        const value = domainMetadata(name);
        return options?.bigint
          ? value
          : { ...value, dev: Number(value.dev), ino: Number(value.ino), size: Number(value.size) };
      }
      if (name === workspaceRoot) return info(undefined, options?.bigint, true);
      if (state.referenceStats.has(name)) throw missing();
      if (!state.projectFiles.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    mkdir: async (name, options) => {
      if (
        domainFS &&
        (domainFS.roots.has(name) ||
          [...domainFS.roots].some((root) => name === path.join(root, ".codant-backup")))
      ) {
        assert.equal(options?.recursive, true);
        domainFS.nodes.get(name).missing = false;
        await domainEvent({ op: "mkdir", name });
        return;
      }
      if (!directory(name) || options?.recursive !== true) return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
      if (domainFS?.nodes.has(name)) return domainRealpath(name);
      if (name === workspaceRoot) return name;
      if (name === path.join(workspaceRoot, "unreadable") && state.walkUnavailable) return name;
      if (state.projectFiles.has(name)) {
        if (!state.files.has(name)) throw missing();
        return name;
      }
      if (!directory(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      return name;
    },
    lstat: async (name, options) => {
      if (state.directories.has(name)) return info(undefined, options?.bigint, true);
      if (directory(name)) throw missing();
      if (!state.allowed.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    readdir: async (name) => {
      if (![dir, writesDir, taskDir, taskWritesDir, ...metaDirs()].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      if (name === dir || name === taskDir)
        return [...state.files.keys()]
          .filter((file) => path.dirname(file) === name)
          .map((file) => path.basename(file));
      if (name === writesDir || name === taskWritesDir)
        return [...storage]
          .filter(
            ([, value]) => path.dirname(value.meta) === name && state.directories.has(value.meta),
          )
          .map(([id]) => id);
      return [...state.files.keys()]
        .filter((file) => path.dirname(file) === name)
        .map((file) => path.basename(file));
    },
    open: async (name, flags, mode) => {
      if (!state.allowed.has(name)) return outside();
      assert.ok(mode === 0o600 || (flags === "r" && mode === undefined));
      assert.ok(["r", "wx", "wx+", "ax+", existingAppend].includes(flags));
      const projectRead = state.projectFiles.has(name);
      if (projectRead) assert.equal(flags, "r");
      const which = projectRead
        ? "project:" + path.basename(name)
        : path.dirname(name) === viewsDir
          ? "view"
          : rawFiles().includes(name)
            ? "raw"
            : name.endsWith(".done")
              ? "done"
              : "intent";
      state.events.push({ op: "open", name, which, flags });
      await state.onIO?.({ op: "open", name, which, flags });
      const opening = hit(which, "open");
      if (opening) throw opening.error; // No FD or owned cell is allocated on a failed open.
      let cell = state.files.get(name);
      if (flags === "wx" || flags === "wx+" || flags === "ax+") {
        assert.equal(flags === "ax+", rawFiles().includes(name));
        if (cell) throw Object.assign(new Error("Owned entry exists"), { code: "EEXIST" });
        put(name, "");
        cell = state.files.get(name);
      } else if (!cell) throw missing();
      let ended = false,
        cursor = 0;
      const live = () => {
        if (ended) return outside();
      };
      const handle = {
        ...(domainFS && projectRead
          ? {
              readFile: async () => {
                live();
                assert.ok(cell.bytes.length <= 16384);
                await domainEvent({ op: "snapshot-read", name });
                return Buffer.from(cell.bytes);
              },
            }
          : {}),
        stat: async (options) => {
          live();
          await state.onIO?.({ op: "fd-stat", which, name });
          const failure = hit(which, "stat");
          if (failure) throw failure.error;
          return info(cell, options?.bigint);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.ok(
            Buffer.isBuffer(buffer) &&
              Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 1024 * 1024 &&
              ((projectRead && position === null) ||
                (Number.isSafeInteger(position) && position >= 0)),
          );
          if (projectRead) {
            assert.ok(state.projectReads < 40 && cell.bytes.length <= 64 * 1024);
            state.projectReads++;
          }
          const rule = hit(which, "read");
          if (rule) throw rule.error;
          const start = position === null ? cursor : position;
          await state.onIO?.({ op: "read", which, name, position: start, length });
          const count = Math.max(0, Math.min(length, cell.bytes.length - start));
          cell.bytes.copy(buffer, offset, start, start + count);
          if (position === null) cursor += count;
          state.events.push({ op: "read", which, name, position: start, length, count, handle });
          return { bytesRead: count, buffer };
        },
        writeFile: async (text, encoding) => {
          live();
          assert.equal(which, "view");
          assert.equal(flags, "wx");
          assert.equal(encoding, "utf8");
          assert.equal(typeof text, "string");
          assert.ok(Buffer.byteLength(text) <= 512 * 1024);
          const rule = hit(which, "write"),
            count = rule ? (rule.partial ?? 0) : Buffer.byteLength(text);
          cell.bytes = Buffer.from(text).subarray(0, count);
          cell.mtimeNs = cell.ctimeNs = ++state.clock;
          state.viewWrites++;
          state.events.push({ op: "write", which, name, count });
          await state.onIO?.({ op: "write", which, name });
          if (rule) throw rule.error;
        },
        appendFile: async (bytes) => {
          live();
          assert.notEqual(flags, "r");
          assert.ok(Buffer.isBuffer(bytes));
          state.onAppend?.(which);
          const rule = hit(which, "append", bytes),
            count = rule ? (rule.partial ?? 0) : bytes.length;
          assert.ok(count >= 0 && count <= bytes.length && cell.bytes.length + count <= 512 * 1024);
          if (count) {
            cell.bytes = Buffer.concat([cell.bytes, bytes.subarray(0, count)]);
            cell.mtimeNs = cell.ctimeNs = ++state.clock;
          }
          state.events.push({ op: "append", which, count });
          await state.onIO?.({ op: "append", which, name, count });
          if (rule) throw rule.error;
        },
        sync: async () => {
          live();
          state.events.push({ op: "sync", which });
          await state.onIO?.({ op: "sync", which, name });
          const rule = hit(which, "sync");
          if (rule) throw rule.error;
        },
        close: async () => {
          if (ended) return;
          state.events.push({ op: "close", which, handle });
          await state.onIO?.({ op: "close", which, name, handle });
          const rule = hit(which, "close", handle);
          if (rule) throw rule.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      state.handles.add(handle);
      return handle;
    },
    copyFile: async (source, target, flag) => {
      assert.ok(rawFiles().includes(source));
      assert.equal(flag, constants.COPYFILE_EXCL);
      assert.equal(path.dirname(target), dir);
      const owner = path.basename(source).slice(0, -6);
      assert.match(path.basename(target), new RegExp(`^${owner}\\.arc-[1-9]\\d*\\.jsonl$`));
      if (state.files.has(target))
        throw Object.assign(new Error("Owned arc exists"), { code: "EEXIST" });
      const cell = state.files.get(source);
      if (!cell) throw missing();
      put(target, cell.bytes);
      state.events.push({ op: "copy", source, target });
    },
    async opendir(name) {
      if (name === path.join(workspaceRoot, "unreadable") && state.walkUnavailable)
        throw state.walkUnavailable;
      assert.equal(name, workspaceRoot);
      assert.ok(state.projectFiles.size <= 7);
      const names = [...state.projectFiles].filter((file) => state.files.has(file));
      state.events.push({ op: "opendir", name });
      return {
        async *[Symbol.asyncIterator]() {
          for (const file of names)
            yield { name: path.basename(file), isFile: () => true, isDirectory: () => false };
          if (state.walkUnavailable)
            yield { name: "unreadable", isFile: () => false, isDirectory: () => true };
        },
      };
    },
    rename: domainFS
      ? async (source, target) => {
          assert.ok(domainFS.writable.has(target) && path.dirname(source) === path.dirname(target));
          assert.match(path.basename(source), /^\.[0-9a-f]{8}\.tmp$/);
          assert.ok(state.files.has(source));
          state.files.set(target, state.files.get(source));
          state.files.delete(source);
          domainFS.nodes.get(target).missing = false;
          await domainEvent({ op: "rename", source, target });
        }
      : danger,
    writeFile: domainFS
      ? async (name, value) => {
          const root = [...domainFS.roots].find(
            (root) =>
              path.dirname(name) === root ||
              path.dirname(name) === path.join(root, ".codant-backup"),
          );
          assert.ok(
            root &&
              (path.dirname(name) === root
                ? /^\.[0-9a-f]{8}\.tmp$/
                : /^[0-9a-f]{8}-(?:a|b|old)\.txt$/
              ).test(path.basename(name)),
          );
          assert.ok(typeof value === "string" || Buffer.isBuffer(value));
          assert.ok(Buffer.byteLength(value) <= 16384 && !state.files.has(name));
          const stamp = ++state.clock;
          state.files.set(name, {
            bytes: Buffer.from(value),
            dev: 18_014_398_509_481_985n,
            ino: ++state.inode,
            mtimeNs: stamp,
            ctimeNs: stamp,
          });
          await domainEvent({ op: "write", name });
        }
      : danger,
    rm: danger,
    unlink: danger,
    truncate: danger,
  };
  if (s6Queries) {
    // Actual catalog/image consumers use only existing registered coordinates in this Map.
    const originalOpendir = memoryFS.opendir,
      originalMkdir = memoryFS.mkdir,
      originalWrite = memoryFS.writeFile;
    let catalogOpens = 0,
      imageWrites = 0,
      catalogOwner;
    const attachmentDirectory = (name) =>
      path.dirname(name) === path.join(dir, "attachments") &&
      /^chat-[a-z0-9]+-[0-9a-f-]{36}$/.test(path.basename(name)) &&
      storage.has(path.basename(name));
    memoryFS.opendir = async (name) => {
      if (name !== dir) return originalOpendir(name);
      assert.ok(catalogOpens++ < 4);
      assert.equal(catalogOwner, undefined);
      const names = [...state.files.keys()]
        .filter(
          (file) =>
            path.dirname(file) === dir && state.allowed.has(file) && file.endsWith(".jsonl"),
        )
        .map((file) => path.basename(file));
      assert.ok(names.length <= 32);
      let offset = 0,
        closed = false;
      const descriptor = {
        async read() {
          assert.equal(closed, false);
          return offset === names.length
            ? null
            : { name: names[offset++], isDirectory: () => false };
        },
        async close() {
          if (!closed) {
            assert.equal(catalogOwner, descriptor);
            closed = true;
            catalogOwner = undefined;
            state.handles.delete(descriptor);
          }
        },
      };
      catalogOwner = descriptor;
      state.handles.add(descriptor);
      state.events.push({ op: "s6-catalog-opendir", name, entries: names.length });
      return descriptor;
    };
    memoryFS.mkdir = async (name, config) => {
      if (!attachmentDirectory(name)) return originalMkdir(name, config);
      assert.equal(config?.recursive, true);
      assert.deepEqual(Reflect.ownKeys(config), ["recursive"]);
      state.directories.add(name);
      state.events.push({ op: "s6-attachment-mkdir", name });
    };
    memoryFS.writeFile = async (name, bytes, config) => {
      if (!attachmentDirectory(path.dirname(name))) return originalWrite(name, bytes, config);
      assert.equal(config, undefined);
      assert.match(path.basename(name), /^[0-9a-f]{8}\.png$/);
      assert.ok(Buffer.isBuffer(bytes) && bytes.length <= 128 && imageWrites++ < 4);
      assert.equal(state.files.has(name), false);
      const stamp = ++state.clock;
      state.files.set(name, {
        bytes: Buffer.from(bytes),
        dev: 18_014_398_509_481_985n,
        ino: ++state.inode,
        mtimeNs: stamp,
        ctimeNs: stamp,
      });
      state.events.push({ op: "s6-attachment-write", name, bytes: bytes.length });
    };
  }
  if (schedulerIO) {
    const originalOpen = memoryFS.open,
      originalMkdir = memoryFS.mkdir,
      originalLstat = memoryFS.lstat,
      originalRename = memoryFS.rename;
    const candidate = (name) =>
      path.dirname(name) === schedulerIO.dataDir &&
      /^scheduler\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(
        path.basename(name),
      );
    const event = async (value) => {
      assert.ok(schedulerIO.events.length < 128);
      schedulerIO.events.push(value);
      await schedulerIO.onIO?.(value);
    };
    memoryFS.lstat = async (name, config) => {
      if (name !== path.join(schedulerIO.dataDir, "task-history", ".writes"))
        return originalLstat(name, config);
      assert.equal(config, undefined);
      await event({ op: "empty-task-history-lstat", name });
      throw missing(); // This fixture accepts no Task-history writes; original recovery handles ENOENT.
    };
    memoryFS.mkdir = async (name, config) => {
      if (name !== schedulerIO.dataDir) return originalMkdir(name, config);
      assert.equal(config?.recursive, true);
      await event({ op: "mkdir", name });
    };
    memoryFS.open = async (name, flags, mode) => {
      if (name !== schedulerIO.path && !candidate(name)) return originalOpen(name, flags, mode);
      assert.ok(schedulerIO.files.size < 8);
      const reading = name === schedulerIO.path;
      assert.equal(flags, reading ? "r" : "wx");
      assert.equal(mode, reading ? undefined : 0o600);
      await event({ op: "open", name, flags, mode });
      let cell = schedulerIO.files.get(name);
      if (reading && !cell) throw missing();
      if (!reading) {
        assert.equal(cell, undefined);
        cell = { bytes: Buffer.alloc(0) };
        schedulerIO.files.set(name, cell);
      }
      let ended = false,
        cursor = 0;
      const live = () => assert.equal(ended, false);
      const handle = {
        async read(buffer, offset, length, position) {
          live();
          assert.equal(reading, true);
          assert.equal(position, null);
          assert.ok(Buffer.isBuffer(buffer) && buffer.length === 65537);
          assert.equal(offset, cursor);
          assert.equal(length, 65537 - cursor);
          await event({ op: "read", name, offset, length, handle });
          const count = Math.max(0, Math.min(length, cell.bytes.length - cursor));
          cell.bytes.copy(buffer, offset, cursor, cursor + count);
          cursor += count;
          return { bytesRead: count, buffer };
        },
        async writeFile(text, encoding) {
          live();
          assert.equal(reading, false);
          assert.equal(encoding, "utf8");
          assert.equal(typeof text, "string");
          assert.ok(Buffer.byteLength(text) <= 65536);
          await event({ op: "write", name, text, handle });
          cell.bytes = Buffer.from(text);
        },
        async sync() {
          live();
          assert.equal(reading, false);
          await event({ op: "sync", name, handle });
        },
        async close() {
          if (ended) return;
          ended = true;
          state.handles.delete(handle);
          await event({ op: "close", name, handle });
        },
      };
      state.handles.add(handle);
      return handle;
    };
    memoryFS.rename = async (source, target) => {
      if (
        source !== schedulerIO.path &&
        !candidate(source) &&
        target !== schedulerIO.path &&
        !candidate(target)
      )
        return originalRename(source, target);
      assert.equal(candidate(source), true);
      assert.equal(target, schedulerIO.path);
      const cell = schedulerIO.files.get(source);
      assert.ok(cell);
      await event({ op: "rename", source, target });
      // This models publishing derived state only. Raw JSONL/arc remain in the original separate Map.
      schedulerIO.files.set(target, { bytes: Buffer.from(cell.bytes) });
      schedulerIO.files.delete(source);
    };
  }
  class MemoryDate extends Date {
    static now() {
      assert.ok(state.now < 2000);
      state.now++;
      return state.virtualNow++;
    }
  }
  const timer = (callback, milliseconds) => {
    const originalFourthLease =
      state.timers.size === 8 &&
      milliseconds === 30_000 &&
      state.actualRegistry?.listByCaste("worker").length === 4;
    assert.ok(
      (state.timers.size < 8 || originalFourthLease) &&
        [100, 30_000, 60_000, 30 * 60_000].includes(milliseconds),
    );
    const value = { callback, milliseconds, unref: () => value };
    state.timers.add(value);
    return value;
  };
  const untimer = (value) => {
    state.timers.delete(value);
  };
  const queueTimeouts = new WeakSet();
  const timeout = (callback, milliseconds) => {
    const originalQueueTimer =
      milliseconds === 1000 &&
      String(new Error().stack).includes(new URL("scout-subtask-queue.ts", api).href + ":");
    if (originalQueueTimer)
      assert.equal(
        [...state.timeouts].some((value) => value.milliseconds === 1000),
        false,
      );
    assert.ok(
      originalQueueTimer ||
        (options.budgetWire === true && milliseconds === 0) ||
        [50, 250, 500, 5000, 30_000, 120_000, 300_000].includes(milliseconds),
    );
    assert.ok(state.timeouts.size < 8);
    const value = { callback, milliseconds, unref: () => value };
    if (originalQueueTimer) queueTimeouts.add(value);
    state.timeouts.add(value);
    return value;
  };
  const fireWait = (advance = 500) => {
    assert.ok(Number.isSafeInteger(advance) && advance >= 500 && advance <= 120_001);
    const value = [...state.timeouts].find((value) => value.milliseconds === 500);
    assert.ok(value, "The actual completion gate must have dispatched its 500ms wait");
    state.timeouts.delete(value);
    state.virtualNow += advance;
    value.callback();
  };
  const budgetWire =
    options.budgetWire === true
      ? budgetWireProfile({
          outside,
          state,
          timeout,
          untimer: (value) => state.timeouts.delete(value),
        })
      : undefined;
  const registrySubscribers = new Set();
  const registry = {
    register(kind) {
      assert.ok(["worker", "scout", "soldier"].includes(kind));
      if (state.registryFailure) throw state.registryFailure;
      assert.ok(state.registry.size < 8 && state.workerConstructs < 16);
      const handle = {
        id: "owned-" + kind + "-" + ++state.workerConstructs,
        kind,
        caste: kind,
        depth: 0,
        status: "pending-init",
        spawnedAt: MemoryDate.now(),
        lastActiveAt: MemoryDate.now(),
        abortController: new AbortController(),
      };
      handle.agentPath = "/queen/" + handle.id; // Finite registry-address port; no mailbox transport.
      state.registry.set(handle.id, handle);
      state.registryListener?.({ kind: "registered", ant: handle });
      return handle;
    },
    get(id) {
      assert.match(id, /^owned-(?:worker|scout|soldier)-\d+$/);
      return state.registry.get(id);
    },
    resetAbort(id) {
      state.resetAborts++;
      const handle = registry.get(id);
      assert.ok(handle);
      handle.abortController = new AbortController();
    },
    setStatus(id, status) {
      const ant = registry.get(id);
      assert.ok(ant);
      ant.status = status;
      ant.lastActiveAt = MemoryDate.now();
      state.events.push({ op: "registry-status", id, status });
      state.registryListener?.({ kind: "status", ant });
    },
    setDetail(id, detail) {
      const ant = registry.get(id);
      assert.ok(ant);
      ant.detail = detail;
      ant.lastActiveAt = MemoryDate.now();
      state.events.push({ op: "registry-detail", id, detail });
    },
    unregister(id, reason) {
      assert.match(id, /^owned-(?:worker|scout|soldier)-\d+$/);
      const ant = state.registry.get(id);
      state.registry.delete(id);
      state.events.push({ op: "registry-release", id, reason });
      if (ant) {
        const change = { kind: "unregistered", ant, reason };
        state.registryListener?.(change);
        for (const listener of [...registrySubscribers]) {
          try {
            listener(change);
          } catch {
            /* Match the actual registry's independent observer isolation. */
          }
        }
      }
    },
    list: () => [...state.registry.values()],
    listRunning: () => [...state.registry.values()].filter((ant) => ant.status === "running"),
    subscribe(listener) {
      assert.equal(typeof listener, "function");
      assert.ok(registrySubscribers.size < 4);
      registrySubscribers.add(listener);
      const unsubscribe = () => {
        registrySubscribers.delete(listener);
      };
      engines.add({ close: unsubscribe, drain: () => Promise.resolve() }); // Captured original primitive subscription only.
      return unsubscribe;
    },
    setOnChange(listener) {
      assert.equal(state.registryListener, undefined);
      state.registryListener = listener;
      return () => {
        if (state.registryListener === listener) state.registryListener = undefined;
      };
    },
    capacityOf() {
      return { slotsFree: true, totalFree: true, depthOk: true };
    },
  };
  const task = (id) => {
    const value = state.tasks.get(id);
    assert.ok(value);
    return value;
  };
  const own = (promise) => {
    assert.ok(ownedOperations.size < 8);
    ownedOperations.add(promise);
    void promise.then(
      () => ownedOperations.delete(promise),
      () => ownedOperations.delete(promise),
    );
    return promise;
  };
  const gate = () => {
    assert.ok(gates.size < 4);
    let resolve;
    const wait = new Promise((done) => {
      resolve = done;
    });
    const value = {
      wait,
      release() {
        gates.delete(value);
        resolve();
      },
    };
    gates.add(value);
    return value;
  };
  class MemoryPolicy {
    constructor() {
      outside();
    }
  }
  class MemorySandbox {
    constructor() {
      outside();
    }
  }
  const projectConfig = Object.freeze({ rootMarkers: [], fallbackFilenames: [] });
  const bound = Object.freeze({
    alias: "fixture",
    provider: "memory-fixture",
    model: "actual-fixture-model",
    wire: options.wire ?? "openai-responses",
    baseUrl: "https://memory.invalid/v1",
    apiKey: "never-emitted-fixture-secret",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: options.window ?? 128_000,
    maxOutputTokens: 2048,
  });
  const modelClient = {
    readProjectDocConfig: async () => projectConfig,
    bind: async () => {
      state.binds++;
      return bound;
    },
    resolveWebSearch: async () => ({ mode: "none" }),
    adapterFor: (requested) => {
      assert.equal(requested, bound);
      return {
        complete: async (actualBound, request) => {
          assert.equal(actualBound, bound);
          request.signal?.throwIfAborted();
          assert.ok(state.modelCalls < 8);
          assert.ok(
            (request.tools ?? []).every((tool) =>
              [
                "read_file",
                "grep",
                "glob",
                "list_dir",
                "update_plan",
                "edit_file",
                "apply_patch",
                "bash",
                "web_fetch",
                "write_file",
                "spawn_ant",
                "wait_ants",
                "inspect_skill_package",
                "publish_skill",
              ].includes(tool.name),
            ),
          );
          state.modelCalls++;
          state.modelRequests.push(plain(request));
          const plan = state.modelPlans.shift();
          assert.equal(typeof plan, "function", "Only explicitly scripted owned model calls");
          state.runningModels++;
          try {
            return await plan(request);
          } finally {
            state.runningModels--;
          }
        },
        stream: async function* (actualBound, request) {
          assert.equal(actualBound, bound);
          request.signal?.throwIfAborted();
          assert.ok(
            (request.tools ?? []).every((tool) =>
              [
                "read_file",
                "grep",
                "glob",
                "list_dir",
                "update_plan",
                "edit_file",
                "apply_patch",
                "bash",
                "web_fetch",
                "write_file",
                "spawn_ant",
                "wait_ants",
                "inspect_skill_package",
                "publish_skill",
              ].includes(tool.name),
            ),
          );
          assert.ok(state.streamCalls < 8);
          state.streamCalls++;
          state.streamRequests.push(plain({ ...request, signal: undefined }));
          const plan = state.streamPlans.shift();
          assert.ok(plan && typeof plan === "object", "Only explicitly scripted owned streams");
          if (plan.observe !== undefined) {
            assert.equal(typeof plan.observe, "function");
            await plan.observe(request);
          }
          if (plan.wait !== undefined) await plan.wait;
          request.signal?.throwIfAborted();
          if (plan.name) {
            assert.ok(["read_file", "grep"].includes(plan.name));
            yield {
              kind: "tool-call",
              call: {
                callId: "owned-read-" + state.streamCalls,
                name: plan.name,
                arguments: JSON.stringify(plan.args),
              },
            };
            yield { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
            yield { kind: "finish", reason: "tool_use" };
          } else {
            assert.equal(plan.text, "有限内存普通回答");
            yield { kind: "text-delta", text: plan.text };
            request.signal?.throwIfAborted();
            yield { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
            yield { kind: "finish", reason: "stop" };
          }
        },
      };
    },
  };
  const context = createContext(
    {
      URL,
      TextDecoder,
      AbortController: OwnedAbortController,
      AbortSignal,
      structuredClone,
      Date: MemoryDate,
      Buffer: Object.freeze({
        byteLength: Buffer.byteLength,
        from: (value, encoding) => {
          if (s6Queries && encoding !== undefined) {
            assert.ok(["utf8", "base64url", "base64"].includes(encoding));
            assert.ok(typeof value === "string" && Buffer.byteLength(value) <= 65_536);
            if (encoding === "base64") assert.match(value, /^[A-Za-z0-9+/]+={0,2}$/);
            return Buffer.from(value, encoding);
          }
          return Buffer.from(value);
        },
        concat: (values) => {
          assert.ok(values.length <= 2 && values.every(Buffer.isBuffer));
          assert.ok(values.reduce((n, value) => n + value.length, 0) <= 65_536);
          return Buffer.concat(values);
        },
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.alloc(size);
        },
        allocUnsafe: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 512 * 1024);
          return Buffer.allocUnsafe(size);
        },
      }),
      process: new Proxy(
        {},
        {
          get(_t, key) {
            if (key === "platform" && options.writeDomains === true) return process.platform;
            if (key === "env") return Object.freeze({ CODANT_DATA_DIR: dir });
            if (key === "cwd") return () => workspaceRoot;
            if (key === "stdout") {
              assert.ok(state.output);
              return state.output;
            }
            if (key === "on")
              return (event, callback) => {
                assert.equal(event, "SIGINT");
                processEvents.on(event, callback);
              };
            if (key === "off")
              return (event, callback) => {
                assert.equal(event, "SIGINT");
                processEvents.off(event, callback);
              };
            if (key === "stderr")
              return Object.freeze({
                write: (text) => {
                  assert.equal(typeof text, "string");
                  assert.ok(text.length <= 4096 && state.events.length < 256);
                  state.events.push({ op: "owned-diagnostic", text });
                  state.stderrWrites.push(text);
                  return true;
                },
              });
            return outside();
          },
        },
      ),
      performance: Object.freeze({ now: () => state.virtualNow }),
      setImmediate: immediate,
      clearImmediate: clearOwnedImmediate,
      fetch: budgetWire?.fetch ?? outside,
      DOMException: budgetWire ? DOMException : undefined,
      setTimeout: timeout,
      clearTimeout: (value) => state.timeouts.delete(value),
      setInterval: timer,
      clearInterval: untimer,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  if (budgetWire) {
    // This finite JSON profile keeps Response.json and the four JSON clone consumers in their own VM realm.
    const jsonPort = new SourceTextModule(
      "export const decode = text => JSON.parse(text); export const clone = value => { const text = JSON.stringify(value); if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) throw new Error('Owned JSON clone outside finite profile'); return JSON.parse(text); };",
      { context, identifier: "owned-s4-response-json" },
    );
    await jsonPort.link(() => outside());
    await jsonPort.evaluate();
    budgetWire.setDecoder(jsonPort.namespace.decode);
    context.structuredClone = jsonPort.namespace.clone;
  }
  const replacements = new Map([
    [
      "node:fs",
      {
        constants: Object.freeze({
          O_RDWR: constants.O_RDWR,
          O_APPEND: constants.O_APPEND,
          COPYFILE_EXCL: constants.COPYFILE_EXCL,
        }),
        statSync: (name, opts) => {
          if (domainFS?.nodes.has(name)) {
            assert.equal(opts?.bigint, true);
            return domainMetadata(name);
          }
          assert.equal(opts?.throwIfNoEntry, false);
          assert.equal(name, taskStorePath);
          return nativeStoreCell ? { size: 100, isFile: () => true } : undefined;
        },
        lstatSync: (name, opts) => {
          if (domainFS?.nodes.has(name)) {
            assert.equal(opts?.bigint, true);
            return domainMetadata(name, true);
          }
          assert.equal(opts?.throwIfNoEntry, false);
          assert.ok(["-wal", "-shm", "-journal"].some((s) => name === taskStorePath + s));
          return undefined;
        },
        openSync: (name, flags) => {
          assert.equal(name, taskStorePath);
          assert.equal(flags, "r");
          return 71;
        },
        readSync: (fd, bytes, offset, length, position) => {
          assert.equal(fd, 71);
          assert.equal(offset, 0);
          assert.equal(length, 100);
          assert.equal(position, 0);
          assert.ok(nativeStoreCell);
          bytes.fill(0);
          bytes.write("SQLite format 3\0");
          bytes[18] = 1;
          bytes[19] = 1;
          return 100;
        },
        closeSync: (fd) => assert.equal(fd, 71),
        existsSync: outside,
        mkdirSync: outside,
        realpathSync: (name) => {
          if (domainFS) return domainRealpath(name);
          assert.equal(name, workspaceRoot);
          return name;
        },
      },
    ],
    ["node:fs/promises", memoryFS],
    [
      "node:net",
      {
        createConnection: (endpoint) => {
          assert.equal(endpoint, "owned-memory-endpoint");
          assert.ok(state.transport);
          state.transportCreates++;
          assert.ok(state.transportCreates <= 2);
          return state.transport.create();
        },
      },
    ],
    ["node:readline/promises", { createInterface: outside }],
    ["node:process", { stdin: Object.freeze({}), stdout: Object.freeze({ write: outside }) }],
    [
      "node:path",
      {
        join: path.join,
        resolve: path.resolve,
        isAbsolute: path.isAbsolute,
        basename: path.basename,
        dirname: path.dirname,
        relative: path.relative,
        sep: path.sep,
      },
    ],
    ["node:os", { homedir: outside }],
    ["node:buffer", { Buffer: Object.freeze({ byteLength: Buffer.byteLength }) }],
    ["node:async_hooks", { AsyncLocalStorage: OwnedAsyncLocalStorage }],
    ["node:string_decoder", { StringDecoder }],
    ["node:util", { isDeepStrictEqual }],
    [
      "node:module",
      {
        createRequire: (url) => {
          assert.equal(url, new URL("bus/task-store.ts", core).href);
          return (name) => {
            assert.equal(name, "node:sqlite");
            return {
              DatabaseSync: class {
                constructor(filename, opts) {
                  assert.equal(filename, taskStorePath);
                  assert.ok(opts === undefined || opts.readOnly === true);
                  assert.ok(state.storeConnections.length < 12);
                  if (!nativeStoreCell) {
                    const db = new DatabaseSync(":memory:");
                    nativeStores.add(db);
                    nativeStoreCell = { db };
                  }
                  this.db = nativeStoreCell.db;
                  this.open = true;
                  state.storeConnections.push(this);
                }
                get isOpen() {
                  return this.open && this.db.isOpen;
                }
                get isTransaction() {
                  return this.db.isTransaction;
                }
                exec(sql) {
                  assert.ok(this.open && typeof sql === "string" && sql.length < 16384);
                  assert.ok(!/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/i.test(sql));
                  if (
                    sql ===
                    "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON"
                  )
                    sql = "PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON";
                  let observed;
                  if (
                    options.delegationTransactions === true &&
                    ["COMMIT", "ROLLBACK"].includes(sql)
                  ) {
                    const command = this.journalCommand;
                    this.journalCommand = undefined;
                    const sourceCommand =
                      command ?? (sql === "ROLLBACK" ? this.rollbackCommand : undefined);
                    this.rollbackCommand = undefined;
                    if (sourceCommand !== undefined) {
                      assert.ok(state.storeSqlEvents.length < 64);
                      observed = { sql, command, fault: false, succeeded: false };
                      state.storeSqlEvents.push(observed);
                      if (sql === "COMMIT") this.rollbackCommand = sourceCommand;
                      const fault = state.storeCommitFault;
                      if (sql === "COMMIT" && fault !== undefined && fault.command === command) {
                        assert.ok(
                          [
                            "task.retryChild",
                            "task.abandonChild",
                            "task.delegationRetired",
                          ].includes(command),
                        );
                        assert.ok(fault.error instanceof Error);
                        state.storeCommitFault = undefined;
                        observed.fault = true;
                        throw fault.error;
                      }
                    }
                  }
                  const result = this.db.exec(sql);
                  if (sql === "COMMIT") this.rollbackCommand = undefined;
                  if (observed) observed.succeeded = true;
                  return result;
                }
                prepare(sql) {
                  assert.ok(this.open && typeof sql === "string" && sql.length < 4096);
                  assert.ok(!/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/i.test(sql));
                  if (sql === "PRAGMA journal_mode")
                    return { get: () => ({ journal_mode: "delete" }) };
                  const statement = this.db.prepare(sql);
                  if (
                    options.delegationTransactions === true &&
                    sql === "INSERT INTO journal VALUES (?, 1, ?, ?, ?)"
                  )
                    return {
                      run: (...parameters) => {
                        assert.equal(parameters.length, 4);
                        assert.equal(typeof parameters[2], "string");
                        this.journalCommand = [
                          "task.retryChild",
                          "task.abandonChild",
                          "task.delegationRetired",
                        ].includes(parameters[2])
                          ? parameters[2]
                          : undefined;
                        return statement.run(...parameters);
                      },
                    };
                  return statement;
                }
                close() {
                  this.open = false;
                  state.events.push({ op: "task-store-close", owner: this });
                }
              },
            };
          };
        },
      },
    ],
    [
      "node:timers/promises",
      {
        setTimeout: budgetWire?.delay ?? outside,
        setImmediate: s6Queries ? () => own(new Promise((resolve) => immediate(resolve))) : outside,
      },
    ],
    [
      new URL("model/image.ts", core).href,
      {
        guardImages: outside,
        imageDataUri: outside,
        isImagePart: (part) => part?.type === "image",
      },
    ],
    [
      new URL("model/sse.ts", core).href,
      {
        SseReader: class {
          constructor() {
            outside();
          }
        },
        streamReadFailure: outside,
      },
    ],
    [
      "node:crypto",
      {
        createHash,
        createHmac,
        timingSafeEqual,
        randomUUID: () => {
          assert.ok(state.uuids < 1024); // Fixed finite capacity cases, original deterministic UUID port.
          const id = `${(++state.uuids).toString(16).padStart(8, "0")}-0000-4000-8000-${state.uuids.toString(16).padStart(12, "0")}`;
          for (const [session, value] of storage) {
            for (const suffix of ["json", "done"])
              state.allowed.add(path.join(value.meta, `${id}.${suffix}`));
            state.allowed.add(path.join(viewsDir, `${session}.${id}.json`));
          }
          return id;
        },
      },
    ],
    [
      new URL("ant/session-history.ts", core).href,
      {
        sessionsDir: () => dir,
        listSavedSessions: outside,
        sweepExpiredSessions: outside,
        readSavedSessionFile: async (requestedDir, id) => {
          if (requestedDir !== dir || id !== sessionId) return outside();
          const cell = state.files.get(rawPath);
          if (!cell) throw missing();
          state.rawLoads++;
          return cell.bytes.toString("utf8"); // Narrow same-Map bytes; catalog/raw-reader are not exercised.
        },
      },
    ],

    [
      new URL("ant/context.ts", core).href,
      {
        discoverProjectDoc: async (requested, config) => {
          assert.ok(requested === workspaceRoot || domainFS?.roots.has(requested));
          assert.ok(Array.isArray(config.rootMarkers) && Array.isArray(config.fallbackFilenames));
          return {
            content:
              options.roles === true
                ? "Owned Map project document: inspect local files and memory."
                : "",
            files: [],
            truncated: false,
          };
        },
        estimateTokens: (text) => Math.ceil(text.length / 4),
      },
    ],

    [new URL("ant/image-session.ts", core).href, { persistImage: outside, persistedText: outside }],
    [
      new URL("ant/history-catalog.ts", core).href,
      {
        findSavedSessionFile: async (requested, id, signal) => {
          assert.equal(requested, dir);
          assert.equal(id, sessionId);
          signal.throwIfAborted();
          return state.files.has(rawPath)
            ? { id: sessionId, filename: path.basename(rawPath) }
            : undefined;
        },
        latestSavedSessionFile: async (requested, signal) => {
          assert.equal(requested, dir);
          signal.throwIfAborted();
          return state.files.has(rawPath) ? { id: sessionId } : undefined;
        },
        readHistoryCatalog: outside,
      },
    ],
    [
      new URL("ant/history-jsonl-filter.ts", core).href,
      {
        HistoryJsonlFilter: class {
          constructor(offset) {
            assert.equal(offset, 0); // Initial capture only; no history content parser is selected.
          }
          push = outside;
          finish = outside;
          invalidate = outside;
        },
      },
    ],
  ]);
  replacements.set("node:url", { fileURLToPath });
  replacements.set("yaml", skillYaml(context, outside));
  const replace = (name, exports) => replacements.set(new URL(name + ".ts", core).href, exports);
  if (budgetWire) replacements.delete(new URL("model/sse.ts", core).href);
  if (s6Queries)
    for (const name of ["ant/history-catalog", "ant/image-session", "model/image"])
      replacements.delete(new URL(name + ".ts", core).href);
  // Actual Task bootstrap/recovery/query are fixed-pinned; no replacement is selected.
  replace("model/keyring", { getKeyringBackend: outside });
  if (!budgetWire)
    for (const [name, key] of [
      ["model/anthropic", "AnthropicMessagesAdapter"],
      ["model/chat", "ChatCompletionsAdapter"],
      ["model/responses", "OpenAIResponsesAdapter"],
    ])
      replace(name, {
        [key]: class {
          constructor() {
            outside();
          }
        },
      });
  replace("sandbox/policy-manager", { ExecPolicyManager: MemoryPolicy });
  replace("sandbox/manager", { SandboxManager: MemorySandbox });
  replace("ant/git-info", {
    collectGitInfo: async (requested) => {
      assert.ok(requested === workspaceRoot || domainFS?.roots.has(requested));
      if (options.roles === true) state.roleGitCalls++;
      return undefined;
    },
    gitContextLine: outside,
  });
  const cacheDeny = (kind, deps) => {
    assert.ok(state.cachePorts.length < 24);
    assert.equal(Object.prototype.toString.call(deps.grants), "[object Map]");
    state.cachePorts.push({ kind, grants: deps.grants });
    return Promise.reject(state.cacheDenied); // No executor, sandbox, policy, MCP, or host IO is selected.
  };
  if (!domainFS) {
    replace("ant/file-action", { executeFileActionResult: (deps) => cacheDeny("file", deps) });
    replace("ant/command-action", {
      executeCommandActionResult: (deps) => cacheDeny("command", deps),
    });
    replace("ant/mcp-action", { executeMcpActionResult: (deps) => cacheDeny("mcp", deps) });
    replace("ant/hook-action", { executeHookAction: (deps) => cacheDeny("hook", deps) });
  }
  replace("ant/patch-apply", { applyPatch: outside }); // Move/Delete actuator is never selected.
  replace("ant/tool-pattern", {
    compileToolGlob:
      options.roles === true
        ? (pattern) => {
            assert.equal(pattern, "*.txt");
            return { match: (name) => !name.includes("/") && name.endsWith(".txt") };
          }
        : outside,
    compileToolRegex: (pattern) => {
      assert.equal(pattern, "needle");
      return { test: (text) => text.includes("needle") }; // Fixed literal; regex engine is outside S1.
    },
    ToolPatternError: class extends Error {},
  });
  replace("ant/exec-tools", {
    ...(domainFS ? { executeBash: outside } : {}),
    executeWebFetch: () => {
      state.webDenied += 1;
      throw state.cacheDenied;
    },
    webFetchTarget: (args) => {
      assert.equal(args, '{"url":"https://owned.invalid/observation"}');
      return "https://owned.invalid/observation";
    }, // One literal URL is parsed only to observe actual WTE Set lookup. No HTTP is performed.
  });
  if (options.roles !== true)
    replace("ant/memory-tools", {
      executeMemoryToolV2: outside,
      memoryToolSpecsV2: () => [],
      memoryReadingEnabled: (memory) => memory !== undefined && memory.readEnabled !== false,
      searchWorkspaceMemory: outside,
    });
  replace("ant/git-tools", { executeGitTool: outside, gitToolSpecs: () => [] });
  if (!domainFS) replace("ant/patch-format", { parsePatch: outside });
  if (!budgetWire) replace("search/kimi", { executeKimiWebSearch: outside });
  const roleProjection = new Map();
  if (options.roles === true) {
    // Only this unchanged pure scope function is borrowed; the storage/DB owner stays a finite Map substitute.
    const actual = readFileSync(new URL("memory/store.ts", core), "utf8");
    assert.equal(
      hash(actual),
      staticPins.find(([name]) => name === "packages/core/src/memory/store.ts")[1],
    );
    const pureScope = actual.match(
      /^export function projectScope\(workspaceRoot: string\): string \{[\s\S]*?^\}/m,
    );
    assert.ok(pureScope);
    const source =
      'import { createHash } from "node:crypto";\nimport { resolve } from "node:path";\n' +
      pureScope[0];
    roleProjection.set(
      new URL("memory/store.ts", core).href,
      ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    );
  }
  const modules = new Map();
  for (const [identifier, exports] of replacements)
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context, identifier },
      ),
    );
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    const source =
      roleProjection.get(identifier) ??
      code.get(identifier) ??
      zodCode.get(identifier) ??
      tomlCode.get(identifier) ??
      (budgetWire ? parserCode.get(identifier) : undefined);
    if (source === undefined) return outside();
    const value = new SourceTextModule(source, {
      context,
      identifier,
      initializeImportMeta: (meta) => {
        meta.url = identifier;
      },
      importModuleDynamically: async (specifier, parent) => {
        // Sole dynamic port: Worker policy setup. Homedir is DENY, env only has the virtual data root.
        if (specifier !== "node:os" || parent.identifier !== new URL("ant/worker.ts", core).href)
          return outside();
        const unit = module("node:os");
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        return unit;
      },
    });
    modules.set(identifier, value);
    return value;
  }
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (specifier === "smol-toml" && code.has(parent.identifier))
      return module(new URL("index.js", tomlRoot).href);
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (
      budgetWire &&
      specifier === "eventsource-parser" &&
      parent.identifier === new URL("model/sse.ts", core).href
    )
      return module(new URL("index.js", parserRoot).href);
    if (specifier.startsWith(".")) {
      const resolved = new URL(specifier, parent.identifier).href;
      const identifier =
        parent.identifier.startsWith(zodRoot) ||
        parent.identifier.startsWith(tomlRoot) ||
        parent.identifier.startsWith(parserRoot)
          ? resolved
          : resolved.replace(/\.js$/, ".ts");
      if (
        roleProjection.has(identifier) ||
        code.has(identifier) ||
        zodCode.has(identifier) ||
        tomlCode.has(identifier) ||
        (budgetWire && parserCode.has(identifier)) ||
        replacements.has(identifier)
      )
        return module(identifier);
    }
    return outside();
  };
  const busModule = module(new URL("bus/bus.ts", core).href);
  await busModule.link(link);
  await busModule.evaluate();
  bus = new busModule.namespace.PheromoneBus(
    { now: () => state.busNow },
    {
      limits: { eventLogCapacity: 256 },
    },
  );
  const submit = bus.submit.bind(bus);
  bus.submit = (input) => {
    assert.ok(state.submits < 16);
    const task = submit(input);
    state.submits++;
    state.tasks.set(task.id, plain(input)); // Observer only; actual Bus retains all control/projection facts.
    return task;
  };
  const complete = bus.complete.bind(bus),
    fail = bus.fail.bind(bus),
    cancel = bus.cancel.bind(bus),
    deposit = bus.deposit.bind(bus),
    external = bus.depositExternal.bind(bus),
    appendEvidence = bus.appendEvidence.bind(bus),
    renew = bus.renew.bind(bus);
  bus.complete = (...args) => {
    state.completes++;
    return complete(...args);
  };
  bus.fail = (...args) => {
    state.failures++;
    return fail(...args);
  };
  bus.cancel = (...args) => {
    state.cancels++;
    return cancel(...args);
  };
  bus.deposit = (...args) => {
    state.deposits.push({
      taskId: args[0],
      agentId: args[1],
      generation: args[2],
      type: args[3],
      amount: args[4],
    });
    return deposit(...args);
  };
  bus.depositExternal = (...args) => {
    state.events.push({ op: "external-deposit", taskId: args[0], type: args[2] });
    return external(...args);
  };
  bus.appendEvidence = (...args) => {
    if (state.evidenceFailure) throw state.evidenceFailure;
    state.evidenceWrites.push({ taskId: args[0], text: args[1] });
    return appendEvidence(...args);
  };
  bus.renew = (...args) => {
    state.renewals++;
    return renew(...args);
  };
  const hookModule = module(new URL("hooks.ts", core).href);
  await hookModule.link(link);
  await hookModule.evaluate();
  const toolsModule = module(new URL("ant/tools.ts", core).href);
  if (toolsModule.status === "unlinked") await toolsModule.link(link);
  await toolsModule.evaluate();
  readFileSpec = toolsModule.namespace.read_file;
  grepSpec = toolsModule.namespace.grep;
  const engines = new Set();
  const hookConfig = options.hooksEnabled
    ? {
        post_tool_use: [
          { command: ["memory-only-unselected-post"], matcher: "^(read_file|grep)$" },
        ],
      }
    : undefined;
  hooks = new hookModule.namespace.HookEngine(hookConfig, {
    log: (message) => state.hookLogs.push(message),
  });
  engines.add(hooks);
  const preTool = hooks.preToolUse.bind(hooks),
    postTool = hooks.postToolUse.bind(hooks);
  hooks.preToolUse = (...args) => {
    state.preTools++;
    return preTool(...args);
  };
  hooks.postToolUse = (...args) => {
    state.postTools++;
    return postTool(...args);
  };
  const emit = hooks.emit.bind(hooks);
  hooks.emit = (...args) => {
    if (["pre_compact", "post_compact", "pre_tool_use", "post_tool_use"].includes(args[0]))
      state.emittedHooks.push({ event: args[0], payload: plain(args[1]) });
    if (state.onHook !== undefined) {
      const observed = state.onHook(...args);
      if (observed !== undefined) return Promise.resolve(observed).then(() => emit(...args));
    }
    return emit(...args);
  };
  const managerModule = module(new URL("ant/session.ts", core).href);
  if (managerModule.status === "unlinked") await managerModule.link(link);
  await managerModule.evaluate();
  const jobsModule = module(new URL("memory/jobs.ts", core).href);
  await jobsModule.link(link);
  await jobsModule.evaluate();
  const h = modules.get(new URL("ant/history-manager.ts", core).href).namespace;
  const ConfigError = modules.get(new URL("model/types.ts", core).href).namespace.ConfigError;
  const BusStorageError = modules.get(new URL("bus/command-draft.ts", core).href).namespace
    .BusStorageError;
  Lease = modules.get(new URL("ant/execution-lease.ts", core).href).namespace.ExecutionLease;
  const views = modules.get(new URL("ant/model-view.ts", core).href).namespace;
  const db = new DatabaseSync(":memory:"); // The only native resource: an owned, fileless database.
  let audit;
  try {
    jobsModule.namespace.runMigrations(db);
    audit = new jobsModule.namespace.CompactionAudit(db);
  } catch (error) {
    db.close();
    throw error;
  }
  const managerDeps = {
    bus,
    registry,
    modelClient,
    limits: { maxTurns: 30, maxToolRounds: 10, trailAmount: 1, idleTimeoutS: 600 },
    hooks,
    getMode: () => options.mode ?? "full",
    onFatal: (error) => state.fatal.push(error),
    onTaskCancel: (id, reason) => {
      assert.ok(state.tasks.has(id));
      state.events.push({ op: "task-cancel", reason });
    },
    createSink: () => ({
      emit(event) {
        assert.ok(state.compactEvents.length < 256);
        state.compactEvents.push(plain(event));
      },
    }),
    onCompacted: (summary, requestedRoot, source) => {
      assert.equal(requestedRoot, workspaceRoot);
      assert.equal(path.dirname(source), dir);
      state.adoptedCallbacks++;
      options.onCompacted?.(summary);
    },
    compactionAudit: audit,
    ...(options.approve === true
      ? {
          approvalHandler: async (request) => {
            assert.equal(request.tool, "hook:pre_compact");
            assert.equal(request.execution.signal.aborted, false);
            const { taskId, signal, grantId, ...identity } = request.execution;
            assert.equal(grantId, undefined);
            const approval = {
              ...identity,
              approvalId: request.approvalId,
              ownerId: "owned-memory-controller",
            };
            bus.requestApproval(taskId, approval);
            bus.decideApproval(taskId, { ...approval, decision: "approved" });
            state.approvals.push({ taskId, approvalId: request.approvalId });
            return "approved";
          },
        }
      : {}),
    compactionHooks: [
      {
        onPreCompact: async () => {
          state.telemetry.push("telemetry:pre");
        },
        onPostCompact: async () => {
          state.telemetry.push("telemetry:post");
        },
      },
    ],
  };
  const managers = new Set();
  const createManager = () => {
    const value = new managerModule.namespace.SessionManager(managerDeps);
    managers.add(value);
    return value;
  };
  const manager = createManager();
  let session;
  try {
    session = await manager.start(workspaceRoot);
  } catch (error) {
    state.faults = [];
    state.onIO = undefined;
    for (const handle of [...state.handles]) await handle.close();
    state.timers.clear();
    db.close();
    throw error;
  }
  sessionId = session.id;
  const firstStorage = register(session);
  rawPath = firstStorage.raw;
  metadataDir = firstStorage.meta;
  const entry = manager.get(sessionId);
  assert.equal(entry.session, session);
  assert.equal(entry.scout.id, "owned-worker-1");
  assert.equal(entry.historyWriter.sessionId, sessionId);
  const Worker = modules.get(new URL("ant/worker.ts", core).href).namespace.WorkerAnt;
  const Scout = modules.get(new URL("ant/scout.ts", core).href).namespace.ScoutAnt;
  const WorkerTools = modules.get(new URL("ant/worker-tool-execution.ts", core).href).namespace
    .WorkerToolExecution;
  const { ToolReadOwner, ToolReadFailure } = modules.get(
    new URL("ant/tool-read.ts", core).href,
  ).namespace;
  state.messageHistories = [];
  const worker = (overrides = {}) =>
    new Worker({
      bus,
      hooks,
      modelClient,
      workspaceRoot,
      getMode: () => "auto",
      limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
      ...overrides,
    });
  const scout = (overrides = {}) =>
    new Scout({
      bus,
      modelClient,
      workspaceRoot,
      id: "same-visible-id",
      limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
      ...overrides,
    });
  const active = (actor, signal) => {
    const card = bus.submit({ title: "有限只读任务", acceptance: "不执行外部工具" });
    const lease = bus.claim(card.id, actor.id);
    const execution = new Lease({
      bus,
      taskId: card.id,
      agentId: actor.id,
      generation: lease.generation,
      ...(signal ? { signal } : {}),
    });
    state.leases.add(execution);
    return { taskId: card.id, generation: lease.generation, execution };
  };
  const run = (actor, signal) => {
    const owned = active(actor, signal),
      history = [];
    state.currentLease = owned.execution;
    state.messageHistories.push(history);
    return own(
      actor
        .runMessage({
          ...owned,
          ...(signal ? { signal } : {}),
          sessionId,
          text: "读取当前文件",
          history,
          projectDoc: { content: "", files: [], truncated: false },
          sink: {
            emit: (event) => {
              assert.ok(state.sessionEvents.length < 256);
              state.sessionEvents.push(event);
            },
          },
        })
        .finally(() => {
          owned.execution.close();
          state.leases.delete(owned.execution);
        }),
    );
  };
  const toolsFor = (actor, signal, overrides = {}) =>
    new WorkerTools({
      bus,
      id: actor.id,
      workspaceRoot,
      readFileState: actor.readFileState,
      readResources: actor.readResources,
      readScope: actor,
      sessionApproved: new Set(),
      signal,
      bashPolicy: outside,
      sandbox: outside,
      authority: { assertCurrent: outside },
      writeContext: { workspaceRoot },
      ...overrides,
    });
  const disabledHooks = () => {
    const engine = new hookModule.namespace.HookEngine(undefined, { log: outside });
    engines.add(engine);
    return engine;
  };
  const proxyEnv = Object.freeze({ HTTP_PROXY: "http://owned-memory.invalid" });
  async function runtime(runtimeOptions = {}) {
    if (runtimeOptions.schedulerState === true) assert.ok(schedulerIO);
    const scopeModule = module(new URL("ant/write-scope.ts", core).href);
    if (scopeModule.status === "unlinked") await scopeModule.link(link);
    await scopeModule.evaluate();
    class ObservedScope extends scopeModule.namespace.WriteScopeRegistry {
      constructor() {
        super();
        assert.equal(state.runtimeScope, undefined);
        state.runtimeScope = this; // Observe the actual API scope; methods and stale checker stay real.
      }
    }
    const pure = {};
    for (const name of ["ant/soldier", "ant/review-diff", "ant/scheduler", "ant/write-domain"]) {
      const unit = module(new URL(name + ".ts", core).href);
      if (unit.status === "unlinked") await unit.link(link);
      await unit.evaluate();
      Object.assign(pure, unit.namespace);
    }
    const install = (identifier, exports) => {
      assert.equal(modules.has(identifier), false);
      replacements.set(identifier, exports);
      modules.set(
        identifier,
        new SyntheticModule(
          Object.keys(exports),
          function () {
            for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
          },
          { context, identifier },
        ),
      );
    };
    const writerUnit = module(new URL("ant/session-history-writer.ts", core).href);
    if (writerUnit.status === "unlinked") await writerUnit.link(link);
    if (writerUnit.status === "linked") await writerUnit.evaluate();
    const ActualWriter = writerUnit.namespace.SessionHistoryWriter;
    for (const method of ["append", "recover"]) {
      const original = ActualWriter.prototype[method];
      ActualWriter.prototype[method] = function (...args) {
        if (this.dir === taskDir) {
          if (!state.taskWriters.includes(this)) state.taskWriters.push(this);
          state.writerCalls.push({ method, writer: this, payload: args[0] });
        }
        return original.apply(this, args);
      };
    }
    class ObservedWorker extends Worker {
      constructor(deps) {
        if (state.workerInitFailure !== undefined) throw state.workerInitFailure;
        super(deps); // Real Worker owns tools, lease and the actual consumer-object scope.
        assert.ok(state.runtimeWorkers.length < 8);
        state.runtimeWorkers.push(this);
        state.runtimeDeps.push(deps);
      }
      runTask(...args) {
        registerTask(args[0]);
        assert.ok(args[2]?.execution, "Runtime must lend its actual original ExecutionLease");
        state.leases.add(args[2].execution);
        state.events.push({
          op: "run-task",
          taskId: args[0],
          id: this.id,
          execution: args[2].execution,
        });
        state.runningTasks++;
        return own(
          super
            .runTask(...args)
            .then(
              (result) => {
                state.taskResults.push({ taskId: args[0], result });
                return result;
              },
              (error) => {
                state.taskErrors.push({ taskId: args[0], error });
                throw error;
              },
            )
            .finally(() => {
              state.runningTasks--;
            }),
        );
      }
      runMessage(input) {
        assert.ok(input.execution, "The real Session lends its original lease");
        state.leases.add(input.execution);
        return own(
          super.runMessage(input).then((reply) => {
            state.messageResults.push({ input, reply });
            return reply;
          }),
        );
      }
      takeChanged() {
        if (!state.reviewChanges.size) return super.takeChanged();
        const changed = new Map(state.reviewChanges);
        state.reviewChanges.clear();
        return changed; // Explicit memory-only change-table producer; the Review consumer is actual.
      }
    }
    const registryUnit = module(new URL("ant/registry.ts", core).href);
    if (registryUnit.status === "unlinked") await registryUnit.link(link);
    if (registryUnit.status === "linked") await registryUnit.evaluate();
    const ActualRegistry = registryUnit.namespace.AntRegistry;
    const configUnit = module(new URL("model/config.ts", core).href),
      clientUnit = module(new URL("model/client.ts", core).href);
    for (const unit of [configUnit, clientUnit]) {
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
    }
    class FactoryModelClient extends clientUnit.namespace.ModelClient {
      constructor() {
        super(budgetWire ? { fetchImpl: budgetWire.fetch } : undefined);
        assert.ok(state.factoryModels < 1);
        state.factoryModels++;
        state.factoryModelClients.push(this);
        state.events.push({ op: "factory-model" });
      }
      async bind(...args) {
        state.binds++;
        const result = await super.bind(...args);
        if (options.roles === true) {
          assert.ok(state.roleBindings.length < 8);
          state.roleBindings.push({ requested: args[0], bound: result });
        }
        if (budgetWire) {
          assert.ok(state.budgetBindings.length < 32);
          state.budgetBindings.push({ requested: args[0], scope: args[1], bound: result });
        }
        return result;
      }
      adapterFor(actualBound) {
        if (budgetWire) {
          const actual = super.adapterFor(actualBound);
          return {
            complete: async (bound, request) => {
              assert.equal(bound, actualBound);
              request.signal?.throwIfAborted();
              assert.ok(state.modelCalls < 8);
              state.modelCalls++;
              state.modelRequests.push(plain({ ...request, signal: undefined }));
              state.runningModels++;
              try {
                return await actual.complete(bound, request);
              } finally {
                state.runningModels--;
              }
            },
            stream: async function* (bound, request) {
              assert.equal(bound, actualBound);
              request.signal?.throwIfAborted();
              assert.ok(state.streamCalls < 8);
              state.streamCalls++;
              state.streamRequests.push(plain({ ...request, signal: undefined }));
              state.runningModels++;
              try {
                yield* actual.stream(bound, request);
              } finally {
                state.runningModels--;
              }
            },
          };
        }
        return {
          complete: async (bound, request) => {
            assert.equal(bound, actualBound);
            assert.equal(
              bound.model,
              options.roles === true && bound.alias === "role-scout"
                ? "actual-role-scout-model"
                : "actual-fixture-model",
            );
            request.signal?.throwIfAborted();
            assert.ok(state.modelCalls < 8);
            state.modelCalls++;
            state.modelRequests.push(plain(request));
            const plan = state.modelPlans.shift();
            assert.equal(typeof plan, "function", "Only finite scripted model calls");
            state.runningModels++;
            try {
              return await plan(request);
            } finally {
              state.runningModels--;
            }
          },
          stream:
            options.roles === true
              ? async function* (bound, request) {
                  assert.equal(bound, actualBound);
                  assert.ok(["fixture", "role-scout"].includes(bound.alias));
                  request.signal?.throwIfAborted();
                  assert.ok(state.streamCalls < 8);
                  state.streamCalls++;
                  state.streamRequests.push(plain({ ...request, signal: undefined }));
                  const plan = state.streamPlans.shift();
                  assert.ok(plan && Array.isArray(plan.events) && plan.events.length <= 16);
                  await plan.observe?.(request);
                  if (plan.wait !== undefined) await plan.wait;
                  for (const event of plan.events) {
                    request.signal?.throwIfAborted();
                    assert.ok(
                      [
                        "text-delta",
                        "usage",
                        "tool-call",
                        "native-search",
                        "hosted-search-end",
                        "finish",
                      ].includes(event.kind),
                    );
                    yield event;
                  }
                }
              : outside,
        };
      }
    }
    install("@codant/core/ant", {
      ...pure,
      scoutToolSpecs: modules.get(new URL("ant/tools.ts", core).href).namespace.scoutToolSpecs,
      compileToolGlob: modules.get(new URL("ant/tool-pattern.ts", core).href).namespace
        .compileToolGlob,
      compileToolRegex: modules.get(new URL("ant/tool-pattern.ts", core).href).namespace
        .compileToolRegex,
      DEFAULT_SCOUT_LIMITS: modules.get(new URL("ant/scout.ts", core).href).namespace
        .DEFAULT_SCOUT_LIMITS,
      workerRequestMinimum: modules.get(new URL("ant/worker-task.ts", core).href).namespace
        .workerRequestMinimum,
      SessionManager: s6Queries
        ? class extends managerModule.namespace.SessionManager {
            async start(...args) {
              const session = await super.start(...args);
              register(session);
              managers.add(this);
              return session;
            }
          }
        : managerModule.namespace.SessionManager,
      WorkerAnt: ObservedWorker,
      ExecutionLease: Lease,
      isDroppableEvent: modules.get(new URL("ant/events.ts", core).href).namespace.isDroppableEvent,
      ToolReadOwner,
      AntRegistry: class extends ActualRegistry {
        constructor() {
          super();
          assert.equal(state.actualRegistry, undefined);
          state.actualRegistry = this;
        }
        register(...args) {
          if (state.registryFailure !== undefined) throw state.registryFailure;
          return super.register(...args);
        }
      },
      QueenAnt: Queen,
      Mailbox: modules.get(new URL("ant/mailbox.ts", core).href).namespace.Mailbox,
      SessionHistoryWriter: ActualWriter,
      SessionHistoryPersistence: modules.get(
        new URL("ant/session-history-persistence.ts", core).href,
      ).namespace.SessionHistoryPersistence,
      envelopesOf: h.envelopesOf,
      recordOf: modules.get(new URL("ant/history-record.ts", core).href).namespace.recordOf,
      stageMailboxDelivery: modules.get(new URL("ant/worker-message.ts", core).href).namespace
        .stageMailboxDelivery,
      WriteScopeRegistry: ObservedScope,
      mergeBack: async (worktree) => {
        assert.equal(worktree.dir, workspaceRoot);
        state.mergeCalls++;
        return { ok: false, conflicts: ["owned-fixture.txt"], diffBytes: 12 };
      },
      prepareWorktree: async (taskId, root, dataDir) => {
        assert.equal(root, workspaceRoot);
        assert.equal(dataDir, dir);
        if (domainFS && options.writeWorktree === true) {
          state.prepareCalls++;
          return {
            taskId,
            dir: domainRoot("owned-exec"),
            branch: "owned-memory",
            baseCommit: "owned-baseline",
            workspaceRoot,
          };
        }
        if (options.subtaskWorktreeDeclined === true) {
          assert.equal(runtimeOptions.installOnly, true);
          state.prepareCalls++;
          return undefined; // Explicit native-worktree isolation, no filesystem or Git selected.
        }
        assert.equal(runtimeOptions.worktree, true);
        state.prepareCalls++;
        return {
          taskId,
          dir: workspaceRoot,
          branch: "owned-memory",
          baseCommit: "owned-baseline",
          workspaceRoot,
        };
      },
    });
    install("@codant/core/hooks", {
      hookEngine: () => hooks,
      initHooks: (config) => {
        assert.equal(config.hooks, undefined);
        return hooks;
      },
    });
    install("@codant/core/bus", {
      projectFacts: modules.get(new URL("bus/journal.ts", core).href).namespace.projectFacts,
      recordSessionSubmission: modules.get(new URL("bus/session-submission.ts", core).href)
        .namespace.recordSessionSubmission,
      originalDelegationSchema: modules.get(new URL("bus/delegation-facts.ts", core).href).namespace
        .originalDelegationSchema,
      retryChildInputSchema: modules.get(new URL("bus/delegation-facts.ts", core).href).namespace
        .retryChildInputSchema,
      abandonChildInputSchema: modules.get(new URL("bus/delegation-facts.ts", core).href).namespace
        .abandonChildInputSchema,
      retryDescription: modules.get(new URL("bus/delegation-facts.ts", core).href).namespace
        .retryDescription,
      BusStorageError,
      PheromoneBus: busModule.namespace.PheromoneBus,
      TaskStore: await (async () => {
        const u = module(new URL("bus/task-store.ts", core).href);
        if (u.status === "unlinked") await u.link(link);
        if (u.status === "linked") await u.evaluate();
        return u.namespace.TaskStore;
      })(),
      systemClock: () => ({ now: () => state.busNow }),
      BusError: modules.get(new URL("bus/signals.ts", core).href).namespace.BusError,
      TERMINAL_STATUSES: modules.get(new URL("bus/task.ts", core).href).namespace.TERMINAL_STATUSES,
    });
    const budgetUnit = module(new URL("model/token-budget.ts", core).href);
    if (budgetUnit.status === "unlinked") await budgetUnit.link(link);
    if (budgetUnit.status === "linked") await budgetUnit.evaluate();
    class ObservedBudgetOwner extends budgetUnit.namespace.ModelBudgetOwner {
      constructor(...args) {
        super(...args);
        assert.ok(state.budgetOwners.length < 8);
        state.budgetOwners.push(this);
      }
    }
    install("@codant/core/model", {
      ModelBudgetProjection: modules.get(new URL("model/budget-projection.ts", core).href).namespace
        .ModelBudgetProjection,
      ...budgetUnit.namespace,
      ModelBudgetOwner: ObservedBudgetOwner,
      ConfigError,
      ModelFailure: modules.get(new URL("model/types.ts", core).href).namespace.ModelFailure,
      runSmoke: outside,
      loadProjectConfig: configUnit.namespace.loadProjectConfig,
      loadUserConfig: configUnit.namespace.loadUserConfig,
      discoverIntoConfig: async () => {
        state.events.push({ op: "discovery-unselected" });
      },
      ModelClient: FactoryModelClient,
    });
    const service = (name, exports) => install(new URL(name + ".ts", api).href, exports);
    service("memory-rpc", { handleMemoryRequest: outside }); // This unrelated RPC is never selected.
    // Actual disabled skills provider: same runtime read owner/signal and real stop/drain.
    // No enabled discovery, native skill IO or importer actuator is added to this old profile.
    const skillsUnit = module(new URL("skills/index.ts", core).href);
    if (skillsUnit.status === "unlinked") await skillsUnit.link(link);
    if (skillsUnit.status === "linked") await skillsUnit.evaluate();
    install("@codant/core/skills", { ...skillsUnit.namespace });
    service("scout-memory", {
      ScoutMemory: class {
        memory = undefined;
        constructor(deps) {
          if (options.roles === true) this.memory = deps.memory;
        }
        hasActiveWork = false;
        async prepareAntibodyTask(_id, root, current) {
          assert.equal(root, workspaceRoot);
          if (runtimeOptions.memoryPrepare !== undefined)
            return runtimeOptions.memoryPrepare(_id, root, current);
          return current();
        }
        async sweepMemories(requested, usage) {
          assert.equal(requested, path.join(dir, "sessions"));
          assert.equal(usage, false);
        }
        async recordAntibodyTask() {
          return false;
        }
        async extractAntibodyOnFailure(id, root) {
          assert.equal(root, workspaceRoot);
          state.events.push({ op: "antibody-observation", taskId: id });
        }
        stop() {}
        async drain() {
          state.runtimeDrains++;
        }
      },
    });
    const ownerModule = module(new URL("scout-task-owner.ts", api).href);
    if (ownerModule.status === "unlinked") await ownerModule.link(link);
    await ownerModule.evaluate();
    state.TaskOwner = ownerModule.namespace.ScoutTaskOwner; // Actual class for bounded completion consumers.
    const originalStart = ownerModule.namespace.ScoutTaskOwner.prototype.start;
    ownerModule.namespace.ScoutTaskOwner.prototype.start = function (...args) {
      // Observe the actual owner constructed by Runtime; delegate unchanged to its real start.
      assert.ok(state.taskOwner === undefined || state.taskOwner === this);
      state.taskOwner = this;
      const physical = originalStart.apply(this, args),
        record = this.capture(args[0]);
      assert.equal(typeof record?.businessDone?.then, "function");
      own(record.businessDone); // Original accepted tail only; physical done may retain a failed writer.
      return physical;
    };
    const runtimeModule = module(new URL("scout.ts", api).href);
    if (runtimeModule.status === "unlinked") await runtimeModule.link(link);
    await runtimeModule.evaluate();
    state.Review = modules.get(new URL("scout-review.ts", api).href).namespace.ScoutReview;
    state.Subtasks = modules.get(new URL("scout-subtasks.ts", api).href).namespace.ScoutSubtasks;
    if (runtimeOptions.installOnly) return;
    const eventModule = module(new URL("session-events.ts", api).href);
    if (eventModule.status === "unlinked") await eventModule.link(link);
    if (eventModule.status === "linked") await eventModule.evaluate();
    const router = new eventModule.namespace.SessionEventRouter();
    state.sessionRouter = router;
    const value = new runtimeModule.namespace.ScoutRuntime({
      bus,
      modelClient,
      hooks,
      createSink: (id) => {
        const sink = router.sinkFor(id);
        return {
          emit: (event) => {
            assert.ok(state.sessionEvents.length < 128);
            state.sessionEvents.push(plain(event));
            sink.emit(event);
          },
        };
      },
      registry: runtimeOptions.noRegistry ? undefined : registry,
      ...(runtimeOptions.queen === undefined ? {} : { queen: runtimeOptions.queen }),
      ...(runtimeOptions.mailbox === undefined ? {} : { mailbox: runtimeOptions.mailbox }),
      onFatal: (error) => state.fatal.push(error),
      proxyEnv,
      schedulerConfig: {
        ...pure.DEFAULT_SCHEDULER_CONFIG,
        enabled: true,
        thresholdPersist: runtimeOptions.schedulerState === true,
      },
      limits: {
        maxTurns: runtimeOptions.maxTurns ?? 1,
        maxToolRounds: 3,
        trailAmount: 1,
        idleTimeoutS: 600,
      },
      ...(runtimeOptions.schedulerState === true
        ? { dataDir: schedulerIO.dataDir }
        : runtimeOptions.worktree || runtimeOptions.audit
          ? { dataDir: dir }
          : {}),
    });
    if (runtimeOptions.mode !== undefined) value.approvals.setPermissionMode(runtimeOptions.mode);
    managers.add(value.sessions);
    return value;
  }
  const queenModule = module(new URL("ant/queen.ts", core).href),
    mailboxModule = module(new URL("ant/mailbox.ts", core).href);
  for (const unit of [queenModule, mailboxModule]) {
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate();
  }
  const Mailbox = mailboxModule.namespace.Mailbox;
  class Queen extends queenModule.namespace.QueenAnt {
    constructor(deps) {
      super(deps);
      // Retain only original close and the already accepted reaper promise for failure cleanup.
      engines.add({
        close: () => this.close(),
        drain: () => (this.hasActiveWork ? this.drain() : Promise.resolve()),
      });
    }
  }
  const mailbox = new Mailbox();
  return {
    budgetWire,
    async budgetUnits() {
      assert.ok(budgetWire);
      const result = {};
      for (const name of ["model/token-budget", "model/client", "model/types", "search/kimi"]) {
        const unit = module(new URL(name + ".ts", core).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        Object.assign(result, unit.namespace);
      }
      return result;
    },
    domainFS: domainFS && { define: domainDefine, root: domainRoot, nodes: domainFS.nodes },
    async writeUnits() {
      assert.ok(domainFS);
      const result = {};
      for (const name of ["ant/write-domain", "ant/worker-write-authority", "platform"]) {
        const unit = module(new URL(name + ".ts", core).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        Object.assign(result, unit.namespace);
      }
      return result;
    },
    configFiles,
    schedulerIO,
    advanceQueueTimer(original, advance) {
      assert.ok(
        schedulerIO && state.timeouts.has(original) && queueTimeouts.has(original),
        "Only this fixture's captured original production queue timer may advance",
      );
      assert.equal(original.milliseconds, 1000);
      assert.ok(Number.isSafeInteger(advance) && advance >= 1000 && advance <= 600001);
      state.timeouts.delete(original);
      state.virtualNow += advance;
      original.callback();
    },
    async schedulerUnits() {
      const names = ["scout-threshold-state", "scout-subtask-queue"];
      const result = {};
      for (const name of names) {
        const unit = module(new URL(name + ".ts", api).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        Object.assign(result, unit.namespace);
      }
      return result;
    },
    async delegateUnit() {
      const unit = module(new URL("ant/delegate.ts", core).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      return unit.namespace;
    },
    async huntUnit() {
      const u = module(new URL("hunt.ts", api).href);
      if (u.status === "unlinked") await u.link(link);
      if (u.status === "linked") await u.evaluate();
      return u.namespace;
    },
    async chatUnit() {
      const u = module(new URL("chat.ts", api).href);
      if (u.status === "unlinked") await u.link(link);
      if (u.status === "linked") await u.evaluate();
      return u.namespace;
    },
    originalImmediate: immediate,
    setOutput(output) {
      assert.ok(output instanceof EventEmitter);
      state.output = output;
      stdoutOwners.add(output);
    },
    WorkerTools,
    registerTask,
    taskDir,
    async taskWriter(id) {
      assert.ok(state.taskStorage.has(id));
      return new (modules.get(
        new URL("ant/session-history-writer.ts", core).href,
      ).namespace.SessionHistoryWriter)(taskDir, id);
    },
    async taskHistory() {
      const unit = module(new URL("scout-task-history.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      return new unit.namespace.ScoutTaskHistory(bus, mailbox, dir);
    },
    async delegationUnits() {
      // Actual S5 schema/replay exports only; this never signs retirement or replaces Bus commands.
      const result = {};
      for (const name of ["bus/delegation-facts", "bus/journal", "bus/task-store-verify"]) {
        const unit = module(new URL(name + ".ts", core).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        Object.assign(result, unit.namespace);
      }
      return result;
    },
    async taskQueryUnits() {
      assert.equal(s6Queries, true);
      assert.ok(modules.has("@codant/core/bus"));
      const result = {};
      for (const name of [
        "task-query",
        "task-query-source",
        "task-query-pages",
        "scheduler-protocol",
        "event-redaction",
      ]) {
        const unit = module(new URL(name + ".ts", api).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        Object.assign(result, unit.namespace);
      }
      return result;
    },
    async tuiProtocolUnits() {
      assert.equal(s6Queries, true);
      const result = {};
      for (const [key, name] of [
        ["protocol", "protocol"],
        ["framing", "framing"],
        ["handshake", "session-handshake"],
        ["skillClient", "skill-client"],
        ["mcpClient", "mcp-client"],
        ["mcpProtocol", "mcp-protocol"],
      ]) {
        const unit = module(new URL(name + ".ts", api).href);
        if (unit.status === "unlinked") await unit.link(link);
        if (unit.status === "linked") await unit.evaluate();
        result[key] = unit.namespace;
      }
      return result;
    },
    async taskStore({ observeOnly = false } = {}) {
      assert.equal(typeof observeOnly, "boolean");
      const unit = module(new URL("bus/task-store.ts", core).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      const store = new unit.namespace.TaskStore(taskStorePath);
      // Reopen the actual committed store without the Bus bootstrap recovery command.
      if (observeOnly) return { store };
      return {
        store,
        bus: new busModule.namespace.PheromoneBus({ now: () => state.busNow }, { store }),
      };
    },
    async factory(memoryPrepare) {
      assert.ok(memoryPrepare === undefined || typeof memoryPrepare === "function");
      await runtime({
        installOnly: true,
        ...(memoryPrepare === undefined ? {} : { memoryPrepare }),
      });
      const install = (key, exports) => {
        assert.equal(modules.has(key), false);
        replacements.set(key, exports);
        modules.set(
          key,
          new SyntheticModule(
            Object.keys(exports),
            function () {
              for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
            },
            { context, identifier: key },
          ),
        );
      };
      install("@codant/core/platform", {
        dataRoot: (requested) => {
          assert.equal(requested, dir);
          return dir;
        },
        runtimePaths: (requested) => {
          assert.ok(requested === undefined || requested === dir);
          return { endpoint: "owned-memory-endpoint" };
        },
      });
      install("@codant/core/memory", {
        MemoryStore: class {
          constructor(requested) {
            assert.equal(requested, dir);
            this.root = path.join(dir, "memory");
            this.readEnabled = options.roles === true;
            this.writeEnabled = false;
            engines.add(this);
            if (options.roles === true) {
              assert.equal(state.roleMemory, undefined);
              state.roleMemory = this;
              this.scope = modules
                .get(new URL("memory/store.ts", core).href)
                .namespace.projectScope(workspaceRoot);
            }
          }
          observe(op, scope) {
            assert.equal(options.roles, true);
            assert.ok([this.scope, "user"].includes(scope));
            assert.ok(state.roleMemoryCalls.length < 24);
            state.roleMemoryCalls.push({ op, scope });
          }
          async summaryFor(root) {
            assert.equal(root, workspaceRoot);
            return "Owned local memory summary";
          }
          async search(query, scope, limit, type) {
            assert.ok(typeof query === "string" && query.length < 512);
            assert.ok([4, 5].includes(limit));
            this.observe("search", scope);
            return type !== undefined || scope === "user"
              ? []
              : [
                  {
                    card: {
                      type: "project",
                      title: "Owned role memory",
                      content: "Complete owned local memory content",
                    },
                    score: 1,
                  },
                ];
          }
          async listActive(scope) {
            this.observe("list", scope);
            return scope === "user"
              ? []
              : [
                  {
                    type: "project",
                    title: "Owned role memory",
                    content: "Complete owned local memory content",
                    strength: 1,
                  },
                ];
          }
          restoreSettings() {}
          close() {}
          async drain() {}
        },
        CompactionAudit: {
          open: (requested) => {
            assert.equal(requested, dir);
            return undefined;
          },
        },
        JobQueue: {
          open: (requested) => {
            assert.equal(requested, dir);
            return undefined;
          },
        },
      });
      install("@codant/core/sandbox", {
        HttpConnectProxy: class {
          constructor() {
            outside();
          }
        },
      });
      install("@codant/core/mcp", {
        McpManager: class {
          constructor() {
            engines.add(this);
          }
          tools() {
            return [];
          }
          close() {}
          async drain() {}
          connect = outside;
          execute = outside;
        },
      });
      const unit = module(new URL("default-swarm.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      const factory = await unit.namespace.createDefaultSwarm(dir);
      managers.add(factory.swarm.scoutRuntime.sessions);
      state.factory = factory;
      engines.add({ close: () => factory.swarm.swarmHub.dispose(), drain: async () => {} });
      return factory;
    },
    async showTask(socket, id) {
      const filename = new URL("packages/cli/src/task.ts", root),
        raw = readFileSync(filename, "utf8");
      assert.equal(hash(raw), staticPins.find(([p]) => p === "packages/cli/src/task.ts")[1]);
      const output = new EventEmitter();
      stdoutOwners.add(output);
      let text = "";
      output.write = (value, callback) => {
        assert.equal(typeof value, "string");
        assert.ok(value.length < 16384);
        text += value;
        callback();
        return true;
      };
      const ctx = createContext(
        { process: { stdout: output }, console: { log: outside } },
        { codeGeneration: { strings: false, wasm: false } },
      );
      const replacements = new Map([
        [
          "@codant/api/client",
          {
            requestTask: async (method, params) => {
              assert.equal(method, "task/get");
              assert.equal(params.taskId, id);
              socket.request("task-preview", method, params);
              await until(() => socket.frames.some((x) => x.id === "task-preview"));
              const answer = socket.frames.find((x) => x.id === "task-preview");
              assert.equal(answer.error, undefined);
              return answer.result;
            },
          },
        ],
        ["@codant/api/protocol", { taskListParamsSchema: { parse: outside } }],
        ["./daemon-spawn.js", { ensureDaemon: async () => "connected" }],
      ]);
      const unit = new SourceTextModule(
        ts.transpileModule(raw, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText,
        { context: ctx },
      );
      await unit.link((specifier) => {
        assert.ok(replacements.has(specifier));
        const exports = replacements.get(specifier);
        return new SyntheticModule(
          Object.keys(exports),
          function () {
            for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
          },
          { context: ctx },
        );
      });
      await unit.evaluate();
      await unit.namespace.runTaskCommand(["show", id]);
      assert.equal(output.listenerCount("error"), 0);
      assert.equal(output.listenerCount("close"), 0);
      return text;
    },
    observeOriginal(stop) {
      engines.add({ close: stop, drain: () => Promise.resolve() });
      return stop;
    },
    SessionResidency: modules.get(new URL("ant/session-residency.ts", core).href).namespace
      .SessionResidency,
    SessionOperations: modules.get(new URL("ant/session-operations.ts", core).href).namespace
      .SessionOperations,
    async connection(runtime, queen, factorySwarm, options = {}) {
      const unit = module(new URL("connection.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      assert.ok(sockets.size < 3);
      class MemorySocket extends EventEmitter {
        destroyed = false;
        writableEnded = false;
        writableLength = 0;
        writableNeedDrain = false;
        frames = [];
        write(frame, callback) {
          assert.equal(typeof frame, "string");
          assert.ok(!this.destroyed && !this.writableEnded && this.frames.length < 600);
          assert.ok(Buffer.byteLength(frame) <= 65_536 && frame.endsWith("\n"));
          this.frames.push(JSON.parse(frame));
          options.onFrame?.(frame);
          callback?.();
          return true;
        }
        end() {
          this.writableEnded = true;
          this.destroy();
          return this;
        }
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true;
            this.emit("close");
          }
          return this;
        }
        request(id, method, params) {
          assert.ok(
            !this.destroyed &&
              typeof id === "string" &&
              (s6Queries ? id.length <= 257 : id.length < 64),
          );
          assert.ok(
            [
              "daemon/initialize",
              "swarm/message",
              "session/attach",
              "approval/respond",
              "task/get",
              "task/submit",
              "bus/subscribe",
              "task/cancel",
              "bus/state",
            ].includes(method) ||
              (budgetWire && ["session/send", "session/compact"].includes(method)) ||
              (s6Queries &&
                [
                  "session/start",
                  "session/send",
                  "scheduler/status",
                  "task/inspect",
                  "task/evidence",
                ].includes(method)),
          );
          this.emit(
            "data",
            Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"),
          );
        }
      }
      const socket = new MemorySocket();
      sockets.set(socket, socket.destroy.bind(socket));
      unit.namespace.acceptConnection(
        socket,
        "owned-instance",
        factorySwarm ?? {
          bus,
          registry,
          queen,
          scoutRuntime: runtime,
          sessionEvents: state.sessionRouter,
        },
      );
      if (options.skipInitialize) return socket;
      socket.request("init", "daemon/initialize", { protocolVersion: "0.2" });
      await until(() => socket.frames.some((frame) => frame.id === "init"));
      assert.equal(socket.frames.find((frame) => frame.id === "init").error, undefined);
      assert.ok(socket.frames.find((frame) => frame.id === "init" && frame.result));
      return socket;
    },
    Queen,
    mailbox,
    history: h,
    mailContext: modules.get(new URL("context/ant-mail-context.ts", core).href).namespace,
    requestView: modules.get(new URL("context/request-view.ts", core).href).namespace,
    compactRequest: modules.get(new URL("context/compact-request.ts", core).href).namespace,
    retainedTail: modules.get(new URL("ant/compact-enhanced.ts", core).href).namespace,
    estimate: modules.get(new URL("context/estimate.ts", core).href).namespace,
    async defaultOwner() {
      const unit = module(new URL("default-swarm-owner.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      return new unit.namespace.DefaultSwarmOwner();
    },
    async snapshot() {
      const unit = module(new URL("swarm-hub.ts", api).href);
      if (unit.status === "unlinked") await unit.link(link);
      if (unit.status === "linked") await unit.evaluate();
      const hub = new unit.namespace.SwarmHub({ bus, registry });
      try {
        return plain(hub.snapshot());
      } finally {
        hub.dispose();
      } // Only this already-owned observer, no business cleanup.
    },
    manager,
    entry,
    session,
    put,
    views,
    createManager,
    storageFor: (id) => storage.get(id),
    async startManaged(target) {
      assert.ok(target instanceof managerModule.namespace.SessionManager);
      managers.add(target);
      const started = await target.start(workspaceRoot);
      register(started);
      return { session: started, entry: target.get(started.id) };
    },
    bus,
    state,
    bound,
    hooks,
    project,
    fault,
    gate,
    own,
    ConfigError,
    BusStorageError,
    ToolReadOwner,
    ToolReadFailure,
    worker,
    scout,
    active,
    run,
    toolsFor,
    disabledHooks,
    runtime,
    registry,
    proxyEnv,
    fireWait,
    advanceSubtaskWait(original, advance) {
      assert.ok(
        state.timeouts.has(original),
        "Only the captured original accepted subtask wait timer can advance",
      );
      assert.equal(original.milliseconds, 50);
      assert.ok(
        Number.isSafeInteger(advance) && advance >= original.milliseconds && advance <= 1000,
      );
      state.timeouts.delete(original);
      state.virtualNow += advance;
      original.callback();
    },
    modelClient,
    review: () => new state.Review(bus, modelClient, registry),
    subtasks: (cancel) =>
      new state.Subtasks({
        bus,
        registry,
        config: { enabled: false, thresholdPersist: false },
        cancel:
          cancel ??
          (async (taskId, reason) => {
            state.requestedCancels.push({ taskId, reason });
            bus.requestCancel(taskId, reason);
          }),
        dispatch: outside,
      }),
    accept(taskId, note = "有限宿主回执；仅验证已有同世代验收消费者") {
      const lease = bus.taskGet(taskId).lease;
      assert.ok(lease);
      bus.setAcceptance(taskId, lease.agentId, lease.generation, note);
    },
    result(text, toolCalls = []) {
      return {
        text,
        model: bound.model,
        finishReason: toolCalls.length ? "tool_use" : "stop",
        toolCalls,
        usage: { inputTokens: 12, outputTokens: 8 },
      };
    },
    send: (text) => own(manager.send(sessionId, text)),
    compact: () => own(manager.compact(sessionId, undefined, { manual: true })),
    async second() {
      const other = await manager.start(workspaceRoot);
      register(other);
      return { session: other, entry: manager.get(other.id) };
    },
    streamTool(name, args) {
      assert.ok(["read_file", "grep"].includes(name));
      state.streamPlans.push({ name, args });
    },
    streamText() {
      state.streamPlans.push({ text: "有限内存普通回答" });
    },
    completeTool(name, args) {
      assert.ok(["read_file", "grep"].includes(name));
      state.modelPlans.push(async () => ({
        text: "",
        model: bound.model,
        finishReason: "tool_use",
        usage: { inputTokens: 12, outputTokens: 8 },
        toolCalls: [
          { callId: "owned-complete-" + state.modelCalls, name, arguments: JSON.stringify(args) },
        ],
      }));
    },
    async close() {
      // Only original owned operations and primitive resources; no new host/business drain.
      for (const engine of engines) engine.close();
      for (const controller of controllers)
        controller.abort(new Error("Original fixture controller release"));
      controllers.clear();
      for (const execution of state.leases) execution.close();
      state.leases.clear();
      for (const target of managers)
        for (const item of target.list()) {
          const current = target.get(item.id);
          current?.turnController?.abort(new Error("Owned fixture release"));
          current?.execution?.close();
        }
      for (const handle of state.registry.values())
        handle.abortController.abort(new Error("Owned registry capability release"));
      for (const close of sockets.values()) close(); // Original protocol-0.2 observers; no history reader was opened.
      for (const value of [...gates]) value.release();
      for (const value of [...state.timeouts]) {
        state.timeouts.delete(value);
        if (value.milliseconds === 500) value.callback(); // Only original accepted Subtask wait; no sweep/reconnect/model/append.
      }
      await Promise.allSettled([...ownedOperations]);
      for (let i = 0; i < 16; i++) await Promise.resolve(); // Existing TaskOwner callbacks only.
      for (const engine of engines) await engine.drain();
      for (const socket of sockets.keys()) socket.removeAllListeners();
      for (const store of localStores) store.disable(); // Original ALS hooks only, never Approvals.stop.
      sockets.clear();
      localStores.clear();
      for (const value of [...immediates]) clearOwnedImmediate(value);
      state.faults = [];
      state.onAppend = undefined;
      state.onIO = undefined;
      for (const handle of [...state.handles]) await handle.close();
      state.timers.clear();
      for (const stream of stdoutOwners) stream.removeAllListeners();
      stdoutOwners.clear();
      audit.close();
      if (db.isOpen) db.close();
      for (const native of nativeStores) if (native.isOpen) native.close();
      nativeStores.clear();
      assert.equal(ownedOperations.size, 0);
      assert.equal(gates.size, 0);
      assert.equal(state.runningModels, 0);
      assert.equal(state.runningTasks, 0);
      assert.equal(state.handles.size, 0);
      assert.equal(state.timers.size, 0);
      assert.equal(state.timeouts.size, 0);
      assert.equal(state.outside, 0);
      assert.equal(state.danger, 0);
    },
  };
}
async function using(operation, options) {
  const h = await closed(options);
  let bodyError, releaseError;
  try {
    await operation(h);
  } catch (error) {
    bodyError = error;
  }
  try {
    await h.close();
  } catch (error) {
    releaseError = error;
  }
  if (bodyError && releaseError)
    throw new AggregateError([bodyError, releaseError], "Fixture body and owned release failed", {
      cause: bodyError,
    });
  if (bodyError) throw bodyError;
  if (releaseError) throw releaseError;
}
const outcome = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
async function until(predicate) {
  for (let round = 0; round < 2000; round++) {
    if (predicate()) return;
    await new Promise((resolve) => nativeImmediate(resolve));
  }
  assert.fail("Owned operation did not reach its exact gate");
}

function observeFactoryBus(h, factory) {
  const bus = factory.swarm.bus,
    counts = { submit: 0, cancel: 0, fail: 0, claim: 0, evidence: 0 };
  for (const [method, key] of [
    ["submit", "submit"],
    ["cancel", "cancel"],
    ["fail", "fail"],
    ["claim", "claim"],
    ["appendEvidence", "evidence"],
  ]) {
    const original = bus[method].bind(bus);
    bus[method] = (...args) => {
      counts[key]++;
      if (method === "appendEvidence" && h.state.evidenceFailure !== undefined)
        throw h.state.evidenceFailure;
      const result = original(...args);
      if (method === "submit") h.state.submittedFactoryIds ??= [];
      if (method === "submit") h.state.submittedFactoryIds.push(result.id);
      return result;
    };
  }
  return counts;
}
async function receive(socket, id) {
  await until(() => socket.frames.some((frame) => frame.id === id));
  return socket.frames.find((frame) => frame.id === id);
}
function rawTaskRecords(h, id) {
  const cell = h.state.files.get(path.join(taskDir, id + ".jsonl"));
  return cell
    ? cell.bytes
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}
async function transport(h, factory, options = {}) {
  const pairs = [];
  let next = 0;
  for (let i = 0; i < 2; i++) {
    class Client extends EventEmitter {
      destroyed = false;
      paused = false;
      queued = [];
      pauses = 0;
      resumes = 0;
      acceptedBatch = [];
      batching = false;
      batchDelivered = false;
      write(frame) {
        assert.ok(
          !this.destroyed && typeof frame === "string" && Buffer.byteLength(frame) <= 65536,
        );
        server.emit("data", Buffer.from(frame));
        return true;
      }
      pause() {
        this.paused = true;
        this.pauses++;
        return this;
      }
      resume() {
        this.paused = false;
        this.resumes++;
        while (!this.paused && !this.destroyed && this.queued.length)
          this.emit("data", this.queued.shift());
        return this;
      }
      destroy() {
        if (!this.destroyed) {
          this.destroyed = true;
          server.destroy();
          this.emit("close");
        }
        return this;
      }
      push(frame) {
        if (this.destroyed) return;
        const value = JSON.parse(frame),
          bytes = Buffer.from(frame);
        if (
          options.batchAccepted &&
          i === 0 &&
          !this.batchDelivered &&
          (this.batching || value.id === "submit")
        ) {
          this.batching = true;
          assert.ok(this.acceptedBatch.length < 16);
          this.acceptedBatch.push(bytes);
          assert.ok(this.acceptedBatch.reduce((sum, value) => sum + value.length, 0) <= 65536);
          return;
        }
        if (this.paused) {
          assert.ok(this.queued.length < 600);
          this.queued.push(bytes);
        } else this.emit("data", bytes);
      }
      flushAcceptedBatch() {
        assert.ok(
          options.batchAccepted &&
            i === 0 &&
            this.batching &&
            !this.batchDelivered &&
            !this.paused &&
            !this.destroyed,
        );
        const originals = this.acceptedBatch.map((value) => JSON.parse(value.toString("utf8")));
        assert.equal(originals[0].id, "submit");
        assert.ok(
          originals.some(
            (value) =>
              value.method === "bus/event" &&
              value.params.taskId === originals[0].result.taskId &&
              value.params.kind === "task/statusChanged" &&
              value.params.status === "failed",
          ),
        );
        this.batchDelivered = true;
        this.batching = false;
        const bytes = Buffer.concat(this.acceptedBatch);
        this.acceptedBatch.length = 0;
        this.emit("data", bytes);
        return originals;
      }
    }
    const client = new Client();
    h.observeOriginal(() => {
      client.destroy();
      client.removeAllListeners();
    });
    const server = await h.connection(undefined, undefined, factory.swarm, {
      skipInitialize: true,
      onFrame: (frame) => client.push(frame),
    });
    pairs.push({ client, server });
  }
  h.state.transport = {
    create() {
      assert.ok(next < pairs.length);
      const pair = pairs[next++];
      h.originalImmediate(() => {
        if (!pair.client.destroyed) pair.client.emit("connect");
      });
      return pair.client;
    },
  };
  return pairs;
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  test("DDD20 S4b: actual default factory executor admission early ID and initiating approval ALS", async () => {
    await using(async (h) => {
      const factory = await h.factory(),
        swarm = factory.swarm,
        runtime = swarm.scoutRuntime,
        bus = swarm.bus;
      const counts = observeFactoryBus(h, factory);
      assert.equal(typeof swarm.taskExecutor.submit, "function");
      assert.equal(h.state.factoryModelClients[0], swarm.modelClient);
      assert.equal(h.state.actualRegistry.capacityOf("worker").slotsFree, true);
      const first = await h.connection(undefined, undefined, swarm),
        second = await h.connection(undefined, undefined, swarm);
      const projectName = path.join(workspaceRoot, "codant.toml"),
        userName = path.join(dir, "config.toml");
      const project = h.configFiles.get(projectName),
        user = h.configFiles.get(userName);
      h.configFiles.set(projectName, '[castes]\nworker="unknown-owned-alias"\n');
      first.request("bad-alias", "task/submit", {
        title: "bad alias remains unaccepted",
        real: true,
        cwd: workspaceRoot,
      });
      assert.ok((await receive(first, "bad-alias")).error);
      assert.equal(counts.submit, 0);
      assert.equal(h.state.modelCalls, 0);
      h.configFiles.set(projectName, project);
      h.configFiles.set(userName, user + "\n[web_search]\nenabled=true\n");
      first.request("bad-search", "task/submit", {
        title: "unsupported search remains unaccepted",
        real: true,
        cwd: workspaceRoot,
      });
      assert.ok((await receive(first, "bad-search")).error);
      assert.equal(counts.submit, 0);
      assert.equal(h.state.modelCalls, 0);
      h.configFiles.set(userName, user);
      const file = h.project("a.txt", "actual Map file, not a directory");
      first.request("bad-cwd", "task/submit", {
        title: "file cwd remains unaccepted",
        real: true,
        cwd: file,
      });
      assert.ok((await receive(first, "bad-cwd")).error);
      assert.equal(counts.submit, 0);
      const unready = await h.taskHistory();
      assert.throws(() => unready.assertReady(), /尚未准备/);
      const holds = [h.gate(), h.gate()];
      for (let index = 0; index < 2; index++)
        h.state.modelPlans.push(async (request) => {
          // Limited provider boundary observer invokes the actual approval service in the original task ALS.
          // No tool or danger IO is dispatched and this does not claim write-tool end-to-end acceptance.
          const decision = await runtime.requestApproval({
            approvalId: "owned-approval-" + index,
            tool: "owned-safe-observation",
            path: workspaceRoot,
            signal: request.signal,
          });
          h.state.approvalResults.push({ index, decision });
          await holds[index].wait;
          return h.result("ACTUAL_TASK_FULL_REPLY_" + index);
        });
      first.request("accepted-a", "task/submit", {
        title: "full actual first task",
        acceptance: "需要真实宿主验证",
        real: true,
        cwd: workspaceRoot,
      });
      const a = await receive(first, "accepted-a");
      assert.equal(a.error, undefined);
      assert.equal(a.result.taskId, a.result.rootTaskId);
      assert.match(a.result.taskId, /^[0-9a-f-]{36}$/);
      assert.ok(h.state.taskOwner.capture(a.result.taskId));
      await until(() => first.frames.some((x) => x.method === "approval/request"));
      assert.equal(
        second.frames.some((x) => x.method === "approval/request"),
        false,
      );
      second.request("foreign-approval", "approval/respond", {
        approvalId: "owned-approval-0",
        decision: "approved",
      });
      assert.ok((await receive(second, "foreign-approval")).error);
      assert.equal(h.state.approvalResults.length, 0);
      second.request("accepted-b", "task/submit", {
        title: "full actual second task",
        real: true,
        cwd: workspaceRoot,
      });
      const b = await receive(second, "accepted-b");
      assert.equal(b.error, undefined);
      assert.notEqual(a.result.taskId, b.result.taskId);
      await until(
        () =>
          h.state.modelCalls === 2 && second.frames.some((x) => x.method === "approval/request"),
      );
      assert.equal(first.frames.filter((x) => x.method === "approval/request").length, 1);
      assert.equal(h.state.actualRegistry.capacityOf("worker").slotsFree, false);
      const beforeCapacity = counts.submit,
        binds = h.state.binds;
      second.request("full-capacity", "task/submit", {
        title: "capacity rejection has no new card",
        real: true,
        cwd: workspaceRoot,
      });
      assert.ok((await receive(second, "full-capacity")).error);
      assert.equal(counts.submit, beforeCapacity);
      assert.equal(h.state.binds, binds);
      second.request("own-approval", "approval/respond", {
        approvalId: "owned-approval-1",
        decision: "approved",
      });
      assert.equal((await receive(second, "own-approval")).result.ok, true);
      first.destroy();
      await until(() => h.state.approvalResults.length === 2);
      assert.equal(h.state.approvalResults.find((x) => x.index === 0).decision, "abort");
      assert.equal(h.state.approvalResults.find((x) => x.index === 1).decision, "approved");
      assert.ok(h.state.taskOwner.capture(a.result.taskId));
      assert.notEqual(bus.taskGet(a.result.taskId).task.status, "cancelled");
      holds.forEach((value) => value.release());
      await until(
        () =>
          h.state.taskOwner.capture(a.result.taskId) === undefined &&
          h.state.taskOwner.capture(b.result.taskId) === undefined,
      );
      for (const [index, id] of [
        [0, a.result.taskId],
        [1, b.result.taskId],
      ]) {
        const record = bus.taskGet(id);
        assert.equal(record.task.acceptanceMet, false);
        assert.equal(record.task.status, "failed");
        assert.equal(record.lease, undefined);
        assert.ok(
          rawTaskRecords(h, id).some(
            (x) => x.message?.content === "ACTUAL_TASK_FULL_REPLY_" + index,
          ),
        );
        second.request("get-" + index, "task/get", { taskId: id });
        assert.equal((await receive(second, "get-" + index)).result.task.id, id);
      }
      assert.equal(counts.submit, 2);
      assert.equal(counts.claim, 2);
      assert.equal(h.state.taskResults.length, 2);
      assert.equal(h.state.httpRequests.length, 0);
      assert.ok(h.state.configReads.includes(projectName));
      await factory.close();
      assert.equal(runtime.hasActiveWork(), false);
      const beforeStopped = counts.submit;
      second.request("stopped", "task/submit", {
        title: "closed daemon remains unaccepted",
        real: true,
        cwd: workspaceRoot,
      });
      assert.ok((await receive(second, "stopped")).error);
      assert.equal(counts.submit, beforeStopped);
    });
    await using(async (h) => {
      const factory = await h.factory(),
        swarm = factory.swarm,
        counts = observeFactoryBus(h, factory);
      const socket = await h.connection(undefined, undefined, swarm),
        held = h.gate();
      h.state.configGate = held;
      socket.request("disconnect-preflight", "task/submit", {
        title: "disconnect during readonly preflight",
        real: true,
        cwd: workspaceRoot,
      });
      await until(() => h.state.configGate === undefined);
      socket.destroy();
      held.release();
      await until(() => h.state.configReads.length >= 3);
      // Original accepted connection request completes asynchronously; no Task may be registered afterwards.
      for (let i = 0; i < 8; i++) await new Promise((resolve) => nativeImmediate(resolve));
      assert.equal(counts.submit, 0);
      assert.equal(h.state.modelCalls, 0);
      assert.equal(swarm.scoutRuntime.hasActiveWork(), false);
      await factory.close();
    });
  });

  function startupFacts(bus, id) {
    const entries = Array.from(bus.evidence(id, undefined, 100).data),
      chunks = entries.map((x) => {
        try {
          return JSON.parse(x.text);
        } catch {
          return undefined;
        }
      });
    const direct = chunks.filter((x) => x?.source === "task-startup-failure");
    const parts = chunks.filter((x) => x?.source === "scout-evidence-chunk");
    if (parts.length) {
      assert.ok(parts.every((x) => x.version === 1 && x.factId === parts[0].factId));
      const sorted = parts.sort((a, b) => a.offset - b.offset);
      const full = sorted.map((x) => x.text).join("");
      assert.equal(full.length, sorted[0].totalCodeUnits);
      direct.push(JSON.parse(full));
    }
    return { entries, facts: direct };
  }
  test("DDD20 S4b: actual startup failures retain original ID journal receipt and guarded pending terminal", async () => {
    for (const phase of ["registry", "worker"])
      await using(async (h) => {
        const factory = await h.factory(),
          swarm = factory.swarm,
          bus = swarm.bus,
          runtime = swarm.scoutRuntime,
          counts = observeFactoryBus(h, factory);
        const socket = await h.connection(undefined, undefined, swarm);
        const reason =
          phase === "registry"
            ? "OWNED_STARTUP_LONG_HEAD:" + "x".repeat(530000) + ":FULL_END"
            : "OWNED_WORKER_CTOR_FAILURE";
        const failure = new Error(reason);
        if (phase === "registry") h.state.registryFailure = failure;
        else h.state.workerInitFailure = failure;
        socket.request("startup-" + phase, "task/submit", {
          title: "actual " + phase + " setup failure",
          real: true,
          cwd: workspaceRoot,
        });
        const response = await receive(socket, "startup-" + phase);
        assert.equal(response.error, undefined);
        const id = response.result.taskId;
        await until(() => h.state.taskOwner.capture(id) === undefined);
        const task = bus.taskGet(id);
        assert.equal(task.task.id, id);
        assert.equal(task.task.status, "cancelled");
        assert.equal(task.lease, undefined);
        assert.equal(counts.claim, 0);
        assert.equal(counts.fail, 0);
        assert.equal(counts.cancel, 1);
        assert.equal(h.state.modelCalls, 0);
        assert.equal(
          rawTaskRecords(h, id).length,
          0,
          "No fictitious Worker raw history before construction/claim",
        );
        const evidence = startupFacts(bus, id);
        assert.equal(evidence.facts.length, 1);
        assert.equal(evidence.facts[0].taskId, id);
        assert.equal(evidence.facts[0].rootTaskId, id);
        assert.equal(evidence.facts[0].workspaceRoot, workspaceRoot);
        assert.equal(evidence.facts[0].error, String(failure));
        assert.ok(evidence.entries.every((x) => x.complete && x.observedGeneration === 0));
        socket.request("inspect-" + phase, "task/get", { taskId: id });
        const preview = (await receive(socket, "inspect-" + phase)).result.task.acceptanceEvidence;
        assert.ok(preview.includes("启动失败，未开始执行"));
        assert.ok(preview.includes(id));
        assert.ok(preview.includes("仅为8K预览"));
        assert.ok(preview.includes(taskStorePath));
        assert.ok(preview.length <= 8000);
        assert.ok(preview.includes(reason.slice(0, 40)));
        h.state.registryFailure = undefined;
        h.state.workerInitFailure = undefined;
        await factory.close();
      });
    await using(async (h) => {
      const runtime = await h.runtime({
        memoryPrepare: async () => {
          throw new Error("OWNED_SCOUT_MEMORY_SETUP_FAILURE");
        },
      });
      const root = h.bus.submit({ title: "actual scout startup failure" });
      runtime.runHunt(root.id, workspaceRoot);
      await until(() => h.state.taskOwner.capture(root.id) === undefined);
      assert.equal(h.bus.taskGet(root.id).task.status, "cancelled");
      assert.equal(h.state.modelCalls, 0);
      assert.equal(
        startupFacts(h.bus, root.id).facts[0].error,
        "Error: OWNED_SCOUT_MEMORY_SETUP_FAILURE",
      );
      assert.ok(
        h.bus.taskGet(root.id).task.acceptanceEvidence.includes("宿主未提供任务库来源定位"),
      );
      runtime.stop();
      await runtime.drain();
    });
    await using(async (h) => {
      let parentId;
      const hold = h.gate();
      const runtime = await h.runtime({
        worktree: true,
        memoryPrepare: async (id, _root, current) => {
          if (id !== parentId) throw new Error("OWNED_CHILD_STARTUP_FAILURE");
          return current();
        },
      });
      const parent = h.bus.submit({ title: "actual parent for child setup" });
      parentId = parent.id;
      h.state.modelPlans.push(async () => {
        await hold.wait;
        return h.result("ORIGINAL_PARENT_RESPONSE");
      });
      runtime.runWorkerHunt(parent.id, workspaceRoot);
      await until(() => h.state.modelCalls === 1);
      const child = await runtime.spawnSubtask({
        task: "actual child setup failure",
        caste: "worker",
        kind: "code",
        files: [],
        turns: 1,
        parentTaskId: parent.id,
        parentSignal: undefined,
        workspaceRoot,
      });
      assert.equal(child.decision, "dispatch");
      await until(() => h.state.taskOwner.capture(child.taskId) === undefined);
      const fact = startupFacts(h.bus, child.taskId).facts[0];
      assert.equal(fact.taskId, child.taskId);
      assert.equal(fact.rootTaskId, parent.id);
      assert.equal(h.bus.taskGet(child.taskId).task.status, "cancelled");
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.state.prepareCalls, 0);
      hold.release();
      await until(() => h.state.taskOwner.capture(parent.id) === undefined);
      runtime.stop();
      await runtime.drain();
    });
    await using(async (h) => {
      const factory = await h.factory(),
        swarm = factory.swarm,
        counts = observeFactoryBus(h, factory),
        runtime = swarm.scoutRuntime;
      const socket = await h.connection(undefined, undefined, swarm);
      let originalId;
      const subscription = swarm.bus.subscribe(undefined, (event) => {
        if (event.kind === "task/created") {
          originalId = event.taskId;
          runtime.stop();
        }
      });
      h.observeOriginal(() => subscription.unsubscribe());
      socket.request("stop-created", "task/submit", {
        title: "synchronous task created stop seam",
        real: true,
        cwd: workspaceRoot,
      });
      const response = await receive(socket, "stop-created");
      assert.equal(response.error, undefined);
      assert.equal(response.result.taskId, originalId);
      await until(() => h.state.taskOwner.capture(originalId) === undefined);
      assert.equal(swarm.bus.taskGet(originalId).task.status, "cancelled");
      assert.equal(counts.claim, 0);
      assert.equal(h.state.modelCalls, 0);
      assert.equal(startupFacts(swarm.bus, originalId).facts.length, 1);
      subscription.unsubscribe();
      await factory.close();
    });
    for (const authority of ["peer", "cancel", "unknown"])
      await using(async (h) => {
        let original;
        const runtime = await h.runtime({
          memoryPrepare: async (id) => {
            if (authority === "cancel") h.bus.cancel(id, "ORIGINAL_OTHER_CANCELLATION");
            else {
              const lease = h.bus.claim(id, "owned-peer");
              if (authority === "unknown") {
                const identity = {
                  actionId: "owned-unexecuted-control",
                  agentId: "owned-peer",
                  generation: lease.generation,
                  fingerprint: "a".repeat(64),
                };
                h.bus.beginAction(
                  id,
                  {
                    ...identity,
                    kind: "file",
                    resources: [{ kind: "path", key: workspaceRoot, scope: "tree" }],
                  },
                  { kind: "policy" },
                );
                h.bus.settleAction(id, {
                  ...identity,
                  outcome: "unknown",
                  message: "Control-only original unknown; no IO dispatched",
                });
              }
            }
            original = plain(h.bus.executionSnapshot(id));
            throw new Error("OWNED_SETUP_FAILURE_AFTER_OTHER_AUTHORITY");
          },
        });
        const card = h.bus.submit({ title: "actual " + authority + " authority guard" });
        runtime.runWorkerHunt(card.id, workspaceRoot);
        await until(() => h.state.taskOwner.capture(card.id) === undefined);
        assert.deepEqual(plain(h.bus.executionSnapshot(card.id)), original);
        assert.equal(startupFacts(h.bus, card.id).facts.length, 0);
        assert.equal(h.state.modelCalls, 0);
        runtime.stop();
        await runtime.drain();
        assert.deepEqual(plain(h.bus.executionSnapshot(card.id)), original);
      });
    await using(async (h) => {
      const factory = await h.factory(),
        swarm = factory.swarm,
        counts = observeFactoryBus(h, factory),
        socket = await h.connection(undefined, undefined, swarm);
      h.state.registryFailure = new Error("OWNED_ORIGINAL_SETUP_FAILURE");
      h.state.evidenceFailure = new h.BusStorageError(
        new Error("Owned startup journal confirmation failed"),
      );
      socket.request("journal-unconfirmed", "task/submit", {
        title: "startup journal must retain original owner",
        real: true,
        cwd: workspaceRoot,
      });
      const response = await receive(socket, "journal-unconfirmed");
      assert.equal(response.error, undefined);
      const id = response.result.taskId;
      await until(() => h.state.taskOwner.capture(id)?.returned === true);
      const original = h.state.taskOwner.capture(id);
      assert.equal(original.identity, undefined);
      assert.equal(original.startup.factConfirmed, false);
      assert.equal(original.startup.terminal, "pending");
      assert.equal(swarm.bus.taskGet(id).task.status, "pending");
      assert.equal(counts.cancel, 0);
      assert.equal(counts.claim, 0);
      const attempts = counts.evidence;
      assert.equal(attempts, 1);
      assert.equal(startupFacts(swarm.bus, id).facts.length, 0);
      assert.equal((await outcome(swarm.scoutRuntime.drain())).ok, false);
      assert.equal(h.state.taskOwner.capture(id), original);
      assert.equal((await outcome(factory.close())).ok, false);
      assert.equal(counts.evidence, attempts);
      assert.equal(counts.cancel, 0);
      assert.equal(h.state.storeConnections[0].isOpen, true);
      assert.equal(swarm.scoutRuntime.hasActiveWork(), true);
      // Retained owner/receipt is passive. Original finally only releases captured physical fixture primitives.
    });
  });

  test("DDD20 S4b: actual hunt and chat early full ID stdout backpressure overflow recovery and failure hint", async () => {
    let printed;
    await using(async (h) => {
      const factory = await h.factory(),
        swarm = factory.swarm,
        counts = observeFactoryBus(h, factory),
        pairs = await transport(h, factory, { batchAccepted: true });
      const output = new EventEmitter();
      let callback,
        firstWrite = true;
      output.write = (text, done) => {
        assert.ok(typeof text === "string" && text.length < 16384);
        h.state.stdoutWrites.push(text);
        if (firstWrite) {
          firstWrite = false;
          callback = done;
          return false;
        }
        done();
        return true;
      };
      h.setOutput(output);
      const held = h.gate();
      h.state.configGate = held;
      const model = h.gate();
      h.state.modelPlans.push(async () => {
        await model.wait;
        return h.result("ACTUAL_HUNT_AFTER_EARLY_RECEIPT");
      });
      const chat = await h.chatUnit(),
        finished = outcome(h.own(chat.runRealHunt("actual full default hunt")));
      let observedFinished = false;
      finished.then(() => {
        observedFinished = true;
      });
      await until(
        () =>
          pairs[0].server.frames.some((x) => x.id === "sub") && h.state.configGate === undefined,
      );
      const originalQueenLease = swarm.bus.taskGet(swarm.queen.taskId).lease;
      assert.ok(originalQueenLease);
      for (let index = 0; index < 257; index++)
        swarm.bus.renew(
          swarm.queen.taskId,
          originalQueenLease.agentId,
          originalQueenLease.generation,
        );
      await until(
        () => pairs[0].server.frames.filter((x) => x.method === "bus/event").length > 256,
      );
      held.release();
      await until(() => h.state.modelCalls === 1 && pairs[0].client.acceptedBatch.length > 0);
      const id = h.state.submittedFactoryIds[0];
      assert.ok(h.state.taskOwner.capture(id));
      assert.equal(h.state.stdoutWrites.length, 0);
      model.release();
      await until(
        () =>
          h.state.taskOwner.capture(id) === undefined &&
          pairs[0].server.frames.some(
            (value) =>
              value.method === "bus/event" &&
              value.params.taskId === id &&
              value.params.kind === "task/statusChanged" &&
              value.params.status === "failed",
          ),
      );
      // Only original receipt and original terminal frames are transported together as one already buffered data chunk.
      const queued = pairs[0].client.flushAcceptedBatch();
      assert.ok(queued.length > 1);
      assert.ok(
        queued.some((value) => value.params?.taskId === id && value.params.status === "failed"),
      );
      await until(() => callback !== undefined);
      const line = h.state.stdoutWrites[0];
      assert.ok(line.includes(id));
      assert.ok(line.includes("codant task show " + id));
      assert.equal(counts.submit, 1);
      assert.equal(pairs[0].client.destroyed, false);
      assert.equal(pairs[0].client.paused, true);
      assert.equal(h.state.stdoutWrites.length, 1);
      assert.equal(
        observedFinished,
        false,
        "The queued original terminal must remain behind accepted stdout backpressure",
      );
      // Actual chat write has not settled: callback alone must not defeat the original drain backpressure.
      callback();
      for (let i = 0; i < 4; i++) await new Promise((resolve) => nativeImmediate(resolve));
      assert.equal(pairs[0].client.destroyed, false);
      output.emit("drain");
      await until(() => pairs[0].client.destroyed);
      assert.equal(
        observedFinished,
        false,
        "Overflow must query the actual snapshot before completing from queued terminal",
      );
      const retry = [...h.state.timeouts].find((x) => x.milliseconds === 250);
      assert.ok(retry);
      h.state.timeouts.delete(retry);
      retry.callback();
      await until(
        () =>
          h.state.transportCreates === 2 && pairs[1].server.frames.some((x) => x.id === "state"),
      );
      assert.ok(h.state.stdoutWrites.some((x) => x.includes("snapshot " + id)));
      assert.equal(counts.submit, 1, "Snapshot reconnect never resubmits");
      const result = await finished;
      assert.equal(result.ok, true);
      assert.equal(result.value, 1);
      assert.equal(swarm.bus.taskGet(id).task.status, "failed");
      assert.equal(h.state.taskOwner.capture(id), undefined);
      assert.equal(output.listenerCount("drain"), 0);
      assert.equal(output.listenerCount("error"), 0);
      assert.equal(output.listenerCount("close"), 0);
      printed = h.state.stdoutWrites.join("");
      assert.ok(printed.includes("hunt " + id + " failed"));
      await factory.close();
    });
    await using(async (h) => {
      const factory = await h.factory(),
        counts = observeFactoryBus(h, factory),
        pairs = await transport(h, factory),
        held = h.gate();
      h.state.modelPlans.push(async () => {
        await held.wait;
        return h.result("ORIGINAL_ACCEPTED_TASK_SURVIVES_STDOUT_FAILURE");
      });
      const output = new EventEmitter();
      output.write = (text, done) => {
        h.state.stdoutWrites.push(text);
        done(new h.ConfigError("Owned stdout failure after accepted full ID"));
        return true;
      };
      h.setOutput(output);
      const chat = await h.chatUnit(),
        result = await h.own(chat.runRealHunt("same original accepted ID after output failure"));
      assert.equal(result, 1);
      const id = h.state.submittedFactoryIds[0];
      assert.ok(h.state.stdoutWrites[0].includes(id));
      assert.ok(h.state.stderrWrites.join("").includes("codant task show " + id));
      assert.equal(counts.submit, 1);
      assert.equal(counts.cancel, 0);
      assert.ok(pairs[0].client.destroyed);
      assert.ok(h.state.taskOwner.capture(id));
      assert.notEqual(factory.swarm.bus.taskGet(id).task.status, "cancelled");
      held.release();
      await until(() => h.state.taskOwner.capture(id) === undefined);
      assert.equal(factory.swarm.bus.taskGet(id).task.status, "failed");
      assert.equal(counts.submit, 1);
      await factory.close();
    });
    assert.ok(printed?.endsWith("\n"));
    const artifactRoot = process.env.CODANT_TEST_ARTIFACT_DIR ?? tmpdir();
    assert.ok(path.isAbsolute(artifactRoot), "Test artifact root must be an absolute path");
    const artifactRootInfo = lstatSync(artifactRoot);
    assert.ok(
      artifactRootInfo.isDirectory() && !artifactRootInfo.isSymbolicLink(),
      "Test artifact root must be an existing directory, not a symbolic link",
    );
    const fixture = pathToFileURL(
      mkdtempSync(path.join(artifactRoot, "codant-default-task-")) + path.sep,
    );
    writeFileSync(new URL("default-task-accepted-stdout-c3.txt", fixture), printed, {
      encoding: "utf8",
      flag: "wx",
    });
  });
}

export { using, until, outcome, receive, rawTaskRecords, workspaceRoot, dir, plain };
