// DDD29 S1B independent TEST fixture. ROOT alone executes after the final safety/source gate.
// Runtime A/B use actual Artifact/Snapshot/namespace/Factory/TaskOwner; Worker/model IO remains RAM.
// Direct artifact groups retain their original bodies and two-source boundary; native IO is denied.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { EventEmitter } from "node:events";
import { readFileSync, constants as fsConstants } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { getSystemErrorMap, isDeepStrictEqual, promisify } from "node:util";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const coreSourcePins = {
  "core/src/ant/hunt-artifact.ts":
    "b8d11281b6b79f5af772f27d4ad008857b1d9404eca697c6b20754d28a24d81a",
  "core/src/platform.ts": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
};
const runtimeSourcePins = {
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
  "api/src/scout-artifact.ts": "ff0173f1cc2cd49267953b9345cd16a194569383ff971b740cef5237bba8ec69",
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
  "api/src/scout-execution.ts": "9ef2482489216784c7e12e5c5653bf2f7a640be665100552b4bf17e0fba0a237",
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
    "505bdbd5bbb964e428e6ecb6956654287896c65d3aeebd08a983c46f3c6af463",
  "api/src/scout-task-hooks.ts": "21bef35903ee6b8b64b336a380191db2c50972b4efbc88ed905107b07777e0cd",
  "api/src/scout-task-owner.ts": "65d8a50fcecd1148b23914248f56525a08e7c8edebcd7f4dc8d0024493fe3d39",
  "api/src/scout-terminal-notifications.ts":
    "fb28449d73ccba8916583a97ab48604fef6f848b54622250a0e6be2dd4af5925",
  "api/src/scout-worker.ts": "71be8dcf95227eed611e0a3c6c4f288869389b444917e316f05730b143af6794",
  "api/src/scout.ts": "e3666a47e0ec6f6ad3a04faa7576247ba9aa9dff6b218576baf9ebde3275c0ef",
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
    "44b8f806310f1a07f571ef37212a137e79dd81486ba6fd03754c744a54f7f78a",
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
  "core/src/ant/hunt-execution-objects.ts":
    "b02277208a7e32f0a1c740d7ff1b4d7c89d480261e09075924a718fbffe86cfb",
  "core/src/ant/hunt-snapshot-execution.ts":
    "905bbe4dcfbeee03c81d83c297a1ce6bd71d5c94841535a318c44e5c8c2e96c0",
  "core/src/ant/hunt-snapshot-files.ts":
    "b2af127381c63e95cedf24314385fd1e02edc47a14fca8b9e579e4857211ee78",
  "core/src/ant/hunt-snapshot-filesystem.ts":
    "37617dfc84c5f1aec8b9a7bc3b3cc7bf039b8a7c5f5019b4064c527581f9e9f9",
  "core/src/ant/hunt-snapshot-git.ts":
    "ab6a5495f51f1dd84d06015f10d18a367380c6e4a337b89da7b8179068e6cf45",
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
    "8504d33c3e1e2eac11177feb920dd515e92469ea10036483237e30837a3e3765",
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
    "0baaef8f1bc157820b8bc084d4d9402d2dc714cb0fec8f6c6ae69c648866f5cf",
  "core/src/ant/hunt-snapshot-storage.ts":
    "7cf55de83497ed1f2540877eec98fb3ad66ab5fd7ec464294abdc0ee182361b1",
  "core/src/ant/hunt-snapshot-verification.ts":
    "dcf6d65191165a987f1871739202ac307d8109d579b85c49762e0e58661409fc",
  "core/src/ant/hunt-snapshot-workspace.ts":
    "344ebe65fe9527e0d45718212df4345563e939a8fe39d3a918ed6443e4c98029",
  "core/src/ant/hunt-snapshot.ts":
    "8a2b57dbd0e4e9ef0531f9a3fc7093a56005cb0730ffe5556830615e53e71e7b",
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
  "core/src/sandbox/command-rule-schema.ts":
    "891fa22cc45aa0704d8d5cc140e15c84aa456c39e147c4190c723eb3d20b24a8",
  "core/src/sandbox/git-metadata-policy.ts":
    "fe5ce48daa2a4ada995ad4605443165d376e146ea39bbc93975d030df4c003a3",
  "core/src/sandbox/sandbox-process-owner.ts":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
  "core/src/context/collaboration-evidence.ts":
    "813da769a40191e1730423ef0a64cd16e4b629029b5ee0e54829f41dde45304e",
};
assert.equal(Object.keys(coreSourcePins).length, 2, "DIRECT ARTIFACT SOURCE FREEZE REQUIRED");
assert.equal(Object.keys(runtimeSourcePins).length, 131, "RUNTIME SOURCE FREEZE REQUIRED");
const packageRoot = new URL("../../", import.meta.url);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const denied = (label) => () => deny(label);
const projectRequire = createRequire(import.meta.url);
const compilerPath = projectRequire.resolve("typescript");
const compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length < 10 * 1024 * 1024);
assert.equal(
  hash(compilerBytes),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = projectRequire(compilerPath);
assert.equal(ts.version, "5.9.3");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function finiteFileSystem() {
  // External accepted FS/FD facts only; manifest bytes/identity and owner lifecycle remain real.
  const state = {
    directories: new Map(),
    files: new Map(),
    calls: [],
    nextFd: 900,
    nextInode: 1000n,
    maxWrite: Infinity,
    maxRead: Infinity,
    autoClose: false,
    onCall: undefined,
    onAcceptedWrite: undefined,
    failStat: undefined,
  };
  for (const path of ["/", "/owned", "/owned/user", "/owned/project"])
    state.directories.set(path, {
      path,
      ino: ++state.nextInode,
      mode: path === "/" || path === "/owned" ? 0o755 : 0o700,
    });
  const log = (call) => {
    state.calls.push(call);
    state.onCall?.(call);
  };
  const withinFixture = (path) => {
    assert.equal(typeof path, "string");
    const ancestors = ["/", "/owned", "/owned/user", "/owned/project"];
    const privateRoots = ["/owned/data", "/owned/user/.codant"];
    const allowed =
      ancestors.includes(path) ||
      privateRoots.some((root) => {
        if (path === root || path === root + "/artifacts") return true;
        if (!path.startsWith(root + "/artifacts/")) return false;
        const rest = path.slice((root + "/artifacts/").length).split("/");
        return (
          (rest.length === 1 || (rest.length === 2 && rest[1] === "manifest.jsonl")) &&
          /^[0-9a-f-]{36}\.g7\.[0-9a-f-]{36}$/u.test(rest[0])
        );
      });
    assert.ok(allowed && !path.includes("\0"), "unknown product IO path DENY");
    assert.equal(posix.normalize(path), path);
    return path;
  };
  const missing = () =>
    Object.assign(new Error("finite original path is absent"), { code: "ENOENT" });
  const facts = (record, directory) => ({
    dev: 1n,
    ino: record.ino,
    size: BigInt(directory ? 0 : record.bytes.length),
    mode: BigInt(directory ? (record.mode ?? 0o700) : 0o600),
    uid: 7000n,
    nlink: 1n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  });
  const originalPath = (path) =>
    state.directories.get(path) ??
    state.files.get(path) ??
    (() => {
      throw missing();
    })();
  const ports = {
    async mkdir(path, options) {
      withinFixture(path);
      assert.ok(options === undefined || typeof options === "object");
      log({ kind: "mkdir", path, options });
      if (state.directories.has(path) && options?.recursive !== true)
        throw Object.assign(new Error("finite original directory already exists"), {
          code: "EEXIST",
        });
      if (!state.directories.has(path))
        state.directories.set(path, { path, ino: ++state.nextInode });
    },
    async lstat(path, options) {
      withinFixture(path);
      assert.equal(options?.bigint, true);
      const record = originalPath(path);
      log({ kind: "lstat", path, record });
      return facts(record, state.directories.has(path));
    },
    async realpath(path) {
      withinFixture(path);
      originalPath(path);
      log({ kind: "realpath", path });
      return path;
    },
    async open(path, flags, mode) {
      withinFixture(path);
      // Node wx+ is exclusive read/write. wx alone cannot read the same original FD for hash.
      assert.equal(flags, "wx+", "artifact requires exclusive same-FD read/write provenance");
      assert.equal(mode, 0o600);
      assert.equal(state.files.has(path), false);
      const record = {
        path,
        flags,
        ino: ++state.nextInode,
        fd: ++state.nextFd,
        bytes: Buffer.alloc(0),
        cursor: 0,
        writes: 0,
        reads: 0,
        syncs: 0,
        closes: 0,
        close: deferred(),
        closed: false,
      };
      state.files.set(path, record);
      log({ kind: "open", path, flags, record });
      const handle = {
        get fd() {
          return record.closed ? -1 : record.fd;
        },
        async write(buffer, offset, length, position) {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) && length >= 0 && offset + length <= buffer.length,
          );
          assert.ok(position === null || (Number.isSafeInteger(position) && position >= 0));
          const bytesWritten = Math.min(length, state.maxWrite);
          const written = Buffer.from(buffer.subarray(offset, offset + bytesWritten));
          const at = position ?? record.cursor;
          const bytes = Buffer.alloc(Math.max(record.bytes.length, at + bytesWritten));
          record.bytes.copy(bytes);
          written.copy(bytes, at);
          record.bytes = bytes;
          if (position === null) record.cursor += bytesWritten;
          record.writes++;
          log({ kind: "write", path, buffer: written, bytesWritten, position: at, record });
          state.onAcceptedWrite?.(record, written);
          return { bytesWritten, buffer };
        },
        async read(buffer, offset, length, position) {
          assert.equal(record.flags, "wx+");
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 65536 &&
              offset + length <= buffer.length,
          );
          assert.ok(Number.isSafeInteger(position) && position >= 0);
          const bytesRead = Math.min(
            length,
            state.maxRead,
            Math.max(0, record.bytes.length - position),
          );
          record.bytes.copy(buffer, offset, position, position + bytesRead);
          record.reads++;
          log({ kind: "read", path, bytesRead, position, record });
          return { bytesRead, buffer };
        },
        async stat(options) {
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.equal(options?.bigint, true);
          log({ kind: "stat", path, fd: record.fd, record });
          if (state.failStat !== undefined) throw state.failStat;
          return facts(record, false);
        },
        async sync() {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          record.syncs++;
          log({ kind: "sync", path, record });
        },
        close() {
          record.closes++;
          assert.equal(record.closes, 1, "first native close is the one original capability");
          log({ kind: "close", path, record, promise: record.close.promise });
          void record.close.promise.then(
            () => {
              record.closed = true;
            },
            () => undefined,
          );
          if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
          return record.close.promise;
        },
      };
      record.handle = handle;
      return handle;
    },
  };
  return { state, ports, withinFixture };
}
function frozenSourceCode(pins) {
  const original = new Map(),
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
      original.set(name, descriptor);
      Object.defineProperty(ts.sys, name, {
        configurable: true,
        writable: true,
        value: denied("compiler sys." + name),
      });
    }
    for (const [name, pin] of Object.entries(pins)) {
      const url = new URL(name, packageRoot),
        bytes = readFileSync(url);
      assert.ok(bytes.length > 0 && bytes.length <= 128 * 1024);
      assert.equal(hash(bytes), pin);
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
    for (const [name, descriptor] of original) Object.defineProperty(ts.sys, name, descriptor);
  }
  return code;
}
// Actual imports/consumer fixture uses the frozen production constructors.
// No generic fallback, dynamic import, host native filesystem, models or subprocess is permitted.
// Remaining Bus/Worker IO ports are taken as finite interfaces from the S1A safety receipt.

// Static test-foundation reuse from the frozen S1A external IO contracts; no old test body or production algorithm is copied.
const coreCode = frozenSourceCode(coreSourcePins);
let runtimeCode;
const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const ROOT = "/owned/project";
function observe(promise) {
  const state = { phase: "pending", value: undefined, error: undefined };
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

async function fixture(options = {}) {
  const code = coreCode;
  const fileSystem = finiteFileSystem();
  const state = {
    events: [],
    fileSystem,
    artifactOwners: new Map(),
    artifactCloseCalls: [],
    busObservers: new Set(),
    busSubscriptions: 0,
    busUnsubscribes: 0,
    actions: new Map(),
    originalTasks: new Map(),
    ioContext: new AsyncLocalStorage(),
    handleTasks: new WeakMap(),
    modelEntered: new Map(),
    modelObserved: new Map(),
    ioOwnerSnapshots: [],
    completionSnapshots: [],
    gates: [],
    evidencePhaseFailure: undefined,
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
  };
  fileSystem.state.autoClose = options.autoClose === true;
  fileSystem.state.onCall = (call) => {
    const taskId = [...state.cards.keys()].find((id) => call.path.includes(id + ".g7."));
    if (taskId !== undefined)
      state.ioOwnerSnapshots.push({
        kind: call.kind,
        path: call.path,
        taskId,
        original: state.owners.get(taskId)?.capture(taskId),
        resourceBindings: state.resourceBindings.filter((entry) => entry.taskId === taskId).length,
      });
  };
  const artifactFiles = (taskId) =>
    [...fileSystem.state.files.values()].filter((record) => record.path.includes(taskId + ".g7."));
  const closureSnapshot = (taskId) => ({
    taskId,
    original: (() => {
      const captured = state.originalTasks.get(taskId);
      return captured === undefined
        ? undefined
        : {
            owner: captured.owner,
            record: captured.original,
            sameRecord: captured.owner.capture(taskId) === captured.original,
            donePhase: captured.done.phase,
            returned: captured.original.returned,
          };
    })(),
    descendants: [...(state.subtasks?.meta ?? [])]
      .filter(([, meta]) => meta.parentTaskId === taskId)
      .map(([id]) => ({
        taskId: id,
        original: state.originalTasks.get(id)?.original,
        donePhase: state.originalTasks.get(id)?.done.phase,
        owned: state.runtime.liveObservation(id).owned,
        lease: state.cards.get(id).lease,
      })),
    files: artifactFiles(taskId).map((record) => ({
      path: record.path,
      closed: record.closed,
      closes: record.closes,
    })),
    privateHandles:
      state.snapshotFiles === undefined
        ? []
        : [...state.snapshotFiles.state.ram.handles]
            .filter((handle) => {
              const original = state.handleTasks.get(handle);
              assert.ok(
                original,
                "every acquired RAM descriptor has its actual TaskOwner.start context",
              );
              return original.taskId === taskId;
            })
            .map((handle) => state.handleTasks.get(handle).path),
    reports: state.reports.filter((record) => record.taskId === taskId),
  });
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
        getuid: () => 7000,
        ...(options.artifactOnly === true ? {} : { geteuid: () => 7000, getgid: () => 7000 }),
        env: Object.freeze({}),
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
  });
  synthetic("node:os", { homedir: () => "/owned/user" });
  synthetic("node:crypto", {
    createHash,
    randomUUID: () => uuid(++state.nextAgent),
  });
  synthetic("node:fs", {
    lstatSync: denied("product FS lstat"),
    statSync: denied("product FS stat"),
    realpathSync: Object.assign(denied("product FS realpath"), {
      native: denied("product FS realpath.native"),
    }),
  });
  synthetic("node:fs/promises", { ...fileSystem.ports });
  if (options.artifactOnly === true) {
    return {
      state,
      load,
      async finishMemory() {
        // Only RAM descriptors exist here. Rejected original close facts remain untouched.
        assert.equal(state.timers.size, 0);
        await flush();
      },
    };
  }
  // Runtime-only loading begins after the unchanged direct artifact return.
  const { z } = projectRequire("zod");
  const snapshotFiles = finiteSnapshotPorts(fileSystem, {
    ...options,
    onHandle: (handle) => {
      const taskId = state.ioContext.getStore();
      assert.ok(state.cards.has(taskId), "RAM descriptor must belong to an original task setup");
      assert.equal(typeof handle.path, "string");
      state.handleTasks.set(handle, { taskId, path: handle.path });
    },
  });
  const gitFiles = finiteGitFiles(fileSystem, options);
  const processes = finiteChildPorts(options);
  Object.assign(state, { snapshotFiles, gitFiles, processes });
  if (options.runtimeB === true) {
    const mkdir = snapshotFiles.ports.mkdir;
    snapshotFiles.ports.mkdir = function (path, options) {
      const original = Reflect.apply(mkdir, this, [path, options]);
      fileSystem.state.onCall?.({ kind: "mkdir", path, options, original });
      return original;
    };
  }
  for (const [identifier, source] of (runtimeCode ??= frozenSourceCode(runtimeSourcePins)))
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
  synthetic("node:fs", snapshotFiles.sync);
  synthetic("node:fs/promises", snapshotFiles.ports);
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
  const { issueCollaborationEvidence, assertIssuedCollaborationEvidence } = await load(
    "core/src/context/collaboration-evidence.ts",
  );
  synthetic("@codant/core/bus", {
    BusStorageError,
    BusError,
    TERMINAL_STATUSES,
    issueCollaborationEvidence,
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

  const { HuntArtifact } = selectedAnt;
  const originalArtifactReserve = HuntArtifact.prototype.reserve;
  HuntArtifact.prototype.reserve = function (...args) {
    // Transparent original producer observation; call and return the actual method once.
    state.artifactOwners.set(this.identity.taskId, this);
    const expected = state.expectedUnconfirmed;
    if (options.runtimeB === true && expected?.taskId === this.identity.taskId) {
      if (expected.artifact === undefined) expected.artifact = this;
      else assert.equal(expected.artifact, this);
    }
    return originalArtifactReserve.apply(this, args);
  };
  const originalArtifactClose = HuntArtifact.prototype.close;
  HuntArtifact.prototype.close = function (...args) {
    const original = originalArtifactClose.apply(this, args);
    state.artifactCloseCalls.push({ taskId: this.identity.taskId, args, original });
    return original;
  };
  // Finite external bus/store: no SQLite, JSONL, observer IO or real bus command executes.
  const card = (taskId) => state.cards.get(taskId) ?? deny("unknown task " + taskId);
  const control = (taskId) => state.controls.get(taskId) ?? deny("unknown task control");
  const notifyBus = (event) => {
    const committed = Object.freeze(event);
    for (const listener of [...state.busObservers]) listener(committed);
  };
  const bus = {
    taskGet: (taskId) => {
      const task = { ...card(taskId) };
      delete task.originalDelegation;
      delete task.retryAttempt;
      return { task, lease: card(taskId).lease };
    },
    executionSnapshot: (taskId) => ({
      status: card(taskId).status,
      lease: card(taskId).lease,
      execution: control(taskId),
    }),
    executionControl: (taskId) => control(taskId),
    permissionCeilingForTask: (taskId) => {
      card(taskId);
      return "confirm";
    },
    subscribe: (taskId, listener) => {
      assert.equal(taskId, undefined, "selected terminal subscription is global");
      assert.equal(typeof listener, "function");
      assert.equal(state.busObservers.has(listener), false);
      state.busObservers.add(listener);
      state.busSubscriptions++;
      return {
        unsubscribe: () => {
          if (state.busObservers.delete(listener)) state.busUnsubscribes++;
        },
      };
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
      if (state.evidencePhaseFailure !== undefined) {
        let fact;
        try {
          fact = JSON.parse(text);
        } catch {
          /* Non-JSON source facts are still preserved. */
        }
        if (fact?.source === "hunt-artifact" && fact.phase === state.evidencePhaseFailure.phase)
          throw state.evidencePhaseFailure.error;
      }
      state.reports.push({ taskId, text });
    },
    appendCollaborationEvidence: (evidence) => {
      assertIssuedCollaborationEvidence(evidence);
      card(evidence.taskId);
      state.reports.push({
        taskId: evidence.taskId,
        text: evidence.text,
        command: "task.collaborationEvidence",
        complete: true,
      });
    },
    evidence: (taskId, cursor, limit) => {
      card(taskId);
      assert.equal(cursor, undefined);
      assert.equal(limit, 100);
      const data = state.reports
        .filter((entry) => entry.taskId === taskId)
        .map((entry) => ({ ...entry, command: entry.command ?? "task.evidence", complete: true }));
      assert.ok(data.length <= limit, "finite evidence remains within the actual requested page");
      return { data, nextCursor: undefined };
    },
    fail: (taskId, agentId, generation, failure) => {
      bus.assertExecution(taskId, agentId, generation);
      const value = card(taskId);
      value.status = "failed";
      value.failure = failure;
      delete value.lease;
      state.events.push(["fail", taskId, agentId, generation]);
      notifyBus({ kind: "task/statusChanged", taskId, status: "failed", generation });
    },
    complete: (taskId, agentId, generation) => {
      bus.assertExecution(taskId, agentId, generation);
      state.completionSnapshots.push(closureSnapshot(taskId));
      const value = card(taskId);
      value.status = "completed";
      delete value.lease;
      state.events.push(["complete", taskId, agentId, generation]);
      notifyBus({ kind: "task/statusChanged", taskId, status: "completed", generation });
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
      assert.ok(["succeeded", "failed", "unknown"].includes(receipt.outcome));
      if (receipt.outcome === "unknown")
        control(taskId).blocked = { reason: "unknown", message: receipt.message };
      else delete control(taskId).activeAction;
      control(taskId).receipt = receipt;
      state.events.push(["action-settled", taskId, receipt.outcome]);
    },
    cancel: (taskId, reason) => {
      card(taskId).status = "cancelled";
      delete card(taskId).lease;
      state.events.push(["cancel", taskId, reason]);
      notifyBus({
        kind: "task/cancelled",
        taskId,
        generation: state.originalIdentities.get(taskId)?.generation,
      });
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
    HuntGitInventory: denied("non-Git path has no Git inventory producer"),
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
        meta.parentSource.assertCurrent();
        assert.equal(meta.huntPlan, plan);
        HuntAcceptedTaskPlan.assert(meta.huntPlan);
        state.events.push(["submission-proof", meta.parentTaskId]);
      }
      descendants(taskId) {
        return [...this.meta].filter(([, meta]) => meta.parentTaskId === taskId).map(([id]) => id);
      }
      assertDescendantsSettled(taskId) {
        for (const id of this.descendants(taskId)) {
          const captured = state.originalTasks.get(id);
          assert.ok(captured?.original, "original child TaskRecord was captured at registration");
          assert.equal(captured.done.phase, "resolved", "original child done physically returned");
          assert.equal(captured.original.returned, true);
          assert.equal(captured.owner.capture(id), undefined);
          assert.equal(state.runtime.liveObservation(id).owned, false);
          assert.ok(TERMINAL_STATUSES.has(card(id).status));
          assert.equal(card(id).lease, undefined);
          assert.equal(control(id).activeAction, undefined);
          assert.equal(control(id).blocked, undefined);
          const closed = closureSnapshot(id);
          assert.equal(closed.files.length, 1);
          assert.ok(closed.files.every((record) => record.closed && record.closes === 1));
          assert.deepEqual(closed.privateHandles, []);
        }
      }
      assertHandoffSettled(taskId) {
        assert.equal(control(taskId).activeAction, undefined);
        assert.equal(control(taskId).blocked, undefined);
      }
      async completionGate(_taskId, assertCurrent) {
        assertCurrent();
        this.assertDescendantsSettled(_taskId);
        state.gates.push(closureSnapshot(_taskId));
        return true;
      }
      async closeDescendants(_taskId, assertCurrent) {
        assertCurrent();
        await Promise.all(
          this.descendants(_taskId).map((id) => {
            const captured = state.originalTasks.get(id);
            assert.ok(captured);
            return captured.original.done;
          }),
        );
        this.assertDescendantsSettled(_taskId);
      }
      async finalize() {}
      releaseParent() {}
      drainPending() {}
      stop() {}
      async drain() {}
      get hasActiveWork() {
        return [...this.meta.keys()].some(
          (id) => state.originalTasks.get(id)?.done.phase === "pending",
        );
      }
    },
  });
  synthetic(id("api/src/scout-task-history.ts"), {
    ScoutTaskHistory: denied(
      "fixture supplies original finite storage capability; no new native writer",
    ),
  });
  const { ScoutTaskOwner } = await load("api/src/scout-task-owner.ts");
  const originalStart = ScoutTaskOwner.prototype.start;
  ScoutTaskOwner.prototype.start = function (taskId, setup) {
    // Preserve original signal, setup Promise and returned done; only acquisition attribution is observed.
    return Reflect.apply(originalStart, this, [
      taskId,
      (signal) => state.ioContext.run(taskId, () => setup(signal)),
    ]);
  };
  const originalBindResources = ScoutTaskOwner.prototype.bindResources;
  // Transparent observation: call the actual method once; never fabricate owner or resources.
  ScoutTaskOwner.prototype.bindResources = function (taskId, callback) {
    const result = originalBindResources.call(this, taskId, callback);
    state.owners.set(taskId, this);
    const original = this.capture(taskId);
    state.resourceBindings.push({ taskId, callback, owner: this, original });
    state.originalTasks.set(taskId, { owner: this, original, done: observe(original.done) });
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
  const { HuntAcceptedTaskPlan } = await load("api/src/hunt-accepted-task-plan.ts");
  const { captureScoutParentSource } = await load("api/src/scout-source-parent.ts");
  const plan = HuntAcceptedTaskPlan.accept(
    { title: "S1B finite safe answer", real: true, cwd: ROOT, deliverable: "answer" },
    "confirm",
  );
  const { ScoutRuntime } = await load("api/src/scout.ts");
  const runtime = (state.runtime = new ScoutRuntime({
    bus,
    modelClient: Object.freeze({
      beginForeground: () => ({ attach() {}, release() {} }),
      complete: denied("native model"),
      stream: denied("native model"),
      readHuntCheckConfig: async () => ({
        configSource: "/owned/user/checks.toml",
        huntChecks: [],
      }),
    }),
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

  const finishBMemory = async () => {
    const failures = [],
      expected = state.expectedUnconfirmed;
    try {
      await state.bTail?.();
    } catch (cause) {
      failures.push(cause);
    }
    try {
      runtime.stop();
    } catch (cause) {
      failures.push(cause);
    }
    const stopReason = expected?.original.controller.signal.reason;
    let drainError;
    try {
      await runtime.drain();
    } catch (cause) {
      drainError = cause;
    }
    await flush();
    try {
      if (expected === undefined) {
        if (drainError !== undefined) throw drainError;
        assert.equal(runtime.hasActiveWork(), false);
        assert.equal(state.busUnsubscribes, 1);
        assert.equal(state.busObservers.size, 0);
      } else {
        const assertOriginalCauses = (cause, ancestors = new Set()) => {
          if (cause === expected.cause || (stopReason !== undefined && cause === stopReason))
            return;
          assert.ok(cause !== null && typeof cause === "object", "unexpected original drain leaf");
          assert.equal(ancestors.has(cause), false, "cyclic cause is not confirmation");
          const next = new Set(ancestors);
          next.add(cause);
          const children = [];
          if ("errors" in cause) {
            assert.ok(Array.isArray(cause.errors));
            children.push(...cause.errors);
          }
          if (cause.cause !== undefined) children.push(cause.cause);
          assert.ok(children.length > 0, "unrelated failure must not be ignored");
          for (const child of children) assertOriginalCauses(child, next);
        };
        assert.notEqual(drainError, undefined, "sticky original failure must refuse drain");
        assertOriginalCauses(drainError);
        assert.ok(containsCause(drainError, expected.cause));
        assert.equal(state.owners.get(expected.taskId).capture(expected.taskId), expected.original);
        assert.equal(expected.original.resources, expected.resources);
        assert.equal(expected.original.returned, true);
        assert.equal(expected.done.phase, "pending");
        assert.equal(expected.original.done, expected.donePromise);
        assert.ok(expected.artifact);
        assert.equal(state.artifactOwners.get(expected.taskId), expected.artifact);
        assert.equal(card(expected.taskId).lease.agentId, expected.original.identity.agentId);
        assert.equal(card(expected.taskId).lease.generation, expected.original.identity.generation);
        assert.equal(runtime.hasActiveWork(), true, "original logical owner remains unknown");
        assert.equal(state.busUnsubscribes, 0, "refused drain did not reach dispose");
        assert.equal(state.busObservers.size, 1);
      }
      assert.ok(
        [...fileSystem.state.files.values()].every(
          (record) => record.closed && record.closes === 1,
        ),
      );
      assert.equal(snapshotFiles.state.ram.handles.size, 0);
      assert.equal(state.timers.size, 0, "original abort/finish cleared their own timers");
      assert.equal(state.busSubscriptions, 1);
    } catch (cause) {
      if (drainError !== undefined) failures.push(drainError);
      failures.push(cause);
    }
    if (failures.length)
      throw new AggregateError(failures, "S1B B original cleanup failed", { cause: failures[0] });
  };

  return {
    state,
    bus,
    card,
    control,
    addTask,
    runtime,
    plan,
    createWriteDomain,
    ready: (taskId) => state.modelEntered.get(taskId).promise,
    dispatchChild,
    registryEntries,
    owner: (taskId) => state.owners.get(taskId),
    original: (taskId) => state.owners.get(taskId)?.capture(taskId),
    load,
    history,
    budget,
    artifactFiles,
    BusStorageError,
    BusError,
    expectedUnconfirmed(taskId, cause, model) {
      assert.equal(options.runtimeB, true);
      assert.equal(state.expectedUnconfirmed, undefined);
      const original = state.owners.get(taskId).capture(taskId);
      assert.ok(original);
      const expected = {
        taskId,
        cause,
        original,
        resources: original.resources,
        artifact: state.artifactOwners.get(taskId),
        donePromise: original.done,
        done: observe(original.done),
      };
      state.expectedUnconfirmed = expected;
      const modelResult = model === undefined ? undefined : observe(model.promise);
      // Unknown logical done is never resolved or joined by cleanup.
      state.bTail = async () => {
        if (
          modelResult?.phase === "pending" &&
          state.workerCalls.some((entry) => entry.taskId === taskId)
        )
          model.resolve(answer());
        await original.businessDone;
      };
      return expected;
    },
    fireTimer(key) {
      assert.ok(state.timers.has(key));
      state.timers.delete(key);
      return key.fn();
    },
    async finishMemory() {
      if (options.runtimeB === true) return finishBMemory();
      // The unselected legacy B has no new runtime closure claim.
      if (options.runtimeA !== true) {
        await flush();
        return;
      }
      const failures = [];
      for (const finish of [
        () => state.testTail?.(),
        () => runtime.stop(),
        () => runtime.drain(),
      ]) {
        try {
          await finish();
        } catch (cause) {
          failures.push(cause);
        }
      }
      await flush();
      try {
        assert.ok([...fileSystem.state.files.values()].every((record) => record.closed));
        assert.equal(
          snapshotFiles.state.ram.handles.size,
          0,
          "all original RAM file/Dir closes returned",
        );
        assert.equal(state.timers.size, 0, "only production close clears original timers");
        assert.equal(state.busSubscriptions, 1);
        assert.equal(state.busUnsubscribes, 1);
        assert.equal(state.busObservers.size, 0);
        assert.equal(runtime.hasActiveWork(), false);
      } catch (cause) {
        failures.push(cause);
      }
      if (failures.length)
        throw new AggregateError(failures, "S1B original runtime cleanup remains unconfirmed", {
          cause: failures[0],
        });
    },
  };
}
async function withFixture(options, action) {
  const fx = await fixture(options);
  if (options.runtimeA === true) {
    let failure;
    try {
      await action(fx);
    } catch (cause) {
      failure = cause;
      fx.state.assertionFailure = cause;
    }
    try {
      await fx.finishMemory();
    } catch (close) {
      if (failure !== undefined)
        throw new AggregateError([failure, close], "S1B assertion and original cleanup failed", {
          cause: failure,
        });
      throw close;
    }
    if (failure !== undefined) throw failure;
    return;
  }
  if (options.runtimeB === true) {
    let failure;
    try {
      await action(fx);
    } catch (cause) {
      failure = cause;
      fx.state.assertionFailure = cause;
    }
    try {
      await fx.finishMemory();
    } catch (close) {
      if (failure !== undefined)
        throw new AggregateError([failure, close], "S1B B assertion and original cleanup failed", {
          cause: failure,
        });
      throw close;
    }
    if (failure !== undefined) throw failure;
    return;
  }
  try {
    await action(fx);
  } finally {
    await fx.finishMemory();
  }
}

const until = async (predicate, label) => {
  for (let i = 0; i < 16384; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("finite microtask boundary: " + label);
};
function finiteGitFiles(fileSystem, options) {
  // External exact host-locator/discovery metadata only. Actual shared helpers decide trust.
  const root = ROOT,
    executable = "/owned/git/bin/git",
    projectExecutable = ROOT + "/bin/git";
  const files = new Map(),
    calls = [];
  const directories = fileSystem.state.directories;
  const ancestors = [root, "/owned", "/"];
  const allowed = new Set([...ancestors, executable, projectExecutable]);
  for (const parent of ancestors)
    for (const name of [".git", "HEAD", "objects", "refs"]) allowed.add(posix.join(parent, name));
  if (options.repository === true)
    directories.set(ROOT + "/.git", { path: ROOT + "/.git", ino: 1801n, mode: 0o700 });
  for (const path of [executable, projectExecutable])
    files.set(path, {
      path,
      ino: path === executable ? 1901n : 1902n,
      size: 41n,
      mode: 0o755,
      mtimeNs: 11n,
      ctimeNs: 11n,
    });
  const absent = () =>
    Object.assign(new Error("original finite lookup absent"), { code: "ENOENT" });
  const recordFor = (path) => {
    assert.ok(allowed.has(path), "DENY unknown synchronous FS path " + path);
    if (path === executable && options.missingGit === true) throw absent();
    return (
      directories.get(path) ??
      files.get(path) ??
      (() => {
        throw absent();
      })()
    );
  };
  const realpath = (path) => {
    recordFor(path);
    calls.push({ kind: "realpath", path });
    return path;
  };
  const lstatSync = (path, params) => {
    const record = recordFor(path),
      directory = directories.has(path);
    assert.ok(params === undefined || params.bigint === true);
    calls.push({ kind: "lstat", path, params });
    return {
      dev: record.dev ?? 1n,
      ino: record.ino,
      size: directory ? 0n : record.size,
      mode: BigInt(record.mode ?? 0o700),
      uid: 7000n,
      nlink: 1n,
      mtimeNs: record.mtimeNs ?? 11n,
      ctimeNs: record.ctimeNs ?? 11n,
      isDirectory: () => directory,
      isFile: () => !directory,
      isSymbolicLink: () => false,
    };
  };
  return {
    files,
    calls,
    executable,
    ports: {
      constants: { X_OK: 1 },
      lstatSync,
      realpathSync: Object.assign(realpath, { native: realpath }),
      accessSync(path, mode) {
        assert.equal(path, executable);
        assert.equal(mode, 1);
        recordFor(path);
        calls.push({ kind: "access", path, mode });
      },
    },
  };
}

function finiteChildPorts(options) {
  // These raw external transport facts contain no trusted-path/probe/close owner algorithm.
  const transport = {
    calls: [],
    children: [],
    onSpawn: undefined,
    responses: [...(options.responses ?? [])],
  };
  class Pipe extends EventEmitter {
    constructor(kind) {
      super();
      this.kind = kind;
      this.destroyed = false;
      this.callbacks = [];
    }
    write(bytes, ...args) {
      assert.equal(this.kind, "stdin");
      assert.equal(this.destroyed, false);
      const callback = args.at(-1);
      assert.equal(typeof callback, "function");
      const original = { kind: "write", bytes: Buffer.from(bytes), callback, confirmed: false };
      this.callbacks.push(original);
      transport.calls.push({ kind: "stdin-write", pipe: this, original });
      return true;
    }
    end(...args) {
      assert.equal(this.kind, "stdin");
      assert.equal(this.destroyed, false);
      const callback = args.at(-1);
      assert.equal(typeof callback, "function");
      const original = { kind: "end", callback, confirmed: false };
      this.callbacks.push(original);
      transport.calls.push({ kind: "stdin-end", pipe: this, original });
      return this;
    }
    destroy(error) {
      this.destroyed = true;
      transport.calls.push({ kind: "destroy-request", pipe: this, error });
      return this;
    }
    acceptedCallback(original, error) {
      assert.ok(this.callbacks.includes(original));
      assert.equal(original.confirmed, false);
      original.confirmed = true;
      original.callback(error);
    }
    originalClose() {
      assert.equal(this.closeConfirmed, undefined);
      this.closeConfirmed = true;
      this.destroyed = true;
      this.emit("close");
    }
  }
  transport.spawn = (executable, args, settings) => {
    assert.equal(executable, "/owned/git/bin/git");
    assert.ok(Array.isArray(args));
    assert.equal(settings.shell, false);
    assert.equal(settings.windowsHide, true);
    assert.equal(settings.cwd, ROOT);
    assert.deepEqual(Array.from(settings.stdio), ["pipe", "pipe", "pipe"]);
    const child = new EventEmitter();
    child.stdin = new Pipe("stdin");
    child.stdout = new Pipe("stdout");
    child.stderr = new Pipe("stderr");
    child.pid = 4400 + transport.children.length;
    child.kill = (...killArgs) => {
      transport.calls.push({ kind: "kill-request", child, args: killArgs });
      return false;
    };
    child.originalClose = (code) => {
      assert.equal(child.closeConfirmed, undefined);
      child.closeConfirmed = true;
      child.emit("close", code, null);
    };
    child.reply = ({ code = 0, stdout = "", stderr = "" }) => {
      if (stdout.length > 0)
        child.stdout.emit("data", Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      if (stderr.length > 0)
        child.stderr.emit("data", Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr));
      for (const original of child.stdin.callbacks)
        if (!original.confirmed) child.stdin.acceptedCallback(original);
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.originalClose();
      child.originalClose(code);
    };
    transport.calls.push({ kind: "spawn", executable, args: [...args], settings, child });
    transport.children.push(child);
    transport.onSpawn?.(child);
    if (options.autoReply === true) {
      const response = transport.responses.shift();
      assert.ok(response, "finite original Git response plan exhausted");
      void Promise.resolve().then(() => child.reply(response));
    }
    return child;
  };
  return transport;
}

// Actual S2B producer API: new HuntSnapshot({sourceRoot, artifact, signal, assertCurrent, progress});
// capture/finish/assertSettled/provenance, actual typed-data contract bound below.

function snapshotMemoryFiles(state) {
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
    "/owned/git",
    "/owned/git/bin",
  ])
    create(path, "directory", 0o700);
  create("/owned/git/bin/git", "file", 0o755).bytes = Buffer.from(
    "RAM executable identity; never executed",
  );
  const facts = (node, options = {}) => {
    const numeric = (value) => (options.bigint === true ? value : Number(value));
    return {
      dev: numeric(1n),
      ino: numeric(node.ino),
      uid: numeric(7000n),
      gid: numeric(7000n),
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
      path,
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
    state.onHandle?.(handle);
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
      path,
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
    state.onHandle?.(handle);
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
        assert.equal(path, "/owned/git/bin/git");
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

function finiteSnapshotPorts(fileSystem, options) {
  // Reuse S1's finite external storage; manifest IO alone keeps the original C1 accepted gates.
  const ram = snapshotMemoryFiles({ events: [], onHandle: options.onHandle });
  assert.deepEqual(options.input ?? [], [], "C1 selected nonGit source is empty");
  const open = (path, flags, mode) => {
    if (!path.endsWith("/manifest.jsonl")) return ram.async.open(path, flags, mode);
    const pending = fileSystem.ports.open(path, flags, mode),
      record = fileSystem.state.files.get(path);
    assert.ok(record);
    assert.equal(ram.nodes.has(path), false);
    ram.nodes.set(path, {
      kind: "file",
      ino: record.ino,
      mode: 0o100600n,
      mtimeNs: 11n,
      ctimeNs: 11n,
      get bytes() {
        return record.bytes;
      },
    });
    return pending;
  };
  return { state: { ram, handles: ram.handles }, sync: ram.sync, ports: { ...ram.async, open } };
}

const artifactFacts = (fx, taskId, phase) =>
  fx.state.reports
    .filter((record) => record.taskId === taskId)
    .flatMap(({ text }) => {
      try {
        return [JSON.parse(text)];
      } catch {
        return [];
      }
    })
    .filter(
      (fact) => fact.source === "hunt-artifact" && (phase === undefined || fact.phase === phase),
    );
const identityFor = (taskId) => ({
  taskId,
  rootTaskId: taskId,
  parentTaskId: null,
  agentId: uuid(490),
  generation: 7,
  attempt: { logicalTaskId: taskId, ordinal: 0, previousTaskId: null, decisionId: null },
  intentId: null,
  semanticRoot: ROOT,
  sourceExecutionRoot: ROOT,
  ledger: { source: "committed-memory", throughSeq: 7, sourceComplete: true },
});
const retainedFile = (fx, taskId) => {
  const records = fx.artifactFiles(taskId);
  assert.equal(records.length, 1);
  return records[0];
};

test("DDD29 S1B direct A: actual artifact producer and original close proof", async () => {
  await withFixture({ artifactOnly: true }, async (fx) => {
    const { HuntArtifact } = await fx.load("core/src/ant/hunt-artifact.ts");
    const identity = identityFor(uuid(90)),
      artifact = new HuntArtifact("/owned/data", identity);
    fx.state.fileSystem.state.maxWrite = 31;
    fx.state.fileSystem.state.maxRead = 19;
    let guards = 0;
    await artifact.reserve(() => {
      guards++;
    });
    await artifact.append("original-stage", () => {
      guards++;
    });
    const record = fx.state.fileSystem.state.files.get(artifact.path);
    assert.ok(record);
    assert.equal(record.flags, "wx+");
    assert.ok(record.writes > 3);
    assert.ok(guards > 3);
    const originalClose = artifact.close(),
      observed = observe(originalClose);
    assert.equal(artifact.close(), originalClose);
    await until(() => record.closes === 1, "original native close acquired");
    assert.equal(observed.phase, "pending");
    assert.throws(() => artifact.assertSettled());
    assert.equal(artifact.provenance.firstCloseConfirmed, false);
    record.close.resolve();
    await originalClose;
    artifact.assertSettled();
    const proof = artifact.provenance;
    assert.equal(proof.offset, record.bytes.length);
    assert.equal(proof.sha256, hash(record.bytes));
    assert.equal(proof.descriptorAcquired, true);
    assert.equal(proof.firstCloseConfirmed, true);
    assert.equal(proof.recordComplete, true);
    assert.ok(record.syncs >= 2 && record.reads > 1);
    assert.equal(record.closes, 1);
    const lines = record.bytes
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 3);
    assert.equal(lines[0].kind, "header");
    assert.equal(lines[0].source, "hunt-artifact");
    assert.equal(lines[0].version, 1);
    assert.equal(lines[0].baselineComplete, false);
    assert.equal(lines[0].isolated, false);
    assert.equal(lines[1].phase, "original-stage");
    assert.equal(lines[2].phase, "close-requested");
    assert.equal(lines[2].sequence, 2);
    assert.throws(() => artifact.append("late-stage", () => {}));
    assert.throws(() => artifact.reserve(() => {}));
    assert.notEqual(new HuntArtifact("/owned/data", identity).dir, artifact.dir);
    let writeOffset = 0,
      readOffset = 0;
    for (const call of fx.state.fileSystem.state.calls.filter((item) => item.record === record)) {
      if (call.kind === "write") {
        assert.equal(call.position, writeOffset);
        writeOffset += call.bytesWritten;
      }
      if (call.kind === "read") {
        assert.equal(call.position, readOffset);
        readOffset += call.bytesRead;
      }
    }
    assert.equal(writeOffset, proof.offset);
    assert.equal(readOffset, proof.offset);
  });
});

test("DDD29 S1B NEW A: actual artifact producer, original root/child identity and completion gate", async () => {
  await withFixture({ autoClose: true, runtimeA: true }, async (fx) => {
    const workerRoot = fx.addTask(1),
      scoutRoot = fx.addTask(2),
      child = fx.addTask(3, workerRoot);
    const modelGates = new Map();
    for (const taskId of [workerRoot, scoutRoot]) {
      const gate = deferred();
      modelGates.set(taskId, { gate, original: observe(gate.promise) });
      fx.state.modelResults.set(taskId, gate);
    }
    let childDispatch;
    fx.state.testTail = async () => {
      const tails = [];
      if (fx.state.assertionFailure !== undefined) {
        for (const taskId of [child, workerRoot, scoutRoot]) {
          const original = fx.state.originalTasks.get(taskId)?.original;
          if (original !== undefined && !original.returned && !original.controller.signal.aborted)
            tails.push(
              fx.runtime.cancelHunt(taskId, "S1B failed assertion closes the original scene"),
            );
        }
      }
      for (const { gate, original } of modelGates.values())
        if (original.phase === "pending") gate.resolve(answer());
      tails.push(...[...fx.state.originalTasks.values()].map((entry) => entry.original.done));
      if (childDispatch !== undefined) tails.push(childDispatch);
      const settled = await Promise.allSettled(tails);
      const failures = settled
        .filter((entry) => entry.status === "rejected")
        .map((entry) => entry.reason);
      if (failures.length)
        throw new AggregateError(failures, "S1B original case tails failed", {
          cause: failures[0],
        });
    };
    fx.runtime.runWorkerHunt(workerRoot, ROOT, false, fx.plan);
    fx.runtime.runHunt(scoutRoot, ROOT);
    await Promise.all([fx.ready(workerRoot), fx.ready(scoutRoot)]);
    assert.equal(fx.state.workerCalls.length, 2);
    const parentExecutionRoot = fx.owner(workerRoot).captureExecutionRoot(workerRoot).executionRoot;
    const domain = fx.createWriteDomain(ROOT, [], "scout");
    fx.card(child).originalDelegation = {
      version: 1,
      intentId: uuid(403),
      parentTaskId: workerRoot,
      parentAgentId: fx.card(workerRoot).lease.agentId,
      parentGeneration: 7,
      task: "original accepted child",
      caste: "scout",
      kind: "other",
      turns: 2,
      workspaceRoot: ROOT,
      files: [],
      writeDomain: domain,
      permissionCeiling: "confirm",
    };
    fx.card(child).retryAttempt = {
      version: 1,
      logicalTaskId: uuid(83),
      previousTaskId: uuid(84),
      ordinal: 1,
      decisionId: uuid(404),
      agentId: fx.card(workerRoot).lease.agentId,
      generation: 7,
      reason: "preserve original failed result",
      methodChange: "use original declared source",
      requestFingerprint: "a".repeat(64),
    };
    fx.state.subtaskDeps.writeScope.declare(child, domain, [workerRoot]);
    fx.state.subtaskDeps.writeScope.reserve(child);
    const constructorCause = new Error("original constructor failure after retained artifact");
    fx.state.nextConstructorError = constructorCause;
    childDispatch = fx.dispatchChild(child, workerRoot, { kind: "other", writeDomain: domain });
    const childDone = observe(childDispatch);
    await childDispatch;
    const childOriginal = fx.state.originalTasks.get(child);
    assert.ok(childOriginal);
    await childOriginal.original.done;
    assert.equal(childDone.phase, "resolved");
    assert.equal(childOriginal.done.phase, "resolved");
    assert.equal(childOriginal.original.startup.failure, constructorCause);
    assert.equal(childOriginal.original.returned, true);
    assert.equal(childOriginal.owner.capture(child), undefined);
    const retired = fx.state.retirements.get(child);
    assert.equal(retired.taskId, child);
    assert.equal(retired.agentId, childOriginal.original.identity.agentId);
    assert.equal(retired.generation, 7);
    for (const taskId of [workerRoot, scoutRoot, child]) {
      const record = retainedFile(fx, taskId);
      const header = JSON.parse(record.bytes.toString("utf8").split("\n")[0]);
      const claim = fx.state.claims.find((entry) => entry.taskId === taskId);
      assert.equal(header.taskId, taskId);
      assert.equal(header.rootTaskId, taskId === child ? workerRoot : taskId);
      assert.equal(header.parentTaskId, taskId === child ? workerRoot : null);
      assert.equal(header.agentId, claim.agentId);
      assert.equal(header.generation, 7);
      assert.equal(header.semanticRoot, ROOT);
      assert.equal(header.sourceExecutionRoot, taskId === child ? parentExecutionRoot : ROOT);
      assert.equal(header.ledger.source, "committed-memory");
      assert.equal(header.ledger.throughSeq, 7);
      assert.equal(header.ledger.sourceComplete, true);
      assert.ok(record.path.startsWith("/owned/user/.codant/artifacts/" + taskId + ".g7."));
      assert.equal(header.artifactId, record.path.split("/").at(-2).split(".").at(-1));
      assert.equal(header.attempt.ordinal, taskId === child ? 1 : 0);
      assert.equal(header.attempt.logicalTaskId, taskId === child ? uuid(83) : taskId);
      assert.equal(header.attempt.previousTaskId, taskId === child ? uuid(84) : null);
      assert.equal(header.attempt.decisionId, taskId === child ? uuid(404) : null);
      assert.equal(header.intentId, taskId === child ? uuid(403) : null);
      const opens = fx.state.ioOwnerSnapshots.filter(
        (event) => event.taskId === taskId && event.kind === "open",
      );
      assert.equal(opens.length, 1);
      assert.ok(opens[0].original?.execution);
      assert.equal(opens[0].original.identity.agentId, claim.agentId);
      assert.equal(opens[0].resourceBindings, 1);
    }
    assert.equal(fx.state.workerCalls.filter((entry) => entry.taskId === child).length, 0);
    assert.equal(artifactFacts(fx, child, "native-close-confirmed").length, 1);
    for (const taskId of [workerRoot, scoutRoot])
      fx.state.modelResults.get(taskId).resolve(answer());
    await Promise.all(
      [workerRoot, scoutRoot].map((taskId) => fx.state.originalTasks.get(taskId).original.done),
    );
    for (const taskId of [workerRoot, scoutRoot]) {
      assert.equal(fx.card(taskId).status, "completed");
      assert.equal(fx.card(taskId).lease, undefined);
      assert.equal(fx.runtime.liveObservation(taskId).owned, false);
    }
    assert.equal(fx.state.gates.length, 2);
    assert.equal(fx.state.completionSnapshots.length, 2);
    for (const snapshot of fx.state.gates) {
      assert.equal(snapshot.original.sameRecord, true);
      assert.equal(snapshot.original.donePhase, "pending");
      assert.equal(snapshot.original.returned, false);
      assert.equal(snapshot.files.length, 1);
      assert.equal(snapshot.files[0].closed, false, "completion gate precedes finishArtifact");
      assert.equal(snapshot.files[0].closes, 0);
      for (const descendant of snapshot.descendants) {
        assert.equal(descendant.taskId, child);
        assert.equal(descendant.original, childOriginal.original);
        assert.equal(descendant.donePhase, "resolved");
        assert.equal(descendant.owned, false);
        assert.equal(descendant.lease, undefined);
      }
    }
    assert.equal(fx.state.gates.find((entry) => entry.taskId === workerRoot).descendants.length, 1);
    for (const snapshot of fx.state.completionSnapshots) {
      assert.equal(snapshot.original.sameRecord, true);
      assert.equal(
        snapshot.original.donePhase,
        "pending",
        "bus complete precedes its own TaskOwner.done",
      );
      assert.equal(snapshot.original.returned, false);
      assert.deepEqual(
        snapshot.privateHandles,
        [],
        "this task has no original RAM FD or Dir; the other root stays independent",
      );
      assert.equal(snapshot.files.length, 1);
      assert.equal(snapshot.files[0].closed, true);
      assert.equal(snapshot.files[0].closes, 1);
      const proof = snapshot.reports
        .map(({ text }) => {
          try {
            return JSON.parse(text);
          } catch {
            return undefined;
          }
        })
        .find(
          (fact) => fact?.source === "hunt-artifact" && fact.phase === "native-close-confirmed",
        );
      assert.ok(proof?.firstCloseConfirmed && proof.descriptorAcquired && proof.recordComplete);
      const record = retainedFile(fx, snapshot.taskId);
      assert.ok(record.syncs > 0 && record.reads > 0);
      assert.equal(proof.offset, record.bytes.length);
      assert.equal(proof.sha256, hash(record.bytes));
    }
    assert.equal(fx.card(child).status, "failed");
    assert.equal(fx.card(child).lease, undefined);
    await flush();
    const facts = fx.state.reports
      .filter(
        (entry) => entry.taskId === workerRoot && entry.command === "task.collaborationEvidence",
      )
      .map((entry) => JSON.parse(entry.text).fact);
    const accepted = facts.find(
      (fact) =>
        fact.kind === "accepted" && fact.category === "terminal" && fact.senderTaskId === child,
    );
    assert.ok(accepted);
    assert.equal(accepted.targetTaskId, workerRoot);
    assert.ok(
      facts.some(
        (fact) =>
          fact.kind === "receipt" &&
          fact.messageId === accepted.message.id &&
          fact.state === "recipient-unavailable",
      ),
    );
    assert.equal(fx.state.closedSourceCalls.length, 0);
  });
});

test("DDD29 S1B direct B: rejected original close preserves exact capability", async () => {
  await withFixture({ artifactOnly: true }, async (fx) => {
    const { HuntArtifact } = await fx.load("core/src/ant/hunt-artifact.ts");
    const artifact = new HuntArtifact("/owned/data", identityFor(uuid(91)));
    await artifact.reserve(() => {});
    const record = fx.state.fileSystem.state.files.get(artifact.path);
    const originalClose = artifact.close();
    await until(() => record.closes === 1, "first close pending");
    assert.equal(artifact.close(), originalClose);
    assert.throws(() => artifact.assertSettled());
    const cause = new Error("original native close rejected");
    record.close.reject(cause);
    await assert.rejects(originalClose, (error) => containsCause(error, cause));
    assert.equal(artifact.close(), originalClose);
    assert.throws(
      () => artifact.assertSettled(),
      (error) => containsCause(error, cause),
    );
    assert.equal(record.closes, 1);
    assert.equal(artifact.provenance.firstCloseConfirmed, false);
  });
});

test("DDD29 S1B NEW B late-close: original close retains the same owner", async () => {
  await withFixture({ runtimeB: true }, async (fx) => {
    const taskId = fx.addTask(10),
      result = deferred();
    fx.state.modelResults.set(taskId, result);
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId),
      callback = original.resources,
      done = observe(original.done);
    const model = observe(result.promise);
    fx.state.bTail = async () => {
      const cancellations = [];
      if (
        fx.state.assertionFailure !== undefined &&
        !original.returned &&
        !original.controller.signal.aborted
      )
        cancellations.push(fx.runtime.cancelHunt(taskId, "B assertion closes its original scene"));
      if (
        model.phase === "pending" &&
        fx.state.workerCalls.some((entry) => entry.taskId === taskId)
      )
        result.resolve(answer());
      await until(
        () => original.returned || fx.artifactFiles(taskId).some((record) => record.closes === 1),
        "original B close was accepted",
      );
      const sameFile = fx.artifactFiles(taskId)[0];
      if (sameFile?.closes === 1 && !sameFile.closed) sameFile.close.resolve();
      await original.done;
      await Promise.all(cancellations);
    };
    await fx.ready(taskId);
    await until(() => fx.state.workerCalls.length === 1, "actual root prepared");
    const record = retainedFile(fx, taskId);
    const beforeFinishTimers = new Set(fx.state.timers.keys());
    result.resolve(answer());
    await until(() => record.closes === 1, "actual original close pending");
    assert.equal(fx.original(taskId), original);
    assert.equal(done.phase, "pending");
    const finishTimers = [...fx.state.timers.keys()].filter(
      (key) => !beforeFinishTimers.has(key) && key.delay === 2000,
    );
    assert.equal(finishTimers.length, 1, "only this task's original finish timer is selected");
    const timer = finishTimers[0];
    assert.ok(timer);
    fx.fireTimer(timer);
    await until(
      () => original.returned,
      "bounded observation returns without replacing native close",
    );
    assert.equal(done.phase, "pending");
    assert.equal(fx.card(taskId).lease.agentId, original.identity.agentId);
    assert.equal(record.closes, 1);
    record.close.resolve();
    await until(() => done.phase === "resolved", "same original late close settles owner");
    assert.equal(fx.card(taskId).status, "failed");
    assert.equal(fx.original(taskId), undefined);
    assert.equal(original.resources, callback);
    assert.equal(record.closes, 1);
    assert.equal(fx.state.workerCalls.length, 1);
    assert.equal(fx.state.claims.length, 1);
    assert.equal(artifactFacts(fx, taskId, "native-close-confirmed").length, 1);
  });
});
for (const cancelPoint of ["before-open", "short-write"]) {
  test(`DDD29 S1B NEW B ${cancelPoint}: original cancellation retains manifest provenance`, async () => {
    await withFixture({ autoClose: true, runtimeB: true }, async (fx) => {
      const taskId = fx.addTask(cancelPoint === "before-open" ? 11 : 12);
      let ack,
        cancelPromise,
        cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        cancelPromise = fx.runtime.cancelHunt(taskId, "original finite cancellation");
        ack = observe(cancelPromise);
      };
      if (cancelPoint === "before-open") {
        const observeCall = fx.state.fileSystem.state.onCall;
        fx.state.fileSystem.state.onCall = (call) => {
          observeCall(call);
          if (call.kind === "mkdir" && call.path.includes(taskId + ".g7.")) cancel();
        };
      } else {
        fx.state.fileSystem.state.maxWrite = 13;
        fx.state.fileSystem.state.onAcceptedWrite = () => cancel();
      }
      fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
      const original = fx.original(taskId),
        callback = original.resources;
      fx.state.bTail = async () => {
        if (
          fx.state.assertionFailure !== undefined &&
          !original.returned &&
          !original.controller.signal.aborted
        )
          cancel();
        await original.done;
        if (cancelPromise !== undefined) await cancelPromise;
      };
      await until(
        () =>
          cancelled &&
          fx.card(taskId).status === "cancelled" &&
          !fx.runtime.liveObservation(taskId).owned,
        "original cancellation consumer",
      );
      assert.equal(ack.phase, "resolved");
      assert.equal(original.resources, callback);
      assert.equal(fx.state.workerCalls.length, 0);
      assert.equal(fx.state.workers.length, 0);
      assert.equal(fx.state.claims.length, 1);
      const phase =
        cancelPoint === "before-open" ? "no-descriptor-acquired" : "native-close-confirmed";
      const proofs = artifactFacts(fx, taskId, phase);
      assert.equal(proofs.length, 1);
      assert.equal(proofs[0].descriptorAcquired, cancelPoint === "short-write");
      assert.equal(proofs[0].firstCloseConfirmed, cancelPoint === "short-write");
      assert.equal(proofs[0].recordComplete, false);
      assert.equal(fx.state.snapshotFiles.state.ram.nodes.get(proofs[0].dir)?.kind, "directory");
      if (cancelPoint === "before-open") {
        assert.equal(fx.artifactFiles(taskId).length, 0);
        assert.equal(artifactFacts(fx, taskId, "native-close-confirmed").length, 0);
      } else {
        const record = retainedFile(fx, taskId);
        assert.equal(record.bytes.length, 13);
        assert.equal(record.bytes.includes(Buffer.from("\n")), false);
        assert.equal(record.closes, 1);
        assert.equal(proofs[0].offset, 13);
        assert.equal(proofs[0].sha256, hash(record.bytes));
      }
    });
  });
}
test("DDD29 S1B NEW B stat-failure: acquired FD closes while logical owner stays unknown", async () => {
  await withFixture({ autoClose: true, runtimeB: true }, async (fx) => {
    const taskId = fx.addTask(13),
      cause = new Error("original acquired FD stat failed");
    fx.state.fileSystem.state.failStat = cause;
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId),
      done = observe(original.done);
    fx.expectedUnconfirmed(taskId, cause);
    await original.businessDone;
    await until(() => original.returned, "partial acquired descriptor setup returned");
    const record = retainedFile(fx, taskId);
    assert.equal(record.closes, 1);
    assert.equal(record.closed, true);
    assert.equal(done.phase, "pending");
    assert.equal(fx.original(taskId), original);
    assert.ok(containsCause(original.startup.failure, cause));
    assert.equal(fx.card(taskId).lease.agentId, original.identity.agentId);
    assert.equal(fx.state.workerCalls.length, 0);
    const calls = fx.state.fileSystem.state.calls.length;
    fx.owner(taskId).settleResources();
    fx.owner(taskId).settleResources();
    assert.equal(fx.state.fileSystem.state.calls.length, calls);
    assert.equal(record.closes, 1);
  });
});
test("DDD29 S1B NEW B evidence-failure: refused original evidence retains the same capability", async () => {
  await withFixture({ autoClose: true, runtimeB: true }, async (fx) => {
    const taskId = fx.addTask(14),
      result = deferred(),
      cause = new Error("original close evidence refused");
    fx.state.modelResults.set(taskId, result);
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId),
      callback = original.resources,
      done = observe(original.done);
    fx.expectedUnconfirmed(taskId, cause, result);
    await fx.ready(taskId);
    await until(
      () => fx.state.workerCalls.length === 1,
      "prepared root before durable observation failure",
    );
    fx.state.evidencePhaseFailure = { phase: "native-close-confirmed", error: cause };
    result.resolve(answer());
    await until(() => original.returned, "original evidence failure returns business once");
    const record = retainedFile(fx, taskId);
    assert.equal(record.closed, true);
    assert.equal(record.closes, 1);
    assert.equal(done.phase, "pending");
    assert.equal(fx.original(taskId), original);
    assert.equal(original.resources, callback);
    assert.equal(fx.card(taskId).lease.agentId, original.identity.agentId);
    assert.equal(artifactFacts(fx, taskId, "native-close-confirmed").length, 0);
    assert.throws(
      () => original.resources(),
      (error) => containsCause(error, cause),
    );
    const attempts = fx.state.evidenceAttempts,
      calls = fx.state.fileSystem.state.calls.length;
    fx.state.evidencePhaseFailure = undefined;
    fx.owner(taskId).settleResources();
    fx.owner(taskId).settleResources();
    assert.equal(fx.state.evidenceAttempts, attempts);
    assert.equal(fx.state.fileSystem.state.calls.length, calls);
    assert.equal(fx.original(taskId), original);
    assert.equal(fx.state.workerCalls.length, 1);
  });
});
