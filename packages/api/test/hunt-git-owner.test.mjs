// DDD29 S2A independent TEST fixture. ROOT alone executes after the final safety/source gate.
// ROOT selects only the current Inventory groups; prior A-F bodies remain protected.
// No old green fixture is imported or modified. Native IO and cleanup remain denied.
// Real Artifact/Snapshot/namespace/Factory/TaskOwner and branded plans; MemoryWorker stands in for model work.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { constants as fsConstants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getSystemErrorMap, isDeepStrictEqual, promisify } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { deflateSync } from "node:zlib";

const sourceFreezeReady = true;
assert.equal(
  sourceFreezeReady,
  true,
  "S2A actual source freeze required before any compiler/source execution",
);
const sourcePins = {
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
  "core/src/ant/hunt-git-inputs.ts":
    "d8056d1e5904d72ac7dd8313e5d487d35104d274bfc600a61a38a07e5b71c762",
  "core/src/ant/hunt-git-inventory.ts":
    "20ec7ac08e2469910a24c5f943ccd55f1ecf370ac5dfabc40513d8baaa87c22e",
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
  "core/src/platform.ts": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
  "core/src/sandbox/command-rule-schema.ts":
    "891fa22cc45aa0704d8d5cc140e15c84aa456c39e147c4190c723eb3d20b24a8",
  "core/src/sandbox/git-metadata-policy.ts":
    "fe5ce48daa2a4ada995ad4605443165d376e146ea39bbc93975d030df4c003a3",
  "core/src/sandbox/sandbox-process-owner.ts":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
};
assert.equal(Object.keys(sourcePins).length, 134, "S2C SOURCE FREEZE REQUIRED");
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
const { z } = projectRequire("zod");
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
function finiteFileSystem(options = {}) {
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
    inventoryWrite: undefined,
    failStat: undefined,
    handles: new Set(),
    acquired: [],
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
    const allowed = ["/", "/.git", "/HEAD", "/owned"].includes(path) || path.startsWith("/owned/");
    assert.ok(allowed && !path.includes("\0"), "unknown product IO path DENY");
    assert.ok(Buffer.byteLength(path) <= 4096);
    assert.equal(posix.normalize(path), path);
    return path;
  };
  const readPath = (path) => {
    assert.equal(typeof path, "string");
    assert.ok(!path.includes("\0") && Buffer.byteLength(path) <= 4096);
    if (["/", "/.git", "/HEAD"].includes(path)) return withinFixture(path);
    assert.ok(path === "/owned" || path.startsWith("/owned/"));
    let depth = 0;
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") assert.ok(depth-- > 1, "RAM read cannot traverse above /owned");
      else depth++;
    }
    return withinFixture(posix.normalize(path));
  };
  const missing = (path, syscall = "lstat") =>
    Object.assign(new Error("finite original path is absent"), {
      code: "ENOENT",
      errno: -2,
      path,
      syscall,
    });
  const facts = (record, directory) => ({
    dev: record.dev ?? 1n,
    ino: record.ino,
    size: BigInt(directory ? 0 : record.bytes.length),
    mode: BigInt((directory ? 0o40000 : 0o100000) | (record.mode ?? (directory ? 0o700 : 0o600))),
    uid: 7000n,
    gid: 7000n,
    nlink: 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  });
  const originalPath = (path, syscall) => {
    if (options.ignoreFixture !== undefined) {
      log({ kind: "lookup", path, syscall });
      for (let parent = posix.dirname(path); parent !== "/"; parent = posix.dirname(parent))
        if (state.files.has(parent))
          throw Object.assign(new Error("finite actual ancestor is a file"), {
            code: "ENOTDIR",
            path,
            syscall,
          });
    }
    return (
      state.directories.get(path) ??
      state.files.get(path) ??
      (() => {
        throw missing(path, syscall);
      })()
    );
  };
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
        state.directories.set(path, {
          path,
          ino: ++state.nextInode,
          mode: options?.mode ?? 0o700,
        });
    },
    async lstat(path, options) {
      const key = readPath(path);
      assert.ok(options === undefined || options.bigint === true);
      const record = originalPath(key);
      log({ kind: "lstat", path, canonicalPath: key, record });
      const result = facts(record, state.directories.has(key));
      if (options?.bigint !== true)
        for (const key of ["dev", "ino", "size", "mode", "uid", "gid", "nlink"])
          result[key] = Number(result[key]);
      return result;
    },
    async realpath(path) {
      const key = readPath(path);
      originalPath(key);
      log({ kind: "realpath", path, canonicalPath: key });
      return key;
    },
    async open(path, flags, mode) {
      withinFixture(path);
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
      else assert.ok(["r", "wx", "wx+"].includes(flags));
      const exclusive = numeric
        ? (flags & (fsConstants.O_CREAT | fsConstants.O_EXCL)) ===
          (fsConstants.O_CREAT | fsConstants.O_EXCL)
        : flags.startsWith("wx");
      const writable = numeric
        ? (flags & (fsConstants.O_WRONLY | fsConstants.O_RDWR)) !== 0
        : flags !== "r";
      if (exclusive) assert.equal(state.files.has(path) || state.directories.has(path), false);
      const entity = exclusive
        ? {
            path,
            ino: ++state.nextInode,
            bytes: Buffer.alloc(0),
            mode: mode ?? 0o600,
          }
        : originalPath(path, "open");
      const record = {
        path,
        flags,
        get mode() {
          return (entity.entity ?? entity).mode;
        },
        ino: entity.ino,
        fd: ++state.nextFd,
        get bytes() {
          return entity.bytes;
        },
        set bytes(value) {
          entity.bytes = value;
        },
        cursor: 0,
        writes: 0,
        reads: 0,
        syncs: 0,
        closes: 0,
        close: deferred(),
        closed: false,
      };
      if (exclusive) {
        state.files.set(path, record);
        record.entity = entity;
      }
      state.handles.add(record);
      state.acquired.push(record);
      log({ kind: "open", path, flags, record });
      const handle = {
        get fd() {
          return record.closed ? -1 : record.fd;
        },
        async write(buffer, offset, length, position) {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          assert.equal(writable, true);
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
          log({
            kind: "write",
            path,
            buffer: written,
            bytesWritten,
            position: at,
            record,
          });
          state.onAcceptedWrite?.(record, written);
          if (options.inventoryFixture !== undefined) await state.inventoryWrite?.(record, written);
          return { bytesWritten, buffer };
        },
        async read(buffer, offset, length, position) {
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
          return facts(entity.entity ?? entity, state.directories.has(path));
        },
        async sync() {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          record.syncs++;
          log({ kind: "sync", path, record });
        },
        async chmod(mode) {
          assert.equal(record.closed, false);
          (entity.entity ?? entity).mode = mode;
        },
        close() {
          record.closes++;
          assert.equal(record.closes, 1, "first native close is the one original capability");
          log({ kind: "close", path, record, promise: record.close.promise });
          void record.close.promise.then(
            () => {
              record.closed = true;
              state.handles.delete(record);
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
    async opendir(path, options) {
      withinFixture(path);
      assert.ok(state.directories.has(path));
      assert.ok(options === undefined || options.encoding === "buffer");
      const names = [...state.directories.keys(), ...state.files.keys()]
        .filter((entry) => entry !== path && posix.dirname(entry) === path)
        .map((entry) => posix.basename(entry))
        .sort();
      const record = { path, closes: 0, closed: false, close: deferred() };
      state.handles.add(record);
      state.acquired.push(record);
      let offset = 0;
      const handle = {
        async read() {
          assert.equal(record.closed, false);
          return offset === names.length
            ? null
            : {
                name:
                  options?.encoding === "buffer" ? Buffer.from(names[offset++]) : names[offset++],
              };
        },
        close() {
          assert.equal(++record.closes, 1);
          void record.close.promise.then(() => {
            record.closed = true;
            state.handles.delete(record);
          });
          if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
          return record.close.promise;
        },
      };
      return handle;
    },
    readlink: denied("fixture has no symlink"),
    symlink: denied("fixture has no symlink"),
    access: denied("unselected async executable lookup"),
    readFile: async (path) => Buffer.from(originalPath(readPath(path)).bytes),
    mkdtemp: denied("unselected repository temporary root"),
    unlink: denied("no fixture deletion"),
    rmdir: denied("no fixture deletion"),
  };
  return { state, ports, withinFixture, readPath, originalPath, facts };
}
function frozenSourceCode() {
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
    for (const [name, pin] of Object.entries(sourcePins)) {
      const url = new URL(name, packageRoot),
        bytes = readFileSync(url);
      assert.ok(bytes.length > 0 && bytes.length <= 128 * 1024);
      assert.equal(hash(bytes), pin);
      const result = ts.transpileModule(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
        fileName: url.pathname,
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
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
const code = frozenSourceCode();
const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const ROOT = "/owned/project";
function observe(promise) {
  const state = {
    promise,
    phase: "pending",
    value: undefined,
    error: undefined,
  };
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
  const fileSystem = finiteFileSystem(options);
  const gitFiles = finiteGitFiles(fileSystem, options);
  const processes = finiteChildPorts(options, gitFiles);
  const state = {
    events: [],
    fileSystem,
    gitFiles,
    processes,
    gitOwnerSnapshots: [],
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
    modelEntered: new Map(),
    modelObserved: new Map(),
    actions: new Map(),
    busObservers: new Set(),
  };
  fileSystem.state.autoClose = options.autoClose !== false;
  processes.onSpawn = (child) =>
    state.gitOwnerSnapshots.push({
      child,
      originals: [...state.owners].map(([taskId, owner]) => ({
        taskId,
        original: owner.capture(taskId),
        bindings: state.resourceBindings.filter((entry) => entry.taskId === taskId).length,
      })),
    });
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
    files: fileSystem.state.acquired
      .filter((record) => record.path.includes(taskId + ".g7."))
      .map((record) => ({
        path: record.path,
        closed: record.closed,
        closes: record.closes,
      })),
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
      console: {
        log: denied("product console"),
        error: denied("product console"),
      },
      process: Object.freeze({
        platform: "linux",
        arch: "x64",
        pid: 700,
        getuid: () => 7000,
        geteuid: () => 7000,
        getgid: () => 7000,
        env: Object.freeze({
          PATH: "relative:/owned/project/bin:/owned/git/bin",
          HOME: "/owned/user",
          GIT_DIR: "/untrusted/.git",
          GIT_WORK_TREE: "/untrusted",
          GIT_INDEX_FILE: "/untrusted/index",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: "/untrusted/hooks",
          GIT_ASKPASS: "/untrusted/askpass",
          LD_PRELOAD: "/untrusted/preload",
          NODE_OPTIONS: "untrusted",
          CODANT_TEST_SECRET: "finite-secret-never-forwarded",
        }),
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
    spawn: processes.spawn,
    spawnSync: denied("product child spawnSync"),
  });
  synthetic("node:module", {
    createRequire: () =>
      Object.assign(denied("checker require"), {
        resolve: denied("checker module resolve"),
      }),
  });
  synthetic("which", { default: denied("checker executable lookup") });
  synthetic("node:fs", gitFiles.ports);
  synthetic("node:fs/promises", {
    ...fileSystem.ports,
    stat: fileSystem.ports.lstat,
  });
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
    ["hunt-git-inputs", ["HuntGitInputs"]],
    ["hunt-git-inventory", ["HuntGitInventory"]],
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
    permissionCeilingForTask: () => "confirm",
    subscribe: (_taskId, listener) => {
      state.busObservers.add(listener);
      return { unsubscribe: () => state.busObservers.delete(listener) };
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
    taskGet: (taskId) => ({ task: card(taskId), lease: card(taskId).lease }),
    executionSnapshot: (taskId) => ({
      status: card(taskId).status,
      lease: card(taskId).lease,
      execution: control(taskId),
    }),
    executionControl: (taskId) => control(taskId),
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
      state.completionSnapshots.push(closureSnapshot(taskId));
      const value = card(taskId);
      value.status = "completed";
      delete value.lease;
      state.events.push(["complete", taskId, agentId, generation]);
    },
    requestCancel: (taskId, reason) => {
      control(taskId).cancel = { reason };
      state.events.push(["requestCancel", taskId]);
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
      return {
        history: [],
        observations: new WeakMap(),
        persistHistory: async () => {},
      };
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
    HuntGitInputs: selectedAnt.HuntGitInputs,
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
  synthetic(id("api/src/scout-subtask-budget.ts"), {
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Opaque external budget port; no reservation or dispatch is implemented here.
    ScoutSubtaskBudget: class {},
  });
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
        state.gates.push(closureSnapshot(_taskId));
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
            original.startup?.failure ?? new Error("original Task closed before model admission"),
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
  const { GitMetadataPolicy } = await load("core/src/sandbox/git-metadata-policy.ts");
  const metadataReadFiles = options.metadataReadFiles;
  const assertMetadataConfig = () => {
    assert.equal(options.metadataReadFiles, metadataReadFiles);
    assert.equal(Object.isFrozen(metadataReadFiles), true);
    assert.deepEqual(metadataReadFiles, ["/owned/user/.config/git/ignore"]);
  };
  if (metadataReadFiles !== undefined) assertMetadataConfig();
  const gitMetadataPolicy =
    metadataReadFiles === undefined
      ? undefined
      : new GitMetadataPolicy(metadataReadFiles, "/owned/user/config.toml", assertMetadataConfig);
  const plan = HuntAcceptedTaskPlan.accept(
    {
      title: "finite S2A answer",
      real: true,
      cwd: ROOT,
      deliverable: "answer",
    },
    "confirm",
  );
  const modelClient = Object.freeze({
    beginForeground: () => ({ attach() {}, release() {} }),
    complete: denied("native model"),
    stream: denied("native model"),
    readHuntCheckConfig: async () => ({
      configSource: "/owned/user/checks.toml",
      huntChecks: [],
    }),
  });
  const runtime = (state.runtime = new ScoutRuntime({
    bus,
    modelClient,
    budgetOwner: budget,
    taskHistory: history,
    hooks,
    ...(registry === undefined ? {} : { registry }),
    ...(gitMetadataPolicy === undefined ? {} : { gitMetadataPolicy }),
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

  return {
    state,
    bus,
    card,
    control,
    addTask,
    runtime,
    dispatchChild,
    registryEntries,
    owner: (taskId) => state.owners.get(taskId),
    original: (taskId) => state.owners.get(taskId)?.capture(taskId),
    load,
    history,
    budget,
    plan,
    ready: (taskId) => state.modelEntered.get(taskId).promise,
    artifactFiles,
    BusStorageError,
    BusError,
    fireTimer(key) {
      assert.ok(state.timers.has(key));
      state.timers.delete(key);
      return key.fn();
    },
    async finishMemory() {
      // No runtime stop/drain, IO, timer invocation or destructive cleanup.
      // Unknown originals remain honestly unknown in the fixture's observed facts.
      await flush();
      assert.equal(fileSystem.state.handles.size, 0, "original RAM FD/Dir handles closed");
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

const until = async (predicate, label) => {
  for (let i = 0; i < 16384; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("finite microtask boundary: " + label);
};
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
const retainedFile = (fx, taskId) => {
  const records = fx
    .artifactFiles(taskId)
    .filter((record) => posix.basename(record.path) === "manifest.jsonl");
  assert.equal(records.length, 1);
  return records[0];
};

// Only S2A NEW A/B bodies follow; S1B bodies were not copied or imported.

function finiteGitFiles(fileSystem, options) {
  const { state, withinFixture, readPath, originalPath, facts } = fileSystem;
  const executable = "/owned/git/bin/git",
    calls = [],
    objects = new Map();
  const directory = (path) => {
    withinFixture(path);
    if (state.directories.has(path)) return;
    directory(posix.dirname(path));
    state.directories.set(path, { path, ino: ++state.nextInode, mode: 0o700 });
  };
  const file = (path, bytes, mode = 0o600) => {
    withinFixture(path);
    directory(posix.dirname(path));
    const current = state.files.get(path);
    if (current !== undefined) {
      current.bytes = Buffer.from(bytes);
      return current;
    }
    const record = {
      path,
      ino: ++state.nextInode,
      mode,
      bytes: Buffer.from(bytes),
    };
    state.files.set(path, record);
    return record;
  };
  const object = (type, body, objectDirectory) => {
    const raw = Buffer.concat([Buffer.from(type + " " + body.length + "\0"), body]);
    const oid = createHash("sha1").update(raw).digest("hex");
    const value = {
      oid,
      type,
      body: Buffer.from(body),
      raw,
      compressed: deflateSync(raw),
    };
    objects.set(oid, value);
    if (objectDirectory !== undefined)
      file(posix.join(objectDirectory, oid.slice(0, 2), oid.slice(2)), value.compressed);
    return value;
  };
  const tree = object("tree", Buffer.alloc(0));
  const commit = object(
    "commit",
    Buffer.from(
      "tree " +
        tree.oid +
        "\nauthor Fixture <fixture@invalid> 1 +0000\ncommitter Fixture <fixture@invalid> 1 +0000\n\nS2A empty baseline\n",
    ),
  );
  const indexBody = Buffer.alloc(12);
  indexBody.write("DIRC");
  indexBody.writeUInt32BE(2, 4);
  const index = Buffer.concat([indexBody, createHash("sha1").update(indexBody).digest()]);
  const configuration = Buffer.from(
    "[core]\nrepositoryformatversion = 0\nbare = false\nfilemode = true\n" +
      (options.ignoreFixture === undefined
        ? ""
        : "excludesfile = " + JSON.stringify(options.ignoreFixture.global) + "\n"),
  );
  if (options.missingGit !== true)
    file(executable, Buffer.from("RAM trusted git; process transport only"), 0o755);
  if (options.repository === true) {
    const git = (options.ignoreFixture?.repositoryRoot ?? ROOT) + "/.git";
    for (const path of [
      git,
      git + "/objects",
      git + "/objects/info",
      git + "/objects/pack",
      git + "/refs/heads",
      git + "/refs/tags",
    ])
      directory(path);
    file(git + "/config", configuration);
    file(git + "/HEAD", Buffer.from("ref: refs/heads/main\n"));
    file(git + "/index", index);
    if (options.noHead !== true) file(git + "/refs/heads/main", Buffer.from(commit.oid + "\n"));
    for (const value of [tree, commit])
      file(posix.join(git, "objects", value.oid.slice(0, 2), value.oid.slice(2)), value.compressed);
  }
  const recordFor = (path) => {
    return originalPath(readPath(path));
  };
  const realpath = (path) => {
    const key = readPath(path);
    originalPath(key);
    calls.push({ kind: "realpath", path, canonicalPath: key });
    return key;
  };
  const lstatSync = (path, params) => {
    const key = readPath(path),
      record = originalPath(key),
      result = facts(record.entity ?? record, state.directories.has(key));
    calls.push({ kind: "lstat", path, canonicalPath: key, params });
    if (params?.bigint !== true)
      for (const key of ["dev", "ino", "size", "mode", "uid", "gid", "nlink"])
        result[key] = Number(result[key]);
    return result;
  };
  const callbackRealpath = (path, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    assert.equal(typeof done, "function");
    try {
      done(null, realpath(path));
    } catch (cause) {
      done(cause);
    }
  };
  callbackRealpath.native = callbackRealpath;
  return {
    files: state.files,
    calls,
    executable,
    tree,
    commit,
    index,
    configuration,
    repositoryRoot: options.ignoreFixture?.repositoryRoot ?? ROOT,
    objects,
    directory,
    file,
    object,
    ports: {
      constants: fsConstants,
      lstatSync,
      statSync: lstatSync,
      realpath: callbackRealpath,
      realpathSync: Object.assign(realpath, { native: realpath }),
      readlinkSync: denied("RAM fixture has no symlinks"),
      accessSync(path, mode) {
        assert.equal(path, executable);
        assert.equal(mode, fsConstants.X_OK);
        recordFor(path);
        calls.push({ kind: "access", path, mode });
      },
    },
  };
}

function finiteChildPorts(options, gitFiles) {
  const transport = { calls: [], children: [], onSpawn: undefined };
  const equal = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);
  const owned = (path) => {
    assert.ok(
      typeof path === "string" && path.startsWith("/owned/") && posix.normalize(path) === path,
    );
    return path;
  };
  const response = (call, input) => {
    const { args, settings } = call,
      env = settings.env;
    let tail, family;
    const variants = [
      [
        "candidate",
        [
          ...fixedPrefix,
          "--no-replace-objects",
          "-c",
          "gc.auto=0",
          "-c",
          "maintenance.auto=false",
          "-c",
          "apply.ignorewhitespace=false",
        ],
      ],
      [
        "execution",
        [
          ...fixedPrefix,
          "--no-replace-objects",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "gc.auto=0",
          "-c",
          "maintenance.auto=false",
        ],
      ],
      ["objects", [...fixedPrefix, "--no-replace-objects"]],
      ["selection-input", fixedPrefix.filter((arg) => arg !== "--literal-pathspecs")],
      ["base", fixedPrefix],
    ];
    for (const [name, prefix] of variants)
      if (equal(args.slice(0, prefix.length), prefix)) {
        family = name;
        tail = args.slice(prefix.length);
        break;
      }
    assert.ok(tail, "fixed host prefix is required; RAM argv=" + JSON.stringify(args));
    const selectionInput = family === "selection-input";
    let selectionExcludes;
    if (tail[0] === "-c" && tail[1]?.startsWith("core.excludesFile=")) {
      const excludes = tail[1].slice("core.excludesFile=".length);
      selectionExcludes = excludes;
      owned(excludes);
      assert.deepEqual(tail.slice(2, 6), [
        "-c",
        "core.ignoreCase=false",
        "-c",
        "core.precomposeUnicode=false",
      ]);
      tail = tail.slice(6);
      family = "selection";
    }
    if (selectionInput) {
      assert.equal(family, "selection");
      assert.deepEqual(
        tail,
        ["check-ignore", "--no-index", "--verbose", "--non-matching", "-z", "--stdin"],
        "only actual selection stdin producer may omit literal pathspecs; RAM argv=" +
          JSON.stringify(args),
      );
    }
    for (const key of [
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
      "GIT_ASKPASS",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "CODANT_TEST_SECRET",
    ])
      assert.equal(env[key], undefined);
    const base = {
      PATH: "relative:/owned/project/bin:/owned/git/bin",
      HOME: "/owned/user",
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
    };
    for (const [key, value] of Object.entries(base)) assert.equal(env[key], value);
    const extras = [
      "GIT_CEILING_DIRECTORIES",
      "GIT_DIR",
      "GIT_COMMON_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_NO_REPLACE_OBJECTS",
      ...(["execution", "candidate"].includes(family)
        ? [
            "GIT_AUTHOR_NAME",
            "GIT_COMMITTER_NAME",
            "GIT_AUTHOR_EMAIL",
            "GIT_COMMITTER_EMAIL",
            "GIT_AUTHOR_DATE",
            "GIT_COMMITTER_DATE",
          ]
        : []),
    ];
    for (const key of Object.keys(env))
      assert.ok(
        Object.hasOwn(base, key) || extras.includes(key),
        "unknown process environment key " + key,
      );
    for (const key of extras.filter(
      (key) =>
        key !== "GIT_NO_REPLACE_OBJECTS" &&
        !key.startsWith("GIT_AUTHOR") &&
        !key.startsWith("GIT_COMMITTER"),
    ))
      if (env[key] !== undefined) owned(env[key]);
    owned(settings.cwd);
    assert.notEqual(settings.cwd, ROOT, "all Git consumers use original parser/view/backend cwd");
    const owner =
      /^(\/owned\/(?:data|user\/\.codant)\/artifacts\/[0-9a-f-]{36}\.g7\.[0-9a-f-]{36})(?:\/|$)/u.exec(
        settings.cwd,
      )?.[1];
    assert.ok(
      owner && gitFiles.files.has(owner + "/manifest.jsonl"),
      "same actual Artifact writer must precede native IO",
    );
    if (family === "selection") {
      assert.equal(
        selectionExcludes,
        owner + "/baseline/git-read-view/common/codant-excludes/global-ignore",
      );
      if (!gitFiles.files.has(selectionExcludes) && options.ignoreFixture === undefined) {
        const proof = gitFiles.files
          .get(owner + "/manifest.jsonl")
          .bytes.toString("utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line).data)
          .find(
            (data) =>
              data?.kind === "git-metadata-input" &&
              data.purpose === "excludes" &&
              data.path === "/owned/user/.config/git/ignore" &&
              data.privatePath === "common/codant-excludes/global-ignore",
          );
        assert.ok(proof, "missing private excludes requires same-owner original metadata proof");
        assert.equal(proof.state, "absent");
        assert.equal(proof.bytes, 0);
        assert.equal(proof.sha256, null);
        assert.equal(proof.resourcesClosed, true);
        assert.equal(proof.ramOnly, true);
        assert.ok(
          proof.negative.some((item) => item.path === proof.path && item.code === "ENOENT"),
        );
        for (const path of [proof.path, selectionExcludes])
          assert.throws(() => gitFiles.ports.lstatSync(path), {
            code: "ENOENT",
          });
      }
    }
    for (const key of [
      "GIT_DIR",
      "GIT_COMMON_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_CEILING_DIRECTORIES",
    ])
      if (env[key] !== undefined)
        assert.ok(
          env[key] === owner || env[key].startsWith(owner + "/"),
          "cross-artifact environment DENY",
        );
    if (["execution", "candidate"].includes(family)) {
      assert.equal(settings.cwd, env.GIT_COMMON_DIR);
      assert.equal(env.GIT_DIR, env.GIT_COMMON_DIR);
      const root = family === "execution" ? owner + "/execution.git" : owner + "/candidate/git";
      assert.equal(env.GIT_COMMON_DIR, root);
      assert.equal(
        env.GIT_WORK_TREE,
        family === "execution" ? owner + "/execution" : owner + "/candidate/tree",
      );
      const artifactId = owner.slice(owner.lastIndexOf(".") + 1);
      const indexes =
        family === "execution"
          ? [root + "/snapshot.index", root + "/worktrees/" + artifactId + "/index"]
          : ["base", "ours", "theirs", "candidate"].map(
              (name) => owner + "/candidate/" + name + ".index",
            );
      assert.ok(indexes.includes(env.GIT_INDEX_FILE));
    } else if (env.GIT_WORK_TREE !== undefined) {
      const root = owner + "/baseline/git-read-view";
      const worktree = root + "/worktree";
      const sourcePrefix = posix.relative(gitFiles.repositoryRoot, ROOT);
      assert.ok(
        sourcePrefix === "" || (options.ignoreFixture !== undefined && sourcePrefix === "project"),
      );
      const metadataCwd = family === "base" && env.GIT_OBJECT_DIRECTORY !== undefined;
      assert.equal(
        settings.cwd,
        metadataCwd && sourcePrefix !== "" ? worktree + "/" + sourcePrefix : worktree,
      );
      assert.equal(env.GIT_WORK_TREE, worktree);
      assert.ok(
        env.GIT_DIR === root + "/common" ||
          (posix.dirname(posix.dirname(env.GIT_DIR)) === root + "/common" &&
            posix.basename(posix.dirname(env.GIT_DIR)) === "worktrees"),
      );
      assert.equal(env.GIT_INDEX_FILE, env.GIT_DIR + "/index");
      if (env.GIT_COMMON_DIR !== undefined) assert.equal(env.GIT_COMMON_DIR, root + "/common");
      if (env.GIT_OBJECT_DIRECTORY !== undefined)
        assert.equal(env.GIT_OBJECT_DIRECTORY, root + "/common/objects");
      assert.equal(env.GIT_CEILING_DIRECTORIES, worktree);
    } else {
      assert.equal(settings.cwd, owner + "/baseline/config-parser");
      assert.equal(env.GIT_CEILING_DIRECTORIES, owner + "/baseline");
    }
    let purpose,
      stdout = Buffer.alloc(0),
      code = 0;
    const text = (value) => Buffer.from(value);
    const objectAt = (oid) => {
      const value = gitFiles.objects.get(oid);
      assert.ok(value, "unknown RAM object OID " + oid);
      const pending = [
          env.GIT_OBJECT_DIRECTORY ?? posix.join(env.GIT_COMMON_DIR ?? env.GIT_DIR, "objects"),
        ],
        seen = new Set();
      while (pending.length > 0) {
        const directory = owned(pending.shift());
        assert.ok(directory.startsWith(owner + "/"), "object directory must retain same RAM owner");
        if (seen.has(directory)) continue;
        seen.add(directory);
        assert.ok(seen.size <= 8);
        const file = gitFiles.files.get(posix.join(directory, oid.slice(0, 2), oid.slice(2)));
        if (file !== undefined) {
          assert.ok(file.bytes.equals(value.compressed));
          return value;
        }
        const alternates = gitFiles.files.get(posix.join(directory, "info/alternates"));
        if (alternates !== undefined)
          for (const line of alternates.bytes.toString("utf8").split("\n")) {
            if (line === "") continue;
            let target;
            if (line.startsWith('"')) {
              assert.equal(directory, owner + "/execution.git/objects");
              target = owner + "/baseline/git-read-view/common/objects";
              assert.equal(
                line,
                '"' + target + '"',
                "only the fixed ASCII bootstrap quote is selected",
              );
            } else {
              const view = owner + "/baseline/git-read-view";
              const store = gitFiles.files
                .get(owner + "/manifest.jsonl")
                .bytes.toString("utf8")
                .trimEnd()
                .split("\n")
                .map((record) => JSON.parse(record).data)
                .find((data) => data?.kind === "git-object-store-retained");
              const root = store?.roots.find(
                (item) => posix.join(view, item.privatePath) === directory,
              );
              assert.ok(
                root && root.alternatesPresent,
                "private alternates lack original store root",
              );
              assert.ok(root.alternates.some((path) => posix.join(view, path) === line));
              target = line;
            }
            assert.equal(posix.resolve(target), target);
            assert.ok(target.startsWith(owner + "/"));
            pending.push(target);
          }
      }
      deny(
        "object lacks same-repository RAM bytes " + JSON.stringify({ oid, directories: [...seen] }),
      );
    };
    const head = () => {
      const directory = env.GIT_DIR,
        raw = gitFiles.files.get(posix.join(directory, "HEAD"))?.bytes;
      assert.ok(raw, "real private HEAD exists");
      const value = raw.toString("utf8").trim();
      if (!value.startsWith("ref: ")) return { reference: undefined, oid: value };
      const reference = value.slice(5),
        common = env.GIT_COMMON_DIR ?? directory;
      const fact = gitFiles.files.get(posix.join(common, reference));
      return { reference, oid: fact?.bytes.toString("utf8").trim() };
    };
    const emptyInput = () => assert.equal(input.length, 0);
    if (equal(tail, ["--version"])) {
      purpose = "version";
      emptyInput();
      stdout = text("git version 2.55.0\n");
    } else if (tail[0] === "check-ref-format") {
      assert.ok(tail.length === 2 || (tail.length === 3 && tail[1] === "--allow-onelevel"));
      const name = tail.at(-1);
      assert.ok(["HEAD", "refs/heads/main"].includes(name));
      emptyInput();
      purpose = "refname";
    } else if (tail[0] === "config") {
      assert.deepEqual(tail.slice(0, 5), ["config", "--no-includes", "--file", "-", "--null"]);
      const body = input.toString("utf8");
      assert.equal(text(body).equals(input), true);
      if (tail.at(-1) === "codantcaptured.path") {
        assert.equal(gitFiles.configuration.includes(Buffer.from("[include")), false);
        deny("unselected include path interpolation has no exact fixture config source");
      }
      const configProofs = gitFiles.files
        .get(owner + "/manifest.jsonl")
        .bytes.toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
        .map((record) => record.data)
        .filter((data) => data?.kind === "git-config-input" && data.resourcesClosed === true);
      const captured = configProofs.some((proof) =>
        proof.present === false
          ? input.length === 0 && proof.bytes === 0
          : proof.bytes === input.length &&
            proof.sha256 === hash(input) &&
            gitFiles.files.get(proof.origin)?.bytes.equals(input),
      );
      const capturedPath =
        options.ignoreFixture !== undefined &&
        equal(tail.slice(5), ["--type=path", "--get", "codantcaptured.value"]) &&
        configProofs.some((proof) => {
          const raw = gitFiles.files.get(proof.origin)?.bytes.toString("utf8");
          const value = raw && /^\s*excludesfile\s*=\s*(.+)$/imu.exec(raw)?.[1]?.trim();
          return (
            value !== undefined &&
            input.equals(Buffer.from("[codantcaptured]\nvalue = " + value + "\n"))
          );
        });
      const scalar = [
        Buffer.from("[codantcaptured]\nvalue\n"),
        Buffer.from('[codantcaptured]\nvalue = "true"\n'),
        Buffer.from('[codantcaptured]\nvalue = "false"\n'),
      ].some((value) => value.equals(input));
      const defaultIgnore =
        input.equals(Buffer.from('[codantcaptured]\nvalue = "~/.config/git/ignore"\n')) &&
        equal(tail.slice(5), ["--type=path", "--get", "codantcaptured.value"]);
      if (defaultIgnore) {
        assert.ok(configProofs.some((proof) => proof.present === true));
        for (const proof of configProofs.filter((proof) => proof.present === true)) {
          const original = gitFiles.files.get(proof.origin)?.bytes;
          assert.ok(original && original.length === proof.bytes && hash(original) === proof.sha256);
          assert.equal(/^\s*excludesfile\s*=/imu.test(original.toString("utf8")), false);
        }
      }
      assert.ok(
        captured || scalar || defaultIgnore || capturedPath,
        "stdin must be exact same-context captured config or fixed scalar input",
      );
      const rows = [];
      let section;
      for (const line of body.split("\n")) {
        if (line.trim() === "" || line.trim().startsWith("#")) continue;
        const group = /^\[([a-z]+)\]$/.exec(line.trim());
        if (group) {
          section = group[1];
          assert.ok(["core", "extensions", "codantcaptured"].includes(section));
          continue;
        }
        const entry = /^\s*([a-zA-Z]+)(?:\s*=\s*(.*))?\s*$/.exec(line);
        assert.ok(entry && section);
        const value = entry[2]?.trim() ?? null;
        rows.push([
          section + "." + entry[1].toLowerCase(),
          value?.startsWith('"') ? JSON.parse(value) : value,
        ]);
      }
      if (tail[5] === "--get-regexp") {
        assert.equal(tail.length, 7);
        assert.equal(
          tail[6],
          "^(core\\.(repositoryformatversion|bare|worktree|ignorecase|precomposeunicode|excludesfile|filemode|symlinks)|extensions\\..*|include\\.path|includeif\\..*\\.path|remote\\..*\\.url)$",
        );
        purpose = "config-rows";
        stdout = text(rows.map(([key, value]) => key + "\n" + (value ?? "") + "\0").join(""));
        code = rows.length === 0 ? 1 : 0;
      } else {
        assert.ok(["--type=int", "--type=bool", "--type=path"].includes(tail[5]));
        assert.ok(["--get", "--get-all"].includes(tail[6]));
        assert.equal(tail.length, 8);
        const values = rows.filter(([key]) => key === tail[7]).map(([, value]) => value ?? "true");
        purpose = "config-" + tail[5].slice(7) + "-" + tail[7];
        assert.ok(
          [
            "core.repositoryformatversion",
            "extensions.worktreeconfig",
            "core.bare",
            "codantcaptured.value",
          ].includes(tail[7]),
        );
        stdout = text(
          values
            .map((value) => (defaultIgnore ? env.HOME + "/.config/git/ignore" : value) + "\0")
            .join(""),
        );
        code = values.length === 0 ? 1 : 0;
      }
    } else {
      const explicit = tail[0]?.startsWith("--git-dir=") ? tail[0].slice(10) : undefined;
      if (explicit !== undefined) {
        assert.equal(family, "execution");
        assert.equal(
          explicit,
          owner + "/execution.git/worktrees/" + owner.slice(owner.lastIndexOf(".") + 1),
        );
        tail = tail.slice(1);
      }
      const current =
        explicit === undefined
          ? head
          : () => {
              const raw = gitFiles.files
                .get(posix.join(explicit, "HEAD"))
                ?.bytes.toString("utf8")
                .trim();
              assert.ok(raw);
              return { oid: raw, reference: undefined };
            };
      if (equal(tail, ["rev-parse", "--show-object-format=storage"])) {
        purpose = "storage";
        emptyInput();
        stdout = text("sha1\n");
      } else if (equal(tail, ["rev-parse", "--show-ref-format"])) {
        purpose = "backend";
        emptyInput();
        stdout = text("files\n");
      } else if (
        equal(tail, ["rev-parse", "--show-toplevel"]) ||
        equal(tail, ["rev-parse", "--path-format=absolute", "--show-toplevel"])
      ) {
        purpose = "worktree";
        emptyInput();
        stdout = text(env.GIT_WORK_TREE + "\n");
      } else if (equal(tail, ["rev-parse", "--show-prefix"])) {
        purpose = "prefix";
        emptyInput();
        stdout = text("\n");
      } else if (equal(tail, ["rev-parse", "--path-format=absolute", "--absolute-git-dir"])) {
        purpose = "linked-gitdir";
        emptyInput();
        stdout = text(explicit + "\n");
      } else if (equal(tail, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) {
        purpose = "linked-common";
        emptyInput();
        stdout = text(env.GIT_COMMON_DIR + "\n");
      } else if (tail[0] === "symbolic-ref") {
        assert.ok(
          equal(tail, ["symbolic-ref", "--quiet", "HEAD"]) ||
            equal(tail, ["symbolic-ref", "--quiet", "--no-recurse", "HEAD"]) ||
            equal(tail, ["symbolic-ref", "--quiet", "--no-recurse", "refs/heads/main"]),
        );
        purpose = tail.includes("--no-recurse") ? "symbolic-one" : "symbolic-final";
        emptyInput();
        const value = tail.at(-1) === "HEAD" ? current() : { reference: undefined };
        stdout = value.reference === undefined ? Buffer.alloc(0) : text(value.reference + "\n");
        code = value.reference === undefined ? 1 : 0;
        if (options.refError && tail.at(-1) === "refs/heads/main")
          return {
            purpose,
            code: 128,
            stdout: Buffer.alloc(0),
            stderr: text("original ref lookup error\n"),
          };
      } else if (
        equal(tail, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD"]) ||
        equal(tail, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"]) ||
        equal(tail, ["rev-parse", "--verify", "HEAD"])
      ) {
        purpose = "head-oid";
        emptyInput();
        const value = current().oid;
        code = value === undefined ? 1 : 0;
        stdout = value === undefined ? Buffer.alloc(0) : text(value + "\n");
      } else if (equal(tail, ["cat-file", "--batch-check"])) {
        purpose = "object-types";
        assert.ok(input.length > 0 && input.at(-1) === 10);
        stdout = text(
          input
            .toString("utf8")
            .trimEnd()
            .split("\n")
            .map((oid) => {
              const value = objectAt(oid);
              assert.ok(value);
              return oid + " " + value.type + " " + value.body.length + "\n";
            })
            .join(""),
        );
      } else if (tail[0] === "cat-file" && tail[1] === "-t" && tail.length === 3) {
        purpose = "execution-type";
        emptyInput();
        const value = objectAt(tail[2]);
        assert.ok(value);
        stdout = text(value.type + "\n");
      } else if (
        equal(tail, ["check-ignore", "--no-index", "--verbose", "--non-matching", "-z", "--stdin"])
      ) {
        assert.equal(family, "selection");
        assert.equal(selectionInput, true);
        if (options.inventoryFixture !== undefined) {
          assert.ok(input.length === 0 || input.at(-1) === 0);
          const paths = input.length === 0 ? [] : input.toString("utf8").slice(0, -1).split("\0");
          const allowed = [
            "project",
            ...options.inventoryFixture.names.map((name) => "project/" + name),
          ].map((path) => ":(top)" + path);
          assert.ok(
            paths.length <= allowed.length && paths.every((path) => allowed.includes(path)),
          );
          stdout = Buffer.concat(paths.map((path) => Buffer.from("\0\0\0" + path + "\0")));
        } else if (options.ignoreFixture === undefined) emptyInput();
        else {
          assert.ok(input.length === 0 || input.at(-1) === 0);
          const paths = input.length === 0 ? [] : input.toString("utf8").slice(0, -1).split("\0");
          assert.deepEqual(paths, paths.length === 0 ? [] : [":(top)project"]);
          // Finite native transport only; this does not evaluate Git ignore precedence.
          stdout = Buffer.concat(paths.map((path) => Buffer.from("\0\0\0" + path + "\0")));
        }
        purpose = "empty-ignore";
        code = 1;
      } else if (tail[0] === "ls-tree") {
        assert.ok(
          equal(tail.slice(0, -1), ["ls-tree", "-r", "-t", "-z", "--full-tree", "--abbrev=40"]) ||
            equal(tail.slice(0, -1), ["ls-tree", "-r", "--full-tree", "--name-only", "-z"]),
        );
        objectAt(tail.at(-1));
        purpose = "empty-tree";
        emptyInput();
      } else if (tail[0] === "ls-files") {
        if (options.inventoryFixture !== undefined && tail[1] === "--others") {
          assert.equal(family, "selection");
          assert.equal(gitFiles.repositoryRoot, "/owned");
          assert.deepEqual(tail, [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--full-name",
            "--",
            "project/",
          ]);
          purpose = "inventory-others";
          emptyInput();
          stdout = Buffer.from(options.inventoryFixture.output);
        } else {
          const variants = [
            ["ls-files", "--sparse", "--stage", "-t", "-z", "--full-name"],
            ["ls-files", "--stage", "-t", "-z", "--full-name"],
            ["ls-files", "-t", "--stage", "-z", "--full-name"],
            ["ls-files", "-t", "--unmerged", "-z", "--full-name"],
            ["ls-files", "--others", "--exclude-standard", "-z", "--full-name"],
          ];
          assert.ok(variants.some((value) => equal(tail, value)));
          purpose = "empty-index";
          emptyInput();
        }
      } else if (tail[0] === "read-tree" && tail.length === 2) {
        if (tail[1] !== "--empty") objectAt(tail[1]);
        emptyInput();
        purpose = "read-empty-tree";
        const previous = gitFiles.files.get(env.GIT_INDEX_FILE);
        if (previous !== undefined) assert.ok(previous.bytes.equals(gitFiles.index));
        gitFiles.file(env.GIT_INDEX_FILE, gitFiles.index);
      } else if (equal(tail, ["update-index", "-z", "--index-info"])) {
        purpose = "empty-index-info";
        emptyInput();
        gitFiles.file(env.GIT_INDEX_FILE, gitFiles.index);
      } else if (equal(tail, ["write-tree"])) {
        purpose = "write-empty-tree";
        emptyInput();
        assert.ok(gitFiles.files.get(env.GIT_INDEX_FILE)?.bytes.equals(gitFiles.index));
        gitFiles.file(
          posix.join(
            env.GIT_COMMON_DIR,
            "objects",
            gitFiles.tree.oid.slice(0, 2),
            gitFiles.tree.oid.slice(2),
          ),
          gitFiles.tree.compressed,
        );
        stdout = text(gitFiles.tree.oid + "\n");
      } else if (tail[0] === "commit-tree" && tail.length === 4 && tail[2] === "-p") {
        assert.equal(tail[1], gitFiles.tree.oid);
        objectAt(tail[3]);
        assert.ok(input.toString().startsWith("Codant retained working baseline "));
        for (const name of ["AUTHOR", "COMMITTER"]) {
          assert.equal(env["GIT_" + name + "_NAME"], "Codant snapshot");
          assert.equal(env["GIT_" + name + "_EMAIL"], "snapshot@codant.invalid");
          assert.equal(env["GIT_" + name + "_DATE"], "2000-01-01T00:00:00+00:00");
        }
        const commit = gitFiles.object(
          "commit",
          Buffer.concat([
            text(
              "tree " +
                tail[1] +
                "\nparent " +
                tail[3] +
                "\nauthor Codant snapshot <snapshot@codant.invalid> 946684800 +0000\ncommitter Codant snapshot <snapshot@codant.invalid> 946684800 +0000\n\n",
            ),
            input,
          ]),
          posix.join(env.GIT_COMMON_DIR, "objects"),
        );
        purpose = "snapshot-commit";
        stdout = text(commit.oid + "\n");
      } else if (tail[0] === "diff") {
        assert.deepEqual(tail, [
          "diff",
          "--binary",
          "--full-index",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          gitFiles.tree.oid,
          gitFiles.tree.oid,
          "--",
        ]);
        purpose = "empty-candidate-patch";
        emptyInput();
      } else deny("unknown fixed Git RAM argv " + JSON.stringify(args));
    }
    assert.ok(purpose);
    call.purpose = purpose;
    call.input = Buffer.from(input);
    call.family = family;
    return { code, stdout, stderr: Buffer.alloc(0) };
  };
  class Pipe extends EventEmitter {
    constructor(kind) {
      super();
      this.kind = kind;
      this.destroyed = false;
      this.callbacks = [];
      this.rawQueue = [];
      this.readableEnded = false;
    }
    get readableLength() {
      return this.rawQueue.reduce((n, bytes) => n + bytes.length, 0);
    }
    read(size) {
      assert.equal(this.kind, "stdout");
      if (this.rawQueue.length === 0) return null;
      const first = this.rawQueue.shift(),
        count = Math.min(size, first.length),
        value = first.subarray(0, count);
      if (count < first.length) this.rawQueue.unshift(first.subarray(count));
      this.maybeEnd();
      return value;
    }
    maybeEnd() {
      if (this.inputEnded && this.rawQueue.length === 0 && !this.readableEnded) {
        this.readableEnded = true;
        void Promise.resolve().then(() => {
          this.emit("end");
          this.onEnded?.();
        });
      }
    }
    push(bytes) {
      if (bytes.length === 0) return;
      if (this.listenerCount("readable") > 0) {
        this.rawQueue.push(Buffer.from(bytes));
        this.emit("readable");
      } else this.emit("data", Buffer.from(bytes));
    }
    normalEnd() {
      this.inputEnded = true;
      this.maybeEnd();
    }
    write(bytes, ...args) {
      assert.equal(this.kind, "stdin");
      assert.equal(this.destroyed, false);
      const callback = args.at(-1);
      assert.equal(typeof callback, "function");
      const original = {
        kind: "write",
        bytes: Buffer.from(bytes),
        callback,
        confirmed: false,
      };
      this.callbacks.push(original);
      transport.calls.push({ kind: "stdin-write", pipe: this, original });
      if (options.autoReply === true)
        void Promise.resolve().then(() => {
          this.acceptedCallback(original);
          this.onAcceptedWrite?.(original);
        });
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
      if (options.autoReply === true)
        void Promise.resolve().then(() => {
          this.acceptedCallback(original);
          this.onInputEnd();
        });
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
    assert.equal(executable, gitFiles.executable);
    assert.ok(Array.isArray(args));
    assert.equal(settings.shell, false);
    assert.equal(settings.windowsHide, true);
    assert.deepEqual(Array.from(settings.stdio), ["pipe", "pipe", "pipe"]);
    const child = new EventEmitter();
    child.stdin = new Pipe("stdin");
    child.stdout = new Pipe("stdout");
    child.stderr = new Pipe("stderr");
    child.pid = 4400 + transport.children.length;
    child.kill = (...args) => {
      transport.calls.push({ kind: "kill-request", child, args });
      return false;
    };
    child.originalClose = (code) => {
      assert.equal(child.closeConfirmed, undefined);
      child.closeConfirmed = true;
      child.emit("close", code, null);
    };
    const call = {
      kind: "spawn",
      executable,
      args: [...args],
      settings,
      child,
    };
    transport.calls.push(call);
    transport.children.push(child);
    if (equal(args, [...fixedPrefix, "--version"])) response(call, Buffer.alloc(0));
    if (options.ignoreFixture !== undefined && args.includes("check-ignore"))
      child.stdin.onAcceptedWrite = (original) => {
        try {
          const result = response(call, original.bytes);
          assert.equal(result.code, 1);
          call.streamedIgnore = true;
          child.stdout.push(result.stdout);
        } catch (cause) {
          call.responseFailure ??= cause;
          child.emit("error", cause);
          child.reply({ code: 1 });
        }
      };
    child.stdin.onInputEnd = () => {
      if (call.responseFailure !== undefined && options.ignoreFixture !== undefined) return;
      const input = Buffer.concat(
        child.stdin.callbacks.filter((value) => value.kind === "write").map((value) => value.bytes),
      );
      let result;
      try {
        result = response(call, input);
      } catch (cause) {
        call.responseFailure ??= cause;
        child.emit("error", cause);
        result = { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      if (call.streamedIgnore) result.stdout = Buffer.alloc(0);
      child.reply(result);
    };
    child.reply = ({ code = 0, stdout = Buffer.alloc(0), stderr = Buffer.alloc(0) }) => {
      child.stdout.onEnded = () => {
        child.stdout.originalClose();
        child.stderr.originalClose();
        child.stdin.originalClose();
        child.originalClose(code);
      };
      child.stdout.push(Buffer.from(stdout));
      child.stderr.push(Buffer.from(stderr));
      child.stderr.normalEnd();
      child.stdout.normalEnd();
    };
    transport.onSpawn?.(child);
    return child;
  };
  return transport;
}

const fixedPrefix = [
  "--no-pager",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "log.showSignature=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "color.ui=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "mailmap.file=",
  "-c",
  "mailmap.blob=",
];
async function gitInstance(fx, controller = new AbortController()) {
  const { HuntGit } = await fx.load("core/src/ant/hunt-git.ts");
  const { HuntArtifact } = await fx.load("core/src/ant/hunt-artifact.ts");
  const { HuntSnapshot } = await fx.load("core/src/ant/hunt-snapshot.ts");
  const artifact = new HuntArtifact("/owned/data", {
    taskId: uuid(900),
    rootTaskId: uuid(900),
    parentTaskId: null,
    agentId: uuid(901),
    generation: 7,
    attempt: {
      logicalTaskId: uuid(900),
      ordinal: 0,
      previousTaskId: null,
      decisionId: null,
    },
    intentId: null,
    semanticRoot: ROOT,
    sourceExecutionRoot: ROOT,
    ledger: { source: "committed-memory", throughSeq: 7, sourceComplete: true },
  });
  let guards = 0,
    progress = 0;
  const guard = () => {
    controller.signal.throwIfAborted();
    guards++;
  };
  await artifact.reserve(guard);
  const snapshot = new HuntSnapshot({
    sourceRoot: ROOT,
    artifact,
    signal: controller.signal,
    assertCurrent: guard,
    progress: () => {},
  });
  const git = new HuntGit({
    sourceRoot: ROOT,
    managedRoot: artifact.dir,
    signal: controller.signal,
    assertCurrent: guard,
    progress: () => progress++,
  });
  return {
    git,
    snapshot,
    artifact,
    controller,
    counts: () => ({ guards, progress }),
    close: async () => {
      await snapshot.finish();
      await artifact.close();
      snapshot.assertPhysicalSettled();
      artifact.assertSettled();
    },
  };
}
test("DDD29 S2A NEW A: fixed actual Git helpers, honest source facts and original root/child consumers", async () => {
  for (const reason of ["non-git", "missing-git", "no-head"]) {
    await withFixture(
      {
        repository: reason !== "non-git",
        missingGit: reason === "missing-git",
        noHead: reason === "no-head",
        autoReply: true,
      },
      async (fx) => {
        const { git, snapshot, counts, close } = await gitInstance(fx);
        const source = await git.probe(snapshot);
        assert.equal(source.mode, "fs");
        assert.equal(source.reason, reason);
        assert.equal(source.sourceRoot, ROOT);
        assert.ok(counts().guards > 2);
        const spawned = fx.state.processes.calls.filter((call) => call.kind === "spawn");
        assert.equal(spawned.length > 0, reason === "no-head");
        if (reason === "no-head") {
          assert.ok(spawned.some(({ purpose }) => purpose === "symbolic-one"));
          assert.ok(spawned.some(({ purpose }) => purpose === "symbolic-final"));
          assert.ok(spawned.some(({ purpose }) => purpose === "head-oid"));
          assert.equal(fx.state.fileSystem.state.files.has(ROOT + "/.git/refs/heads/main"), false);
          assert.equal(fx.state.fileSystem.state.files.has(ROOT + "/.git/packed-refs"), false);
        }
        const cap = git.finish();
        assert.equal(git.finish(), cap);
        await cap;
        git.assertSettled();
        assert.throws(() => git.probe(snapshot));
        await close();
      },
    );
  }
  await withFixture(
    {
      repository: true,
      noHead: true,
      refError: true,
      autoReply: true,
    },
    async (fx) => {
      const { git, snapshot, close } = await gitInstance(fx);
      await assert.rejects(git.probe(snapshot), (error) => error instanceof Error);
      await git.finish();
      git.assertSettled();
      assert.ok(
        fx.state.processes.calls.some(
          (call) => call.kind === "spawn" && call.args.at(-1) === "refs/heads/main",
        ),
      );
      await close();
    },
  );
  await withFixture(
    {
      repository: true,
      autoReply: true,
      autoClose: true,
      metadataReadFiles: Object.freeze(["/owned/user/.config/git/ignore"]),
    },
    async (fx) => {
      const awaitOriginal = async (watched, stage, taskIds) => {
        try {
          for (let turn = 0; watched.phase === "pending" && turn < 4; turn++)
            await new Promise((resolve) => setImmediate(resolve));
          assert.notEqual(watched.phase, "pending", "finite host event-loop boundary: " + stage);
        } catch (boundary) {
          const originals = taskIds.map((taskId) => ({ taskId, original: fx.original(taskId) }));
          const spawns = fx.state.processes.calls.filter((call) => call.kind === "spawn").slice(-3);
          const failures = [
            ...originals.map(({ original }) => original?.startup?.failure),
            ...spawns.map((call) => call.responseFailure),
            ...fx.state.causes.slice(-4).map((record) => record.error ?? record.fatal),
          ].filter((cause) => cause !== undefined);
          let errorCount = 0;
          const describeError = (value, depth = 0) => {
            if (!(value instanceof Error))
              return value === undefined ? undefined : { kind: "non-Error cause not serialized" };
            if (++errorCount > 16) return { omitted: "error count limit" };
            const name = Object.getOwnPropertyDescriptor(value, "name");
            const message = Object.getOwnPropertyDescriptor(value, "message");
            const result = {
              name:
                name && "value" in name && typeof name.value === "string"
                  ? name.value.slice(0, 96)
                  : "Error",
              message:
                message && "value" in message && typeof message.value === "string"
                  ? message.value.slice(0, 1024)
                  : "",
            };
            if (depth >= 6) return { ...result, omitted: "error depth limit" };
            const cause = Object.getOwnPropertyDescriptor(value, "cause");
            if (cause && "value" in cause) result.cause = describeError(cause.value, depth + 1);
            const errors = Object.getOwnPropertyDescriptor(value, "errors");
            if (errors && "value" in errors && Array.isArray(errors.value)) {
              result.errors = errors.value
                .slice(0, 4)
                .map((error) => describeError(error, depth + 1));
              if (errors.value.length > 4) result.omittedErrors = errors.value.length - 4;
            }
            return result;
          };
          const diagnostic = {
            stage,
            failures: failures.map((cause) => describeError(cause)),
            tasks: originals.map(({ taskId, original }) => ({
              taskId,
              status: fx.card(taskId).status,
              returned: original?.returned,
              startup:
                original?.startup === undefined
                  ? undefined
                  : {
                      factConfirmed: original.startup.factConfirmed,
                      terminal: original.startup.terminal,
                    },
              phases: artifactFacts(fx, taskId)
                .slice(-4)
                .map((fact) => fact.phase),
            })),
            spawns: spawns.map(({ args, purpose, family, child }) => ({
              args,
              purpose,
              family,
              childClosed: child.closeConfirmed === true,
              pipes: [child.stdin, child.stdout, child.stderr].map((pipe) => ({
                kind: pipe.kind,
                closed: pipe.closeConfirmed === true,
                destroyed: pipe.destroyed,
                ended: pipe.readableEnded,
                queuedBytes: pipe.readableLength,
                callbacks: pipe.callbacks.map(({ kind, confirmed }) => ({ kind, confirmed })),
              })),
            })),
            originalRAMHandles: [...fx.state.fileSystem.state.handles].map(({ path, closes }) => ({
              path,
              closes,
            })),
            originalTimers: [...fx.state.timers.keys()].map(({ delay }) => delay),
          };
          throw new AggregateError([boundary, ...failures], JSON.stringify(diagnostic), {
            cause: failures[0] ?? boundary,
          });
        }
        return watched.promise;
      };
      const root = fx.addTask(51),
        scout = fx.addTask(52),
        childTask = fx.addTask(53, root);
      for (const taskId of [root, scout]) fx.state.modelResults.set(taskId, deferred());
      fx.runtime.runWorkerHunt(root, ROOT, false, fx.plan);
      await awaitOriginal(observe(fx.ready(root)), "worker-ready", [root]);
      fx.runtime.runHunt(scout, ROOT);
      await awaitOriginal(observe(fx.ready(scout)), "scout-ready", [scout]);
      const parent = fx.original(root),
        domain = {
          root: { path: ROOT, physical: ROOT, key: ROOT, entity: undefined },
          kind: "read-only",
          targets: [],
        };
      fx.card(childTask).originalDelegation = {
        version: 1,
        intentId: uuid(453),
        parentTaskId: root,
        parentAgentId: parent.identity.agentId,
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
      fx.state.subtaskDeps.writeScope.declare(childTask, domain, [root]);
      fx.state.subtaskDeps.writeScope.reserve(childTask);
      fx.state.nextConstructorError = new Error("child constructor after real Git source probe");
      const constructorCause = fx.state.nextConstructorError;
      const childDone = observe(fx.dispatchChild(childTask, root, { writeDomain: domain }));
      const childOriginal = fx.original(childTask);
      await awaitOriginal(childDone, "child-done", [childTask]);
      assert.equal(childOriginal.startup.failure, constructorCause);
      for (const taskId of [root, scout, childTask]) {
        const facts = artifactFacts(fx, taskId, "source-probe-confirmed");
        assert.equal(facts.length, 1);
        const fact = facts[0],
          claim = fx.state.claims.find((entry) => entry.taskId === taskId);
        assert.equal(fact.taskId, taskId);
        assert.equal(fact.rootTaskId, taskId === childTask ? root : taskId);
        assert.equal(fact.parentTaskId, taskId === childTask ? root : null);
        assert.equal(fact.agentId, claim.agentId);
        assert.equal(fact.generation, 7);
        assert.equal(fact.ledger.sourceComplete, true);
        assert.equal(fact.gitSource.mode, "git");
        assert.equal(
          fact.gitSource.head,
          taskId === childTask
            ? parent.artifact.describeExecution().git.snapshotCommit
            : fx.state.gitFiles.commit.oid,
        );
        assert.equal(fact.semanticRoot, ROOT);
        assert.equal(
          fact.gitSource.sourceRoot,
          taskId === childTask ? parent.artifact.describeExecution().executionRoot : ROOT,
        );
        assert.equal(fact.gitSource.repository.prefix, "");
        const header = JSON.parse(retainedFile(fx, taskId).bytes.toString("utf8").split("\n")[0]);
        assert.equal(header.baselineComplete, false);
        assert.equal(header.isolated, false);
        const prepared = artifactFacts(fx, taskId, "isolated-execution-confirmed");
        assert.equal(prepared.length, 1);
        assert.equal(prepared[0].isolatedExecution.mode, "git");
        assert.equal(prepared[0].baseline.complete, true);
        const manifest = retainedFile(fx, taskId)
            .bytes.toString("utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line)),
          baselineDone = manifest.filter((row) => row.data?.kind === "snapshot-complete"),
          executionDone = manifest.filter((row) => row.data?.kind === "execution-complete");
        assert.equal(baselineDone.length, 1);
        assert.equal(baselineDone[0].data.baselineComplete, true);
        assert.equal(baselineDone[0].data.directoryVersionsConfirmed, true);
        assert.equal(executionDone.length, 1);
        assert.equal(executionDone[0].data.baselineComplete, true);
        assert.equal(executionDone[0].data.isolated, true);
        assert.equal(executionDone[0].data.resourcesClosed, true);
        assert.equal(
          executionDone[0].data.executionRoot,
          prepared[0].isolatedExecution.executionRoot,
        );
        assert.equal(
          executionDone[0].data.baselineSHA256,
          prepared[0].isolatedExecution.baselineSHA256,
        );
        assert.notEqual(prepared[0].isolatedExecution.executionRoot, ROOT);
        const snapshot = fx.state.gitOwnerSnapshots.find(({ originals }) =>
          originals.some(
            (entry) =>
              entry.taskId === taskId && entry.original?.identity?.agentId === claim.agentId,
          ),
        );
        const captured = snapshot.originals.find((entry) => entry.taskId === taskId);
        assert.ok(captured.original.execution);
        assert.equal(captured.bindings, 1);
      }
      const spawned = fx.state.processes.calls.filter((call) => call.kind === "spawn");
      // Source prefix is signed by the actual layout/worktree, not an unused --show-prefix probe.
      const requiredPurposes = [
        "version",
        "config-rows",
        "storage",
        "backend",
        "worktree",
        "symbolic-one",
        "symbolic-final",
        "head-oid",
        "object-types",
        "empty-tree",
        "empty-index",
        "empty-ignore",
        "read-empty-tree",
        "empty-index-info",
        "write-empty-tree",
        "snapshot-commit",
        "execution-type",
        "linked-gitdir",
        "linked-common",
      ];
      const actualPurposes = [...new Set(spawned.map((call) => call.purpose))].sort(),
        missingPurposes = requiredPurposes.filter((purpose) => !actualPurposes.includes(purpose));
      assert.deepEqual(missingPurposes, [], JSON.stringify({ missingPurposes, actualPurposes }));
      for (let i = 0; i < spawned.length; i++) {
        assert.equal(typeof spawned[i].purpose, "string");
        assert.equal(spawned[i].executable, "/owned/git/bin/git");
        const env = spawned[i].settings.env;
        for (const key of [
          "GIT_CONFIG_COUNT",
          "GIT_CONFIG_KEY_0",
          "GIT_CONFIG_VALUE_0",
          "GIT_ASKPASS",
          "LD_PRELOAD",
          "NODE_OPTIONS",
          "CODANT_TEST_SECRET",
        ])
          assert.equal(env[key], undefined);
        assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
        assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
        assert.equal(env.GIT_TERMINAL_PROMPT, "0");
        assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
        assert.equal(env.GIT_NO_LAZY_FETCH, "1");
        assert.equal(env.LANG, "C");
        assert.equal(env.LC_ALL, "C");
      }
      const rootsDone = [root, scout].map((id) => fx.original(id).done);
      for (const taskId of [root, scout]) fx.state.modelResults.get(taskId).resolve(answer());
      await awaitOriginal(observe(Promise.all(rootsDone)), "roots-done", [root, scout]);
      assert.ok(
        [root, scout].every(
          (id) => fx.card(id).status === "completed" && !fx.runtime.liveObservation(id).owned,
        ),
      );
      const finalSpawns = fx.state.processes.calls.filter((call) => call.kind === "spawn");
      assert.equal(fx.state.processes.children.length, finalSpawns.length);
      assert.ok(
        finalSpawns.every(
          (call, index) =>
            call.child === fx.state.processes.children[index] && typeof call.purpose === "string",
        ),
      );
      assert.equal(fx.state.closedSourceCalls.length, 0);
      assert.equal(fx.card(childTask).status, "failed");
      for (const child of fx.state.processes.children) {
        assert.equal(child.closeConfirmed, true);
        for (const pipe of [child.stdin, child.stdout, child.stderr])
          assert.equal(pipe.closeConfirmed, true);
        assert.ok(child.stdin.callbacks.length >= 1);
        assert.ok(child.stdin.callbacks.every((callback) => callback.confirmed));
        assert.equal(child.stdout.readableEnded, true);
      }
    },
  );
});

test("DDD29 S2A NEW B: original child/pipes/stdin callbacks, cancel and late close keep original task capabilities", async () => {
  await withFixture({ repository: true }, async (fx) => {
    const { git, snapshot, counts, close } = await gitInstance(fx);
    const originalCause = new Error("original native child failure"),
      probe = observe(git.probe(snapshot));
    await until(() => fx.state.processes.children.length === 1, "original child retained");
    const child = fx.state.processes.children[0],
      accepted = child.stdin.callbacks[0];
    assert.ok(accepted);
    child.emit("error", originalCause);
    const originalFinish = git.finish(),
      finish = observe(originalFinish);
    assert.equal(git.finish(), originalFinish);
    await until(
      () => [...fx.state.timers.keys()].some((key) => key.delay === 2000),
      "original failed child bounded observation",
    );
    child.emit("exit", 0, null);
    assert.throws(
      () => git.assertSettled(),
      (error) => containsCause(error, originalCause),
    );
    const wait = [...fx.state.timers.keys()].find((key) => key.delay === 2000);
    fx.fireTimer(wait);
    await until(() => probe.phase === "rejected", "original failure cause after observation");
    assert.ok(containsCause(probe.error, originalCause));
    assert.equal(finish.phase, "pending");
    assert.equal(fx.state.processes.calls.filter((call) => call.kind === "kill-request").length, 1);
    child.originalClose(0);
    child.stdout.originalClose();
    child.stdin.originalClose();
    await flush();
    assert.equal(finish.phase, "pending");
    assert.throws(() => git.assertSettled());
    child.stderr.originalClose();
    await flush();
    assert.equal(finish.phase, "pending");
    assert.equal(accepted.confirmed, false);
    child.stdin.acceptedCallback(accepted);
    await originalFinish;
    git.assertSettled();
    assert.equal(counts().progress, 1);
    assert.equal(git.finish(), originalFinish);
    assert.throws(() => git.probe(snapshot));
    assert.equal(fx.state.processes.children.length, 1);
    await close();
  });
  await withFixture({ repository: true, autoClose: true }, async (fx) => {
    const taskId = fx.addTask(61);
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId),
      callback = original.resources,
      done = observe(original.done);
    await until(
      () => fx.state.processes.children.length === 1,
      "real preparation pending original Git IO",
    );
    const child = fx.state.processes.children[0],
      accepted = child.stdin.callbacks[0],
      file = retainedFile(fx, taskId);
    const acknowledged = await fx.runtime.cancelHunt(taskId, "original Git prepare cancelled");
    assert.equal(acknowledged.ok, true);
    assert.equal(fx.card(taskId).status, "claimed");
    const originalCause = original.controller.signal.reason;
    await until(
      () => [...fx.state.timers.keys()].some((key) => key.delay === 2000),
      "Git cancel original observation timer",
    );
    fx.fireTimer([...fx.state.timers.keys()].find((key) => key.delay === 2000));
    await until(
      () => file.closed && [...fx.state.timers.keys()].some((key) => key.delay === 2000),
      "same manifest close confirmed alongside pending Git finish",
    );
    assert.equal(file.closed, true);
    assert.equal(done.phase, "pending");
    fx.fireTimer([...fx.state.timers.keys()].find((key) => key.delay === 2000));
    await until(
      () => original.returned,
      "original preparation returns while physical Git still unknown",
    );
    assert.equal(fx.original(taskId), original);
    assert.equal(original.resources, callback);
    assert.ok(containsCause(original.startup.failure, originalCause));
    assert.throws(
      () => original.resources(),
      (error) => containsCause(error, originalCause),
    );
    assert.equal(fx.card(taskId).lease.agentId, original.identity.agentId);
    assert.equal(artifactFacts(fx, taskId, "source-probe-confirmed").length, 0);
    assert.equal(artifactFacts(fx, taskId, "native-close-confirmed").length, 0);
    child.emit("exit", 0, null);
    child.originalClose(0);
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.originalClose();
    await flush();
    assert.equal(done.phase, "pending");
    assert.equal(fx.original(taskId), original);
    child.stdin.acceptedCallback(accepted);
    await until(
      () => done.phase === "resolved" && fx.card(taskId).status === "cancelled",
      "late same original Git cap advances real TaskOwner and cancellation finisher",
    );
    assert.equal(fx.original(taskId), undefined);
    assert.equal(original.resources, callback);
    assert.equal(file.closes, 1);
    assert.equal(fx.state.processes.children.length, 1);
    assert.equal(fx.state.claims.length, 1);
    assert.equal(fx.state.workerCalls.length, 0);
    assert.equal(fx.state.workers.length, 0);
    assert.equal(artifactFacts(fx, taskId, "native-close-confirmed").length, 1);
    assert.equal(artifactFacts(fx, taskId, "source-probe-confirmed").length, 0);
  });
});

test("DDD29 S2A NEW C: issued parent object reads bind the original child and revoke without losing its FD", async () => {
  const metadataReadFiles = Object.freeze(["/owned/user/.config/git/ignore"]);
  await withFixture(
    { repository: true, autoReply: true, autoClose: true, metadataReadFiles },
    async (fx) => {
      const { captureScoutParentSource } = await fx.load("api/src/scout-source-parent.ts");
      const { ExecutionLease } = await fx.load("core/src/ant/execution-lease.ts");
      const { HuntArtifact } = await fx.load("core/src/ant/hunt-artifact.ts");
      const { HuntSnapshot } = await fx.load("core/src/ant/hunt-snapshot.ts");
      const { HuntGit } = await fx.load("core/src/ant/hunt-git.ts");
      const { GitMetadataPolicy } = await fx.load("core/src/sandbox/git-metadata-policy.ts");
      const rootTask = fx.addTask(71),
        model = deferred(),
        readers = [],
        children = [],
        fs = fx.state.fileSystem.state,
        originalOnCall = fs.onCall;
      fx.state.modelResults.set(rootTask, model);
      let parent, parentSource, parentRoot, heldClose, pairedClose, heldRead, cancellation, failure;
      const watched = [];
      const watchOriginal = async (promise, stage) => {
        const original = observe(promise);
        watched.push({ stage, original });
        for (let turn = 0; original.phase === "pending" && turn < 8; turn++)
          await new Promise((resolve) => setImmediate(resolve));
        if (original.phase === "pending") {
          const cause = new Error(
            "finite original host-turn observation pending " +
              JSON.stringify({
                stage,
                promises: watched.slice(-32).map(({ stage, original }) => ({
                  stage,
                  phase: original.phase,
                })),
                originalFDs: fs.handles.size,
                sourceClose:
                  heldClose === undefined
                    ? undefined
                    : {
                        calls: heldClose.closes,
                        closed: heldClose.closed,
                      },
                payloadClose:
                  pairedClose === undefined
                    ? undefined
                    : {
                        calls: pairedClose.closes,
                        closed: pairedClose.closed,
                      },
                heldRead: heldRead?.phase,
                children: children.map((child) => ({
                  returned: child.owner.capture(child.taskId)?.returned,
                  aborted: child.execution?.signal.aborted,
                  ready: child.ready.phase,
                })),
                causes: fx.state.causes.slice(-4).map((record) => {
                  const cause = record.error ?? record.fatal;
                  return cause instanceof Error
                    ? { name: cause.name.slice(0, 64), message: cause.message.slice(0, 256) }
                    : { kind: "non-Error original cause retained" };
                }),
              }),
          );
          Object.defineProperty(cause, "originalResources", {
            value: {
              promise,
              runtime: fx.runtime,
              readers,
              children,
              heldClose,
              pairedClose,
              heldRead,
            },
          });
          throw cause;
        }
        return original.promise;
      };
      const guardConfig = () => {
        assert.equal(Object.isFrozen(metadataReadFiles), true);
        assert.deepEqual(metadataReadFiles, ["/owned/user/.config/git/ignore"]);
      };
      const policy = new GitMetadataPolicy(
        metadataReadFiles,
        "/owned/user/config.toml",
        guardConfig,
      );
      const within = (root, path) => path === root || path.startsWith(root + "/");
      const objectIO = (root, start) =>
        fs.acquired.slice(start).filter((record) => within(root, record.path));
      const startChild = async (number) => {
        const taskId = fx.addTask(number, rootTask),
          owner = fx.owner(rootTask),
          ready = observe(fx.ready(taskId)),
          release = deferred();
        fx.card(taskId).originalDelegation = {
          version: 1,
          intentId: uuid(number + 400),
          parentTaskId: rootTask,
          parentAgentId: parent.identity.agentId,
          parentGeneration: parent.identity.generation,
          task: "parent object capability component consumer",
          caste: "scout",
          kind: "other",
          turns: 2,
          workspaceRoot: ROOT,
          files: [],
          permissionCeiling: "confirm",
        };
        const child = {
          taskId,
          owner,
          ready,
          entered: false,
          release,
          execution: undefined,
          done: undefined,
        };
        children.push(child);
        // Real public TaskOwner registration, not a caller-shaped record or a private Map write.
        child.done = owner.start(taskId, async (signal) => {
          const agentId = uuid(number + 800),
            lease = fx.bus.claim(taskId, agentId),
            execution = new ExecutionLease({
              bus: fx.bus,
              taskId,
              agentId,
              generation: lease.generation,
              signal,
            });
          child.execution = execution;
          owner.bindLease(taskId, { agentId, generation: lease.generation });
          assert.equal(owner.holdExecution(taskId, execution), true);
          owner.bindResources(taskId, () => {
            for (const reader of readers.filter((item) => item.child === child)) {
              reader.git.assertSettled();
              reader.snapshot.assertPhysicalSettled();
              reader.artifact.assertSettled();
            }
          });
          child.entered = true;
          try {
            await release.promise;
          } finally {
            execution.close();
          }
        });
        await until(
          () => child.entered || child.ready.phase === "rejected",
          "original child TaskRecord identity, lease and resources bound",
        );
        if (!child.entered) throw child.ready.error;
        assert.equal(owner.executionFor(taskId), child.execution);
        assert.equal(owner.capture(taskId).returned, false);
        return child;
      };
      const readerFor = async (child, token) => {
        const identity = fx.state.originalIdentities.get(child.taskId),
          guard = () => child.execution.assertCurrent(),
          artifact = new HuntArtifact("/owned/data", {
            taskId: child.taskId,
            rootTaskId: rootTask,
            parentTaskId: rootTask,
            agentId: identity.agentId,
            generation: identity.generation,
            attempt: {
              logicalTaskId: child.taskId,
              ordinal: 0,
              previousTaskId: null,
              decisionId: null,
            },
            intentId: fx.card(child.taskId).originalDelegation.intentId,
            semanticRoot: ROOT,
            sourceExecutionRoot: parentRoot.executionRoot,
            ledger: { source: "committed-memory", throughSeq: 7, sourceComplete: true },
          });
        // Only the child lease is supplied here: the issued token must enforce the parent fence.
        const snapshot = new HuntSnapshot({
          sourceRoot: parentRoot.executionRoot,
          artifact,
          signal: child.execution.signal,
          assertCurrent: guard,
          progress: () => {},
          parentGitObjects: token,
          execution: child.execution,
        });
        const git = new HuntGit({
          sourceRoot: parentRoot.executionRoot,
          managedRoot: artifact.dir,
          signal: child.execution.signal,
          assertCurrent: guard,
          progress: () => {},
          gitMetadataPolicy: policy,
        });
        const reader = { child, artifact, snapshot, git, context: undefined };
        readers.push(reader);
        await watchOriginal(artifact.reserve(guard), "reader-manifest-reserve");
        const source = await watchOriginal(git.probe(snapshot), "reader-probe");
        assert.equal(source.mode, "git");
        reader.context = await watchOriginal(git.describeContext(), "reader-context");
        assert.equal(reader.context.layout.sourceRoot, parentRoot.executionRoot);
        return reader;
      };
      const capture = (reader) => reader.snapshot.captureGitObjects(reader.git, reader.context);
      try {
        fx.runtime.runWorkerHunt(rootTask, ROOT, false, fx.plan);
        parent = fx.original(rootTask);
        await watchOriginal(fx.ready(rootTask), "parent-model-boundary");
        parentRoot = parent.artifact.describeExecution();
        parentSource = captureScoutParentSource(rootTask, {
          bus: fx.bus,
          tasks: fx.owner(rootTask),
          sessions: fx.runtime.sessions,
        });
        assert.equal(parentSource.huntExecutionRoot, parentRoot);
        assert.equal(typeof parentSource.borrowGitObjects, "function");
        // A legitimate unrelated loose object changes the original source, not its sealed copy.
        const rawObjects = ROOT + "/.git/objects",
          fanout = fs.directories.get(rawObjects + "/4b");
        assert.ok(fanout);
        const added = fx.state.gitFiles.object(
          "blob",
          Buffer.from("unrelated original object 1198\n"),
          rawObjects,
        );
        assert.equal(added.oid, "4b6982be432b247757ee0e29245a2000511fdf0f");
        fanout.mtimeNs = (fanout.mtimeNs ?? 11n) + 1n;
        fanout.ctimeNs = (fanout.ctimeNs ?? 11n) + 1n;
        const child = await startChild(72),
          otherChild = await startChild(73),
          token = await watchOriginal(
            parentSource.borrowGitObjects(child.execution),
            "parent-borrow",
          ),
          valid = await readerFor(child, token),
          store = await watchOriginal(capture(valid), "valid-store-capture"),
          objectRoots = parentRoot.necessaryReadRoots.filter((path) => path.endsWith("/objects"));
        assert.equal(objectRoots.length, 1);
        const objectRoot = objectRoots[0],
          payload = store.files.find((file) => within(objectRoot, file.sourcePath));
        assert.ok(payload, "actual issued parent store contributes a captured object");
        assert.ok(store.roots.some((root) => root.sourcePath === objectRoot));
        await watchOriginal(store.check(), "valid-store-check");
        assert.ok(
          fs.calls.some((call) => call.kind === "read" && call.path === payload.sourcePath),
        );

        const forged = await readerFor(child, Object.freeze({})),
          forgedAt = fs.acquired.length;
        await assert.rejects(
          () => watchOriginal(capture(forged), "forged-store-capture"),
          /父Git对象借读不是此原子任务\/租约\/来源根的已签能力/u,
        );
        assert.equal(objectIO(objectRoot, forgedAt).length, 0);
        const foreign = await readerFor(otherChild, token),
          foreignAt = fs.acquired.length;
        await assert.rejects(
          () => watchOriginal(capture(foreign), "foreign-store-capture"),
          /父Git对象借读不是此原子任务\/租约\/来源根的已签能力/u,
        );
        assert.equal(objectIO(objectRoot, foreignAt).length, 0);
        const otherToken = await watchOriginal(
          parentSource.borrowGitObjects(otherChild.execution),
          "other-child-borrow",
        );
        assert.notEqual(otherToken, token);

        // Change only the RAM mutable execution alternates; never alter the frozen parent store.
        const alternatesPath = posix.join(
            parentRoot.git.backend.commonDir,
            "objects/info/alternates",
          ),
          alternates = fx.state.fileSystem.originalPath(alternatesPath),
          originalAlternates = Buffer.from(alternates.bytes),
          nonStore = posix.join(posix.dirname(objectRoot), "config");
        assert.ok(fs.files.has(nonStore));
        const setAlternates = (bytes) => {
          alternates.bytes = Buffer.from(bytes);
          const entity = alternates.entity ?? alternates;
          alternates.mtimeNs = entity.mtimeNs = (entity.mtimeNs ?? 11n) + 1n;
          alternates.ctimeNs = entity.ctimeNs = (entity.ctimeNs ?? 11n) + 1n;
        };
        try {
          setAlternates(Buffer.from(nonStore + "\n"));
          const outside = await readerFor(child, token),
            outsideAt = fs.acquired.length;
          await assert.rejects(
            () => watchOriginal(capture(outside), "outside-store-capture"),
            /原对象实际依赖超既有授权范围/u,
          );
          assert.equal(objectIO(nonStore, outsideAt).length, 0);
        } finally {
          // Monotonic versions remain changed; this is not a restored old version proof.
          setAlternates(originalAlternates);
        }

        const pending = await readerFor(child, token),
          revoked = await readerFor(child, token);
        fs.onCall = (call) => {
          originalOnCall?.(call);
          if (call.kind !== "close") return;
          // Each actual close reads this flag immediately after its own onCall returns.
          fs.autoClose = true;
          if (call.path === payload.sourcePath && heldClose === undefined) {
            heldClose = call.record;
            const payloads = fs.acquired.filter(
              (record) =>
                within(pending.snapshot.dir, record.path) &&
                /^object-input-[0-9]+\.blob$/u.test(posix.basename(record.path)) &&
                record.closes === 0,
            );
            assert.equal(payloads.length, 1);
            pairedClose = payloads[0];
            fs.autoClose = false;
          }
        };
        heldRead = observe(capture(pending));
        await until(() => heldClose !== undefined, "child owns the accepted object FD first-close");
        fs.autoClose = true;
        fs.onCall = originalOnCall;
        assert.equal(heldClose.closed, false);
        assert.equal(heldClose.closes, 1);
        assert.equal(heldRead.phase, "pending");
        await watchOriginal(pairedClose.close.promise, "paired-payload-first-close");
        assert.equal(pairedClose.closed, true);
        assert.equal(pairedClose.closes, 1);
        assert.throws(() => pending.snapshot.assertPhysicalSettled());
        // The mapped sealed graph is still protected, including its non-object namespace files.
        const sealedConfig = fx.state.fileSystem.originalPath(nonStore),
          sealedEntity = sealedConfig.entity ?? sealedConfig;
        sealedConfig.mtimeNs = sealedEntity.mtimeNs = (sealedEntity.mtimeNs ?? 11n) + 1n;
        sealedConfig.ctimeNs = sealedEntity.ctimeNs = (sealedEntity.ctimeNs ?? 11n) + 1n;
        await assert.rejects(
          () =>
            watchOriginal(parentSource.borrowGitObjects(child.execution), "sealed-store-borrow"),
          /私有Git原已闭合文件版本变化/u,
        );
        cancellation = await watchOriginal(
          fx.runtime.cancelHunt(rootTask, "revoke original parent object issuer"),
          "parent-subtree-cancel",
        );
        assert.equal(cancellation.ok, true);
        let revokedCause;
        assert.throws(
          () => parentSource.assertCurrent(),
          (cause) => {
            revokedCause = cause;
            return cause instanceof Error;
          },
        );
        const childCause = child.execution.signal.reason;
        assert.equal(child.execution.signal.aborted, true);
        assert.throws(
          () => child.execution.assertCurrent(),
          (cause) => cause === childCause,
        );
        const revokedAt = fs.acquired.length;
        await assert.rejects(
          async () => watchOriginal(capture(revoked), "revoked-store-capture"),
          (cause) => cause === childCause,
        );
        assert.equal(objectIO(objectRoot, revokedAt).length, 0);
        await assert.rejects(
          async () =>
            watchOriginal(parentSource.borrowGitObjects(child.execution), "revoked-parent-borrow"),
          (cause) => cause === revokedCause,
        );
        assert.equal(heldRead.phase, "pending");
        heldClose.close.resolve();
        await assert.rejects(
          () => watchOriginal(heldRead.promise, "held-store-read-after-revoke"),
          (cause) => cause === heldRead.error,
        );
        assert.equal(heldRead.phase, "rejected");
        assert.equal(heldRead.error, childCause);
        assert.equal(heldClose.closed, true);
        assert.equal(heldClose.closes, 1);
      } catch (cause) {
        failure = cause;
      } finally {
        fs.onCall = originalOnCall;
        fs.autoClose = true;
        heldClose?.close.resolve();
        const closes = [];
        try {
          await watchOriginal(
            Promise.all([
              ...(heldClose === undefined ? [] : [heldClose.close.promise]),
              ...(pairedClose === undefined ? [] : [pairedClose.close.promise]),
            ]),
            "original-source-and-payload-first-close",
          );
          for (const record of [heldClose, pairedClose])
            if (record !== undefined) {
              assert.equal(record.closed, true);
              assert.equal(record.closes, 1);
            }
        } catch (cause) {
          closes.push(cause);
        }
        for (const reader of readers) {
          for (const close of [
            () => reader.git.finish(),
            () => reader.snapshot.finish(),
            () => reader.artifact.close(),
          ]) {
            try {
              await watchOriginal(close(), "reader-original-close");
            } catch (cause) {
              closes.push(cause);
            }
          }
        }
        for (const child of children) child.release.resolve();
        if (closes.length === 0) {
          for (const child of children) {
            try {
              await watchOriginal(child.done, "child-original-done");
              assert.equal(child.ready.phase, "rejected");
              assert.match(
                child.ready.error.message,
                /original Task closed before model admission/u,
              );
            } catch (cause) {
              closes.push(cause);
            }
          }
        }
        try {
          if (parent !== undefined && cancellation === undefined)
            await watchOriginal(
              fx.runtime.cancelHunt(rootTask, "safety group original cleanup"),
              "cleanup-parent-cancel",
            );
          model.resolve(answer());
          if (parent !== undefined) await watchOriginal(parent.done, "parent-original-done");
          fx.runtime.stop();
          if (closes.length === 0)
            await watchOriginal(fx.runtime.drain(), "runtime-original-drain");
        } catch (cause) {
          closes.push(cause);
        }
        if (failure !== undefined || closes.length !== 0) {
          const cause = new AggregateError(
            [...(failure === undefined ? [] : [failure]), ...closes],
            "original parent object safety assertion or physical cleanup failed",
            { cause: failure ?? closes[0] },
          );
          Object.defineProperty(cause, "originalResources", {
            value: {
              runtime: fx.runtime,
              readers,
              children,
              heldClose,
              pairedClose,
              heldRead,
              watched,
            },
          });
          throw cause;
        }
      }
      assert.equal(fs.handles.size, 0);
      assert.equal(fx.state.timers.size, 0);
      assert.equal(fx.state.workerCalls.length, 1, "only the real parent model boundary ran");
      assert.ok(readers.every((reader) => reader.child.execution.signal.aborted));
      assert.ok(fx.state.processes.children.every((child) => child.closeConfirmed));
    },
  );
});

// D/E/F keep real selection/capture/Execution/TaskOwner/child issuers. Only external
// FS, native Git transport and Worker model boundary use the existing finite RAM ports.
async function withIgnoreFixture(ignoreFixture, inspect) {
  await withFixture(
    { repository: true, autoReply: true, autoClose: true, ignoreFixture },
    async (fx) => {
      const { HuntSnapshot } = await fx.load("core/src/ant/hunt-snapshot.ts");
      const originalCapture = HuntSnapshot.prototype.captureGitMetadata,
        captures = [],
        tasks = [],
        gates = [];
      const fs = fx.state.fileSystem.state,
        originalOnCall = fs.onCall;
      const wait = async (promise, stage) => {
        const seen = observe(promise);
        for (let turn = 0; seen.phase === "pending" && turn < 8; turn++)
          await new Promise((resolve) => setImmediate(resolve));
        if (seen.phase === "pending") {
          const error = new AggregateError(
            fx.state.causes.slice(-4).map((entry) => entry.error ?? entry.fatal),
            "finite original ignore observation pending: " + stage,
          );
          Object.defineProperty(error, "originalResources", {
            value: { promise, runtime: fx.runtime, tasks, captures, fs },
          });
          throw error;
        }
        return seen.promise;
      };
      HuntSnapshot.prototype.captureGitMetadata = function (git, descriptor) {
        const original = Reflect.apply(originalCapture, this, [git, descriptor]);
        const record = {
          snapshot: this,
          git,
          descriptor,
          original,
          captured: undefined,
        };
        captures.push(record);
        void original.then(
          (value) => {
            record.captured = value;
          },
          () => undefined,
        );
        return original;
      };
      const start = async (number, parent, ready = true) => {
        const taskId = fx.addTask(number, parent?.taskId),
          model = deferred();
        fx.state.modelResults.set(taskId, model);
        let original, dispatch;
        if (parent === undefined) {
          fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
          original = fx.original(taskId);
        } else {
          const domain = {
            root: { path: ROOT, physical: ROOT, key: ROOT, entity: undefined },
            kind: "read-only",
            targets: [],
          };
          fx.card(taskId).originalDelegation = {
            version: 1,
            intentId: uuid(number + 400),
            parentTaskId: parent.taskId,
            parentAgentId: parent.original.identity.agentId,
            parentGeneration: 7,
            task: "frozen ignore source consumer",
            caste: "scout",
            kind: "other",
            turns: 2,
            workspaceRoot: ROOT,
            files: [],
            writeDomain: domain,
            permissionCeiling: "confirm",
          };
          fx.state.subtaskDeps.writeScope.declare(taskId, domain, [parent.taskId]);
          fx.state.subtaskDeps.writeScope.reserve(taskId);
          dispatch = observe(
            fx.dispatchChild(taskId, parent.taskId, {
              writeDomain: domain,
              kind: "other",
            }),
          );
          original = fx.original(taskId);
        }
        const task = { taskId, original, model, parent, dispatch };
        tasks.push(task);
        if (ready) await wait(fx.ready(taskId), "real parent/child model admission");
        return task;
      };
      const manifest = (task) =>
        retainedFile(fx, task.taskId)
          .bytes.toString("utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
      const metadata = (task, purpose) =>
        manifest(task)
          .filter((row) => row.data?.kind === "git-metadata-input" && row.data.purpose === purpose)
          .map((row) => row.data);
      const coreExcludes = (root) => {
        const config = fs.files.get(root.git.backend.commonDir + "/config").bytes.toString("utf8");
        const values = [...config.matchAll(/^\s*excludesfile\s*=\s*(.*)$/gimu)];
        assert.equal(values.length, 1, "execution config must state the frozen global choice");
        return JSON.parse(values[0][1]);
      };
      const cached = () => {
        for (const first of captures.filter((entry) =>
          ["common/info/exclude", "common/codant-excludes/global-ignore"].includes(
            entry.descriptor.privatePath,
          ),
        )) {
          const same = captures.filter(
            (entry) => entry.snapshot === first.snapshot && entry.descriptor === first.descriptor,
          );
          assert.ok(
            same.length >= 2,
            "selection and execution consume the same original descriptor",
          );
          assert.ok(
            same.every(
              (entry) => entry.original === first.original && entry.captured === first.captured,
            ),
          );
          first.captured.assert();
        }
      };
      let failure;
      try {
        await inspect({
          fx,
          fs,
          start,
          wait,
          gates,
          captures,
          manifest,
          metadata,
          coreExcludes,
          cached,
        });
      } catch (cause) {
        failure = cause;
      } finally {
        fs.onCall = originalOnCall;
        fs.autoClose = true;
        const closing = [];
        for (const task of tasks.filter((task) => task.parent === undefined))
          if (!task.original.returned)
            closing.push(fx.runtime.cancelHunt(task.taskId, "original ignore fixture cleanup"));
        for (const gate of gates) gate.resolve();
        for (const task of tasks) task.model.resolve(answer());
        const errors = [];
        for (const promise of [
          ...closing,
          ...tasks.map((task) => task.original.done),
          ...tasks.flatMap((task) => (task.dispatch === undefined ? [] : [task.dispatch.promise])),
        ])
          try {
            await wait(promise, "original task cancellation and done");
          } catch (cause) {
            errors.push(cause);
          }
        try {
          fx.runtime.stop();
          await wait(fx.runtime.drain(), "original runtime stop/drain");
        } catch (cause) {
          errors.push(cause);
        }
        HuntSnapshot.prototype.captureGitMetadata = originalCapture;
        if (failure !== undefined || errors.length > 0) {
          const cause = new AggregateError(
            [...(failure === undefined ? [] : [failure]), ...errors],
            "ignore assertion/original cleanup failed",
            { cause: failure ?? errors[0] },
          );
          Object.defineProperty(cause, "originalResources", {
            value: { runtime: fx.runtime, tasks, captures, fs },
          });
          throw cause;
        }
      }
      assert.equal(fs.handles.size, 0);
      assert.equal(fx.state.timers.size, 0);
      assert.ok(
        fx.state.processes.children.every(
          (child) =>
            child.closeConfirmed &&
            child.stdin.closeConfirmed &&
            child.stdout.closeConfirmed &&
            child.stderr.closeConfirmed,
        ),
      );
      assert.equal(
        fs.calls.filter((call) => call.path.startsWith("/owned/user/.config/")).length,
        0,
        "no HOME metadata lookup or read",
      );
    },
  );
}

test("DDD29 S2A NEW D: disabled and absent frozen ignores survive actual parent and child preparation", async () => {
  for (const global of ["", ROOT + "/.git/missing-global-ignore"]) {
    await withIgnoreFixture(
      { global },
      async ({ fx, fs, start, metadata, coreExcludes, cached }) => {
        const parent = await start(101),
          child = await start(102, parent);
        for (const task of [parent, child]) {
          const root = task.original.artifact.describeExecution(),
            target = coreExcludes(root);
          assert.equal(root.mode, "git");
          assert.equal(fs.files.has(root.git.backend.commonDir + "/info/exclude"), false);
          assert.equal(fs.directories.has(root.git.backend.commonDir + "/info/exclude"), false);
          assert.equal(
            target,
            global === "" ? "" : root.git.backend.commonDir + "/codant-excludes/global-ignore",
          );
          if (target !== "")
            assert.equal(fs.files.has(target) || fs.directories.has(target), false);
          assert.ok(
            metadata(task, "exclude").some(
              (proof) => proof.state === "absent" && proof.bytes === 0,
            ),
          );
          assert.equal(metadata(task, "excludes").length === 0, global === "");
          if (global !== "")
            assert.ok(
              metadata(task, "excludes").every(
                (proof) => proof.state === "absent" && proof.sha256 === null,
              ),
            );
          assert.equal(
            artifactFacts(fx, task.taskId, "source-probe-confirmed")[0].gitSource.mode,
            "git",
          );
        }
        assert.equal(
          child.original.artifact.describeExecution().sourceExecutionRoot,
          parent.original.artifact.describeExecution().executionRoot,
        );
        cached();
      },
    );
  }
});

test("DDD29 S2A NEW E: original global and repository ignore bytes retain separate internal child sources and repository prefix", async () => {
  await withIgnoreFixture(
    { repositoryRoot: "/owned", global: "/owned/.git/global-ignore" },
    async ({ fx, fs, start, metadata, coreExcludes, cached }) => {
      const globalBytes = Buffer.from("# global tier\n/root-only\n*.cache\n"),
        repositoryBytes = Buffer.from("# repository tier\n!/root-only\n/repository-only\n");
      fx.state.gitFiles.file("/owned/.git/global-ignore", globalBytes);
      fx.state.gitFiles.file("/owned/.git/info/exclude", repositoryBytes);
      const sourceOpens = () =>
        fs.acquired.filter((record) =>
          ["/owned/.git/global-ignore", "/owned/.git/info/exclude"].includes(record.path),
        );
      const parent = await start(121),
        beforeChild = sourceOpens().length,
        child = await start(122, parent);
      assert.equal(
        sourceOpens().length,
        beforeChild,
        "child consumes parent-owned copies, not user originals",
      );
      for (const task of [parent, child]) {
        const root = task.original.artifact.describeExecution(),
          common = root.git.backend.commonDir;
        assert.equal(root.git.backend.prefix, "project/");
        assert.equal(root.executionRoot, root.worktreeRoot + "/project");
        assert.equal(coreExcludes(root), common + "/codant-excludes/global-ignore");
        assert.deepEqual(fs.files.get(coreExcludes(root)).bytes, globalBytes);
        assert.deepEqual(fs.files.get(common + "/info/exclude").bytes, repositoryBytes);
        assert.notDeepEqual(fs.files.get(coreExcludes(root)).bytes, repositoryBytes);
        assert.ok(metadata(task, "excludes").some((proof) => proof.sha256 === hash(globalBytes)));
        assert.ok(
          metadata(task, "exclude").some((proof) => proof.sha256 === hash(repositoryBytes)),
        );
        const proof = artifactFacts(fx, task.taskId, "source-probe-confirmed")[0].gitSource;
        assert.equal(proof.repository.prefix.replace(/\/$/u, ""), "project");
      }
      const parentRoot = parent.original.artifact.describeExecution();
      assert.ok(
        metadata(child, "excludes").every((proof) => proof.path === coreExcludes(parentRoot)),
      );
      assert.ok(
        metadata(child, "exclude").every(
          (proof) => proof.path === parentRoot.git.backend.commonDir + "/info/exclude",
        ),
      );
      cached();
    },
  );
});

for (const state of ["directory", "not-directory"]) {
  test("DDD29 S2A NEW F state-" + state + ": frozen ignore state retained", async () => {
    const global = ROOT + "/.git/ignore-source" + (state === "not-directory" ? "/global" : "");
    await withIgnoreFixture(
      { global },
      async ({ fx, fs, start, metadata, coreExcludes, cached }) => {
        if (state === "directory") fx.state.gitFiles.directory(global);
        else fx.state.gitFiles.file(posix.dirname(global), Buffer.from("real blocking ancestor\n"));
        const parent = await start(141),
          child = await start(142, parent);
        for (const task of [parent, child]) {
          const target = coreExcludes(task.original.artifact.describeExecution());
          assert.ok(metadata(task, "excludes").some((proof) => proof.state === state));
          if (state === "directory") assert.equal(fs.directories.has(target), true);
          else {
            assert.deepEqual(
              fs.files.get(posix.dirname(target)).bytes,
              Buffer.from("real blocking ancestor\n"),
            );
            assert.throws(() => fx.state.gitFiles.ports.lstatSync(target), {
              code: "ENOTDIR",
            });
            assert.equal(
              fs.acquired.some((record) => record.path === target),
              false,
            );
          }
        }
        cached();
      },
    );
  });
}

test("DDD29 S2A NEW F copy-cancel: original copy first-close owner survives cancellation", async () => {
  await withIgnoreFixture(
    { global: ROOT + "/.git/global-ignore" },
    async ({ fx, fs, start, wait, gates }) => {
      fx.state.gitFiles.file(ROOT + "/.git/global-ignore", Buffer.from("# held copy\n/held\n"));
      const originalOnCall = fs.onCall,
        admission = deferred();
      let held;
      fs.onCall = (call) => {
        originalOnCall?.(call);
        if (call.kind !== "close") return;
        fs.autoClose = true;
        if (
          held === undefined &&
          call.path.endsWith("/execution.git/codant-excludes/global-ignore")
        ) {
          held = call.record;
          gates.push(held.close);
          admission.resolve(call.record);
          fs.autoClose = false;
        }
      };
      const task = await start(161, undefined, false),
        original = task.original;
      const admitted = await wait(admission.promise, "accepted execution ignore first close");
      assert.equal(admitted, held);
      assert.ok(held);
      assert.equal(held.closes, 1);
      assert.equal(held.closed, false);
      const closing = observe(
        fx.runtime.cancelHunt(task.taskId, "cancel exact pending ignore copy"),
      );
      await until(() => original.execution.signal.aborted, "original execution revoked");
      await flush();
      assert.equal(fx.original(task.taskId), original);
      assert.equal(fs.handles.has(held), true);
      const cancellation = await wait(closing.promise, "cancel request receipt");
      assert.equal(cancellation.ok, true);
      assert.equal(cancellation.converged, false);
      assert.deepEqual(Object.keys(cancellation).sort(), ["converged", "ok"]);
      const physicalDone = observe(original.done);
      assert.equal(physicalDone.phase, "pending");
      assert.equal(original.returned, false);
      assert.throws(() => original.artifact.describeExecution());
      assert.equal(fx.state.workerCalls.length, 0);
      held.close.resolve();
      await wait(closing.promise, "same copy close and original cancellation");
      await wait(original.done, "cancelled original task done");
      assert.equal(held.closes, 1);
      assert.equal(held.closed, true);
      assert.equal(fs.handles.has(held), false);
      assert.equal(fx.state.workerCalls.length, 0);
      assert.ok(containsCause(original.startup.failure, original.execution.signal.reason));
      fs.onCall = originalOnCall;
    },
  );
});

const inventoryNames = Object.freeze(["new space\tline\n.txt", "second.txt"]);
async function withInventoryFixture(mode, inspect) {
  const records = inventoryNames.map((name) => Buffer.from("project/" + name + "\0"));
  await withFixture(
    {
      repository: true,
      autoReply: true,
      autoClose: true,
      ignoreFixture: { repositoryRoot: "/owned", global: "" },
      inventoryFixture: {
        names: inventoryNames,
        output: Buffer.concat(mode === "mismatch" ? records.slice(0, 1) : records),
      },
    },
    async (fx) => {
      const fs = fx.state.fileSystem.state,
        tasks = [],
        gates = [],
        inventories = [],
        sources = [],
        snapshots = [],
        writes = [],
        snapshotEntered = deferred();
      for (const name of inventoryNames)
        fx.state.gitFiles.file(ROOT + "/" + name, Buffer.from("original untracked bytes\n"));
      const { HuntGit } = await fx.load("core/src/ant/hunt-git.ts"),
        { HuntGitInputs } = await fx.load("core/src/ant/hunt-git-inputs.ts"),
        { HuntGitInventory } = await fx.load("core/src/ant/hunt-git-inventory.ts"),
        { HuntSnapshot } = await fx.load("core/src/ant/hunt-snapshot.ts");
      const probe = HuntGit.prototype.probe,
        inputCapture = HuntGitInputs.prototype.capture,
        inventoryCapture = HuntGitInventory.prototype.capture,
        inventoryFinish = HuntGitInventory.prototype.finish,
        snapshotCapture = HuntSnapshot.prototype.capture,
        onCall = fs.onCall;
      const wait = async (promise, label) => {
        const seen = observe(promise);
        for (let turn = 0; seen.phase === "pending" && turn < 12; turn++)
          await new Promise((resolve) => setImmediate(resolve));
        if (seen.phase === "pending")
          throw new AggregateError(
            tasks.flatMap((task) =>
              task.original.startup?.failure === undefined ? [] : [task.original.startup.failure],
            ),
            "finite original inventory observation pending: " + label,
          );
        return seen.promise;
      };
      const manifest = (task) =>
        retainedFile(fx, task.taskId)
          .bytes.toString("utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
      HuntGit.prototype.probe = function (...args) {
        const original = Reflect.apply(probe, this, args);
        void original.then(
          (source) => sources.push({ git: this, source }),
          () => undefined,
        );
        return original;
      };
      HuntGitInventory.prototype.capture = function (...args) {
        const objects = this.deps.git.describeObjects(),
          selection = this.deps.git.describeWorkingSelection(),
          original = Reflect.apply(inventoryCapture, this, args);
        inventories.push({
          inventory: this,
          objects,
          selection,
          original,
          observation: observe(original),
          finishes: [],
        });
        return original;
      };
      HuntGitInventory.prototype.finish = function (...args) {
        const original = Reflect.apply(inventoryFinish, this, args);
        inventories.find((entry) => entry.inventory === this)?.finishes.push(original);
        return original;
      };
      HuntSnapshot.prototype.capture = function (...args) {
        const original = Reflect.apply(snapshotCapture, this, args);
        snapshots.push({ snapshot: this, original });
        snapshotEntered.resolve();
        if (mode === "complete") {
          const task = tasks[0];
          task.cancel = fx.runtime.cancelHunt(task.taskId, "completed inventory boundary observed");
          observe(task.cancel);
        }
        return original;
      };
      HuntGitInputs.prototype.capture = function (...args) {
        const original = Reflect.apply(inputCapture, this, args);
        if (mode === "finish-first")
          void original.then(
            () => {
              const task = tasks[0];
              task.finish = task.original.artifact.finish();
              observe(task.finish);
            },
            () => undefined,
          );
        return original;
      };
      fs.onCall = (call) => {
        onCall?.(call);
        if (call.kind === "open" && call.path.endsWith("/manifest.jsonl"))
          void Promise.resolve().then(() => {
            const native = call.record.handle.write;
            call.record.handle.write = function (...args) {
              const original = Reflect.apply(native, this, args);
              writes.push({ record: call.record, original, observation: observe(original) });
              return original;
            };
          });
      };
      const start = (number) => {
        const taskId = fx.addTask(number),
          model = deferred();
        fx.state.modelResults.set(taskId, model);
        fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
        const original = fx.original(taskId),
          task = { taskId, original, model };
        assert.ok(original);
        tasks.push(task);
        void original.done.then(() =>
          snapshotEntered.reject(
            original.startup?.failure ?? new Error("original done before Snapshot capture"),
          ),
        );
        return task;
      };
      let failure;
      try {
        await inspect({
          fx,
          fs,
          start,
          wait,
          manifest,
          records,
          tasks,
          gates,
          inventories,
          sources,
          snapshots,
          snapshotEntered,
          writes,
        });
      } catch (cause) {
        failure = cause;
      } finally {
        const errors = [],
          closing = [];
        fs.inventoryWrite = undefined;
        fs.onCall = onCall;
        fs.autoClose = true;
        for (const task of tasks)
          if (!task.original.returned && !task.original.execution.signal.aborted)
            closing.push(fx.runtime.cancelHunt(task.taskId, "original inventory fixture cleanup"));
        for (const gate of gates) gate.resolve();
        for (const task of tasks) task.model.resolve(answer());
        for (const promise of [
          ...closing,
          ...tasks.flatMap((task) => [
            ...(task.cancel === undefined ? [] : [task.cancel]),
            ...(task.finish === undefined ? [] : [task.finish]),
            task.original.done,
          ]),
        ])
          try {
            await wait(promise, "same original done/close");
          } catch (cause) {
            errors.push(cause);
          }
        try {
          fx.runtime.stop();
          await wait(fx.runtime.drain(), "same runtime stop/drain");
        } catch (cause) {
          errors.push(cause);
        }
        HuntGit.prototype.probe = probe;
        HuntGitInputs.prototype.capture = inputCapture;
        HuntGitInventory.prototype.capture = inventoryCapture;
        HuntGitInventory.prototype.finish = inventoryFinish;
        HuntSnapshot.prototype.capture = snapshotCapture;
        if (failure !== undefined || errors.length > 0)
          throw new AggregateError(
            [
              ...(failure === undefined ? [] : [failure]),
              ...errors,
              ...tasks.flatMap((task) =>
                task.original.startup?.failure === undefined ? [] : [task.original.startup.failure],
              ),
            ],
            "inventory assertion/original cleanup failed",
            { cause: failure ?? errors[0] },
          );
      }
      assert.equal(fs.handles.size, 0);
      assert.ok(fs.acquired.every((record) => record.closes === 1 && record.closed));
      assert.equal(fx.state.timers.size, 0);
      assert.equal(fx.state.busObservers.size, 0);
      assert.equal(fx.runtime.hasActiveWork(), false);
      assert.ok(tasks.every((task) => fx.original(task.taskId) === undefined));
      assert.ok(
        fx.state.processes.children.every(
          (child) =>
            child.closeConfirmed &&
            [child.stdin, child.stdout, child.stderr].every(
              (pipe) =>
                pipe.closeConfirmed && pipe.callbacks.every((callback) => callback.confirmed),
            ),
        ),
      );
    },
  );
}

test("DDD29 S2C NEW G inventory-ledger: real preparation completes raw inventory and rejects a missing native other", async () => {
  for (const mode of ["complete", "mismatch"])
    await withInventoryFixture(
      mode,
      async ({
        fx,
        start,
        wait,
        manifest,
        records,
        inventories,
        sources,
        snapshots,
        snapshotEntered,
      }) => {
        const task = start(mode === "complete" ? 181 : 182);
        if (mode === "complete") await wait(snapshotEntered.promise, "inventory precedes Snapshot");
        await wait(task.original.done, "original preparation terminal");
        assert.equal(inventories.length, 1);
        const captured = inventories[0],
          deps = captured.inventory.deps,
          rows = manifest(task),
          data = rows.filter((row) => row.data?.kind?.startsWith("inventory-")),
          entries = data.filter((row) => row.data.kind === "inventory-entry"),
          complete = data.filter((row) => row.data.kind === "inventory-complete"),
          policy = data.find((row) => row.data.kind === "inventory-policy").data,
          selected = fx.state.processes.calls.filter((call) => call.purpose === "inventory-others");
        assert.equal(deps.artifact, task.original.artifact.retained);
        assert.equal(deps.signal, task.original.execution.signal);
        assert.equal(deps.source, sources.find((entry) => entry.git === deps.git).source);
        assert.equal(captured.selection.objects, captured.objects);
        assert.equal(captured.selection.context, captured.objects.context);
        assert.equal(
          captured.objects.stageRecords.length,
          0,
          "actual sealed empty index; no second stage process",
        );
        assert.equal(policy.sourceRoot, ROOT);
        assert.equal(policy.repositoryRoot, "/owned");
        assert.equal(policy.prefix, "project/");
        assert.equal(policy.exclusions.repositoryIncludes, "captured-effective-config-graph");
        assert.equal(policy.exclusions.versionsConfirmed, true);
        assert.equal(selected.length, 1);
        assert.deepEqual(selected[0].args.slice(-7), [
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
          "--full-name",
          "--",
          "project/",
        ]);
        assert.equal(entries.length, mode === "complete" ? 2 : 1);
        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index].data;
          assert.equal(entry.stream, "others");
          assert.equal(entry.rawBase64, records[index].toString("base64"));
          assert.equal(entry.pathBytes, records[index].subarray(0, -1).toString("base64"));
          assert.equal(entry.path, "project/" + inventoryNames[index]);
          assert.equal(entry.relativePath, inventoryNames[index]);
          assert.equal(entry.recordComplete, true);
          assert.equal(entry.stage, undefined);
        }
        assert.equal(fx.state.workers.length, 0);
        assert.equal(fx.state.workerCalls.length, 0);
        if (mode === "complete") {
          assert.equal(captured.observation.phase, "resolved");
          assert.equal(complete.length, 1);
          assert.equal(snapshots.length, 1);
          const inventory = complete[0].data,
            raw = Buffer.concat(records);
          assert.equal(inventory.listComplete, true);
          assert.equal(inventory.indexVersionConfirmed, true);
          assert.equal(inventory.baselineComplete, false);
          assert.equal(inventory.isolated, false);
          assert.equal(inventory.uniquePaths, 2);
          assert.equal(
            inventory.metadataBytes,
            records.reduce(
              (sum, record, index) =>
                sum + record.length + Buffer.byteLength(ROOT + "/" + inventoryNames[index]),
              0,
            ),
          );
          assert.deepEqual(
            { ...inventory.streams.others },
            {
              rawBytes: raw.length,
              rawRecords: 2,
              rawSha256: hash(raw),
              savedBytes: raw.length,
              savedRecords: 2,
              savedSha256: hash(raw),
            },
          );
          assert.deepEqual(
            { ...inventory.streams.stage },
            {
              rawBytes: 0,
              rawRecords: 0,
              rawSha256: hash(Buffer.alloc(0)),
              savedBytes: 0,
              savedRecords: 0,
              savedSha256: hash(Buffer.alloc(0)),
            },
          );
          assert.ok(
            data.every((row, index) => index === 0 || data[index - 1].sequence < row.sequence),
          );
          assert.equal(data.at(-1), complete[0]);
          const evidence = artifactFacts(fx, task.taskId, "git-inputs-retained");
          assert.equal(evidence.length, 1);
          assert.equal(evidence[0].inventory.listComplete, true);
          assert.deepEqual(evidence[0].inventory.streams, inventory.streams);
          assert.equal(fx.card(task.taskId).status, "cancelled");
        } else {
          assert.equal(captured.observation.phase, "rejected");
          assert.match(
            captured.observation.error.message,
            /原native other清单与同完整选择集合未闭合/u,
          );
          assert.ok(containsCause(task.original.startup.failure, captured.observation.error));
          assert.equal(complete.length, 0);
          assert.equal(captured.inventory.provenance.listComplete, false);
          assert.equal(snapshots.length, 0);
          assert.equal(artifactFacts(fx, task.taskId, "git-inputs-retained").length, 0);
          assert.equal(fx.card(task.taskId).status, "failed");
        }
        assert.equal(retainedFile(fx, task.taskId).closes, 1);
      },
    );
});

test("DDD29 S2C NEW H inventory-cancel: accepted original ledger write and first close retain the same task", async () => {
  await withInventoryFixture(
    "cancel",
    async ({ fx, fs, start, wait, records, gates, inventories, snapshots, writes, manifest }) => {
      const accepted = deferred(),
        writeGate = deferred();
      let held;
      gates.push(writeGate);
      fs.inventoryWrite = (record, written) => {
        if (!record.path.endsWith("/manifest.jsonl")) return;
        const row = JSON.parse(written.toString("utf8"));
        if (held === undefined && row.data?.kind === "inventory-entry") {
          held = record;
          accepted.resolve();
          return writeGate.promise;
        }
      };
      const onCall = fs.onCall;
      fs.onCall = (call) => {
        onCall?.(call);
        if (call.kind === "close" && call.record === held) {
          fs.autoClose = false;
          gates.push(held.close);
        }
      };
      const task = start(183),
        original = task.original,
        resources = original.resources,
        done = observe(original.done);
      await wait(accepted.promise, "original FD accepts first inventory record");
      const sink = writes.find(
          (entry) => entry.record === held && entry.observation.phase === "pending",
        ),
        captured = inventories[0],
        raw = Buffer.concat(records);
      assert.ok(sink);
      assert.equal(captured.inventory.deps.artifact, original.artifact.retained);
      assert.equal(captured.inventory.provenance.streams.others.rawBytes, raw.length);
      assert.equal(captured.inventory.provenance.streams.others.rawRecords, 2);
      assert.equal(captured.inventory.provenance.streams.others.savedBytes, 0);
      assert.equal(done.phase, "pending");
      const cancelled = await wait(
          fx.runtime.cancelHunt(task.taskId, "cancel original inventory sink"),
          "same task cancellation receipt",
        ),
        cause = original.execution.signal.reason;
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.converged, false);
      await until(
        () => held.closes === 1,
        "original manifest first close requested during held write",
      );
      const boundary = fs.calls.length,
        processes = fx.state.processes.children.length;
      assert.equal(held.closed, false);
      assert.equal(sink.observation.phase, "pending");
      assert.equal(fx.original(task.taskId), original);
      assert.equal(original.resources, resources);
      assert.throws(() => resources());
      assert.equal(fx.card(task.taskId).lease.agentId, original.identity.agentId);
      assert.ok(
        captured.finishes.length > 0,
        "finish revokes Inventory before its capture can settle",
      );
      assert.ok(
        fx.state.processes.children.every(
          (child) =>
            child.closeConfirmed &&
            [child.stdin, child.stdout, child.stderr].every((pipe) => pipe.closeConfirmed),
        ),
      );
      held.close.resolve();
      await flush();
      assert.equal(held.closed, true);
      assert.equal(held.closes, 1);
      assert.equal(
        done.phase,
        "pending",
        "physical closes cannot settle the accepted original sink",
      );
      assert.equal(sink.observation.phase, "pending");
      assert.equal(fx.original(task.taskId), original);
      assert.equal(original.resources, resources);
      assert.throws(() => resources());
      writeGate.resolve();
      await wait(original.done, "same accepted write and original task done");
      assert.equal(sink.observation.phase, "resolved");
      assert.equal(captured.observation.phase, "rejected");
      assert.ok(containsCause(captured.observation.error, cause));
      assert.ok(containsCause(original.startup.failure, cause));
      assert.ok(captured.finishes.every((promise) => promise === captured.finishes[0]));
      assert.equal(fx.card(task.taskId).status, "cancelled");
      assert.equal(fx.original(task.taskId), undefined);
      assert.equal(original.resources, resources);
      assert.equal(held.closes, 1);
      assert.equal(original.artifact.retained.provenance.sha256, hash(held.bytes));
      assert.equal(
        fs.calls
          .slice(boundary)
          .filter((call) => ["write", "stat", "sync", "read"].includes(call.kind)).length,
        0,
      );
      assert.equal(fx.state.processes.children.length, processes);
      assert.equal(snapshots.length, 0);
      assert.equal(fx.state.workerCalls.length, 0);
      assert.equal(
        manifest(task).filter((row) => row.data?.kind === "inventory-complete").length,
        0,
      );
      const fact = artifactFacts(fx, task.taskId, "native-close-confirmed").at(-1);
      assert.ok(fact);
      assert.equal(fact.inventory.listComplete, false);
      assert.deepEqual(
        { ...fact.inventory.streams.others },
        {
          rawBytes: raw.length,
          rawRecords: 2,
          rawSha256: hash(raw),
          savedBytes: 0,
          savedRecords: 0,
          savedSha256: hash(Buffer.alloc(0)),
        },
      );
    },
  );
});

test("DDD29 S2C NEW I inventory-finish-first: original completed Inputs cannot register inventory after finish", async () => {
  await withInventoryFixture(
    "finish-first",
    async ({ fx, start, wait, manifest, inventories, snapshots }) => {
      const task = start(184),
        original = task.original;
      await wait(original.done, "finish wins the original Inputs continuation");
      assert.ok(task.finish);
      await wait(task.finish, "same original artifact finish");
      assert.equal(inventories.length, 0);
      assert.equal(snapshots.length, 0);
      assert.equal(fx.state.workerCalls.length, 0);
      assert.equal(fx.state.workers.length, 0);
      assert.equal(
        fx.state.processes.calls.filter((call) => call.purpose === "inventory-others").length,
        0,
      );
      assert.match(original.startup.failure.message, /原工件已封口，未派发Git清单/u);
      const rows = manifest(task);
      assert.equal(rows.filter((row) => row.data?.kind === "git-inputs-retained").length, 1);
      assert.equal(rows.filter((row) => row.data?.kind?.startsWith("inventory-")).length, 0);
      assert.ok(artifactFacts(fx, task.taskId).every((fact) => !Object.hasOwn(fact, "inventory")));
      assert.equal(fx.card(task.taskId).status, "failed");
      assert.equal(fx.original(task.taskId), undefined);
      assert.equal(retainedFile(fx, task.taskId).closes, 1);
      assert.equal(retainedFile(fx, task.taskId).closed, true);
    },
  );
});

// Exact original C1b1 serializers and 224/225/226 corruption operations; no parser is copied.
const indexEntry = (version, algorithm, pathname, { extended = false, strip = 0 } = {}) => {
  const name = Buffer.from(pathname),
    oidBytes = algorithm === "sha1" ? 20 : 32,
    fixed = Buffer.alloc(40 + oidBytes + 2 + (extended ? 2 : 0));
  fixed.writeUInt32BE(0o100644, 24);
  fixed.fill(0x11, 40, 40 + oidBytes);
  fixed.writeUInt16BE(name.length | (extended ? 0x4000 : 0), 40 + oidBytes);
  if (extended) fixed.writeUInt16BE(0x4000, 42 + oidBytes);
  if (version === 4) {
    assert.ok(strip >= 0 && strip < 128, "only a supplied one-byte OFS_DELTA value is used");
    return Buffer.concat([fixed, Buffer.from([strip]), name, Buffer.from([0])]);
  }
  const unpadded = Buffer.concat([fixed, name, Buffer.from([0])]);
  return Buffer.concat([unpadded, Buffer.alloc((8 - (unpadded.length % 8)) % 8)]);
};
const indexExtension = (signature, bytes) => {
  assert.equal(Buffer.byteLength(signature), 4);
  const header = Buffer.alloc(8);
  header.write(signature, 0, "ascii");
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
};
const rawIndex = (version, algorithm, entries, extensions = [], omitted = false) => {
  const header = Buffer.alloc(12);
  header.write("DIRC", 0, "ascii");
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(entries.length, 8);
  const content = Buffer.concat([header, ...entries, ...extensions]);
  const checksum = createHash(algorithm).update(content).digest();
  return Buffer.concat([content, omitted ? Buffer.alloc(checksum.length) : checksum]);
};
const splitIndexFacts = () => {
  const shared = rawIndex(2, "sha1", [indexEntry(2, "sha1", "project/file.txt")]);
  const oid = shared.subarray(-20),
    emptyDelete = Buffer.from("0000000000000001000000000000000000000000", "hex"),
    replaceFirst = Buffer.from("00000001000000020000000200000000000000000000000100000000", "hex");
  const main = rawIndex(
    2,
    "sha1",
    [indexEntry(2, "sha1", "")],
    [indexExtension("link", Buffer.concat([oid, emptyDelete, replaceFirst]))],
  );
  return { shared, main, oid: oid.toString("hex") };
};
const split = splitIndexFacts(),
  corruptShared = Buffer.from(split.shared);
corruptShared[40] ^= 1;
const badExtension = Buffer.alloc(9);
badExtension.write("TREE", 0, "ascii");
badExtension.writeUInt32BE(4096, 4);
const badMagic = rawIndex(2, "sha1", []);
badMagic[0] |= 0x80; // A valid checksum must not hide high-bit aliases of the DIRC signature.
createHash("sha1")
  .update(badMagic.subarray(0, -20))
  .digest()
  .copy(badMagic, badMagic.length - 20);

for (const scenario of [
  {
    number: 224,
    name: "index-extension",
    main: rawIndex(2, "sha1", [], [badExtension]),
    error: "原index extension越界",
  },
  {
    number: 225,
    name: "shared-checksum",
    main: split.main,
    shared: corruptShared,
    sharedOID: split.oid,
    error: "原index checksum不匹配",
  },
  {
    number: 226,
    name: "index-signature",
    main: badMagic,
    error: "原index头截断或签名无效",
  },
]) {
  test(
    "DDD29 S2C NEW J " +
      scenario.name +
      ": malformed original index survives actual preparation failure",
    async () => {
      await withInventoryFixture(
        "bad-index",
        async ({ fx, fs, start, wait, manifest, inventories, snapshots }) => {
          const { HuntGitInputs } = await fx.load("core/src/ant/hunt-git-inputs.ts"),
            { HuntGitObjects } = await fx.load("core/src/ant/hunt-git-objects.ts"),
            { HuntSnapshot } = await fx.load("core/src/ant/hunt-snapshot.ts");
          const capture = HuntGitInputs.prototype.capture,
            prepare = HuntGitObjects.prototype.prepare,
            captureObjects = HuntSnapshot.prototype.captureGitObjects,
            inputs = [],
            preparations = [],
            objectStores = [];
          HuntGitInputs.prototype.capture = function (...args) {
            const original = Reflect.apply(capture, this, args);
            inputs.push({ owner: this, original, observation: observe(original) });
            return original;
          };
          HuntGitObjects.prototype.prepare = function (...args) {
            const original = Reflect.apply(prepare, this, args);
            preparations.push({ owner: this, original, observation: observe(original) });
            return original;
          };
          HuntSnapshot.prototype.captureGitObjects = function (...args) {
            const original = Reflect.apply(captureObjects, this, args);
            objectStores.push(original);
            return original;
          };
          const originals = [{ purpose: "index", path: "/owned/.git/index", bytes: scenario.main }];
          if (scenario.shared !== undefined)
            originals.push({
              purpose: "shared-index",
              path: "/owned/.git/sharedindex." + scenario.sharedOID,
              bytes: scenario.shared,
            });
          for (const original of originals) fx.state.gitFiles.file(original.path, original.bytes);
          try {
            const task = start(scenario.number),
              original = task.original,
              resources = original.resources;
            await wait(original.done, "same malformed-index task and original physical resources");
            assert.equal(original.returned, true);
            assert.equal(fx.original(task.taskId), undefined);
            assert.equal(original.resources, resources);
            assert.doesNotThrow(() => resources());
            assert.equal(fx.card(task.taskId).status, "failed");
            assert.equal(fx.card(task.taskId).lease, undefined);
            assert.equal(original.startup.factConfirmed, true);
            assert.equal(original.startup.terminal, "confirmed");
            assert.equal(preparations.length, 1);
            const rejected = preparations[0];
            assert.equal(rejected.observation.phase, "rejected");
            assert.equal(rejected.observation.error.message, scenario.error);
            assert.ok(containsCause(original.startup.failure, rejected.observation.error));
            assert.throws(() => rejected.owner.describe(), /原object inputs未完成/u);
            assert.equal(inputs.length, 1);
            assert.equal(inputs[0].observation.phase, "rejected");
            assert.equal(inputs[0].observation.error, rejected.observation.error);
            assert.equal(inputs[0].owner.provenance.retained, false);
            const rows = manifest(task);
            assert.equal(rows.filter((row) => row.data?.kind === "git-inputs-retained").length, 0);
            assert.equal(
              rows.filter((row) => row.data?.kind === "git-stage-object-inputs").length,
              0,
            );
            assert.equal(
              rows.filter((row) => row.data?.kind === "git-object-store-retained").length,
              0,
            );
            assert.equal(objectStores.length, 0);
            assert.equal(
              fx.state.processes.calls.filter(
                (call) => call.kind === "spawn" && call.args.includes("ls-files"),
              ).length,
              0,
            );
            assert.equal(inventories.length, 0);
            assert.equal(snapshots.length, 0);
            assert.equal(fx.state.workers.length, 0);
            assert.equal(fx.state.workerCalls.length, 0);
            assert.equal(fx.state.claims.length, 1);
            assert.equal(fx.state.gitCalls.length, 0);
            for (const input of originals) {
              const proofs = rows.filter(
                (row) =>
                  row.data?.kind === "git-metadata-input" &&
                  row.data.purpose === input.purpose &&
                  row.data.path === input.path,
              );
              assert.equal(proofs.length, 1);
              const proof = proofs[0].data,
                expectedPath =
                  input.purpose === "index"
                    ? "common/index"
                    : "common/sharedindex." + scenario.sharedOID;
              assert.equal(proof.privatePath, expectedPath);
              assert.equal(proof.state, "file");
              assert.equal(proof.bytes, input.bytes.length);
              assert.equal(proof.sha256, hash(input.bytes));
              assert.equal(proof.resourcesClosed, true);
              const path =
                  original.artifact.retained.dir + "/baseline/git-read-view/" + proof.privatePath,
                stored = fs.files.get(path),
                writers = fs.acquired.filter(
                  (record) => record.path === path && record.flags === "wx+",
                );
              assert.ok(stored, "original captured bytes must survive the rejected parser");
              assert.deepEqual(stored.bytes, input.bytes);
              assert.equal(stored.bytes.length, input.bytes.length);
              assert.equal(hash(stored.bytes), proof.sha256);
              assert.equal(writers.length, 1);
              const writer = writers[0],
                calls = fs.calls.filter((call) => call.record === writer);
              assert.ok(writer.writes > 0);
              assert.equal(writer.syncs, 1);
              assert.ok(writer.reads > 0);
              assert.equal(writer.closes, 1);
              assert.equal(writer.closed, true);
              assert.equal(writer.handle.fd, -1);
              assert.equal(writer.mode, 0o600);
              assert.equal(
                calls
                  .filter((call) => call.kind === "read")
                  .reduce((bytes, call) => bytes + call.bytesRead, 0),
                input.bytes.length,
              );
              const first = (kind) => calls.findIndex((call) => call.kind === kind);
              assert.ok(
                first("open") < first("write") &&
                  first("write") < first("sync") &&
                  first("sync") < first("read") &&
                  first("read") < first("close"),
              );
              assert.deepEqual(fs.files.get(input.path).bytes, input.bytes);
              assert.equal(
                fs.calls.filter((call) => call.kind === "write" && call.path === input.path).length,
                0,
              );
            }
            original.artifact.assertSettled();
            assert.equal(retainedFile(fx, task.taskId).closes, 1);
            assert.equal(retainedFile(fx, task.taskId).closed, true);
            assert.equal(
              original.artifact.retained.provenance.sha256,
              hash(retainedFile(fx, task.taskId).bytes),
            );
          } finally {
            HuntGitInputs.prototype.capture = capture;
            HuntGitObjects.prototype.prepare = prepare;
            HuntSnapshot.prototype.captureGitObjects = captureObjects;
          }
        },
      );
    },
  );
}
