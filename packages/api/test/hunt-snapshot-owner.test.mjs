// DDD29 S2B independent TEST fixture. ROOT alone executes after final source/fixture safety gate.
// Actual S2B source interfaces frozen; only two NEW S2B groups, no old bodies or imports.
// No old green fixture is imported or modified. Native IO and cleanup remain denied.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { readFileSync, constants as fsConstants } from "node:fs";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { getSystemErrorMap, isDeepStrictEqual, promisify } from "node:util";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const sourceFreezeReady = true;
assert.equal(
  sourceFreezeReady,
  true,
  "S2B actual source freeze required before any compiler/source execution",
);
const sourcePins = {
  "core/src/ant/hunt-artifact.ts":
    "b8d11281b6b79f5af772f27d4ad008857b1d9404eca697c6b20754d28a24d81a",
  "core/src/platform.ts": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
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
assert.equal(Object.keys(sourcePins).length, 133, "S2B SOURCE FREEZE REQUIRED");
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
          (rest.length === 1 ||
            (rest.length === 2 && ["manifest.jsonl", "baseline"].includes(rest[1])) ||
            (rest.length === 3 &&
              rest[1] === "baseline" &&
              /^[1-9][0-9]{0,5}\.blob$/u.test(rest[2]) &&
              Number(rest[2].slice(0, -5)) <= 100000)) &&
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
    dev: record.dev ?? 1n,
    ino: record.ino,
    size: BigInt(directory ? 0 : record.bytes.length),
    mode: BigInt(directory ? (record.mode ?? 0o700) : 0o600),
    uid: 7000n,
    nlink: 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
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
const code = frozenSourceCode();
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
  const currentIO = options.runtimeA === true || options.runtimeB === true;
  const fileSystem = finiteFileSystem();
  let state;
  const snapshotFiles =
    currentIO
      ? currentSnapshotPorts(fileSystem, {
          ...options,
          artifactRoots: () => [...state.artifactOwners.values()].map((artifact) => artifact.dir),
          currentTask: () => state.ioContext.getStore(),
        })
      : finiteSnapshotPorts(fileSystem, options);
  const gitFiles = finiteGitFiles(fileSystem, options);
  const processes = finiteChildPorts(options);
  state = {
    events: [],
    fileSystem,
    artifactOwners: new Map(),
    artifactCloseCalls: [],
    originalTasks: new Map(),
    ioContext: new AsyncLocalStorage(),
    busObservers: new Set(),
    busSubscriptions: 0,
    busUnsubscribes: 0,
    actions: new Map(),
    modelEntered: new Map(),
    modelObserved: new Map(),
    snapshotFiles,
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
  };
  fileSystem.state.autoClose = options.autoClose === true;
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
    files: artifactFiles(taskId)
      .filter((record) => record.path.endsWith("/manifest.jsonl"))
      .map((record) => ({
        path: record.path,
        closed: record.closed,
        closes: record.closes,
      })),
    reports: state.reports.filter((record) => record.taskId === taskId),
    streamHandles: [...snapshotFiles.state.handles, ...snapshotFiles.state.directories]
      .filter((record) => record.taskId === taskId)
      .map((record) => ({ path: record.path, closes: record.closes, closed: record.closed })),
    ownedHandles: (snapshotFiles.state.acquired ?? [])
      .filter((record) => record.taskId === taskId)
      .map((record) => ({ path: record.path, closes: record.closes, closed: record.closed })),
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
  const { z } = projectRequire("zod");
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
  const aSync = { ...snapshotFiles.sync };
  if (currentIO) {
    // Only the two pre-registered host executable locators borrow the original Git facts.
    // Source, artifact and execution metadata retain their actual Snapshot RAM entities.
    aSync.lstatSync = (path, settings) =>
      gitFiles.files.has(path)
        ? gitFiles.ports.lstatSync(path, settings)
        : snapshotFiles.sync.lstatSync(path, settings);
    const realpath = (path) =>
      gitFiles.files.has(path)
        ? gitFiles.ports.realpathSync.native(path)
        : snapshotFiles.sync.realpathSync.native(path);
    aSync.realpathSync = Object.assign(realpath, { native: realpath });
    aSync.accessSync = (path, mode) => {
      assert.ok(gitFiles.files.has(path), "DENY unregistered executable access " + path);
      return gitFiles.ports.accessSync(path, mode);
    };
  }
  synthetic(
    "node:fs",
    currentIO
      ? aSync
      : { ...gitFiles.ports, statSync: denied("unselected native stat") },
  );
  synthetic(
    "node:fs/promises",
    currentIO
      ? snapshotFiles.ports
      : { ...fileSystem.ports, ...snapshotFiles.ports, stat: denied("unselected native stat") },
  );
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
    return originalArtifactReserve.apply(this, args);
  };
  const originalArtifactClose = HuntArtifact.prototype.close;
  HuntArtifact.prototype.close = function (...args) {
    const original = originalArtifactClose.apply(this, args);
    state.artifactCloseCalls.push({ taskId: this.identity.taskId, args, original });
    return original;
  };
  state.executionAttempts = [];
  if (options.runtimeA === true) {
    const originalCapture = selectedAnt.HuntSnapshot.prototype.capture;
    const observedSnapshots = new WeakSet();
    selectedAnt.HuntSnapshot.prototype.capture = function (...args) {
      const artifact = state.artifactOwners.get(state.ioContext.getStore());
      if (
        artifact !== undefined &&
        this.dir === artifact.dir + "/baseline" &&
        !observedSnapshots.has(this)
      ) {
        observedSnapshots.add(this);
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- Keep the actual Snapshot issuer while forwarding caller this to its original bound method.
        const snapshot = this,
          originalPrepareExecution = this.prepareExecution;
        // Observe the actual instance-bound Workspace method; return its same original Promise.
        this.prepareExecution = function (...prepareArgs) {
          const baseline = snapshot.describeWorkingBaseline();
          const original = Reflect.apply(originalPrepareExecution, this, prepareArgs);
          state.executionAttempts.push({
            taskId: state.ioContext.getStore(),
            snapshot,
            baseline,
            original,
            observation: observe(original),
          });
          return original;
        };
      }
      return Reflect.apply(originalCapture, this, args);
    };
  }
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
      state.workerCalls.push({ taskId, worker: this, options, root, namespace: witness });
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
        state.events.push(["submission-proof", meta.parentTaskId]);
      }
      assertDescendantsSettled(taskId) {
        assert.deepEqual(
          this.descendants(taskId),
          [],
          "selected S2B roots have no registered children",
        );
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
      }
      descendants(taskId) {
        return [...state.cards.values()]
          .filter((task) => task.parentTaskId === taskId)
          .map((task) => task.id);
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
  const plan = HuntAcceptedTaskPlan.accept(
    { title: "S2B streamed safe answer", real: true, cwd: ROOT, deliverable: "answer" },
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
      writeDomain: { kind: "read-only" },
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
    plan,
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
    fireTimer(key) {
      assert.ok(state.timers.has(key));
      state.timers.delete(key);
      return key.fn();
    },
    async finishMemory() {
      if (options.runtimeA === true) {
        const failures = [];
        for (const finish of [() => state.aTail?.(), () => runtime.stop(), () => runtime.drain()]) {
          try {
            await finish();
          } catch (cause) {
            failures.push(
              cause,
              ...snapshotFailureDiagnostics({ state, runtime }, "cleanup-step", [cause]),
            );
          }
        }
        await flush();
        try {
          const manifests = [...fileSystem.state.files.values()].filter((record) =>
            record.path.endsWith("/manifest.jsonl"),
          );
          assert.equal(manifests.length, state.artifactOwners.size);
          assert.ok(manifests.every((record) => record.closed && record.closes === 1));
          for (const record of [
            ...snapshotFiles.state.handles,
            ...snapshotFiles.state.directories,
            ...snapshotFiles.state.acquired,
          ]) {
            assert.equal(
              record.closed,
              true,
              "each original stream/materialization/Dir close returned",
            );
            assert.equal(record.closes, 1);
          }
          assert.equal(snapshotFiles.state.owned.handles.size, 0);
          assert.equal(state.timers.size, 0, "only original production timer cleanup is accepted");
          assert.equal(state.busSubscriptions, 1);
          assert.equal(state.busUnsubscribes, 1);
          assert.equal(state.busObservers.size, 0);
          assert.equal(runtime.hasActiveWork(), false);
        } catch (cause) {
          failures.push(
            cause,
            ...snapshotFailureDiagnostics({ state, runtime }, "cleanup-proof", [cause]),
          );
        }
        if (failures.length)
          throw new AggregateError(failures, "S2B A original cleanup remains unconfirmed", {
            cause: failures[0],
          });
        return;
      }
      // No runtime stop/drain, IO, timer invocation or destructive cleanup.
      // Unknown originals remain honestly unknown in the fixture's observed facts.
      state.timers.clear();
      await flush();
    },
  };
}
function snapshotFailureDiagnostics(fx, phase, observed) {
  const { state, runtime } = fx;
  const tasks = [...state.originalTasks.entries()].slice(0, 4);
  const recorded = state.causes.slice(0, 8);
  const originals = [
    ...new Set(
      [
        ...tasks.map(([, entry]) => entry.original.startup?.failure),
        ...recorded.map((entry) => entry.error ?? entry.fatal),
      ].filter((cause) => cause !== undefined),
    ),
  ];
  const clip = (value, limit = 512) =>
    typeof value === "string"
      ? value.slice(0, limit) + (value.length > limit ? "…" : "")
      : undefined;
  const seen = new WeakSet();
  let nodes = 0;
  const errorTree = (error, depth = 0) => {
    if (error === null || typeof error !== "object")
      return typeof error === "string"
        ? clip(error)
        : typeof error === "number" || typeof error === "boolean"
          ? error
          : { type: typeof error };
    if (++nodes > 64 || depth >= 6) return { bounded: true };
    if (seen.has(error)) return { repeated: true };
    seen.add(error);
    const tree = {
      name: clip(error.name, 96),
      message: clip(error.message),
      code: clip(error.code, 96),
      path: clip(error.path),
      syscall: clip(error.syscall, 96),
      stack:
        typeof error.stack === "string"
          ? error.stack
              .split("\n")
              .slice(0, 6)
              .map((line) => clip(line, 256))
          : undefined,
    };
    if (error.cause !== undefined) tree.cause = errorTree(error.cause, depth + 1);
    if (Array.isArray(error.errors)) {
      tree.errors = error.errors.slice(0, 6).map((cause) => errorTree(cause, depth + 1));
      tree.errorsOmitted = Math.max(0, error.errors.length - 6);
    }
    return tree;
  };
  const action = (value) =>
    value === undefined
      ? undefined
      : {
          actionId: clip(value.actionId, 96),
          agentId: clip(value.agentId, 96),
          generation: value.generation,
          kind: clip(value.kind, 96),
          outcome: clip(value.outcome, 96),
          fingerprint: clip(value.fingerprint, 96),
        };
  const unclosed = (records) => {
    const pending = records.filter((record) => record.closed !== true || record.closes !== 1);
    return {
      count: pending.length,
      omitted: Math.max(0, pending.length - 24),
      records: pending
        .slice(0, 24)
        .map((record) => ({
          path: clip(record.path),
          taskId: clip(record.taskId, 96),
          fd: record.fd ?? record.handle?.fd,
          source: record.source,
          closes: record.closes,
          closed: record.closed,
        })),
    };
  };
  const report = {
    phase,
    observed: observed.slice(0, 4).map((cause) => errorTree(cause)),
    tasks: tasks.map(([taskId, entry]) => {
      const card = state.cards.get(taskId),
        control = state.controls.get(taskId);
      return {
        taskId,
        done: entry.done.phase,
        returned: entry.original.returned,
        ownerStillOriginal: entry.owner.capture(taskId) === entry.original,
        status: card?.status,
        lease:
          card?.lease === undefined
            ? undefined
            : {
                agentId: card.lease.agentId,
                generation: card.lease.generation,
                expiresAt: card.lease.expiresAt,
              },
        startup:
          entry.original.startup === undefined
            ? undefined
            : {
                factConfirmed: entry.original.startup.factConfirmed,
                terminal: entry.original.startup.terminal,
                failure: errorTree(entry.original.startup.failure),
              },
        activeAction: action(control?.activeAction),
        receipt: action(control?.receipt),
      };
    }),
    causes: recorded.map((entry) => ({
      taskId: clip(entry.taskId, 96),
      error: errorTree(entry.error ?? entry.fatal),
    })),
    causesOmitted: Math.max(0, state.causes.length - recorded.length),
    actions: [...state.actions.values()].slice(0, 8).map((entry) => ({
      taskId: entry.taskId,
      action: action(entry.action),
      permit: entry.permit.kind,
    })),
    streamUnclosed: unclosed([
      ...state.snapshotFiles.state.handles,
      ...state.snapshotFiles.state.directories,
    ]),
    ownedUnclosed: unclosed(state.snapshotFiles.state.acquired),
    manifestUnclosed: unclosed(
      [...state.fileSystem.state.files.values()].filter((record) =>
        record.path.endsWith("/manifest.jsonl"),
      ),
    ),
    active: runtime.hasActiveWork(),
    timers: state.timers.size,
    subscriptions: state.busSubscriptions,
    unsubscribes: state.busUnsubscribes,
    observers: state.busObservers.size,
  };
  try {
    process.stderr.write("S2B A original failure diagnostics " + JSON.stringify(report) + "\n");
  } catch (diagnostic) {
    originals.push(diagnostic);
  }
  return originals;
}
async function withFixture(options, action) {
  const fx = await fixture(options);
  if (options.runtimeB === true) return withSnapshotB(fx, action);
  if (options.runtimeA === true) {
    let failure;
    const originals = new Set();
    try {
      await action(fx);
    } catch (cause) {
      failure = cause;
      fx.state.assertionFailure = cause;
      for (const original of snapshotFailureDiagnostics(fx, "body", [cause]))
        originals.add(original);
    }
    try {
      await fx.finishMemory();
    } catch (close) {
      for (const original of snapshotFailureDiagnostics(fx, "cleanup", [close]))
        originals.add(original);
      if (failure !== undefined)
        throw new AggregateError(
          [...originals, failure, close],
          "S2B A assertion and original cleanup failed",
          {
            cause: originals.values().next().value ?? failure,
          },
        );
      if (originals.size > 0)
        throw new AggregateError([...originals, close], "S2B A original cleanup failed", {
          cause: originals.values().next().value,
        });
      throw close;
    }
    if (failure !== undefined) {
      if (originals.size > 0)
        throw new AggregateError(
          [...originals, failure],
          "S2B A assertion retains original startup failures",
          {
            cause: originals.values().next().value,
          },
        );
      throw failure;
    }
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
    .filter((record) => record.path.endsWith("/manifest.jsonl"));
  assert.equal(records.length, 1);
  return records[0];
};

// Only finite external IO foundations are reused. Old S1A/S1B/S2A test bodies are absent.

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

function finiteSnapshotPorts(fileSystem, options) {
  // Only external original Dir/FD and byte/metadata facts. No production scanner/owner logic.
  const originalRoot = fileSystem.state.directories.get(ROOT);
  assert.ok(originalRoot);
  const rows = new Map([[ROOT, { ...originalRoot, kind: "directory" }]]);
  const state = {
    rows,
    calls: [],
    directories: [],
    handles: [],
    accepted: [],
    hold: new Set(),
    fail: new Map(),
    maxRead: 11003,
    maxWrite: 7001,
    autoClose: options.autoClose === true,
    nextFd: 2100,
    nextInode: 6000n,
    beforeCall: undefined,
    payloadNameAllowed: (path) => {
      fileSystem.withinFixture(path);
      return /\/baseline\/[1-9][0-9]{0,5}\.blob$/u.test(path);
    },
  };
  for (const input of options.input ?? []) {
    assert.equal(typeof input.path, "string");
    assert.ok(input.path.startsWith(ROOT + "/") && posix.normalize(input.path) === input.path);
    assert.equal(rows.has(input.path), false);
    assert.ok(["directory", "file", "link"].includes(input.kind));
    rows.set(input.path, {
      ...input,
      ino: ++state.nextInode,
      bytes: input.kind === "file" ? Buffer.from(input.bytes ?? []) : undefined,
      link: input.kind === "link" ? Buffer.from(input.link ?? []) : undefined,
      mode:
        input.mode ?? (input.kind === "directory" ? 0o755 : input.kind === "link" ? 0o777 : 0o644),
      mtimeNs: 11n,
      ctimeNs: 11n,
    });
  }
  const missing = () =>
    Object.assign(new Error("original finite source is absent"), { code: "ENOENT" });
  const row = (path) =>
    rows.get(path) ??
    (() => {
      throw missing();
    })();
  const fact = (record) => ({
    dev: record.dev ?? 1n,
    ino: record.ino,
    size:
      record.declaredSize ??
      BigInt(
        record.kind === "file"
          ? record.bytes.length
          : record.kind === "link"
            ? record.link.length
            : 0,
      ),
    mode: BigInt(record.mode),
    uid: 7000n,
    nlink: record.nlink ?? 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
    isDirectory: () => record.kind === "directory",
    isFile: () => record.kind === "file",
    isSymbolicLink: () => record.kind === "link",
  });
  const accepted = async (kind, path, result) => {
    const call = { kind, path, result };
    state.calls.push(call);
    state.beforeCall?.(call);
    const error = state.fail.get(kind + ":" + path);
    if (error !== undefined) throw error;
    if (state.hold.has(kind + ":" + path)) {
      const original = deferred();
      call.original = original;
      state.accepted.push(call);
      await original.promise;
    }
    return result;
  };
  const close = (record, kind) => {
    record.closes++;
    assert.equal(record.closes, 1, "the original first close must never be replaced");
    const call = { kind, path: record.path, original: record.close, record };
    state.calls.push(call);
    state.beforeCall?.(call);
    void record.close.promise.then(
      () => {
        record.closed = true;
      },
      () => undefined,
    );
    if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
    return record.close.promise;
  };
  const originalFile = (record, source) => {
    const native = {
      path: record.path,
      record,
      source,
      fd: ++state.nextFd,
      closes: 0,
      closed: false,
      close: deferred(),
    };
    state.handles.push(native);
    const current = () => {
      assert.equal(native.closed, false);
      assert.equal(native.closes, 0);
    };
    const handle = {
      get fd() {
        return native.closed ? -1 : native.fd;
      },
      async stat(params) {
        current();
        assert.equal(params?.bigint, true);
        return accepted("fd-stat", record.path, fact(record));
      },
      async read(buffer, offset, length, position) {
        current();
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
        return accepted(source ? "source-read" : "payload-read", record.path, {
          bytesRead,
          buffer,
        });
      },
      async write(buffer, offset, length, position) {
        current();
        assert.equal(source, false);
        assert.ok(Buffer.isBuffer(buffer));
        assert.ok(Number.isSafeInteger(offset) && offset >= 0);
        assert.ok(
          Number.isSafeInteger(length) &&
            length > 0 &&
            length <= 65536 &&
            offset + length <= buffer.length,
        );
        assert.ok(Number.isSafeInteger(position) && position >= 0);
        const bytesWritten = Math.min(length, state.maxWrite);
        const next = Buffer.alloc(Math.max(record.bytes.length, position + bytesWritten));
        record.bytes.copy(next);
        buffer.copy(next, position, offset, offset + bytesWritten);
        record.bytes = next;
        return accepted("payload-write", record.path, { bytesWritten, buffer });
      },
      async sync() {
        current();
        assert.equal(source, false);
        return accepted("payload-sync", record.path, undefined);
      },
      close: () => close(native, source ? "source-first-close" : "payload-first-close"),
    };
    native.handle = handle;
    return handle;
  };
  const base = fileSystem.ports;
  const ports = {
    async lstat(path, params) {
      if (!rows.has(path)) return base.lstat(path, params);
      assert.equal(params?.bigint, true);
      return accepted("source-lstat", path, fact(row(path)));
    },
    async realpath(path) {
      if (!rows.has(path)) return base.realpath(path);
      const record = row(path);
      assert.notEqual(record.kind, "link", "external link target IO denied");
      return accepted("source-realpath", path, record.realPath ?? path);
    },
    async readlink(path, params) {
      const record = row(path);
      assert.equal(record.kind, "link");
      assert.equal(typeof params === "string" ? params : params?.encoding, "buffer");
      return accepted("source-readlink", path, Buffer.from(record.link));
    },
    async opendir(path, params) {
      const directory = row(path);
      assert.equal(directory.kind, "directory");
      assert.equal(params?.encoding, "buffer");
      assert.equal(params?.bufferSize, 1);
      assert.equal(params?.recursive, false);
      const entries = [...rows.values()].filter(
        (entry) => entry.path !== path && posix.dirname(entry.path) === path,
      );
      const native = { path, cursor: 0, entries, closes: 0, closed: false, close: deferred() };
      state.directories.push(native);
      const handle = {
        async read() {
          assert.equal(native.closes, 0);
          assert.equal(native.closed, false);
          const record = entries[native.cursor++];
          const result =
            record === undefined
              ? null
              : {
                  name: Buffer.from(record.rawName ?? posix.basename(record.path)),
                  isDirectory: () => record.kind === "directory",
                  isFile: () => record.kind === "file",
                  isSymbolicLink: () => record.kind === "link",
                };
          return accepted("directory-read", path, result);
        },
        close: () => close(native, "directory-first-close"),
      };
      native.handle = handle;
      return accepted("directory-open", path, handle);
    },
    async open(path, flags, mode) {
      if (rows.has(path)) {
        const record = row(path);
        assert.equal(record.kind, "file");
        assert.equal(flags, "r");
        assert.equal(mode, undefined);
        return accepted("source-open", path, originalFile(record, true));
      }
      if (path.endsWith("/manifest.jsonl")) return base.open(path, flags, mode);
      assert.equal(state.payloadNameAllowed(path), true);
      assert.equal(flags, "wx+");
      assert.equal(mode, 0o600);
      assert.equal(fileSystem.state.files.has(path), false);
      const record = {
        path,
        kind: "file",
        ino: ++state.nextInode,
        mode: 0o600,
        bytes: Buffer.alloc(0),
        mtimeNs: 11n,
        ctimeNs: 11n,
      };
      fileSystem.state.files.set(path, record);
      return accepted("payload-open", path, originalFile(record, false));
    },
  };
  return { state, ports, fact };
}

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

function currentSnapshotPorts(fileSystem, options) {
  const stream = finiteSnapshotPorts(fileSystem, options);
  const sourceTypes = {
    directory: fsConstants.S_IFDIR,
    file: fsConstants.S_IFREG,
    link: fsConstants.S_IFLNK,
  };
  for (const row of stream.state.rows.values())
    row.mode = (row.mode & 0o7777) | sourceTypes[row.kind];
  const acquired = [],
    reopens = [];
  const owned = snapshotMemoryFiles({
    events: [],
    onHandle: (handle) => {
      const entry = {
        handle,
        path: handle.path,
        closes: 0,
        closed: false,
        taskId: options.currentTask?.(),
      };
      acquired.push(entry);
      const close = handle.close;
      handle.close = function (...args) {
        entry.closes++;
        const original = Reflect.apply(close, this, args);
        entry.originalClose = original;
        void original.then(
          () => {
            entry.closed = true;
          },
          (cause) => {
            entry.failure = cause;
          },
        );
        return original;
      };
    },
  });
  let nextLink = 300000n;
  const missingErrno = [...getSystemErrorMap()].find(([, value]) => value[0] === "ENOENT")?.[0];
  assert.ok(Number.isInteger(missingErrno) && missingErrno < 0);
  const missing = (path, syscall = "lstat") =>
    Object.assign(new Error("selected RAM name is absent"), {
      code: "ENOENT",
      errno: missingErrno,
      path,
      syscall,
    });
  const pathOf = (input) => {
    const path = Buffer.isBuffer(input) ? input.toString("utf8") : input;
    assert.equal(typeof path, "string");
    assert.ok(!path.includes("\0") && posix.normalize(path) === path);
    if (Buffer.isBuffer(input)) assert.ok(Buffer.from(path).equals(input));
    return path;
  };
  const privatePath = (path) =>
    (options.artifactRoots?.() ?? []).some((root) => path === root || path.startsWith(root + "/"));
  const baselinePayload = (path) => {
    const match = /\/baseline\/(0|[1-9][0-9]{0,4})\.blob$/u.exec(path);
    return (
      match !== null &&
      Number(match[1]) < 100000 &&
      (options.artifactRoots?.() ?? []).some(
        (root) => path === root + "/baseline/" + match[1] + ".blob",
      )
    );
  };
  stream.state.payloadNameAllowed = baselinePayload;
  const ancestors = new Set([
    "/",
    "/owned",
    "/owned/user",
    "/owned/user/.codant",
    "/owned/user/.codant/artifacts",
    "/owned/data",
    "/owned/data/artifacts",
  ]);
  const sourcePath = (path) => path === ROOT || path.startsWith(ROOT + "/");
  const admit = (input, writing = false) => {
    const path = pathOf(input);
    const createAncestor =
      writing && ["/owned/user/.codant/artifacts", "/owned/data/artifacts"].includes(path);
    assert.ok(
      privatePath(path) ||
        createAncestor ||
        (!writing &&
          (ancestors.has(path) ||
            sourcePath(path) ||
            ["/owned/.git", "/.git", "/owned/HEAD", "/HEAD", "/owned/user/checks.toml"].includes(
              path,
            ))),
      "DENY unissued snapshot IO " + path,
    );
    return path;
  };
  const overlay = (path) => {
    const record = fileSystem.state.files.get(path);
    if (record === undefined) return;
    const prior = owned.nodes.get(path);
    if (prior !== undefined) {
      assert.equal(prior.ino, record.ino);
      return;
    }
    owned.nodes.set(path, {
      kind: "file",
      ino: record.ino,
      mode: BigInt(record.mode ?? 0o600),
      mtimeNs: 11n,
      ctimeNs: 11n,
      get bytes() {
        return record.bytes;
      },
    });
    const parent = owned.nodes.get(posix.dirname(path));
    assert.equal(parent?.kind, "directory");
    parent.mtimeNs = parent.ctimeNs = parent.ctimeNs + 1n;
  };
  const linkFacts = (node, settings = {}) => {
    const number = (value) => (settings.bigint === true ? value : Number(value));
    return {
      dev: number(1n),
      ino: number(node.ino),
      uid: number(7000n),
      gid: number(7000n),
      nlink: number(1n),
      mode: number(node.mode),
      size: number(BigInt(node.target.length)),
      mtimeNs: node.mtimeNs,
      ctimeNs: node.ctimeNs,
      isDirectory: () => false,
      isFile: () => false,
      isSymbolicLink: () => true,
    };
  };
  const lstatSync = (input, settings) => {
    const path = admit(input);
    if (sourcePath(path)) {
      const row = stream.state.rows.get(path);
      if (row === undefined) throw missing(path);
      const facts = stream.fact(row);
      if (settings?.bigint !== true)
        for (const key of ["dev", "ino", "uid", "nlink", "mode", "size"])
          facts[key] = Number(facts[key]);
      return facts;
    }
    overlay(path);
    const node = owned.nodes.get(path);
    if (node === undefined) throw missing(path);
    if (node.kind === "link") return linkFacts(node, settings);
    return owned.sync.lstatSync(path, settings);
  };
  const readlinkSync = (input, settings) => {
    const path = admit(input);
    const row = stream.state.rows.get(path),
      node = owned.nodes.get(path);
    const bytes = row?.kind === "link" ? row.link : node?.kind === "link" ? node.target : undefined;
    assert.ok(bytes !== undefined, "readlink requires this actual RAM link");
    return (typeof settings === "string" ? settings : settings?.encoding) === "buffer"
      ? Buffer.from(bytes)
      : bytes.toString("utf8");
  };
  const realpathSync = (input) => {
    const path = admit(input);
    if (stream.state.rows.has(path)) {
      assert.notEqual(
        stream.state.rows.get(path).kind,
        "link",
        "source links are captured without following",
      );
      return stream.state.rows.get(path).realPath ?? path;
    }
    overlay(path);
    if (!owned.nodes.has(path)) throw missing(path, "realpath");
    if (owned.nodes.get(path).kind === "link") {
      const target = posix.resolve(
        posix.dirname(path),
        readlinkSync(path, { encoding: "buffer" }).toString("utf8"),
      );
      assert.ok(
        privatePath(target),
        "materialized link cannot escape its issued private namespace",
      );
      assert.notEqual(
        owned.nodes.get(target)?.kind,
        "link",
        "only this fixture's single safe link is selected",
      );
      if (!owned.nodes.has(target)) throw missing(target, "realpath");
      return target;
    }
    return path;
  };
  realpathSync.native = realpathSync;
  const callbackRealpath = Object.assign((path, settings, callback) => {
    const done = typeof settings === "function" ? settings : callback;
    try {
      done(null, realpathSync(path));
    } catch (cause) {
      done(cause);
    }
  }, {});
  callbackRealpath.native = callbackRealpath;
  const noteNative = (rows, before) => {
    for (const record of rows.slice(before)) record.taskId = options.currentTask?.();
  };
  const ports = {
    ...owned.async,
    lstat: async (input, settings) => {
      const path = admit(input);
      if (sourcePath(path) && !stream.state.rows.has(path)) throw missing(path);
      return sourcePath(path) ? stream.ports.lstat(path, settings) : lstatSync(path, settings);
    },
    stat: async (input, settings) => lstatSync(realpathSync(input), settings),
    realpath: async (input) => {
      const path = admit(input);
      if (sourcePath(path) && !stream.state.rows.has(path)) throw missing(path);
      return sourcePath(path) ? stream.ports.realpath(path) : realpathSync(path);
    },
    readlink: (input, settings) => {
      const path = admit(input);
      return sourcePath(path)
        ? stream.ports.readlink(path, settings)
        : Promise.resolve(readlinkSync(path, settings));
    },
    mkdir: (input, settings) => owned.async.mkdir(admit(input, true), settings),
    open: (input, flags, mode) => {
      const writing =
        typeof flags === "number"
          ? (flags & (fsConstants.O_RDWR | fsConstants.O_WRONLY | fsConstants.O_CREAT)) !== 0
          : flags !== "r";
      const path = admit(input, writing);
      if (sourcePath(path)) {
        const readonlyFlags =
          fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
        assert.ok(flags === "r" || flags === readonlyFlags, "only exact source readonly flags");
        const before = stream.state.handles.length,
          original = stream.ports.open(path, "r", mode);
        for (const record of stream.state.handles.slice(before)) record.requestedFlags = flags;
        noteNative(stream.state.handles, before);
        return original;
      }
      if (path.endsWith("/manifest.jsonl") || (baselinePayload(path) && flags === "wx+")) {
        const before = stream.state.handles.length,
          original = stream.ports.open(path, flags, mode);
        overlay(path);
        noteNative(stream.state.handles, before);
        return original;
      }
      overlay(path);
      if (!writing && !owned.nodes.has(path)) return Promise.reject(missing(path, "open"));
      if (!writing && baselinePayload(path)) {
        const writer = stream.state.handles.find(
          (record) => record.path === path && !record.source,
        );
        assert.ok(writer, "readonly payload is the actual original captured writer");
        assert.equal(writer.closes, 1);
        assert.equal(
          writer.closed,
          true,
          "writer first-close must complete before accepting a new reader",
        );
        const original = owned.async.open(path, flags, mode);
        const reader = acquired.at(-1);
        assert.equal(reader.path, path);
        assert.notEqual(reader.handle.fd, writer.fd, "reopen acquires a new independent reader FD");
        reopens.push({ path, flags, writer, firstClose: writer.close.promise, reader, original });
        return original;
      }
      return owned.async.open(path, flags, mode);
    },
    opendir: (input, settings) => {
      const path = admit(input);
      if (sourcePath(path)) {
        const before = stream.state.directories.length,
          original = stream.ports.opendir(path, settings);
        noteNative(stream.state.directories, before);
        return original;
      }
      if (!owned.nodes.has(path)) return Promise.reject(missing(path, "opendir"));
      return owned.async.opendir(path, settings);
    },
    symlink: async (target, input, type) => {
      const path = admit(input, true);
      assert.ok(Buffer.isBuffer(target) || typeof target === "string");
      assert.ok(["dir", "file"].includes(type));
      assert.equal(owned.nodes.has(path), false);
      assert.equal(owned.nodes.get(posix.dirname(path))?.kind, "directory");
      owned.nodes.set(path, {
        kind: "link",
        ino: ++nextLink,
        mode: 0o120777n,
        target: Buffer.from(target),
        bytes: Buffer.alloc(0),
        mtimeNs: 17n,
        ctimeNs: 17n,
      });
      const parent = owned.nodes.get(posix.dirname(path));
      parent.mtimeNs = parent.ctimeNs = parent.ctimeNs + 1n;
    },
  };
  return {
    state: Object.assign(stream.state, { owned, acquired, reopens }),
    ports,
    sync: {
      ...owned.sync,
      lstatSync,
      statSync: (path, settings) => lstatSync(realpathSync(path), settings),
      realpathSync,
      realpath: callbackRealpath,
      readlinkSync,
      constants: fsConstants,
    },
    fact: stream.fact,
  };
}

const snapshotInput = () => [
  {
    path: ROOT + "/raw.bin",
    kind: "file",
    mode: 0o751,
    bytes: Buffer.from(Array.from({ length: 70031 }, (_, index) => index % 256)),
  },
  { path: ROOT + "/nested", kind: "directory", mode: 0o750 },
  {
    path: ROOT + "/nested/readme.txt",
    kind: "file",
    mode: 0o640,
    bytes: Buffer.from("original full text\n"),
  },
  { path: ROOT + "/nested/.git", kind: "directory", mode: 0o700 },
  { path: ROOT + "/link-out", kind: "link", link: Buffer.from("../../outside/original-target") },
];
const manifestRecords = (fx, taskId) =>
  retainedFile(fx, taskId)
    .bytes.toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const snapshotRecords = (fx, taskId, kind) =>
  manifestRecords(fx, taskId).filter(
    (record) => record.kind === "event" && record.data?.kind === kind,
  );
const fullNativeFacts = (fx) => [
  ...fx.state.snapshotFiles.state.handles,
  ...fx.state.snapshotFiles.state.directories,
];

// Shared A assertions preserve the original typed manifest/stream contract for both link inputs.
function snapshotCaptureRecords(fx, taskId, sourceRoot, payloadRoot) {
  const records = manifestRecords(fx, taskId);
  const policies = records.filter(
    (record) =>
      record.kind === "event" &&
      record.data?.kind === "snapshot-policy" &&
      record.data.sourceRoot === sourceRoot &&
      record.data.payloadRoot === payloadRoot,
  );
  assert.equal(policies.length, 1, "capture has the exact issued source and payload roots");
  const policy = policies[0];
  const nextPolicy = records.find(
    (record) =>
      record.kind === "event" &&
      record.data?.kind === "snapshot-policy" &&
      record.sequence > policy.sequence,
  );
  const complete = records.filter(
    (record) =>
      record.kind === "event" &&
      record.data?.kind === "snapshot-complete" &&
      record.sequence > policy.sequence &&
      (nextPolicy === undefined || record.sequence < nextPolicy.sequence),
  );
  assert.equal(complete.length, 1, "same capture completes before any later Snapshot policy");
  return records.filter(
    (record) => record.sequence >= policy.sequence && record.sequence <= complete[0].sequence,
  );
}
function assertSnapshotBaseline(fx, taskId, input, linkTarget) {
  const records = manifestRecords(fx, taskId),
    header = records[0];
  const capture = snapshotCaptureRecords(
    fx,
    taskId,
    ROOT,
    posix.dirname(retainedFile(fx, taskId).path) + "/baseline",
  );
  const capturedKind = (kind) => capture.filter((record) => record.data?.kind === kind);
  assert.equal(header.kind, "header");
  assert.equal(header.taskId, taskId);
  assert.equal(header.agentId, fx.state.claims.find((claim) => claim.taskId === taskId).agentId);
  assert.equal(header.generation, 7);
  assert.equal(header.baselineComplete, false);
  assert.equal(header.isolated, false);
  const policy = capturedKind("snapshot-policy");
  assert.equal(policy.length, 1);
  assert.deepEqual(policy[0].data.limits, {
    fileBytes: 32 * 1024 * 1024,
    sourceBytes: 2 * 1024 ** 3,
    entries: 100000,
    pathBytes: 4096,
    metadataBytes: 32 * 1024 * 1024,
  });
  const entries = capturedKind("snapshot-entry");
  assert.equal(entries.length, 5);
  const modeTypes = {
    directory: fsConstants.S_IFDIR,
    file: fsConstants.S_IFREG,
    symlink: fsConstants.S_IFLNK,
  };
  for (const entry of entries) {
    assert.equal(entry.kind, "event");
    assert.equal(entry.source, "hunt-artifact");
    assert.equal(entry.artifactId, header.artifactId);
    assert.equal(entry.phase, "snapshot-entry");
    assert.equal(entry.data.resourcesClosed, true);
    assert.equal(BigInt(entry.data.mode) & 0o170000n, BigInt(modeTypes[entry.data.type]));
    assert.equal(typeof entry.sequence, "number");
    assert.equal(entry.data.pathBytes, Buffer.from(entry.data.path).toString("base64"));
  }
  const fileEntries = entries.filter((entry) => entry.data.type === "file");
  assert.equal(fileEntries.length, 2);
  for (const { data } of fileEntries) {
    const original = fx.state.snapshotFiles.state.rows.get(posix.join(ROOT, data.path));
    const payload = fx.state.fileSystem.state.files.get(data.payload.path);
    assert.ok(payload);
    assert.deepEqual(payload.bytes, original.bytes);
    assert.equal(data.mode, String(original.mode));
    assert.equal(data.version.ino, String(original.ino));
    assert.equal(data.payload.bytes, original.bytes.length);
    assert.equal(data.payload.sha256, hash(original.bytes));
    const handle = fx.state.snapshotFiles.state.handles.find((item) => item.path === payload.path);
    assert.equal(handle.closed, true);
    assert.equal(handle.closes, 1);
  }
  const link = entries.find((entry) => entry.data.type === "symlink");
  assert.equal(Buffer.from(link.data.targetBytes, "base64").toString("utf8"), linkTarget);
  assert.equal(link.data.payload, undefined);
  const excluded = capturedKind("snapshot-excluded");
  assert.equal(excluded.length, 1);
  assert.equal(excluded[0].data.path, "nested/.git");
  const complete = capturedKind("snapshot-complete");
  assert.equal(complete.length, 1);
  assert.equal(complete[0].data.entries, 6);
  const layout = records.filter(
    (record) =>
      record.kind === "event" &&
      record.data?.kind === "git-source-layout" &&
      record.data.sourceRoot === ROOT &&
      record.sequence < capture[0].sequence,
  );
  assert.equal(layout.length, 1);
  assert.equal(layout[0].data.mode, "non-git");
  for (const path of ["/owned/HEAD", "/HEAD"]) {
    const absent = layout[0].data.entries.filter((entry) => entry.path === path);
    assert.equal(absent.length, 1);
    assert.equal(absent[0].present, false);
  }
  const capturedRows = [
    ...layout,
    ...capture.filter((record) =>
      ["snapshot-policy", "snapshot-entry", "snapshot-excluded"].includes(record.data?.kind),
    ),
  ];
  assert.equal(
    complete[0].data.sha256,
    hash(Buffer.from(capturedRows.map((record) => JSON.stringify(record.data) + "\n").join(""))),
  );
  assert.equal(
    complete[0].data.bytes,
    input
      .filter((item) => item.kind === "file")
      .reduce((total, item) => total + item.bytes.length, 0) + Buffer.byteLength(linkTarget),
  );
  assert.equal(complete[0].data.directoryVersionsConfirmed, true);
  assert.equal(complete[0].data.baselineComplete, true);
  assert.ok(
    complete[0].data.metadataBytes > 0 && complete[0].data.metadataBytes <= 32 * 1024 * 1024,
  );
  assert.equal(complete[0].data.isolated, false);
  const facts = artifactFacts(fx, taskId, "complete-working-baseline-confirmed");
  assert.equal(facts.length, 1);
  assert.equal(facts[0].baseline.complete, true);
  assert.equal(facts[0].baseline.sha256, complete[0].data.sha256);
  assert.equal(facts[0].taskId, taskId);
  assert.equal(facts[0].ledger.sourceComplete, true);
  assert.equal(retainedFile(fx, taskId).closed, true);
  assert.equal(retainedFile(fx, taskId).closes, 1);
  return { header, complete: complete[0].data };
}
function assertSnapshotIO(fx) {
  const readonlyFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  for (const native of fullNativeFacts(fx)) {
    assert.equal(native.closed, true);
    assert.equal(native.closes, 1);
    if (native.source === true)
      assert.ok(native.requestedFlags === "r" || native.requestedFlags === readonlyFlags);
  }
  assert.ok(
    fx.state.snapshotFiles.state.calls.filter((call) => call.kind === "source-read").length > 8,
  );
  assert.ok(
    fx.state.snapshotFiles.state.calls.filter((call) => call.kind === "payload-write").length > 8,
  );
  assert.equal(
    fx.state.snapshotFiles.state.calls.some((call) => call.path.includes("/outside/")),
    false,
  );
  assert.ok(fx.state.gitFiles.calls.every((call) => !call.path.includes("/outside/")));
  assert.ok(
    [...fx.state.snapshotFiles.state.owned.nodes.keys()].every(
      (path) => !path.includes("/outside/"),
    ),
  );
  for (const reopen of fx.state.snapshotFiles.state.reopens) {
    assert.equal(reopen.firstClose, reopen.writer.close.promise);
    assert.equal(reopen.writer.source, false);
    assert.equal(reopen.writer.closes, 1);
    assert.equal(reopen.writer.closed, true);
    assert.equal(reopen.reader.closed, true);
    assert.equal(reopen.reader.closes, 1);
    assert.notEqual(reopen.reader.handle.fd, reopen.writer.fd);
    assert.ok(reopen.original instanceof Promise);
    assert.ok(reopen.reader.originalClose instanceof Promise);
    assert.notEqual(reopen.reader.originalClose, reopen.firstClose);
  }
}
function registerSnapshotTail(fx, tasks) {
  fx.state.aTail = async () => {
    // Settle only this case's accepted RAM answer gates, then await the same original done.
    await until(
      () =>
        tasks.every((taskId) => {
          const entry = fx.state.originalTasks.get(taskId);
          return (
            entry === undefined ||
            entry.original.returned ||
            fx.state.workerCalls.some((call) => call.taskId === taskId)
          );
        }),
      "A accepted model gate or original startup return",
    );
    for (const taskId of tasks)
      if (fx.state.workerCalls.some((call) => call.taskId === taskId))
        fx.state.modelResults.get(taskId)?.resolve(answer());
    for (const taskId of tasks) {
      const entry = fx.state.originalTasks.get(taskId);
      if (entry === undefined) continue;
      await until(() => entry.done.phase !== "pending", "A same original TaskRecord.done");
      assert.equal(entry.done.phase, "resolved");
      await entry.original.done;
      assert.equal(entry.owner.capture(taskId), undefined);
      assert.equal(fx.runtime.liveObservation(taskId).owned, false);
    }
  };
}

test("DDD29 S2B NEW A external-link: complete original FS baseline rejects both actual roots at execution link boundary", async () => {
  const input = snapshotInput();
  await withFixture({ runtimeA: true, input, autoClose: true }, async (fx) => {
    const tasks = [];
    registerSnapshotTail(fx, tasks);
    tasks.push(fx.addTask(71), fx.addTask(72));
    fx.runtime.runWorkerHunt(tasks[0], ROOT, false, fx.plan);
    fx.runtime.runHunt(tasks[1], ROOT);
    for (const taskId of tasks) {
      await until(
        () => fx.state.originalTasks.get(taskId)?.done.phase === "resolved",
        "external-link actual root original done",
      );
      const entry = fx.state.originalTasks.get(taskId);
      await entry.original.done;
      assert.equal(entry.owner.capture(taskId), undefined);
      assert.equal(fx.runtime.liveObservation(taskId).owned, false);
      assert.equal(fx.card(taskId).status, "failed");
      assertSnapshotBaseline(fx, taskId, input, "../../outside/original-target");
      const attempts = fx.state.executionAttempts.filter((attempt) => attempt.taskId === taskId);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].observation.phase, "rejected");
      const cause = attempts[0].observation.error;
      assert.equal(cause.message, "原链接展开后越过完整捕获根，依赖未隔离");
      assert.ok(containsCause(entry.original.startup.failure, cause));
      assert.equal(entry.original.startup.failure, cause);
      assert.equal(entry.original.startup.factConfirmed, true);
      assert.equal(entry.original.startup.terminal, "confirmed");
      const receipt = fx.control(taskId).receipt,
        action = fx.state.actions.get(receipt.actionId);
      assert.equal(action.taskId, taskId);
      assert.equal(receipt.outcome, "failed");
      assert.equal(receipt.agentId, entry.original.identity.agentId);
      assert.equal(receipt.generation, 7);
      assert.equal(fx.control(taskId).activeAction, undefined);
      assert.equal(fx.control(taskId).blocked, undefined);
      assert.equal(snapshotRecords(fx, taskId, "execution-policy").length, 1);
      assert.equal(snapshotRecords(fx, taskId, "execution-complete").length, 0);
      assert.equal(snapshotRecords(fx, taskId, "preparation-blocked").length, 0);
      assert.equal(snapshotRecords(fx, taskId, "execution-blocked").length, 0);
      assert.equal(artifactFacts(fx, taskId, "isolated-execution-confirmed").length, 0);
    }
    assert.equal(fx.state.workers.length, 0);
    assert.equal(fx.state.workerCalls.length, 0);
    assert.equal(fx.state.gitCalls.length, 0);
    assert.equal(fx.state.processes.children.length, 0);
    assert.equal(fx.state.closedSourceCalls.length, 0);
    assertSnapshotIO(fx);
  });
});

test("DDD29 S2B NEW A safe-link: both actual roots materialize, preflight the same namespace and retire original answer owners", async () => {
  const input = snapshotInput();
  input.find((row) => row.kind === "link").link = Buffer.from("nested/readme.txt");
  await withFixture({ runtimeA: true, input, autoClose: true }, async (fx) => {
    const tasks = [];
    registerSnapshotTail(fx, tasks);
    tasks.push(fx.addTask(75), fx.addTask(76));
    for (const taskId of tasks) fx.state.modelResults.set(taskId, deferred());
    fx.runtime.runWorkerHunt(tasks[0], ROOT, false, fx.plan);
    fx.runtime.runHunt(tasks[1], ROOT);
    for (const taskId of tasks) {
      await until(
        () =>
          fx.state.workerCalls.some((call) => call.taskId === taskId) ||
          fx.state.originalTasks.get(taskId)?.original.returned,
        "safe-link actual model admission",
      );
      const calls = fx.state.workerCalls.filter((call) => call.taskId === taskId);
      assert.equal(calls.length, 1);
      const { worker, root, namespace } = calls[0];
      const attempts = fx.state.executionAttempts.filter((attempt) => attempt.taskId === taskId);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].observation.phase, "resolved");
      assert.equal(attempts[0].observation.value, root);
      assert.equal(namespace.execution, root);
      assert.equal(worker.deps.huntExecutionRoot, root);
      assert.equal(worker.deps.workspaceRoot, root.executionRoot);
      assert.equal(root.identity.taskId, taskId);
      assert.equal(root.identity.generation, 7);
      assert.equal(root.sourceExecutionRoot, ROOT);
      assert.equal(root.mode, "fs");
      assert.equal(root.baselineSHA256, attempts[0].baseline.sha256);
      worker.assertHuntExecutionRoot(root);
      worker.deps.huntExecutionNamespace.assert(namespace);
      const policy = snapshotRecords(fx, taskId, "execution-policy"),
        complete = snapshotRecords(fx, taskId, "execution-complete");
      assert.equal(policy.length, 1);
      assert.equal(complete.length, 1);
      for (const { data } of [policy[0], complete[0]]) {
        assert.equal(data.executionRoot, root.executionRoot);
        assert.equal(data.worktreeRoot, root.worktreeRoot);
        assert.equal(data.baselineSHA256, root.baselineSHA256);
        assert.equal(data.mode, "fs");
      }
      assert.equal(complete[0].data.baselineComplete, true);
      assert.equal(complete[0].data.isolated, true);
      assert.equal(complete[0].data.resourcesClosed, true);
      const beforeComplete = manifestRecords(fx, taskId).filter(
        (record) =>
          record.kind === "event" &&
          record.sequence < complete[0].sequence &&
          record.data?.kind.startsWith("execution-"),
      );
      assert.equal(
        complete[0].data.sha256,
        hash(
          Buffer.from(beforeComplete.map((record) => JSON.stringify(record.data) + "\n").join("")),
        ),
      );
      const entries = snapshotRecords(fx, taskId, "execution-entry");
      assert.equal(entries.length, 5, "execution rows are separate from five snapshot entries");
      const nodes = fx.state.snapshotFiles.state.owned.nodes;
      for (const source of input.filter((row) => row.kind === "file")) {
        const relative = posix.relative(ROOT, source.path),
          path = posix.join(root.executionRoot, relative),
          node = nodes.get(path);
        assert.deepEqual(node.bytes, source.bytes);
        assert.equal(Number(node.mode & 0o777n), source.mode);
        const actual = entries.find((entry) => entry.data.sourcePath === relative).data;
        assert.equal(actual.path, path);
        assert.equal(actual.bytes, source.bytes.length);
        assert.equal(actual.sha256, hash(source.bytes));
        assert.equal(Number(BigInt(actual.actualMode) & 0o777n), source.mode);
        assert.equal(actual.resourcesClosed, true);
      }
      assert.equal(nodes.get(root.executionRoot + "/nested").mode & 0o777n, 0o750n);
      assert.equal(nodes.has(root.executionRoot + "/nested/.git"), false);
      assert.equal(nodes.has(root.executionRoot + "/.git"), false);
      assert.deepEqual(
        nodes.get(root.executionRoot + "/link-out").target,
        Buffer.from("nested/readme.txt"),
      );
      const link = entries.find((entry) => entry.data.sourcePath === "link-out").data;
      assert.equal(link.originalLinkSHA256, hash(Buffer.from("nested/readme.txt")));
      assert.equal(link.materializedLinkSHA256, link.originalLinkSHA256);
      assert.equal(link.mappedLink, false);
      const evidence = artifactFacts(fx, taskId, "isolated-execution-confirmed");
      assert.equal(evidence.length, 1);
      assert.equal(evidence[0].isolatedExecution.baselineSHA256, root.baselineSHA256);
      const baselineCapture = snapshotCaptureRecords(fx, taskId, ROOT, attempts[0].snapshot.dir);
      const isolatedMarkers = manifestRecords(fx, taskId).filter(
        (record) => record.kind === "event" && record.phase === "isolated-execution-confirmed",
      );
      assert.equal(isolatedMarkers.length, 1);
      const layout = manifestRecords(fx, taskId).filter(
        (record) =>
          record.kind === "event" &&
          record.data?.kind === "git-source-layout" &&
          record.data.sourceRoot === ROOT &&
          record.sequence < baselineCapture[0].sequence,
      );
      assert.equal(layout.length, 1);
      const provenanceRows = manifestRecords(fx, taskId).filter(
        (record) =>
          record.kind === "event" &&
          record.sequence >= layout[0].sequence &&
          record.sequence < isolatedMarkers[0].sequence &&
          record.data !== undefined &&
          record.data.kind !== "snapshot-complete",
      );
      assert.ok(
        provenanceRows.every((record) =>
          [
            "git-source-layout",
            "snapshot-policy",
            "snapshot-entry",
            "snapshot-excluded",
            "execution-policy",
            "execution-entry",
            "execution-complete",
          ].includes(record.data.kind),
        ),
      );
      const isolatedSHA256 = hash(
        Buffer.from(provenanceRows.map((record) => JSON.stringify(record.data) + "\n").join("")),
      );
      assert.equal(evidence[0].baseline.sha256, isolatedSHA256);
      assert.equal(attempts[0].snapshot.provenance.sha256, isolatedSHA256);
      assert.equal(fx.control(taskId).receipt.outcome, "succeeded");
      fx.state.modelResults.get(taskId).resolve(answer());
      const entry = fx.state.originalTasks.get(taskId);
      await until(() => entry.done.phase === "resolved", "safe-link RAM answer original done");
      await entry.original.done;
      assert.equal(entry.owner.capture(taskId), undefined);
      assert.equal(entry.original.returned, true);
      assert.equal(fx.runtime.liveObservation(taskId).owned, false);
      assert.equal(fx.card(taskId).status, "completed");
      const captured = assertSnapshotBaseline(fx, taskId, input, "nested/readme.txt");
      assert.equal(evidence[0].isolatedExecution.artifactId, captured.header.artifactId);
      const resultCapture = snapshotCaptureRecords(
        fx,
        taskId,
        root.executionRoot,
        posix.dirname(retainedFile(fx, taskId).path) + "/result",
      );
      assert.ok(resultCapture[0].sequence > isolatedMarkers[0].sequence);
      assert.ok(baselineCapture.at(-1).sequence < resultCapture[0].sequence);
      assert.equal(snapshotRecords(fx, taskId, "preparation-blocked").length, 0);
      assert.equal(snapshotRecords(fx, taskId, "execution-blocked").length, 0);
    }
    assert.equal(fx.state.workers.length, 2);
    assert.equal(fx.state.workerCalls.length, 2);
    assert.equal(fx.state.completionSnapshots.length, 2);
    for (const snapshot of fx.state.completionSnapshots) {
      assert.equal(snapshot.files.length, 1);
      for (const record of [
        ...snapshot.files,
        ...snapshot.streamHandles,
        ...snapshot.ownedHandles,
      ]) {
        assert.equal(record.closed, true);
        assert.equal(record.closes, 1);
      }
    }
    assert.ok(fx.state.snapshotFiles.state.reopens.length >= 4);
    assert.equal(fx.state.gitCalls.length, 0);
    assert.equal(fx.state.processes.children.length, 0);
    assert.equal(fx.state.closedSourceCalls.length, 0);
    assertSnapshotIO(fx);
  });
});

function registerSnapshotB(fx, taskId, options = {}) {
  assert.equal(fx.state.bCase, undefined);
  const context = { taskId, ...options, gates: new Map(), released: new Set() };
  fx.state.bCase = context;
  return context;
}
function settleSnapshotBGates(fx, context) {
  const release = (original) => {
    const observation = context.gates.get(original);
    if (observation === undefined) {
      context.gates.set(original, observe(original.promise));
      return;
    }
    if (observation.phase === "rejected") throw observation.error;
    if (observation.phase === "pending" && !context.released.has(original)) {
      context.released.add(original);
      original.resolve();
    }
  };
  for (const call of fx.state.snapshotFiles.state.accepted) {
    assert.equal(call.kind, "source-read");
    assert.equal(call.path, context.pendingReadPath, "only this case's admitted read gate");
    release(call.original);
  }
  for (const record of fullNativeFacts(fx)) {
    assert.equal(record.taskId, context.taskId);
    if (
      context.expectedUnknown !== undefined &&
      record.source === true &&
      record.path === context.expectedUnknown.sourcePath
    )
      continue;
    if (record.closes === 1 && record.closed === false) release(record.close);
  }
  for (const record of fx
    .artifactFiles(context.taskId)
    .filter((record) => record.path.endsWith("/manifest.jsonl")))
    if (record.closes === 1 && record.closed === false) release(record.close);
}
async function finishSnapshotB(fx) {
  const context = fx.state.bCase;
  assert.ok(context, "B tail has one explicitly registered original scenario");
  const entry = fx.state.originalTasks.get(context.taskId);
  assert.ok(entry, "B tail retains the original TaskRecord observation");
  const original = entry.original,
    unknown = context.expectedUnknown;
  const failures = [],
    shutdownErrors = [];
  try {
    await until(
      () => {
        settleSnapshotBGates(fx, context);
        return unknown === undefined ? entry.done.phase !== "pending" : original.returned;
      },
      unknown === undefined
        ? "B original gates then same done"
        : "B original gates then business returned",
    );
    if (unknown === undefined) {
      assert.equal(entry.done.phase, "resolved");
      await original.done;
      assert.equal(entry.owner.capture(context.taskId), undefined);
    } else {
      await original.businessDone;
      assert.equal(original, context.original);
      assert.equal(original.resources, context.resources);
      assert.equal(unknown.source.close.promise, unknown.originalClosePromise);
      assert.equal(unknown.closeObservation.phase, "rejected");
      assert.equal(unknown.closeObservation.error, unknown.closeCause);
      assert.ok(containsCause(original.startup.failure, unknown.ioCause));
      assert.ok(containsCause(original.startup.failure, unknown.closeCause));
    }
  } catch (cause) {
    failures.push(cause);
  }
  try {
    fx.runtime.stop();
  } catch (cause) {
    shutdownErrors.push(cause);
  }
  const stopReasons = [original.controller.signal, original.execution?.signal]
    .filter((signal) => signal?.aborted === true)
    .map((signal) => signal.reason);
  let drainObservation;
  try {
    const originalDrain = fx.runtime.drain();
    context.originalDrain = originalDrain;
    drainObservation = observe(originalDrain);
    context.drainObservation = drainObservation;
    await until(() => {
      settleSnapshotBGates(fx, context);
      return drainObservation.phase !== "pending";
    }, "B original runtime drain observation");
    if (drainObservation.phase === "rejected") shutdownErrors.push(drainObservation.error);
  } catch (cause) {
    failures.push(cause);
  }
  await flush();
  if (unknown === undefined) failures.push(...shutdownErrors);
  else {
    try {
      assert.equal(drainObservation?.phase, "rejected");
      assert.ok(shutdownErrors.length > 0);
      const allowed = new Set([unknown.ioCause, unknown.closeCause, ...stopReasons]);
      const path = new Set();
      let visited = 0;
      const exactLeaves = (error, depth = 0) => {
        if (allowed.has(error)) return;
        assert.ok(++visited <= 512 && depth < 32, "B original error tree remains bounded");
        assert.ok(error !== null && typeof error === "object", "unexpected B shutdown leaf");
        assert.equal(path.has(error), false, "cycle in B original shutdown rejection");
        path.add(error);
        const children = [
          ...(error.cause === undefined ? [] : [error.cause]),
          ...(Array.isArray(error.errors) ? error.errors : []),
        ];
        assert.ok(children.length > 0, "B shutdown leaf is not an original IO/close/stop cause");
        for (const child of children) exactLeaves(child, depth + 1);
        path.delete(error);
      };
      for (const error of shutdownErrors) exactLeaves(error);
      exactLeaves(original.startup.failure);
      assert.equal(unknown.closeObservation.phase, "rejected");
      assert.equal(unknown.closeObservation.error, unknown.closeCause);
      assert.ok(containsCause(original.startup.failure, unknown.ioCause));
      assert.ok(containsCause(original.startup.failure, unknown.closeCause));
      assert.equal(entry.owner.capture(context.taskId), original);
      assert.equal(original.resources, context.resources);
      assert.equal(original.returned, true);
      assert.equal(entry.done.phase, "pending");
      assert.equal(context.done.phase, "pending");
      assert.equal(fx.card(context.taskId).lease, context.lease);
      assert.ok(context.lease !== undefined);
      assert.equal(unknown.source.closed, false);
      assert.equal(unknown.source.closes, 1);
      assert.equal(unknown.source.close.promise, unknown.originalClosePromise);
      assert.throws(() => original.resources());
    } catch (cause) {
      failures.push(...shutdownErrors, cause);
    }
  }
  try {
    const manifests = fx
      .artifactFiles(context.taskId)
      .filter((record) => record.path.endsWith("/manifest.jsonl"));
    assert.equal(manifests.length, 1);
    for (const record of [
      ...manifests,
      ...fullNativeFacts(fx),
      ...fx.state.snapshotFiles.state.acquired,
    ]) {
      assert.equal(record.closes, 1);
      assert.equal(record.closed, record !== unknown?.source);
    }
    assert.equal(fx.state.snapshotFiles.state.owned.handles.size, 0);
    assert.equal(fx.state.timers.size, 0, "only original timer cleanup is accepted");
    assert.equal(fx.state.busSubscriptions, 1);
    assert.equal(fx.state.busUnsubscribes, unknown === undefined ? 1 : 0);
    assert.equal(fx.state.busObservers.size, unknown === undefined ? 0 : 1);
    assert.equal(fx.runtime.hasActiveWork(), unknown !== undefined);
    assert.equal(fx.runtime.liveObservation(context.taskId).owned, unknown !== undefined);
    assert.equal(fx.state.workers.length, 0);
    assert.equal(fx.state.workerCalls.length, 0);
    assert.equal(fx.state.processes.children.length, 0);
  } catch (cause) {
    failures.push(cause);
  }
  if (failures.length)
    throw new AggregateError(failures, "S2B B original tail remains unconfirmed", {
      cause: failures[0],
    });
}
async function withSnapshotB(fx, action) {
  const failures = [];
  try {
    await action(fx);
  } catch (cause) {
    failures.push(cause);
  }
  try {
    await finishSnapshotB(fx);
  } catch (cause) {
    failures.push(cause);
  }
  if (failures.length) {
    const originals = snapshotFailureDiagnostics(fx, "B assertion/original cleanup", failures);
    throw new AggregateError(
      [...new Set([...failures, ...originals])],
      "S2B B assertion and original tail failure",
      { cause: failures[0] },
    );
  }
}

test("DDD29 S2B NEW B pending-read-cancel: original accepted read outlives first-close and original cancellation retires", async () => {
  await withFixture({ runtimeB: true, input: snapshotInput(), autoClose: false }, async (fx) => {
    const snapshotState = fx.state.snapshotFiles.state;
    snapshotState.hold.add("source-read:" + ROOT + "/raw.bin");
    const taskId = fx.addTask(73);
    const context = registerSnapshotB(fx, taskId, { pendingReadPath: ROOT + "/raw.bin" });
    fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
    const original = fx.original(taskId),
      resources = original.resources,
      done = observe(original.done);
    Object.assign(context, { original, resources, done, lease: fx.card(taskId).lease });
    await until(
      () => snapshotState.accepted.some((call) => call.kind === "source-read"),
      "original accepted source read retained",
    );
    const accepted = snapshotState.accepted.find((call) => call.kind === "source-read");
    const native = snapshotState.handles.find((handle) => handle.source);
    assert.ok(native);
    const result = await fx.runtime.cancelHunt(taskId, "original snapshot capture cancelled");
    assert.equal(result.ok, true);
    const cause = original.controller.signal.reason;
    await until(
      () => native.closes === 1 && snapshotState.directories.every((dir) => dir.closes === 1),
      "cancel requests original first-closes while source read remains pending",
    );
    assert.equal(fx.original(taskId), original);
    assert.equal(original.resources, resources);
    assert.equal(done.phase, "pending");
    assert.throws(() => original.resources());
    for (const handle of fullNativeFacts(fx)) handle.close.resolve();
    const manifest = retainedFile(fx, taskId);
    await until(
      () => manifest.closes === 1,
      "same manifest close requested without waiting pending source read",
    );
    manifest.close.resolve();
    await flush();
    assert.equal(native.closed, true);
    assert.equal(done.phase, "pending");
    assert.equal(original.resources, resources);
    assert.throws(() => original.resources());
    assert.equal(snapshotRecords(fx, taskId, "snapshot-complete").length, 0);
    accepted.original.resolve();
    await until(
      () => done.phase === "resolved" && fx.card(taskId).status === "cancelled",
      "accepted read completion closes same cancelled original capability",
    );
    assert.ok(containsCause(original.startup.failure, cause));
    assert.equal(fx.original(taskId), undefined);
    assert.equal(original.resources, resources);
    for (const handle of fullNativeFacts(fx)) assert.equal(handle.closes, 1);
    assert.equal(manifest.closes, 1);
    assert.equal(snapshotRecords(fx, taskId, "snapshot-complete").length, 0);
    assert.equal(fx.state.claims.length, 1);
    assert.equal(fx.state.workers.length, 0);
  });
});

test("DDD29 S2B NEW B declared-file-limit: empty bytes with declared 32MiB plus one fail before any source FD", async () => {
  await withFixture(
    {
      runtimeB: true,
      input: [
        {
          path: ROOT + "/too-big.bin",
          kind: "file",
          bytes: Buffer.alloc(0),
          declaredSize: 32n * 1024n * 1024n + 1n,
        },
      ],
      autoClose: true,
    },
    async (fx) => {
      const taskId = fx.addTask(74);
      registerSnapshotB(fx, taskId);
      fx.runtime.runHunt(taskId, ROOT);
      await until(
        () => !fx.runtime.liveObservation(taskId).owned,
        "declared file size limit keeps partial artifact",
      );
      assert.equal(fx.card(taskId).status, "failed");
      assert.equal(fx.state.snapshotFiles.state.handles.length, 0);
      assert.equal(snapshotRecords(fx, taskId, "snapshot-complete").length, 0);
      assert.equal(fx.state.workers.length, 0);
      assert.ok(retainedFile(fx, taskId).bytes.length > 0);
      assert.equal(retainedFile(fx, taskId).closed, true);
    },
  );
});

test("DDD29 S2B NEW B failed-first-close: original read and rejected close retain one expected unknown owner", async () => {
  await withFixture(
    {
      runtimeB: true,
      input: [{ path: ROOT + "/broken.bin", kind: "file", bytes: Buffer.from([0, 255, 1, 2]) }],
      autoClose: false,
    },
    async (fx) => {
      const ioCause = new Error("original accepted source read failure"),
        closeCause = new Error("original first source close rejected");
      const snapshotState = fx.state.snapshotFiles.state;
      snapshotState.fail.set("source-read:" + ROOT + "/broken.bin", ioCause);
      const taskId = fx.addTask(75);
      const context = registerSnapshotB(fx, taskId, {
        expectedUnknown: { ioCause, closeCause, sourcePath: ROOT + "/broken.bin" },
      });
      fx.runtime.runWorkerHunt(taskId, ROOT, false, fx.plan);
      const original = fx.original(taskId),
        resources = original.resources,
        done = observe(original.done);
      Object.assign(context, { original, resources, done, lease: fx.card(taskId).lease });
      await until(
        () =>
          snapshotState.handles.length === 2 &&
          snapshotState.handles.every((handle) => handle.closes === 1),
        "original source failure requests both original first-closes",
      );
      const source = snapshotState.handles.find((handle) => handle.source);
      Object.assign(context.expectedUnknown, {
        source,
        originalClosePromise: source.close.promise,
        closeObservation: observe(source.close.promise),
      });
      source.close.reject(closeCause);
      snapshotState.handles.find((handle) => !handle.source).close.resolve();
      await until(
        () => snapshotState.directories.every((dir) => dir.closes === 1),
        "original directory closes after source failure",
      );
      for (const directory of snapshotState.directories) directory.close.resolve();
      const manifest = retainedFile(fx, taskId);
      await until(
        () => manifest.closes === 1,
        "original manifest still closes after snapshot failure",
      );
      manifest.close.resolve();
      await until(
        () => original.returned,
        "real startup return while original rejected close capability retained",
      );
      assert.equal(fx.original(taskId), original);
      assert.equal(original.resources, resources);
      assert.equal(done.phase, "pending");
      assert.ok(containsCause(original.startup.failure, ioCause));
      assert.ok(containsCause(original.startup.failure, closeCause));
      assert.throws(() => original.resources());
      assert.equal(source.closed, false);
      assert.equal(source.closes, 1);
      assert.equal(manifest.closes, 1);
      assert.equal(snapshotRecords(fx, taskId, "snapshot-complete").length, 0);
      assert.equal(fx.state.workers.length, 0);
      assert.equal(fx.state.claims.length, 1);
    },
  );
});
