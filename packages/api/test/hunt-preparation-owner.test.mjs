// DDD29 S1A independent author fixture: ROOT alone executes after its final safety gate.
// ROOT executes the four original S1A ownership groups after SOURCE/SAFE review.
// Artifact/Snapshot/namespace/Factory are real; MemoryWorker is an explicit model stand-in.
// The genuine non-Git path is used; Git/native/checker execution is not exercised.
// Host reads are limited to these frozen sources and the pinned installed TS compiler.
// All product IO, models, process activity, persistence and clocks are finite memory.
// Real empty-check freeze and no-change candidate guards run; no checker command is configured.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { constants as fsConstants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getSystemErrorMap, isDeepStrictEqual, promisify } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const packageRoot = new URL("../../", import.meta.url);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const denied = (label) => () => deny(label);
const pins = {
  "api/src/approval-notice-protocol.ts":
    "8cdfe96476fd11674056abc6bf316a1d5c14cced41f5e8ed539ced8257d3fe93",
  "api/src/command-rule-protocol.ts":
    "485306e09d675985c1b85d7622bbe4d4d5d31db9d4ee1d5293f5668a5dfc7147",
  "api/src/daily-protocol.ts": "972e15106924111764fde6aebb4707cdafed112d8fccc0e70edefc9c93bf6fc1",
  "api/src/desktop-runtime.ts": "1a31b182b0d25f057f0a13213fc3488801861b41cce19a062d129e038b8a7889",
  "api/src/exec-completion.ts": "f8c4d6c668c2a619aabf1ea521f98234ce695835a03e2c5b24420d5afbf05543",
  "api/src/hunt-accepted-task-plan.ts":
    "b0c2b4d6b18cd051363b051c1d09ef53aee3ae1f13a9badfb2753a60be3c2e60",
  "api/src/hunt-protocol.ts": "b76e032c11fbc8bfa0511f0b50c74cdb875f6ab0dcb8cdace6f71e03648a47fe",
  "api/src/permission-ceiling-protocol.ts":
    "a414ce41358b01aa81e87aa55ee2d6d059606c55f3f6556e25858acf1d4be9db",
  "api/src/scout-ant-registration.ts":
    "3971962eedbcd15b683fab3fa92a53fd99fc5f1fc0c96faeb3c3ad83ec75c9fb",
  "api/src/scout-approvals.ts": "ce16ef99cb357fa574d5b2e5bb318b775b9641212b72f220ec070421ed3f32c8",
  "api/src/scout-artifact.ts": "7ff893c33c0df9c5f3a0c680aa5c7f14894c212a84bf33bd1daad0e3669b9e47",
  "api/src/scout-cancellation.ts":
    "12ec8a06e2233f15ccff0e49b582625bb0bd83c25e99d781866fe86b4c1b9d48",
  "api/src/scout-candidate-diff.ts":
    "ee781cca94a799d96b4f466353c023693a55629097e64aea1ba9df3ee1e3c94d",
  "api/src/scout-change-review.ts":
    "21717963d7bb66f6ba941db81c89955d185c256f3a4a837592eef21c5e07603f",
  "api/src/scout-collaboration.ts":
    "7caea9eabbd32038e848478bd4eddf61d9fcba976d7996ce5d83edf7c55c389c",
  "api/src/scout-delegate-bridge.ts":
    "f001a22d39b811e59254be692d80d75edb75c024a1ed3e6eb3397384d37b1a3a",
  "api/src/scout-delegation-retirement.ts":
    "add24d77c44592b4929b236a9726bcd0eb6f6795bf2962445868e34fbdde0eff",
  "api/src/scout-evidence.ts": "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "api/src/scout-execution.ts": "153a9c1c65237bc847809f379ec57eddc3ac2028d2314e6ae365637e1bd333b3",
  "api/src/scout-lifecycle-hooks.ts":
    "be7f9560219eb6521f69a0faa0769882511c31ac7bdc1924418e05dff295208c",
  "api/src/scout-memory.ts": "63d8403b6a197130a0852d7cb7818ac94f88acf0e8f58ce5652514f01929a6a5",
  "api/src/scout-message-evidence.ts":
    "02b62627c35d1d698076bf2b820c9156aa8e73557a2e61ef9c4cab564e5e9755",
  "api/src/scout-publication.ts":
    "0e5b04d467a1ba90ce3b21e8ac7a527a0a20b10907c5327afeb2c1c988b2ef7f",
  "api/src/scout-review.ts": "1e967b203ca9b411f145015b925296f444398d1685a42db2fe76ce57f2ea9838",
  "api/src/scout-root-dispatch.ts":
    "591f18b44c75ef829162246d0564c23dedcb67c612c6bc1d53f8d2260bebeed5",
  "api/src/scout-source-parent.ts":
    "0039364169f782351143682a82225a9a2861de4e5fb7fc6fba4ef5b66aa50085",
  "api/src/scout-task-hooks.ts": "21bef35903ee6b8b64b336a380191db2c50972b4efbc88ed905107b07777e0cd",
  "api/src/scout-task-owner.ts": "65d8a50fcecd1148b23914248f56525a08e7c8edebcd7f4dc8d0024493fe3d39",
  "api/src/scout-terminal-notifications.ts":
    "fb28449d73ccba8916583a97ab48604fef6f848b54622250a0e6be2dd4af5925",
  "api/src/scout-worker.ts": "71be8dcf95227eed611e0a3c6c4f288869389b444917e316f05730b143af6794",
  "api/src/scout.ts": "3eb210d298e95c32d2bad659fab930d0d70ac25b52ba3ddcec4e29ffe1d9b239",
  "core/src/ant/directory-name-bytes.ts":
    "041e2b466099371674c93b427d9660f821f6747e451c5acd4953c2cc1f53b57d",
  "core/src/ant/events.ts": "af542468a5ebf4d5a76cd92266a1daa380c357986550385ed4b60e8f84af0113",
  "core/src/ant/execution-lease.ts":
    "f0cffe0421b88807f9514fb86e3fe9851a46178b6e2fbfbd221c451726fad4a0",
  "core/src/ant/file-version.ts":
    "f0ae999de542eb3d04a9d979e53ab59f61bfc47888c4ef562924a7342fe0aeff",
  "core/src/ant/git-read-config.ts":
    "7392c22a4c39ccd055b7c592b697e9b15513aac93ef512f47b79046c6f9fac2d",
  "core/src/ant/git-read-files.ts":
    "24e24efeeee9f7db3cb9b8c7536f0960512d1857bcc6fef1c50610c958d6efd1",
  "core/src/ant/git-read-metadata.ts":
    "7cd52ea47abac7d9c62d58115cac2abc9e61a7910f1d5bafb039b82e0a154823",
  "core/src/ant/git-read-repository.ts":
    "5bad73c29ce7c185b3068403505514cffb3bb9fac5e8bff1ab4f9b31531e9fb5",
  "core/src/ant/git-read-source.ts":
    "d421944fac4780a911ab706318f3082e771eb17fde39d0cfaf20add9ed1cfca9",
  "core/src/ant/git-read-submodules.ts":
    "d700319517acda31dbf43d43c4e2e7fb63216b6a0c24b8decd1372358b6269ac",
  "core/src/ant/git-read.ts": "a264eb25208aacad35ec4b299946e3378326710cf5872110b3795cc8498784bd",
  "core/src/ant/git-url.ts": "e547185f5b49eb2920ed214e65f91595f265435b4c4bf03db710b06238177992",
  "core/src/ant/hunt-artifact.ts":
    "b8d11281b6b79f5af772f27d4ad008857b1d9404eca697c6b20754d28a24d81a",
  "core/src/ant/hunt-candidate-verification.ts":
    "77bbe764b8635d1a21256b274d2f29877707d861a4159569b44f6b39354d2d4f",
  "core/src/ant/hunt-captured-source-facts.ts":
    "97e17e379f95f91b4f2e7e91a2ef78c5bcccd2baea0192248c6f586df69c3882",
  "core/src/ant/hunt-check-dependencies.ts":
    "6134ea93a7e3ef8348b372ce074e9cc87c72af123438f385f1f3a70a2dd6b78f",
  "core/src/ant/hunt-check-execution.ts":
    "bc41e604e0464cf932ff72b0023031b8b6505b7613c907b244d6c92d05887acd",
  "core/src/ant/hunt-check-files.ts":
    "cb92d56ef6b6b05c950045db5fc983132ba77705df4fcb60e8dbfca726ae2851",
  "core/src/ant/hunt-check-plan.ts":
    "de341602333ad27fb51f39cd32192c3d1b8914c39012171a68264b9aaa8ef46f",
  "core/src/ant/hunt-check-report.ts":
    "f39ae705cb835e1e6d2547946d480a1f66c87c364d87ca7dcaf6a17a8e840dc5",
  "core/src/ant/hunt-checks.ts": "2bc72cb5d02c3e4338e9b0ff76c157ba7aaa2e73c81c8fa58996890b959ffe89",
  "core/src/ant/hunt-execution-filesystem.ts":
    "182ce91a2de9a9029b319e49d22421a56dd8c77398cc6f06d3a347a39a5d1b15",
  "core/src/ant/hunt-execution-links.ts":
    "e5323dec527a1e6f278ff188c37412ef8bb267baf4afb37eba503f3da598921c",
  "core/src/ant/hunt-execution-namespace.ts":
    "d8fee49d09467179a3bce3c83d4b490f20a05eda17de41dab19e59b81e3b3f56",
  "core/src/ant/hunt-filesystem-three-way.ts":
    "e7dd0af2bff83ee09689745689cf5fa027d98539e1e795609548cc964c0a539a",
  "core/src/ant/hunt-git-candidate.ts":
    "b988d2844b2e2c1411045f83678094465d0b314c24e2cd0e9ec7323e40c4f813",
  "core/src/ant/hunt-git-condition-source.ts":
    "74aee21277b4788bc634bed4527e9a5e6201354b4aa20805c45a9f543f4474b8",
  "core/src/ant/hunt-git-conditions.ts":
    "3fbe478f1d48e37b58dfd73bbbf27e22b002420c35421b0f3f7ee9cc2ff9d854",
  "core/src/ant/hunt-git-config-reader.ts":
    "b9a88a92ce9a6b420893bbbedf4bd340cb81b4cfbbbc2433f0e20daab0d131da",
  "core/src/ant/hunt-git-config.ts":
    "1484db81fe078ffe2c9b2f7c5eaf31015611c01bb3f3a0af49a3a4de70bd5c65",
  "core/src/ant/hunt-git-context-reader.ts":
    "4a902110234a4ae0fec581f35bd56b941f868a9f973f6fce33da11524a1670ea",
  "core/src/ant/hunt-git-execution.ts":
    "a26f1b0bc185746b57102f474b0ca17ec3e204d1c168f16d70652f755ea9a9b1",
  "core/src/ant/hunt-git-format.ts":
    "30b335c874511934774f5592b7a0c4c8a4b91d11631b0cfa31007ee1cae0b1bb",
  "core/src/ant/hunt-git-ignore-inputs.ts":
    "4aa0947145dc43c8a237cb902bd7913e98a022fec311d503a9a0f90de413305f",
  "core/src/ant/hunt-git-ignore.ts":
    "4a07d5b192030a7dd4417a44540bb63b359cf5095d001e57d9a3cb5c5efb9e87",
  "core/src/ant/hunt-git-includes.ts":
    "2bb66d62f333a3e85e0f318b10c96aba658f8767066f436606a0b3d6ed9c4c51",
  "core/src/ant/hunt-git-index.ts":
    "7933b7bc93f5a9545a68cb4d9c1fcc0f597cd30fb32c6dabb84b5e04f931435c",
  "core/src/ant/hunt-git-metadata-routes.ts":
    "a0d7d8f6560fc092b06c62d9a575d8f272bd34e045446b6f4af7d0dcbb9c1f93",
  "core/src/ant/hunt-git-objects.ts":
    "a54da3aa4f098d9d8156eda2fb1a102f703c63d97a8138f2e6f8fcf4bf05d189",
  "core/src/ant/hunt-git-probe-reader.ts":
    "3b1cba56ebb12eb6f4258ef4b853dbd949bf67c416b63784b8d7a8821be0bc8f",
  "core/src/ant/hunt-git-process.ts":
    "d6bdedb151e48abb8c149faa50cfe25007ef60348b23ee41ec1fd8d0cd3036a5",
  "core/src/ant/hunt-git-readers.ts":
    "3d6fd07a92ee2736cd072859f96887cbb5e88d5eb14d193b43f490c210003582",
  "core/src/ant/hunt-git-ref-closure.ts":
    "7eefe43fcda54e040bacd6c8cdb57ba8f56ce2b964fd292a69d28c461aed63bc",
  "core/src/ant/hunt-git-source-checks.ts":
    "ab1face7420122c5121de5d46228c9edcb202fb2140cf796e1497224f237b780",
  "core/src/ant/hunt-git-working-selection.ts":
    "3e3dfe58cdad08236e0a31916fc0aaa327492b3e9a4b5aea3f830ad12f50a7d3",
  "core/src/ant/hunt-git-worktree-source.ts":
    "d070bf110745060d14957a9878a75c2447cf7424217527d84a3091f0ce49f5bd",
  "core/src/ant/hunt-git.ts": "7158c1b8b24035619571df4507fc14ca98b836dd4bc60cd0ce963b0492fb8b43",
  "core/src/ant/hunt-merge-candidate.ts":
    "238fbe70d2e622f928c422a33faa22a36d399c2d5300cd65fa348bfe27f2518c",
  "core/src/ant/hunt-merge-input.ts":
    "629172a05236b53ab870db1524f1d76541a8ba724334a6435bef9236fe743f96",
  "core/src/ant/hunt-predecessor-coordinates.ts":
    "4639350545277ad26f2b00233e8c1d40a744a4e076a68eaad2d4a5b40677ebf9",
  "core/src/ant/hunt-preparation-action.ts":
    "10ac449dddcc4593f7b13deb0f15a6d4d8d2a6555207ba32928e647f7e44638d",
  "core/src/ant/hunt-retained-tree-audit.ts":
    "d95cdec6c69270a62a3fbec6a2c5ffd2349decd32a344a91259fabb7f51a223c",
  "core/src/ant/hunt-snapshot-baseline.ts":
    "d5eab97a23ac4320f763bce0c7b47acb39badc97a75f0f4a2900ef611dc82c3d",
  "core/src/ant/hunt-snapshot-candidate.ts":
    "6a5e1b0934052bde608b881e371c8037449eff166e3c6e37a27703fe79c52b5c",
  "core/src/ant/hunt-snapshot-execution.ts":
    "e60626b8da33c2a844b5a105ad05e4ed141526376db72e552c920836b32bfbf7",
  "core/src/ant/hunt-snapshot-files.ts":
    "b2af127381c63e95cedf24314385fd1e02edc47a14fca8b9e579e4857211ee78",
  "core/src/ant/hunt-snapshot-filesystem.ts":
    "37617dfc84c5f1aec8b9a7bc3b3cc7bf039b8a7c5f5019b4064c527581f9e9f9",
  "core/src/ant/hunt-snapshot-git.ts":
    "f876b2e5830956618fd66688d614a09a29fc5ec54c7d23069f79e1c6f5e6ece0",
  "core/src/ant/hunt-snapshot-inputs.ts":
    "0e0373d38cff3d6847a025b611910d008c12aa11fc99cb3a86f57d8a52b58426",
  "core/src/ant/hunt-snapshot-io.ts":
    "916918b9363e5152c27952a4164e4c467f9bbe18a0fe4e40c4ccff57ae10af1e",
  "core/src/ant/hunt-snapshot-layout.ts":
    "d296d2136b469990fd1d98ca773c8457c6b01d1ff6f3d3626d3005f43bc7f065",
  "core/src/ant/hunt-snapshot-metadata.ts":
    "071f168582fe38be93dc24c275203e955691c4064521c0aec513d01d95fa70e1",
  "core/src/ant/hunt-snapshot-names.ts":
    "4dc2d3dcb5a9fb81fbc37de08503bf27f71684ad05fac2042f709c04f4f79c27",
  "core/src/ant/hunt-snapshot-nested.ts":
    "4d602c19789fbff5688a913b8e77e459e713594d0c1ee4b8ed1efdb49cdb4c55",
  "core/src/ant/hunt-snapshot-objects.ts":
    "c42e4edf8e8601e18e75c2e7d39199273d229de85fa0ad170516b4b2c9a8cd26",
  "core/src/ant/hunt-snapshot-outputs.ts":
    "ce7f938eb2537bbc78732122e2b580193116d399840fd43d9551e6ce7eefe86b",
  "core/src/ant/hunt-snapshot-parser.ts":
    "6b85cc481a17ba002d5a2fe92c07e22bee786fbca9250963a0f62a280586ac0a",
  "core/src/ant/hunt-snapshot-private-objects.ts":
    "2ba9e2f99e6ebdcfc5f4431cdc7237f3b1c39dc1eeca9a9d37d927cf03cf3ac2",
  "core/src/ant/hunt-snapshot-private.ts":
    "9030903b70a7cae05f2ea3574c88cdcbd15fe6a495f0bd8ee76824c12552fa5c",
  "core/src/ant/hunt-snapshot-results.ts":
    "625aad8726e3dee4e60fc5153bea77d6690295c7d378d0af5ec65bdb33ddac70",
  "core/src/ant/hunt-snapshot-retained.ts":
    "fe0dd1d7b950efc02caff01099518aab6c466d77977cadb886060806d6df80df",
  "core/src/ant/hunt-snapshot-selection.ts":
    "662c5571905ba50cc8ef7bb5df6de7334e9907ef826910fcc65ae81c8ccf6dc1",
  "core/src/ant/hunt-snapshot-source.ts":
    "7b96d9e979a8a15472e81813df55972c7f722964ce58134a8bb9c8383fd88bac",
  "core/src/ant/hunt-snapshot-storage.ts":
    "7cf55de83497ed1f2540877eec98fb3ad66ab5fd7ec464294abdc0ee182361b1",
  "core/src/ant/hunt-snapshot-verification.ts":
    "dcf6d65191165a987f1871739202ac307d8109d579b85c49762e0e58661409fc",
  "core/src/ant/hunt-snapshot-workspace.ts":
    "484cdf78e71300f0443b30498f0997c2bebadb1f19b620012c47787648e61885",
  "core/src/ant/hunt-snapshot.ts":
    "f25321bcf4bd16b2b5ef007b6429f7c4eda71ca3d14be9d19c85f48a8f67cef3",
  "core/src/ant/lifecycle-hook-owner.ts":
    "5ed0907eeac51efdf157f02217317f20aa25e43629a10e070ed2acd72949bca0",
  "core/src/ant/permission.ts": "a90eff0dc6571fdcb3f334e5e56a998178af59928d61f6bb21a907ced2e22e6d",
  "core/src/ant/read-boundary.ts":
    "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "core/src/ant/review-diff.ts": "a36e28d4dcf1cac0570c2037056019ff39a3033db9d10dfdf1245aae307db529",
  "core/src/ant/safe-command.ts":
    "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "core/src/ant/workspace-diff-git-budget.ts":
    "deec272a31497b08440c91be8d9d75289aa0afe317dc4b7d1540b2db440b0a45",
  "core/src/ant/write-domain.ts":
    "53cee982676e46dad306d3a0195d3849e84ae1ffea6aa21e09f3485aeaaf42c7",
  "core/src/ant/write-publication-scope.ts":
    "68f3f48e2b1500850ffb53f6789aefa7096d38263b867476c8228c7192a58fbb",
  "core/src/ant/write-scope.ts": "bd6c6242ffd6f4c9207e5ed131a745db1078378bf6eadd7270de587eda835693",
  "core/src/bus/command-draft.ts":
    "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
  "core/src/bus/signals.ts": "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "core/src/bus/task.ts": "913fcb86b1c40186d94dc2f1f8cf04459987e2fed7aca20fce5cdd3d94312dc2",
  "core/src/context/ant-mail-context.ts":
    "6d8b7577cfa829d08b2235aa1fee80e1a5c25e31e49c83172816cab7b2b0dcde",
  "core/src/context/estimate.ts":
    "0903380ae6cdb4b3d94fc3201d9eb9dc8334c0add3134cb3db2ad2e10369d12c",
  "core/src/context/file-attachment-schema.ts":
    "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  "core/src/context/memory-task-source-schema.ts":
    "bf5ba878cadd43fd748ba381b4ea3655ebcc0c20b678f70f2ccb07b025f2776f",
  "core/src/context/user-file-history.ts":
    "bf991525510a9333cc5444885750095822008cae4ff44dc3fd00467a666fd3e7",
  "core/src/context/user-file-projection.ts":
    "4a81ec11bc2cf35a3a8cf4a10e6e3936e3c5ee4ab0b4d0e21773b8a56f5e15ed",
  "core/src/model/types.ts": "30be6dcd93a8ea986f9d82799593c80f46fb034ce485d613953ccb1c999d02c0",
  "core/src/platform.ts": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
  "core/src/sandbox/command-rule-schema.ts":
    "891fa22cc45aa0704d8d5cc140e15c84aa456c39e147c4190c723eb3d20b24a8",
  "core/src/sandbox/git-metadata-policy.ts":
    "fe5ce48daa2a4ada995ad4605443165d376e146ea39bbc93975d030df4c003a3",
  "core/src/sandbox/sandbox-process-owner.ts":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
};
const projectRequire = createRequire(import.meta.url);
const compilerPath = projectRequire.resolve("typescript");
const compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length < 10 * 1024 * 1024);
assert.equal(
  sha(compilerBytes),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = projectRequire(compilerPath);
const { z } = projectRequire("zod");
assert.equal(ts.version, "5.9.3");
const originals = new Map(),
  code = new Map();
try {
  for (const name of [
    "writeFile",
    "deleteFile",
    "createDirectory",
    "setModifiedTime",
    "watchFile",
    "watchDirectory",
    "exit",
    "readFile",
    "readDirectory",
    "getDirectories",
    "fileExists",
    "directoryExists",
    "realpath",
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(ts.sys, name);
    if (descriptor === undefined) continue;
    originals.set(name, descriptor);
    Object.defineProperty(ts.sys, name, {
      configurable: true,
      writable: true,
      value: denied("compiler sys." + name),
    });
  }
  for (const [name, pin] of Object.entries(pins)) {
    assert.match(pin, /^[0-9a-f]{64}$/u, "SOURCE FREEZE REQUIRED: " + name);
    const url = new URL(name, packageRoot),
      bytes = readFileSync(url);
    assert.ok(bytes.length > 0 && bytes.length <= 128 * 1024);
    assert.equal(sha(bytes), pin, name + " changed");
    const result = ts.transpileModule(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
      fileName: url.pathname,
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    assert.equal(
      result.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
      0,
    );
    code.set(url.href, result.outputText);
  }
} finally {
  for (const [name, descriptor] of originals) Object.defineProperty(ts.sys, name, descriptor);
}
const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const ROOT = "/owned/project";
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function observe(promise) {
  const state = { promise, phase: "pending", value: undefined, error: undefined };
  void promise.then(
    (value) => {
      state.phase = "resolved";
      state.value = value;
    },
    (error) => {
      state.phase = "rejected";
      state.error = error;
    },
  );
  return state;
}
const flush = async () => {
  for (let i = 0; i < 192; i++) await Promise.resolve();
};
const answer = () => ({
  kind: "answer",
  reply: "owned model answer",
  hadToolActivity: false,
  history: [],
});
function containsCause(error, expected, seen = new Set()) {
  if (error === expected) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  return (
    containsCause(error.cause, expected, seen) ||
    (Array.isArray(error.errors) &&
      error.errors.some((item) => containsCause(item, expected, seen)))
  );
}

// External POSIX RAM filesystem only. All identities, snapshots, namespace witnesses,
// preparation actions and first-close owners are issued by the production modules.
function memoryFiles(state) {
  const nodes = new Map(),
    handles = new Set();
  let nextInode = 10,
    tick = 1000n;
  const pathOf = (input) => {
    assert.equal(typeof input, "string");
    const path = posix.resolve(input);
    assert.ok(
      path === "/" ||
        path === "/.git" ||
        path === "/HEAD" ||
        path === "/owned" ||
        path.startsWith("/owned/"),
    );
    assert.equal(path, input);
    return path;
  };
  const error = (code, path, syscall) =>
    Object.assign(new Error("RAM " + code), {
      code,
      errno: code === "ENOENT" ? -2 : -17,
      path,
      syscall,
    });
  const nodeAt = (input, syscall = "lstat") => {
    const path = pathOf(input),
      node = nodes.get(path);
    if (node === undefined) throw error("ENOENT", path, syscall);
    return node;
  };
  const touch = (node) => {
    node.mtimeNs = node.ctimeNs = ++tick;
  };
  const create = (path, kind, mode) => {
    pathOf(path);
    if (nodes.has(path)) throw error("EEXIST", path, "mkdir");
    if (path !== "/") assert.equal(nodeAt(posix.dirname(path)).kind, "directory");
    const node = {
      kind,
      ino: BigInt(++nextInode),
      mode: BigInt((kind === "directory" ? 0o40000 : 0o100000) | mode),
      bytes: Buffer.alloc(0),
      mtimeNs: ++tick,
      ctimeNs: tick,
    };
    nodes.set(path, node);
    if (path !== "/") touch(nodeAt(posix.dirname(path)));
    return node;
  };
  create("/", "directory", 0o700);
  for (const path of [
    "/owned",
    ROOT,
    "/owned/data",
    "/owned/user",
    "/owned/user/.codant",
    "/owned/tools",
  ])
    create(path, "directory", 0o700);
  create("/owned/tools/git", "file", 0o755).bytes = Buffer.from(
    "RAM executable identity; never executed",
  );
  const facts = (node, options = {}) => {
    const numeric = (value) => (options.bigint === true ? value : Number(value));
    return {
      dev: numeric(1n),
      ino: numeric(node.ino),
      uid: numeric(1n),
      gid: numeric(1n),
      nlink: numeric(1n),
      mode: numeric(node.mode),
      size: numeric(BigInt(node.bytes.length)),
      mtimeNs: node.mtimeNs,
      ctimeNs: node.ctimeNs,
      mtimeMs: Number(node.mtimeNs) / 1e6,
      ctimeMs: Number(node.ctimeNs) / 1e6,
      isFile: () => node.kind === "file",
      isDirectory: () => node.kind === "directory",
      isSymbolicLink: () => false,
    };
  };
  const lstatSync = (path, options) => facts(nodeAt(path), options);
  const realpathSync = Object.assign(
    (path) => {
      nodeAt(path, "realpath");
      return path;
    },
    {
      native: (path) => {
        nodeAt(path, "realpath");
        return path;
      },
    },
  );
  const realpath = Object.assign((path, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    assert.equal(typeof done, "function");
    try {
      done(null, realpathSync(path));
    } catch (cause) {
      done(cause);
    }
  }, {});
  realpath.native = realpath;
  const mkdir = async (path, options = {}) => {
    pathOf(path);
    if (
      state.worktreeResult !== undefined &&
      state.preparationGateTask !== undefined &&
      path.endsWith("/execution") &&
      posix.basename(posix.dirname(path)).startsWith(state.preparationGateTask + ".g7.")
    ) {
      const taskId = state.preparationGateTask;
      state.preparationGateTask = undefined;
      const original = state.owners.get(taskId)?.capture(taskId);
      assert.ok(original?.identity);
      state.gitCalls.push({ taskId, original, path, promise: state.worktreeResult.promise });
      state.preparationEntered.resolve();
      await state.worktreeResult.promise;
    }
    if (options.recursive === true) {
      const missing = [];
      for (let current = path; !nodes.has(current); current = posix.dirname(current))
        missing.unshift(current);
      for (const current of missing) create(current, "directory", options.mode ?? 0o700);
      return missing[0];
    }
    create(path, "directory", options.mode ?? 0o700);
    return undefined;
  };
  const open = async (path, flags, mode = 0o600) => {
    pathOf(path);
    const numeric = typeof flags === "number";
    if (numeric)
      assert.equal(
        flags &
          ~(
            fsConstants.O_RDWR |
            fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            fsConstants.O_NOFOLLOW |
            fsConstants.O_NONBLOCK
          ),
        0,
      );
    else assert.ok(["r", "wx", "wx+", "a", "a+"].includes(flags), "finite RAM open flags");
    const writable = numeric
      ? (flags & (fsConstants.O_RDWR | fsConstants.O_WRONLY)) !== 0
      : flags !== "r";
    const exclusive = numeric
      ? (flags & (fsConstants.O_CREAT | fsConstants.O_EXCL)) ===
        (fsConstants.O_CREAT | fsConstants.O_EXCL)
      : flags.startsWith("wx");
    const append = !numeric && flags.startsWith("a");
    const node = exclusive ? create(path, "file", mode) : nodeAt(path, "open");
    let closed = false,
      position = append ? node.bytes.length : 0;
    const current = () => {
      assert.equal(closed, false);
      assert.equal(nodeAt(path), node);
    };
    const handle = {
      fd: ++nextInode,
      async stat(options) {
        current();
        return facts(node, options);
      },
      async sync() {
        current();
      },
      async chmod(next) {
        current();
        assert.ok(writable || node.kind === "directory");
        node.mode = (node.mode & ~0o7777n) | BigInt(next);
        touch(node);
      },
      async read(buffer, offset, length, at) {
        current();
        assert.equal(node.kind, "file");
        const start = at ?? position,
          bytesRead = Math.min(length, Math.max(0, node.bytes.length - start));
        node.bytes.copy(buffer, offset, start, start + bytesRead);
        if (at === null || at === undefined) position += bytesRead;
        return { bytesRead, buffer };
      },
      async write(buffer, offset, length, at) {
        current();
        assert.ok(writable);
        assert.equal(node.kind, "file");
        const bytes = typeof buffer === "string" ? Buffer.from(buffer) : buffer;
        offset ??= 0;
        length ??= bytes.length - offset;
        const start = at ?? position,
          output = Buffer.alloc(Math.max(node.bytes.length, start + length));
        node.bytes.copy(output);
        bytes.copy(output, start, offset, offset + length);
        node.bytes = output;
        touch(node);
        if (at === null || at === undefined) position += length;
        return { bytesWritten: length, buffer };
      },
      async close() {
        current();
        closed = true;
        handles.delete(handle);
        state.events.push(["ram-file-close", path]);
      },
    };
    handles.add(handle);
    state.events.push(["ram-open", path]);
    return handle;
  };
  const opendir = async (path, options) => {
    const node = nodeAt(path, "opendir");
    assert.equal(node.kind, "directory");
    assert.ok(options === undefined || options.encoding === "buffer");
    const names = [...nodes.keys()]
      .filter((entry) => entry !== path && posix.dirname(entry) === path)
      .map((entry) => Buffer.from(posix.basename(entry)))
      .sort(Buffer.compare);
    let index = 0,
      closed = false;
    const handle = {
      async read() {
        assert.equal(closed, false);
        if (index === names.length) return null;
        const name = names[index++];
        return { name: options?.encoding === "buffer" ? name : name.toString("utf8") };
      },
      async close() {
        assert.equal(closed, false);
        closed = true;
        handles.delete(handle);
        state.events.push(["ram-dir-close", path]);
      },
    };
    handles.add(handle);
    return handle;
  };
  return {
    nodes,
    handles,
    sync: {
      lstatSync,
      statSync: lstatSync,
      realpathSync,
      realpath,
      readlinkSync: denied("RAM symlink not in S1A"),
      existsSync: (path) => nodes.has(pathOf(path)),
      accessSync: (path, mode) => {
        assert.equal(path, "/owned/tools/git");
        assert.equal(mode, fsConstants.X_OK);
        nodeAt(path);
      },
      constants: fsConstants,
    },
    async: {
      lstat: async (path, options) => lstatSync(path, options),
      stat: async (path, options) => lstatSync(path, options),
      realpath: async (path) => realpathSync(path),
      mkdir,
      open,
      opendir,
      readlink: denied("RAM symlink not in S1A"),
      symlink: denied("RAM symlink not in S1A"),
      readFile: async (path) => Buffer.from(nodeAt(path).bytes),
      access: denied("unselected async access"),
      mkdtemp: denied("unselected temporary Git workspace"),
      rmdir: denied("RAM deletion"),
      unlink: denied("RAM deletion"),
      rm: denied("RAM deletion"),
      rename: denied("RAM publication"),
    },
  };
}

async function fixture(options = {}) {
  const state = {
    events: [],
    workers: [],
    workerCalls: [],
    causes: [],
    reports: [],
    timers: new Map(),
    cards: new Map(),
    controls: new Map(),
    originalIdentities: new Map(),
    retirements: new Map(),
    closedSourceCalls: [],
    closedSourceError: new Error("original closed model/tool storage source is unavailable"),
    claims: [],
    modelResults: new Map(),
    readPending: new Map(),
    imagePending: new Map(),
    historyPending: new Map(),
    historyOpen: new Set(),
    nextConstructorError: undefined,
    evidenceError: undefined,
    nextQueueError: undefined,
    nextAgent: 200,
    queueSnapshots: [],
    runtime: undefined,
    subtaskDeps: undefined,
    owners: new Map(),
    resourceBindings: [],
    evidenceAttempts: 0,
    onQueue: undefined,
    gitCalls: [],
    worktreeResult: options.worktree ? deferred() : undefined,
    preparationGateTask: undefined,
    preparationEntered: deferred(),
    modelEntered: new Map(),
    modelObserved: new Map(),
    actions: new Map(),
    busObservers: new Set(),
  };
  state.files = memoryFiles(state);
  class OwnedDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [1700000000000] : args));
    }
    static now() {
      return 1700000000000;
    }
  }
  const timer = (fn, delay, repeated) => {
    assert.equal(typeof fn, "function");
    assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 120000);
    const key = { fn, delay, repeated, unref() {} };
    state.timers.set(key, key);
    return key;
  };
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      TextEncoder,
      URL,
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      AggregateError,
      AbortController,
      AbortSignal,
      Date: OwnedDate,
      setTimeout: (fn, delay) => timer(fn, delay, false),
      clearTimeout: (key) => state.timers.delete(key),
      setInterval: (fn, delay) => timer(fn, delay, true),
      clearInterval: (key) => state.timers.delete(key),
      fetch: denied("product network"),
      console: { log: denied("product console"), error: denied("product console") },
      process: Object.freeze({
        platform: "linux",
        arch: "x64",
        pid: 700,
        getuid: () => 1,
        geteuid: () => 1,
        getgid: () => 1,
        env: Object.freeze({ PATH: "/owned/tools" }),
        cwd: () => ROOT,
        kill: denied("product kill"),
        exit: denied("product exit"),
        stderr: { write: denied("product diagnostic IO") },
      }),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map(),
    id = (name) => new URL(name, packageRoot).href;
  const synthetic = (name, exports) => {
    const unit = new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context, identifier: name },
    );
    modules.set(name, unit);
  };
  for (const [identifier, source] of code)
    modules.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        initializeImportMeta: (meta) => {
          meta.url = identifier;
        },
        importModuleDynamically: denied("product dynamic import"),
      }),
    );
  const linker = (specifier, parent) => {
    const target = specifier.startsWith(".")
      ? new URL(specifier.replace(/\.js$/u, ".ts"), parent.identifier).href
      : specifier;
    return (
      modules.get(target) ?? deny("unknown import " + specifier + " from " + parent.identifier)
    );
  };
  const load = async (name) => {
    const unit = modules.get(id(name));
    assert.ok(unit, name);
    if (unit.status === "unlinked") await unit.link(linker);
    if (unit.status === "linked") await unit.evaluate();
    assert.equal(unit.status, "evaluated");
    return unit.namespace;
  };
  synthetic("node:async_hooks", { AsyncLocalStorage });
  synthetic("node:path", {
    ...posix,
    win32,
  });
  synthetic("node:os", { homedir: () => "/owned/user" });
  synthetic("node:crypto", {
    createHash,
    createHmac,
    timingSafeEqual,
    randomBytes,
    randomUUID: () => uuid(++state.nextAgent),
  });
  synthetic("zod", { z });
  synthetic("node:buffer", { Buffer, isUtf8 });
  synthetic("node:util", { getSystemErrorMap, isDeepStrictEqual, promisify });
  synthetic("node:url", { fileURLToPath });
  synthetic("node:child_process", {
    spawn: denied("product child spawn"),
    spawnSync: denied("product child spawnSync"),
  });
  synthetic("node:module", {
    createRequire: () =>
      Object.assign(denied("checker require"), { resolve: denied("checker module resolve") }),
  });
  synthetic("which", { default: denied("checker executable lookup") });
  synthetic("node:fs", state.files.sync);
  synthetic("node:fs/promises", state.files.async);
  // Unselected algorithms deny at their actual module boundary; no native import can occur.
  for (const [name, names] of [
    ["api/src/desktop-access.ts", ["DesktopAccess"]],
    ["core/src/ant/git-read-frozen.ts", ["GitReadFrozen"]],
    ["core/src/ant/git-sandbox-read.ts", ["GitSandboxRead"]],
    ["core/src/ant/windows-git-read-execution.ts", ["WindowsGitReadExecution"]],
    ["core/src/sandbox/linux-read-scope.ts", ["isLinuxReadScopePlatform"]],
    ["core/src/sandbox/macos-read-scope.ts", ["isMacosReadScopePlatform"]],
    ["core/src/sandbox/windows-git-read-scope.ts", ["isWindowsGitReadPlatform"]],
    ["core/src/sandbox/manager.ts", ["SandboxManager"]],
    ["core/src/model/config.ts", ["parseUserConfig"]],
    ["core/src/ant/hunt-predecessor.ts", ["HuntSnapshotPredecessor"]],
    ["core/src/ant/hunt-retained-artifact-loader.ts", ["HuntRetainedArtifactLoader"]],
    ["core/src/ant/hunt-candidate-install.ts", ["HuntCandidateInstaller"]],
    ["core/src/ant/hunt-publication-inputs.ts", ["HuntPublicationInputs"]],
    ["core/src/ant/hunt-publication-target.ts", ["createHuntPublicationTarget"]],
  ])
    synthetic(
      id(name),
      Object.fromEntries(names.map((name) => [name, denied("unselected " + name)])),
    );
  // Only nominal storage errors are loaded from this actual module. All DB machinery is denied.
  synthetic(id("core/src/bus/audit-event.ts"), {
    parseAuditEnvelope: denied("bus audit parser outside S1A"),
  });
  synthetic(id("core/src/bus/journal.ts"), {
    parseFactBatch: denied("DB facts"),
    parseProjectionRow: denied("DB row"),
    projectFacts: denied("DB projection"),
  });
  synthetic(id("core/src/bus/task-store-query.ts"), {
    signalsFromStore: denied("DB query"),
    taskTreeFromStore: denied("DB task tree"),
  });
  synthetic(id("core/src/bus/delegation-receipts.ts"), {
    DelegationReceipts: denied("DB receipts"),
  });
  synthetic(id("core/src/bus/delegation-facts.ts"), {
    validateDelegationCommandFacts: denied("DB validation"),
  });
  const { BusStorageError } = await load("core/src/bus/command-draft.ts");
  const { BusError } = await load("core/src/bus/signals.ts");
  const { TERMINAL_STATUSES } = await load("core/src/bus/task.ts");
  synthetic("@codant/core/bus", {
    BusStorageError,
    BusError,
    TERMINAL_STATUSES,
    issueCollaborationEvidence: denied("unselected collaboration evidence"),
  });
  const { ConfigError } = await load("core/src/model/types.ts");
  synthetic("@codant/core/model", {
    ConfigError,
    ModelBudgetOwner: denied("unconfigured budget owner"),
  });
  const platform = await load("core/src/platform.ts");
  synthetic("@codant/core/platform", { ...platform });
  const { ExecutionLease } = await load("core/src/ant/execution-lease.ts");
  const { WriteScopeRegistry } = await load("core/src/ant/write-scope.ts");
  const permission = await load("core/src/ant/permission.ts");
  const { createWriteDomain } = await load("core/src/ant/write-domain.ts");
  const selectedAnt = {};
  for (const [source, names] of [
    ["hunt-artifact", ["HuntArtifact"]],
    ["hunt-git", ["HuntGit"]],
    ["hunt-snapshot", ["HuntSnapshot"]],
    ["hunt-preparation-action", ["HuntPreparationAction"]],
    ["hunt-merge-candidate", ["HuntMergeCandidateProducer"]],
    ["hunt-checks", ["HuntChecks"]],
    ["events", ["TurnEmitter"]],
    ["lifecycle-hook-owner", ["LifecycleHookOwner"]],
  ]) {
    const namespace = await load("core/src/ant/" + source + ".ts");
    for (const name of names) {
      assert.ok(name in namespace);
      selectedAnt[name] = namespace[name];
    }
  }
  const commandRules = await load("core/src/sandbox/command-rule-schema.ts");
  synthetic("@codant/core/command-rules/schema", { ...commandRules });

  // Finite external bus/store: no SQLite, JSONL, observer IO or real bus command executes.
  const card = (taskId) => state.cards.get(taskId) ?? deny("unknown task " + taskId);
  const control = (taskId) => state.controls.get(taskId) ?? deny("unknown task control");
  const bus = {
    taskGet: (taskId) => ({ task: card(taskId), lease: card(taskId).lease }),
    executionSnapshot: (taskId) => ({
      status: card(taskId).status,
      lease: card(taskId).lease,
      execution: control(taskId),
    }),
    executionControl: (taskId) => control(taskId),
    permissionCeilingForTask: () => "confirm",
    subscribe: (_taskId, listener) => {
      state.busObservers.add(listener);
      return { unsubscribe: () => state.busObservers.delete(listener) };
    },
    state: () => ({ tasks: [...state.cards.values()] }),
    claim: (taskId, agentId) => {
      const value = card(taskId);
      assert.equal(value.status, "pending");
      assert.equal(value.lease, undefined);
      const generation = value.nextGeneration;
      value.status = "claimed";
      value.lease = { agentId, generation, expiresAt: 1800000000 };
      state.originalIdentities.set(taskId, { agentId, generation });
      state.claims.push({ taskId, agentId, generation });
      state.events.push(["claim", taskId, agentId]);
      return value.lease;
    },
    assertExecution: (taskId, agentId, generation) => {
      const value = card(taskId),
        owned = value.lease,
        current = control(taskId);
      if (
        owned?.agentId !== agentId ||
        owned.generation !== generation ||
        TERMINAL_STATUSES.has(value.status) ||
        current.cancel !== undefined ||
        current.blocked !== undefined
      )
        throw new BusError("invalidTaskState", "owned bus fence refused");
    },
    renew: (taskId, agentId, generation) => {
      bus.assertExecution(taskId, agentId, generation);
      state.events.push(["renew", taskId]);
    },
    appendEvidence: (taskId, text) => {
      assert.equal(typeof text, "string");
      card(taskId);
      state.evidenceAttempts++;
      if (state.evidenceError !== undefined) throw state.evidenceError;
      state.reports.push({ taskId, text });
    },
    fail: (taskId, agentId, generation, failure) => {
      bus.assertExecution(taskId, agentId, generation);
      const value = card(taskId);
      value.status = "failed";
      value.failure = failure;
      delete value.lease;
      state.events.push(["fail", taskId, agentId, generation]);
    },
    complete: (taskId, agentId, generation) => {
      bus.assertExecution(taskId, agentId, generation);
      const value = card(taskId);
      value.status = "completed";
      delete value.lease;
      state.events.push(["complete", taskId, agentId, generation]);
    },
    requestCancel: (taskId, reason) => {
      control(taskId).cancel = { reason };
      state.events.push(["requestCancel", taskId]);
    },
    beginAction: (taskId, action, permit) => {
      bus.assertExecution(taskId, action.agentId, action.generation);
      assert.equal(action.kind, "merge");
      assert.equal(permit.kind, "policy");
      assert.equal(state.actions.has(action.actionId), false);
      assert.equal(control(taskId).activeAction, undefined);
      state.actions.set(action.actionId, { taskId, action, permit });
      control(taskId).activeAction = action;
      return action;
    },
    assertAction: (taskId, identity) => {
      bus.assertExecution(taskId, identity.agentId, identity.generation);
      const entry = state.actions.get(identity.actionId);
      assert.equal(entry?.taskId, taskId);
      for (const key of ["actionId", "agentId", "generation", "fingerprint"])
        assert.equal(entry.action[key], identity[key]);
      assert.equal(control(taskId).activeAction, entry.action);
    },
    settleAction: (taskId, receipt) => {
      const entry = state.actions.get(receipt.actionId);
      assert.equal(entry?.taskId, taskId);
      for (const key of ["actionId", "agentId", "generation", "fingerprint"])
        assert.equal(entry.action[key], receipt[key]);
      assert.equal(control(taskId).activeAction, entry.action);
      delete control(taskId).activeAction;
      control(taskId).receipt = receipt;
      state.events.push(["action-settled", taskId, receipt.outcome]);
      return receipt;
    },
    cancel: (taskId, reason) => {
      card(taskId).status = "cancelled";
      delete card(taskId).lease;
      state.events.push(["cancel", taskId, reason]);
    },
    delegationHistory: (taskId) => ({
      source: "committed-memory",
      throughSeq: 7,
      sourceComplete: true,
      task: card(taskId),
      identity: state.originalIdentities.get(taskId),
      retirement: state.retirements.get(taskId),
      decisions: [],
      actions: [],
      replaySafe: false,
      reason: "external committed storage fixture; actual qualification runs in retirement",
    }),
    retireDelegation: (taskId, agentId, generation) => {
      // Only the external storage write is finite; actual retirement owns the algorithm.
      const value = card(taskId),
        original = state.originalIdentities.get(taskId);
      assert.ok(value.originalDelegation);
      assert.ok(TERMINAL_STATUSES.has(value.status));
      assert.equal(value.lease, undefined);
      assert.equal(agentId, original?.agentId);
      assert.equal(generation, original?.generation);
      assert.equal(state.retirements.has(taskId), false);
      const fact = {
        kind: "task.delegationRetired",
        source: "task-owner",
        version: 1,
        taskId,
        intentId: value.originalDelegation.intentId,
        agentId,
        generation,
        confirmedAt: 1700000000,
        actionThroughSeq: 7,
      };
      state.retirements.set(taskId, fact);
      state.events.push(["retire", taskId, agentId, generation]);
      return fact;
    },
    deposit: denied("unselected pheromone command"),
  };
  const addTask = (number, parent) => {
    const taskId = uuid(number);
    state.cards.set(taskId, {
      id: taskId,
      rootTaskId: parent === undefined ? taskId : card(parent).rootTaskId,
      ...(parent === undefined ? {} : { parentTaskId: parent }),
      title: "finite task",
      acceptance: "fixture owner scope only",
      acceptanceMet: true,
      nextGeneration: 7,
      status: "pending",
    });
    state.controls.set(taskId, {});
    state.modelEntered.set(taskId, deferred());
    state.modelObserved.set(taskId, deferred());
    return taskId;
  };

  // These are external read/image/storage capabilities, never preparation or supervision logic.
  class MemoryReads {
    get hasActiveWork() {
      return state.readPending.size > 0;
    }
    assertSettled(worker) {
      state.events.push(["read-proof", worker.id]);
      if (state.readPending.has(worker)) throw state.readPending.get(worker);
    }
    async drain() {
      return [...state.readPending.values()];
    }
  }
  class MemoryImages {
    assertSettled(worker) {
      state.events.push(["image-proof", worker.id]);
      if (state.imagePending.has(worker)) throw state.imagePending.get(worker);
    }
    get hasActiveWork() {
      return state.imagePending.size > 0;
    }
    async drain() {
      return [...state.imagePending.values()];
    }
  }
  const images = new MemoryImages();
  const history = {
    imageFiles: images,
    begin: (taskId) => {
      assert.ok(!state.historyOpen.has(taskId));
      state.historyOpen.add(taskId);
      state.events.push(["history", taskId]);
      return { history: [], observations: new WeakMap(), persistHistory: async () => {} };
    },
    seal: () => {},
    sealAll: () => {},
    close: async (taskId) => {
      if (state.historyPending.has(taskId)) throw state.historyPending.get(taskId);
      state.historyOpen.delete(taskId);
    },
    assertSettled: (taskId) => {
      if (state.historyPending.has(taskId)) throw state.historyPending.get(taskId);
      if (state.historyOpen.has(taskId)) throw new Error("original history still open");
    },
    closedSource: (taskId) => {
      card(taskId);
      state.closedSourceCalls.push(taskId);
      throw state.closedSourceError; // Missing storage is a refusal, never an empty history proof.
    },
    note: (taskId) => state.events.push(["history-note", taskId]),
    recordFailure: (taskId, error) => state.causes.push({ taskId, error }),
    release: (taskId) => state.events.push(["history-release", taskId]),
    drain: async () => {},
    get hasActiveWork() {
      return state.historyOpen.size > 0 || state.historyPending.size > 0;
    },
  };
  class MemoryWorker {
    constructor(deps) {
      deps.assertHuntExecutionRoot(deps.huntExecutionRoot);
      assert.equal(deps.workspaceRoot, deps.huntExecutionRoot.executionRoot);
      assert.notEqual(deps.workspaceRoot, ROOT);
      if (state.nextConstructorError !== undefined) {
        const error = state.nextConstructorError;
        state.nextConstructorError = undefined;
        throw error;
      }
      assert.match(deps.id, /^[0-9a-f-]{36}$/u);
      this.id = deps.id;
      this.deps = deps;
      this.readResources = deps.readResources;
      this.imageFiles = deps.imageFiles;
      state.workers.push(this);
      state.events.push(["worker", this.id]);
    }
    assertHuntExecutionRoot(root) {
      assert.equal(root, this.deps.huntExecutionRoot);
      this.deps.assertHuntExecutionRoot(root);
    }
    huntPolicyManager() {
      return { check: denied("no configured checker or Worker tool") };
    }
    assertSandboxSettled() {}
    stopSandbox() {}
    async drainSandbox() {}
    lifecycleHookSource(sessionId, _unused, execution) {
      return {
        agentId: this.id,
        workspaceRoot: this.deps.workspaceRoot,
        sessionId,
        taskId: execution.taskId,
        rootTaskId: card(execution.taskId).rootTaskId,
        mode: "confirm",
        signal: execution.signal,
        assertCurrent: () => execution.assertCurrent(),
        executor: denied("no lifecycle hook jobs"),
      };
    }
    async runTask(taskId, real, options) {
      assert.equal(real, true);
      const root = this.deps.huntExecutionRoot;
      this.assertHuntExecutionRoot(root);
      const witness = await this.deps.huntExecutionNamespace.preflight(root);
      assert.equal(witness.execution, root);
      this.deps.huntExecutionNamespace.assert(witness);
      this.assertHuntExecutionRoot(root);
      state.workerCalls.push({ taskId, worker: this, options });
      state.modelEntered.get(taskId).resolve();
      try {
        return await (state.modelResults.get(taskId)?.promise ?? Promise.resolve(answer()));
      } finally {
        this.deps.huntExecutionNamespace.invalidate(root);
        state.modelObserved.get(taskId).resolve();
      }
    }
    takeChanged() {
      return new Map();
    }
    attachMailbox() {
      deny("unselected mailbox");
    }
  }
  class MemorySessions {
    setCollaborationBridge(bridge) {
      assert.equal(this.collaboration, undefined);
      this.collaboration = bridge;
    }
    captureTask() {
      return undefined;
    }
    permissionModeForTask() {
      return undefined;
    }
    list() {
      return [];
    }
    settleResources() {
      return [];
    }
    interruptTask() {
      return undefined;
    }
    sealMailboxes() {}
    stop() {}
    async drainBusiness() {}
    async drain() {}
    get hasActiveWork() {
      return false;
    }
  }
  const budget = {
    initialize: (taskId) => state.events.push(["budget-init", taskId]),
    unload: (taskId) => state.events.push(["budget-unload", taskId]),
    peek: () => undefined,
    close: () => {},
    scope: denied("unselected budget scope"),
  };
  synthetic("@codant/core/ant", {
    ...selectedAnt,
    constrainPermissionMode: permission.constrainPermissionMode,
    createWriteDomain,
    ExecutionLease,
    WriteScopeRegistry,
    WorkerAnt: MemoryWorker,
    ToolReadOwner: MemoryReads,
    SessionManager: MemorySessions,
    DEFAULT_SCHEDULER_CONFIG: { enabled: true, maxParallelAnts: 4 },
    DEFAULT_SCOUT_LIMITS: { maxTurns: 2 },
    HuntGitInputs: denied("non-Git path has no Git input producer"),
    HuntRetainedArtifactLoader: denied("no cold predecessor"),
    createHuntPublicationPlan: denied("answer has no publication"),
    ...(await load("core/src/ant/review-diff.ts")),
    antMessageSchema: (await load("core/src/context/ant-mail-context.ts")).antMessageSchema,
    mergeBack: denied("S3 merge not selected"),
    filterReviewForWorker: denied("unselected model review"),
    reviewDiff: denied("unselected model review"),
    compileToolGlob: denied("unselected retirement replay"),
    compileToolRegex: denied("unselected retirement replay"),
    envelopesOf: denied("unselected retirement replay"),
    scoutToolSpecs: denied("unselected retirement replay"),
  });
  const hooks = Object.freeze({
    emit: denied("unselected hook action"),
    entriesFor: () => [],
    snapshot: () => ({ diagnostics: [] }),
    observe: () => () => {},
    diagnose: denied("unexpected hook diagnosis"),
  });
  synthetic("@codant/core/hooks", { hookEngine: () => hooks });

  // Real ScoutMemory.recordAntibodyTask owns acceptance of this finite external queue.
  class MemoryAntibodyBindingError extends Error {}
  synthetic("@codant/core/memory", {
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Opaque external constructor; any extraction method remains unavailable.
    MemoryPipeline: class {},
    MemoryScheduler: denied("no memory scheduler dispatch"),
    MemoryAntibodyBindingError,
    memoryAntibodyWatermark: denied("no background extraction"),
    memoryTaskCaptureSchema: (await load("core/src/context/memory-task-source-schema.ts"))
      .memoryTaskCaptureSchema,
  });
  const memory = options.memory
    ? { root: "/owned/memory", writeEnabled: true, drain: async () => {} }
    : undefined;
  const jobQueue = options.memory
    ? {
        registerAntibodyTask: (taskId, root) => {
          assert.equal(root, ROOT);
          state.events.push(["queue", taskId]);
          if (state.runtime !== undefined)
            state.queueSnapshots.push({
              taskId,
              lease: { ...card(taskId).lease },
              observation: state.runtime.liveObservation(taskId),
            });
          state.onQueue?.(taskId);
          if (state.nextQueueError !== undefined) throw state.nextQueueError;
        },
      }
    : undefined;
  // Unaffected Skills/subtask interfaces are finite ports; they grant no leases or completion.
  synthetic(id("api/src/scout-skills.ts"), {
    ScoutSkills: class {
      workerHost = {};
      stop() {}
      async drain() {}
      get hasActiveWork() {
        return false;
      }
    },
  });
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Opaque external budget port; no reservation or dispatch is implemented here.
  synthetic(id("api/src/scout-subtask-budget.ts"), { ScoutSubtaskBudget: class {} });
  synthetic(id("api/src/scout-subtasks.ts"), {
    ScoutSubtasks: class {
      meta = new Map();
      ants = new Map();
      reservedFiles = new Map();
      constructor(deps) {
        state.subtaskDeps = deps;
        state.subtasks = this;
      }
      assertSubmission(meta) {
        assert.ok([...this.meta.values()].includes(meta));
        state.events.push(["submission-proof", meta.parentTaskId]);
      }
      assertDescendantsSettled() {}
      assertHandoffSettled() {}
      async completionGate(_taskId, assertCurrent) {
        assertCurrent();
        return true;
      }
      async closeDescendants(_taskId, assertCurrent) {
        assertCurrent();
      }
      descendants() {
        return [];
      }
      async finalize() {}
      releaseParent() {}
      drainPending() {}
      stop() {}
      async drain() {}
      get hasActiveWork() {
        return false;
      }
    },
  });
  synthetic(id("api/src/scout-task-history.ts"), {
    ScoutTaskHistory: denied(
      "fixture supplies original finite storage capability; no new native writer",
    ),
  });
  const { ScoutTaskOwner } = await load("api/src/scout-task-owner.ts");
  const originalBindResources = ScoutTaskOwner.prototype.bindResources;
  // Transparent observation: call the actual method once; never fabricate owner or resources.
  ScoutTaskOwner.prototype.bindResources = function (taskId, callback) {
    const result = originalBindResources.call(this, taskId, callback);
    state.owners.set(taskId, this);
    const original = this.capture(taskId);
    state.resourceBindings.push({ taskId, callback, owner: this, original });
    void original.done.then(() => {
      if (!state.workerCalls.some((entry) => entry.taskId === taskId))
        state.modelEntered
          .get(taskId)
          ?.reject(
            original.startup?.failure ?? new Error("original task closed before model admission"),
          );
    });
    return result;
  };
  const registryEntries = new Map();
  const registry =
    options.registry === false
      ? undefined
      : {
          register: (caste, parent) => {
            const entry = {
              id: uuid(++state.nextAgent),
              caste,
              parent,
              abortController: new AbortController(),
            };
            registryEntries.set(entry.id, entry);
            state.events.push(["register", entry.id, caste]);
            return entry;
          },
          get: (agentId) => registryEntries.get(agentId),
          unregister: (agentId) => {
            state.events.push(["unregister", agentId]);
            registryEntries.delete(agentId);
          },
          setStatus: () => {},
          setDetail: () => {},
        };
  const { ScoutRuntime } = await load("api/src/scout.ts");
  const { HuntAcceptedTaskPlan } = await load("api/src/hunt-accepted-task-plan.ts");
  const { captureScoutParentSource } = await load("api/src/scout-source-parent.ts");
  const plan = HuntAcceptedTaskPlan.accept(
    { title: "finite S1 answer", real: true, cwd: ROOT, deliverable: "answer" },
    "confirm",
  );
  const modelClient = Object.freeze({
    beginForeground: () => ({ attach() {}, release() {} }),
    complete: denied("native model"),
    stream: denied("native model"),
    readHuntCheckConfig: async () => ({ configSource: "/owned/user/checks.toml", huntChecks: [] }),
  });
  const runtime = (state.runtime = new ScoutRuntime({
    bus,
    modelClient,
    budgetOwner: budget,
    taskHistory: history,
    hooks,
    ...(registry === undefined ? {} : { registry }),
    ...(memory === undefined ? {} : { memory, jobQueue }),
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    onFatal: (error) => state.causes.push({ fatal: error }),
  }));
  const dispatchChild = (taskId, parentTaskId, changes = {}) => {
    const parentSource = captureScoutParentSource(parentTaskId, {
      bus,
      tasks: state.owners.get(parentTaskId),
      sessions: runtime.sessions,
    });
    assert.equal(parentSource.huntPlan, plan);
    parentSource.assertCurrent();
    const meta = {
      caste: "scout",
      kind: "explore",
      files: [],
      workspaceRoot: ROOT,
      parentTaskId,
      parentAntId: card(parentTaskId).lease?.agentId,
      parentSignal: undefined,
      permissionCeiling: "confirm",
      turns: 2,
      writeDomain: createWriteDomain(ROOT, [], "scout"),
      parentSource,
      huntPlan: plan,
      ...changes,
    };
    state.subtasks.meta.set(taskId, meta);
    return state.subtaskDeps.dispatch(taskId, meta, {});
  };
  const unit = async () => {
    const { ScoutExecution } = await load("api/src/scout-execution.ts");
    const { ScoutMemory } = await load("api/src/scout-memory.ts");
    const { ScoutReview } = await load("api/src/scout-review.ts");
    const { ScoutCancellation } = await load("api/src/scout-cancellation.ts");
    const { ScoutLifecycleHooks } = await load("api/src/scout-lifecycle-hooks.ts");
    const tasks = new ScoutTaskOwner(
      (error) => state.causes.push({ owner: error }),
      (taskId) => state.events.push(["physical-done", taskId]),
    );
    const signal = new AbortController().signal;
    const sessions = new MemorySessions();
    const writeScope = new WriteScopeRegistry();
    const lifecycle = new ScoutLifecycleHooks({
      bus,
      hooks,
      writeScope,
      onFatal: (error) => state.causes.push({ fatal: error }),
      sessionSource: denied("no session hook source"),
    });
    const execution = new ScoutExecution({
      bus,
      tasks,
      writeScope,
      history,
      lifecycle,
      dataDir: "/owned/data",
      subtasks: state.subtasks,
      memories: new ScoutMemory({ bus, modelClient: {} }),
      review: new ScoutReview(bus, {}, undefined, budget),
      onFatal: (error) => state.causes.push({ fatal: error }),
    });
    const cancellation = new ScoutCancellation({
      bus,
      tasks,
      sessions,
      shutdown: signal,
      registry: undefined,
      meta: new Map(),
      antOf: () => undefined,
      hasStorageFailure: () => false,
      onError: (error) => state.causes.push({ cancel: error }),
    });
    const { createScoutWorker } = await load("api/src/scout-worker.ts");
    const newWorker = (taskId, preparation, agentId, sceneSignal = signal) =>
      createScoutWorker(
        taskId,
        {
          config: { bus, modelClient, budgetOwner: budget },
          workspaceRoot: preparation.describeExecution().executionRoot,
          signal: sceneSignal,
          antId: agentId,
          caste: "worker",
          huntPlan: plan,
          getMode: () => "confirm",
          meta: undefined,
          readResources: new MemoryReads(),
          hooks,
          onFatal: (error) => state.causes.push({ fatal: error }),
          approvalHandler: denied("unselected approval tool"),
          writeScope: new WriteScopeRegistry(),
        },
        { history, preparation },
      );
    return { tasks, execution, cancellation, newWorker };
  };
  return {
    state,
    bus,
    card,
    control,
    addTask,
    runtime,
    dispatchChild,
    registryEntries,
    unit,
    owner: (taskId) => state.owners.get(taskId),
    original: (taskId) => state.owners.get(taskId)?.capture(taskId),
    load,
    history,
    budget,
    plan,
    ready: (taskId) => state.modelEntered.get(taskId).promise,
    BusStorageError,
    BusError,
    async finishMemory() {
      // Unknown original RAM gates/owners remain retained on assertion failure.
      // No automatic resolve/reject, second close, receipt change or timer clear.
      await flush();
      assert.equal(state.files.handles.size, 0, "all acquired RAM file/Dir first closes confirmed");
    },
  };
}
async function withFixture(options, action) {
  const fx = await fixture(options);
  let failure;
  try {
    await action(fx);
  } catch (cause) {
    failure = cause;
  }
  try {
    await fx.finishMemory();
  } catch (close) {
    if (failure !== undefined)
      throw new AggregateError([failure, close], "S1A assertion and original RAM cleanup failed", {
        cause: failure,
      });
    throw close;
  }
  if (failure !== undefined) throw failure;
}

// A: actual two root entrypoints and actual registered child callback, with original identities.
test("DDD29 S1A NEW A: real root/child claim before preparation, exact agent and one original lease", async () => {
  await withFixture({ memory: true }, async (fx) => {
    const rootWorker = fx.addTask(1),
      rootScout = fx.addTask(2),
      child = fx.addTask(3, rootWorker);
    for (const taskId of [rootWorker, rootScout, child])
      fx.state.modelResults.set(taskId, deferred());
    fx.runtime.runWorkerHunt(rootWorker, ROOT, true, fx.plan);
    fx.runtime.runHunt(rootScout, ROOT);
    assert.equal(fx.state.claims.length, 2, "each root claims synchronously before preparation");
    assert.equal(fx.state.workers.length, 0);
    await Promise.all([fx.ready(rootWorker), fx.ready(rootScout)]);
    const childDone = observe(fx.dispatchChild(child, rootWorker));
    assert.equal(fx.state.claims.length, 3, "claim must be synchronous before preparation awaits");
    assert.equal(fx.state.workers.length, 2, "child preparation has not constructed its Worker");
    for (const taskId of [rootWorker, rootScout, child]) {
      const original = fx.original(taskId);
      assert.ok(original);
      assert.equal(original.identity.agentId, fx.card(taskId).lease.agentId);
      assert.equal(original.identity.generation, 7);
      assert.ok(original.execution);
      assert.equal(fx.state.resourceBindings.filter((entry) => entry.taskId === taskId).length, 1);
      assert.equal(fx.runtime.liveObservation(taskId).owned, true);
    }
    await fx.ready(child);
    assert.equal(fx.state.queueSnapshots.length, 3);
    assert.ok(
      fx.state.queueSnapshots.every(
        ({ lease, observation }) => lease.generation === 7 && observation.owned,
      ),
    );
    assert.equal(fx.state.workerCalls.length, 3);
    for (const call of fx.state.workerCalls) {
      const original = fx.original(call.taskId);
      assert.equal(call.worker.id, original.identity.agentId);
      assert.equal(call.options.execution, original.execution);
      assert.equal(call.worker.deps.id, original.identity.agentId);
      assert.equal(
        original.resources,
        fx.state.resourceBindings.find((entry) => entry.taskId === call.taskId).callback,
      );
      assert.equal(fx.state.claims.filter((entry) => entry.taskId === call.taskId).length, 1);
    }
    assert.equal(childDone.phase, "pending");
    fx.state.modelResults.get(child).resolve(answer());
    await childDone.promise;
    assert.equal(childDone.phase, "resolved");
    const rootsDone = [rootWorker, rootScout].map((taskId) => fx.original(taskId).done);
    for (const taskId of [rootWorker, rootScout])
      fx.state.modelResults.get(taskId).resolve(answer());
    await Promise.all(rootsDone);
    for (const taskId of [rootWorker, rootScout, child]) {
      assert.equal(fx.card(taskId).status, "completed");
      assert.equal(fx.card(taskId).lease, undefined);
      assert.equal(fx.runtime.liveObservation(taskId).owned, false);
    }
    assert.equal(fx.state.claims.length, 3);
    assert.equal(fx.state.events.filter(([kind]) => kind === "complete").length, 3);
    assert.equal(fx.state.timers.size, 0);
  });
  await withFixture({ dataDir: "/owned/data", worktree: true }, async (fx) => {
    const parent = fx.addTask(6),
      child = fx.addTask(7, parent);
    fx.state.modelResults.set(parent, deferred());
    fx.runtime.runWorkerHunt(parent, ROOT, false, fx.plan);
    await fx.ready(parent);
    fx.state.preparationGateTask = child;
    const childDone = observe(fx.dispatchChild(child, parent, { caste: "worker" }));
    const original = fx.original(child),
      callback = original.resources;
    assert.equal(fx.state.claims.filter((entry) => entry.taskId === child).length, 1);
    await fx.state.preparationEntered.promise;
    assert.equal(fx.state.gitCalls.length, 1);
    const call = fx.state.gitCalls[0];
    assert.equal(call.taskId, child);
    assert.equal(call.original, original);
    assert.equal(call.promise, fx.state.worktreeResult.promise);
    assert.equal(original.execution.taskId, child);
    assert.equal(original.resources, callback);
    assert.equal(fx.state.resourceBindings.filter((entry) => entry.taskId === child).length, 1);
    assert.equal(fx.state.workerCalls.filter((entry) => entry.taskId === child).length, 0);
    const ack = await fx.runtime.cancelHunt(
      child,
      "finite cancel during original Snapshot mkdir IO",
    );
    assert.equal(ack.converged, false);
    assert.equal(childDone.phase, "pending");
    assert.equal(original.returned, false);
    assert.equal(fx.original(child), original);
    fx.state.worktreeResult.resolve(undefined);
    await childDone.promise;
    assert.equal(childDone.phase, "resolved");
    assert.equal(fx.card(child).status, "cancelled");
    assert.equal(fx.state.gitCalls.length, 1);
    assert.equal(fx.state.claims.filter((entry) => entry.taskId === child).length, 1);
    assert.equal(fx.state.workerCalls.filter((entry) => entry.taskId === child).length, 0);
    assert.equal(original.resources, callback);
    assert.equal(
      fx.state.events.filter(
        ([kind, id]) => id === child && (kind === "fail" || kind === "complete"),
      ).length,
      0,
    );
    const parentDone = fx.original(parent).done;
    fx.state.modelResults.get(parent).resolve(answer());
    await parentDone;
    assert.equal(fx.state.timers.size, 0);
    // Real non-Git Snapshot cancellation; no Git child or WorkerAnt/model execution claim.
  });
  await withFixture({ registry: false }, async (fx) => {
    const taskId = fx.addTask(4);
    fx.state.modelResults.set(taskId, deferred());
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId);
    assert.ok(original);
    assert.equal(fx.state.claims.length, 1);
    const agentId = original.identity.agentId;
    await fx.ready(taskId);
    assert.equal(fx.state.workerCalls[0].worker.id, agentId);
    assert.equal(fx.state.workerCalls[0].options.execution, original.execution);
    fx.state.modelResults.get(taskId).resolve(answer());
    await original.done;
    assert.equal(fx.card(taskId).status, "completed");
    assert.equal(fx.state.claims.length, 1);
    assert.equal(fx.state.resourceBindings.length, 1);
    assert.equal(fx.state.timers.size, 0);
  });
  await withFixture({}, async (fx) => {
    const scene = await fx.unit(),
      taskId = fx.addTask(5),
      agentId = uuid(305),
      result = deferred();
    fx.state.modelResults.set(taskId, result);
    let preparation, worker;
    const done = observe(
      scene.execution.start(taskId, ROOT, async (signal, begin) => {
        preparation = begin(agentId, signal);
        await preparation.prepareArtifact(ROOT, ROOT);
        worker = scene.newWorker(taskId, preparation, agentId, signal);
        await scene.execution.run(
          taskId,
          preparation.describeExecution().executionRoot,
          worker,
          preparation,
        );
      }),
    );
    await fx.ready(taskId);
    assert.equal(preparation.started, true);
    assert.equal(fx.state.workerCalls[0].options.execution, preparation.execution);
    await assert.rejects(
      scene.execution.run(
        taskId,
        preparation.describeExecution().executionRoot,
        worker,
        preparation,
      ),
    );
    assert.equal(fx.state.claims.length, 1);
    assert.equal(fx.state.workerCalls.length, 1);
    result.resolve(answer());
    await done.promise;
    assert.equal(done.phase, "resolved");
    assert.equal(fx.card(taskId).status, "completed");
    assert.equal(fx.state.timers.size, 0);
  });
});

// B: failure before consume is supervised once; no replacement of the combination callback.
test("DDD29 S1A NEW B: real queue/constructor failures and original combined resource retention", async () => {
  await withFixture({ memory: true }, async (fx) => {
    const taskId = fx.addTask(10),
      cause = new Error("original finite queue acceptance failure");
    fx.state.nextQueueError = cause;
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId);
    await original.done;
    assert.equal(fx.card(taskId).status, "failed");
    assert.equal(fx.card(taskId).lease, undefined);
    assert.equal(fx.state.workers.length, 0);
    assert.equal(fx.state.claims.length, 1);
    assert.equal(original.startup.failure, cause);
    assert.equal(original.startup.factConfirmed, true);
    assert.equal(original.startup.terminal, "confirmed");
    const facts = fx.state.reports.flatMap(({ text }) => {
      try {
        return [JSON.parse(text)];
      } catch {
        return [];
      }
    });
    const fact = facts.find((item) => item.source === "task-startup-failure");
    assert.equal(fact.taskId, taskId);
    assert.equal(fact.agentId, original.identity.agentId);
    assert.equal(fact.generation, 7);
    assert.equal(fact.error, String(cause));
    assert.equal(fx.runtime.liveObservation(taskId).owned, false);
  });
  await withFixture({}, async (fx) => {
    const taskId = fx.addTask(11),
      cause = new Error("finite Worker constructor failure");
    fx.state.nextConstructorError = cause;
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId);
    await original.done;
    assert.equal(original.startup.failure, cause);
    assert.equal(fx.card(taskId).status, "failed");
    assert.equal(fx.state.resourceBindings.length, 1);
    assert.equal(fx.state.workers.length, 0);
    assert.equal(fx.state.workerCalls.length, 0);
  });
  await withFixture({}, async (fx) => {
    const scene = await fx.unit(),
      taskId = fx.addTask(12),
      agentId = uuid(312);
    const cause = new Error("failure after Worker attachment but before consume");
    const readCause = new Error("same read entity has not closed");
    const imageCause = new Error("same image entity has not closed");
    const historyCause = new Error("same history capability has not closed");
    let worker, preparation, original;
    const done = observe(
      scene.execution.start(taskId, ROOT, async (signal, begin) => {
        preparation = begin(agentId, signal);
        original = scene.tasks.capture(taskId);
        await preparation.prepareArtifact(ROOT, ROOT);
        worker = scene.newWorker(taskId, preparation, agentId, signal);
        fx.state.readPending.set(worker, readCause);
        fx.state.imagePending.set(worker, imageCause);
        fx.state.historyPending.set(taskId, historyCause);
        throw cause;
      }),
    );
    await fx.original(taskId).businessDone;
    assert.equal(preparation.started, false);
    assert.equal(done.phase, "pending");
    assert.equal(original.returned, true);
    assert.equal(original.startup.failure, cause);
    assert.equal(fx.card(taskId).lease.agentId, agentId);
    assert.equal(fx.state.claims.length, 1);
    const callback = original.resources;
    assert.throws(() => scene.tasks.bindResources(taskId, () => {}));
    assert.throws(() => scene.tasks.bindLease(taskId, { agentId, generation: 7 }));
    assert.equal(original.resources, callback);
    assert.throws(
      () => scene.tasks.assertResources(taskId),
      (error) => error === readCause,
    );
    assert.throws(() => preparation.registerWorker(worker));
    fx.state.readPending.delete(worker);
    scene.tasks.settleResources();
    assert.equal(done.phase, "pending");
    assert.throws(
      () => scene.tasks.assertResources(taskId),
      (error) => error === imageCause,
    );
    fx.state.imagePending.delete(worker);
    scene.tasks.settleResources();
    assert.throws(
      () => scene.tasks.assertResources(taskId),
      (error) => error === historyCause,
    );
    fx.state.historyPending.delete(taskId);
    fx.control(taskId).receipt = { agentId, generation: 7, outcome: "unknown" };
    scene.tasks.settleResources();
    assert.equal(scene.tasks.capture(taskId), original);
    assert.equal(fx.card(taskId).status, "claimed");
    assert.equal(fx.state.events.filter(([kind]) => kind === "fail").length, 0);
    fx.control(taskId).receipt = { agentId, generation: 7, outcome: "failed" };
    scene.tasks.settleResources();
    await flush();
    assert.equal(done.phase, "resolved");
    assert.equal(scene.tasks.capture(taskId), undefined);
    assert.equal(fx.card(taskId).status, "failed");
    assert.equal(original.resources, callback);
    assert.equal(original.startup.failure, cause);
    assert.equal(fx.state.claims.length, 1);
    assert.equal(fx.state.workerCalls.length, 0);
    assert.equal(fx.state.events.filter(([kind]) => kind === "fail").length, 1);
    assert.equal(fx.state.timers.size, 0);
  });
});

// C: early claim never steals durable cancellation/peer authority or discards failed observation.
test("DDD29 S1A NEW C: signal-only startup failure, durable cancel, peer and observation fences", async () => {
  await withFixture({}, async (fx) => {
    const scene = await fx.unit(),
      taskId = fx.addTask(20),
      agentId = uuid(320);
    const abort = new AbortController(),
      cause = new Error("original combined signal abort");
    let original;
    const done = observe(
      scene.execution.start(taskId, ROOT, async (_signal, begin) => {
        const preparation = begin(agentId, abort.signal);
        original = scene.tasks.capture(taskId);
        abort.abort(cause);
        preparation.execution.assertCurrent();
      }),
    );
    await flush();
    assert.equal(done.phase, "resolved");
    assert.equal(original.startup.failure, cause);
    assert.equal(fx.control(taskId).cancel, undefined);
    assert.equal(fx.card(taskId).status, "failed");
    assert.equal(fx.card(taskId).lease, undefined);
    assert.equal(fx.state.events.filter(([kind]) => kind === "fail").length, 1);
    assert.equal(fx.state.timers.size, 0);
  });
  await withFixture({}, async (fx) => {
    const scene = await fx.unit(),
      taskId = fx.addTask(21),
      agentId = uuid(321);
    const originalOperation = deferred();
    let original, preparation;
    const done = observe(
      scene.execution.start(taskId, ROOT, async (signal, begin) => {
        preparation = begin(agentId, signal);
        original = scene.tasks.capture(taskId);
        await originalOperation.promise; // external accepted preparation IO, no fake production prepare.
        preparation.execution.assertCurrent();
      }),
    );
    const ack = await scene.cancellation.cancel(taskId, "finite cancellation");
    assert.equal(ack.ok, true);
    assert.equal(ack.converged, false);
    assert.ok(fx.control(taskId).cancel);
    assert.equal(scene.tasks.capture(taskId), original);
    assert.equal(original.returned, false);
    assert.equal(done.phase, "pending");
    assert.equal(fx.card(taskId).lease.agentId, agentId);
    originalOperation.resolve();
    await flush();
    assert.equal(done.phase, "resolved");
    assert.equal(fx.card(taskId).status, "cancelled");
    assert.equal(fx.state.events.filter(([kind]) => kind === "fail").length, 0);
    assert.equal(fx.state.events.filter(([kind]) => kind === "cancel").length, 1);
    assert.equal(fx.state.claims.length, 1);
    assert.equal(fx.state.timers.size, 0);
  });
  await withFixture({}, async (fx) => {
    const taskId = fx.addTask(22),
      result = deferred();
    fx.state.modelResults.set(taskId, result);
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId);
    await fx.ready(taskId);
    const callback = original.resources;
    const peer = { agentId: uuid(999), generation: 8, expiresAt: 1800000000 };
    fx.card(taskId).lease = peer; // external store reports a different current execution.
    result.resolve(answer());
    await original.businessDone;
    assert.equal(fx.card(taskId).lease, peer);
    assert.equal(fx.original(taskId), original);
    assert.equal(original.returned, true);
    assert.equal(original.resources, callback);
    assert.equal(fx.runtime.liveObservation(taskId).owned, true);
    assert.equal(fx.state.claims.length, 1);
    assert.equal(
      fx.state.events.filter(([kind]) => kind === "fail" || kind === "complete").length,
      0,
    );
  });
  await withFixture({}, async (fx) => {
    const scene = await fx.unit(),
      taskId = fx.addTask(23),
      agentId = uuid(323);
    const cause = new Error("original preparation failure"),
      observation = new Error("original fact writer failure");
    fx.state.evidenceError = observation;
    let original;
    const done = observe(
      scene.execution.start(taskId, ROOT, async (signal, begin) => {
        begin(agentId, signal);
        original = scene.tasks.capture(taskId);
        throw cause;
      }),
    );
    await flush();
    assert.equal(done.phase, "pending");
    assert.equal(original.returned, true);
    assert.equal(original.startup.factConfirmed, false);
    assert.ok(containsCause(original.startup.failure, cause));
    assert.ok(containsCause(original.startup.failure, observation));
    const attempts = fx.state.evidenceAttempts;
    fx.state.evidenceError = undefined;
    scene.tasks.settleResources();
    scene.tasks.settleResources();
    await flush();
    assert.equal(
      fx.state.evidenceAttempts,
      attempts,
      "resource confirmation cannot retry the observation/business",
    );
    assert.equal(scene.tasks.capture(taskId), original);
    assert.equal(fx.card(taskId).lease.agentId, agentId);
    assert.equal(
      fx.state.events.filter(([kind]) => kind === "fail" || kind === "complete").length,
      0,
    );
  });
});

// D: early claimed delegated preparation failed before history.begin/consume.
// Missing storage is never repaired here.
test("DDD29 S1A NEW D: delegated preparation retirement and consumed missing-history refusal", async () => {
  const declareAcceptedChild = (fx, taskId, parentTaskId, intentId) => {
    // A previously accepted storage declaration, not a fake preparation or retirement producer.
    const domain = {
      root: { path: ROOT, physical: ROOT, key: ROOT, entity: undefined },
      kind: "read-only",
      targets: [],
    };
    const parent = fx.card(parentTaskId);
    fx.card(taskId).originalDelegation = {
      version: 1,
      intentId,
      parentTaskId,
      parentAgentId: parent.lease.agentId,
      parentGeneration: parent.lease.generation,
      task: "finite original delegated preparation",
      caste: "scout",
      kind: "other",
      turns: 2,
      workspaceRoot: ROOT,
      files: [],
      writeDomain: domain,
      permissionCeiling: "confirm",
    };
    const scope = fx.state.subtaskDeps.writeScope;
    scope.declare(taskId, domain, [parentTaskId]);
    assert.equal(scope.reserve(taskId), undefined);
    return scope;
  };
  for (const failureKind of ["queue", "constructor"]) {
    await withFixture({ memory: true }, async (fx) => {
      const parent = fx.addTask(failureKind === "queue" ? 30 : 32),
        child = fx.addTask(failureKind === "queue" ? 31 : 33, parent);
      fx.state.modelResults.set(parent, deferred());
      fx.runtime.runWorkerHunt(parent, ROOT, false, fx.plan);
      await fx.ready(parent); // Parent is executing; the external failure belongs only to child.
      const scope = declareAcceptedChild(fx, child, parent, uuid(430));
      const cause = new Error("original delegated " + failureKind + " preparation failure");
      if (failureKind === "queue") fx.state.nextQueueError = cause;
      else fx.state.nextConstructorError = cause;
      const childDone = observe(fx.dispatchChild(child, parent));
      const original = fx.original(child),
        callback = original.resources;
      const physicalDone = observe(original.done);
      assert.equal(fx.state.claims.filter((entry) => entry.taskId === child).length, 1);
      assert.equal(original.identity.generation, 7);
      assert.equal(scope.reservationConflict(child), undefined);
      await childDone.promise;
      assert.equal(childDone.phase, "resolved");
      assert.equal(physicalDone.phase, "resolved");
      assert.equal(original.returned, true);
      assert.equal(original.startup.failure, cause);
      assert.equal(original.startup.factConfirmed, true);
      assert.equal(original.startup.terminal, "confirmed");
      assert.equal(original.resources, callback);
      assert.equal(fx.original(child), undefined);
      assert.equal(fx.runtime.liveObservation(child).owned, false);
      assert.equal(fx.card(child).status, "failed");
      assert.equal(fx.card(child).lease, undefined);
      assert.equal(fx.registryEntries.has(original.identity.agentId), false);
      assert.equal(fx.state.subtasks.ants.has(child), false);
      assert.throws(() => scope.reservationConflict(child));
      assert.equal(
        fx.state.events.filter(([kind, id]) => kind === "fail" && id === child).length,
        1,
      );
      assert.equal(
        fx.state.events.filter(([kind, id]) => kind === "retire" && id === child).length,
        1,
      );
      assert.equal(
        fx.state.events.filter(
          ([kind, id]) => kind === "unregister" && id === original.identity.agentId,
        ).length,
        1,
      );
      assert.equal(
        fx.state.events.filter(([kind, id]) => kind === "history" && id === child).length,
        0,
      );
      assert.equal(fx.state.workerCalls.filter((entry) => entry.taskId === child).length, 0);
      assert.equal(fx.state.closedSourceCalls.filter((id) => id === child).length, 0);
      const stored = fx.bus.delegationHistory(child),
        proof = fx.state.subtaskDeps.qualify(child, stored);
      assert.equal(stored.retirement.source, "task-owner");
      assert.equal(stored.retirement.agentId, original.identity.agentId);
      assert.equal(stored.retirement.generation, 7);
      assert.equal(proof.replaySafe, false, "physical preparation retirement grants no replay");
      assert.equal(proof.source.kind, "task-startup-failure");
      assert.equal(proof.source.taskId, child);
      assert.equal(proof.source.rootTaskId, parent);
      assert.equal(proof.source.parentTaskId, parent);
      assert.equal(proof.source.agentId, original.identity.agentId);
      assert.equal(proof.source.generation, 7);
      assert.equal(proof.source.executionStarted, false);
      assert.equal(proof.source.factConfirmed, true);
      assert.equal(proof.source.error, String(cause));
      assert.equal(fx.state.subtaskDeps.qualify(child, stored), proof);
      assert.equal(
        fx.owner(child).startupFailure(child, original),
        undefined,
        "retired originals cannot grant a new startup fact",
      );
      const parentDone = fx.original(parent).done;
      fx.state.modelResults.get(parent).resolve(answer());
      await parentDone;
    });
  }
  await withFixture({}, async (fx) => {
    const parent = fx.addTask(34),
      child = fx.addTask(35, parent),
      result = deferred();
    fx.state.modelResults.set(parent, deferred());
    fx.state.modelResults.set(child, result);
    fx.runtime.runWorkerHunt(parent, ROOT, false, fx.plan);
    await fx.ready(parent);
    const scope = declareAcceptedChild(fx, child, parent, uuid(435));
    const childDone = observe(fx.dispatchChild(child, parent));
    const original = fx.original(child),
      physicalDone = observe(original.done);
    await fx.ready(child);
    assert.equal(fx.state.workerCalls.filter((entry) => entry.taskId === child).length, 1);
    assert.equal(
      fx.state.events.filter(([kind, id]) => kind === "history" && id === child).length,
      1,
    );
    result.resolve(answer());
    await original.businessDone;
    assert.equal(original.returned, true);
    assert.equal(original.startup, undefined);
    assert.equal(fx.owner(child).startupFailure(child, original), undefined);
    assert.equal(fx.owner(child).startupFailure(child, fx.original(parent)), undefined);
    assert.equal(fx.state.closedSourceCalls.filter((id) => id === child).length > 0, true);
    assert.equal(childDone.phase, "pending");
    assert.equal(physicalDone.phase, "pending");
    assert.equal(fx.original(child), original);
    assert.equal(fx.runtime.liveObservation(child).owned, true);
    assert.equal(fx.state.retirements.has(child), false);
    assert.equal(
      fx.state.events.filter(([kind, id]) => kind === "retire" && id === child).length,
      0,
    );
    assert.equal(fx.registryEntries.has(original.identity.agentId), true);
    assert.equal(scope.reservationConflict(child), undefined);
    assert.throws(
      () => fx.state.subtaskDeps.qualify(child, fx.bus.delegationHistory(child)),
      (error) => error instanceof fx.BusError,
    );
    const parentOriginal = fx.original(parent);
    fx.state.modelResults.get(parent).resolve(answer());
    await parentOriginal.businessDone;
    assert.equal(
      fx.original(child),
      original,
      "missing original history remains honestly unconfirmed",
    );
  });
});
