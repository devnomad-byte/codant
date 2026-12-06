// DDD01/WIKI048: preserve both original DDD20 S2b1 physical-owner groups.
// Actual Runtime/TaskOwner/Worker/lease, same Manager/Writer and original stop/drain.
// Finite RAM model/catalog/FS/clock ports; linux stat semantics on a Windows host.
// Original audit SQLite is fileless; workspaceDelivery alone owns one fresh D TaskStore file.
// Only artifactChildBridge opts into original bootstrap execution over closed RAM external ports.
// This fixture establishes selected ownership contracts, not OS sandbox or real endpoint acceptance.
import { fixtureEvidenceDirectory } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants, readFileSync } from "node:fs";
import * as taskFileFS from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { domainToASCII, fileURLToPath, pathToFileURL } from "node:url";
import { getSystemErrorMap, inspect, isDeepStrictEqual, promisify } from "node:util";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isIP } from "node:net";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const requireCore = createRequire(new URL("../../packages/core/package.json", import.meta.url));
const compiler = createRequire(import.meta.url).resolve("typescript");
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const tomlEntry = requireCore.resolve("smol-toml");
assert.equal(
  hash(readFileSync(tomlEntry)),
  "195ca51fc784617d361af3697756a896518e45bec4e35976baec2dffd656cb8f",
);
const parseToml = requireCore("smol-toml").parse;
const core = new URL("../../packages/core/src/", import.meta.url);
const api = new URL("../../packages/api/src/", import.meta.url);
const checkRuntimePins = {
  "../../package.json": "993dd2bd987a8989afbb0bbe78f82383e5f69f0bc8fcaa665f00a9f3f679c79a",
  node: "9a4eb5f1c29c6a2e93852ead46b999e284a6a5ca8bab4d4e241d587d025a52de",
  "hunt-check-bootstrap.js": "caaf57513ef1bbe70f8e1acdfcf8b0f399e4ce63d6d2d5f2f92137f7ddbc2e70",
  "hunt-check-typescript.js": "b3082f19c4791eba7ad1d3c394f3a8ed6813214ec551e4ff39ffbffc9ccf76b8",
  "hunt-check-eslint.js": "f2417686ff156dbd3a546d8f0558accaa8c2a11d5987cfb93a4ed0e6b8fa925a",
  "hunt-check-vitest.js": "fe083b353fcd35f23f8e4ea5c80296617904e503977aadf0bff0f0eba86123e0",
  "hunt-check-artifact.js": "7b0c432050e24c217d90de0b8bb493a0152b916204aaadfa3379570126bbf91c",
  "hunt-check-dependency-hook.js":
    "c1cbaabe39e3b2f6fd96e26984399393c0263afb379e574842a561a60349b63d",
  "../platform.js": "38bfae2eea01222375844b8b5d2c56dc5012cd02cd87865c418b670f13a020dd",
  "hunt-check-vitest-setup.js": "73836490c6e38e66c63161cce909b1cd9fdca15a4d09badee92ff8cdd10f52a2",
  "hunt-check-adapter-files.js": "1495ecf84eb80a6cd7cb3eb45371bf2a369160bee552c88b76cac294a0e6d00c",
};
const checkRuntimeBytes = new Map(),
  checkRuntimeAliases = new Map();
for (const [name, pin] of Object.entries(checkRuntimePins)) {
  const filename =
    name === "node"
      ? path.resolve("D:/nodejs/node.exe")
      : fileURLToPath(new URL("../dist/ant/" + name, core));
  const bytes = readFileSync(filename);
  assert.equal(hash(bytes), pin, filename);
  checkRuntimeBytes.set(filename, bytes);
  if (name !== "node")
    checkRuntimeAliases.set(fileURLToPath(new URL("ant/" + name, core)), filename);
}
const productHashes = {
  "ant/hunt-candidate-install": "3f77b03233b3984de80f03dcdff8736766a5a101d550c841957a31ca5e6832b7",
  "ant/hunt-candidate-publication":
    "06a5483b6e87de76a7197d437941857f6517e3190da483fb11c4efac604e7bd4",
  "ant/hunt-publication-inputs": "d234f1f47dfa80149c903b1c4b62384ac27d6af59030d1bf12bbedc25fe4e6e7",
  "ant/hunt-publication-target": "142c6f5a5761c85752989d54b81f1f296700cbd466e6d30d1a4598302b458f70",
  "bus/task-store": "e2b6c5a8c08f4fed56d7bc130f256edd33487946fb33ae6fcaf7bacb36edba95",
  "bus/task-store-schema": "177370ce8bb3cfc8f92acef9061cb87d5882a2c5685cf4b0f0a95fc01621bcf6",
  "bus/task-store-read": "a7852278c759814e465890115afa860fecd7b3582087c2b30e4566a2067b4b5a",
  "bus/task-bootstrap": "62ec1b13d74d41a59c3593abad0b6dc0727a302a96ca65208edd7e0e14da0e5d",
  "bus/task-recovery": "2577d8ecefba23481b7d9f0f947b096abcef2316cb8898dd768719dd0b2883ff",
  "bus/task-store-verify": "bc8c99ed384a7b8c4dcaf32c5ba197841d2b656b1b1c982957d13b8f39e769c8",
  "bus/task-store-query": "e631c274b1ca888785126bf5330939b310f1eaed7bd2027410c838777050cce0",
  "api/task-query-source": "6f24730ccee3876ee820b906e290baceb7e342170348843aeb845d03e21810b8",
  "api/hunt-artifact-inventory": "69be9084908c0c39ba5b33805e26a5e13cdff88861d750d23266981f4874cea8",
  "api/hunt-artifact-reuse": "fb36e07e8f7b491265dfb420fd31a011a7c7e634fddf113c88b484d2f7ce6a06",
  "api/hunt-artifact-records": "61769177e86fafb3ea02bc85311ddd5a5622bb165e88b63277c63ef954b0b39c",
  "api/hunt-artifact-reader": "7c51e512acf9d2314c4a7cb83cf6f15d68aa16e7df36c6ef817a1cf20777bbb2",
  "api/hunt-artifact-source": "8db437c4f03dec9aef5992d19cfae0811e08e13d7e17b31c6827279b06f7f64f",
  "api/hunt-reuse-task-facts": "4b919e042e2156d4d27a0fa90dcd899e4904c9f24e2f11aa2c4bb8d1f8f50567",
  "ant/hunt-checker-host": "f922b35a3e5d92d031731e7f471e242a467f559c7e0c436c9a21977b7cb9a891",
  "sandbox/manager": "900bbc5943f8ded5f0f80041ca5c086ce858390f388f308e653dfd66a3668bd3",
  "sandbox/execute": "84aecb364fc24558c66b01e0f7ec95928cc6a9430b2b841ab2ab225c45d2225b",
  "sandbox/sandbox-execution": "08e378c0a239eac10daef5f2d3ae54a4b39aa6f5fc846066d2238cbfa22a28c5",
  "sandbox/sandbox-runtime": "4374425d8d3f4d38e7b77dff5d07ff5f00670876ec179d2393a247bbf2f93523",
  "sandbox/metadata-layout": "29691f77a5f6c9360b3eab0855a561b323d7f1a667af681c9d6a8d10191665ed",
  "sandbox/platform-launch": "0f425ec217318f030a498c46a83f2b0b257d78cebbaa09896b0eec92a70a9e4f",
  "sandbox/linux-sandbox": "5358d73e4fbd87e5625db3c6613247a582c029626194946f4335830f489a815d",
  "sandbox/policy-manager": "8b9c2b90bae2ea2fef1320f7f65824d0eb61dd507ad582ff25e2ffaafc79eb98",
  "sandbox/execpolicy": "9090748375e7e21a5f38c6a211539ce07aa8eb45fcd026903c99cf887074da88",
  "sandbox/parse-command": "3c9f6345cdbc5a134b02e9e0ad94461cfb2cb878b8688706135567cc33fe5fd3",
  "sandbox/dangerous": "1aa198ff1cc3bf8acfe8097059f90c2251d6aa59d8d09b3777a1442e853162fa",
  "sandbox/git-command": "b81367cfbaec037213f0df31d5081a234957083c796636d446ac3dfbad75854a",
  "memory/history-binding": "47bdb90926d5338b0852faf4557f38f037063cf74c720b84364a07ee93636a6e",
  "memory/usage-ledger": "1ab23cf159913b2cd114e6329d528d3e3bce201d5df6d2cacefa33294bc12886",
  "model/usage-tokens": "13b7222a704da8e63debb83d38afe5524ec590e2c0c6e9803b578209f1c89c29",
  "context/memory-usage-schema": "47647465f0cca66a5ab2af3fdc22e9ff6e7b8a558642978635c76a65c1e6ca84",
  "ant/delegate": "a4a4f15592aed7605dda636e059c1f13ebd57882c0ca0646a7feb491003e709a",
  "search/kimi-input": "030511b5b281c741705990c75d972c8b6847520d65c36d3baa09c47abb969ba3",
  "ant/caste": "5f15050991cfb576ecd42b4c3d657c51756938aaec4b26511eb6b065b26dcf14",
  "ant/registry": "30bae09aaef121b5ca11cc6fa13f30ef459a90444e49bb713ba0f092df2ec741",
  "ant/collaboration": "b0036c78c9c8c24dcb059e4acade08d5c78f60623441676fc4adf1dd2d6d10b3",
  "ant/compact-enhanced": "1340876ebb813ba6517ddf8043850931d2c5580deb75de11e4cc5908a33a5ad1",
  "ant/compact-session": "f26180d78c749d30fc59e59741bd414116c9f235841b59b574a303d6860be8db",
  "ant/compaction-history": "673fb4d85a060b85f882f0cd72f081dea1f832a44a6d256799fe700b4d352bad",
  "ant/context-budget": "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "ant/desktop-image-history": "bc2c0708c20eaeea28005c8fe47e3642ba00f2d22f2a7b5c1afdfe402597b893",
  "ant/desktop-tools": "bda76db6825b70641d1a81d4ed8ab12d2a4e887b51ce7d9750c59a36945555a5",
  "ant/directory-name-bytes": "041e2b466099371674c93b427d9660f821f6747e451c5acd4953c2cc1f53b57d",
  "ant/events": "af542468a5ebf4d5a76cd92266a1daa380c357986550385ed4b60e8f84af0113",
  "ant/execution-lease": "f0cffe0421b88807f9514fb86e3fe9851a46178b6e2fbfbd221c451726fad4a0",
  "ant/file-version": "6d0b6d73025a611605f590a9566c84db8e8a802937508fbdb3f0f4d492b73b6a",
  "ant/git-read": "a264eb25208aacad35ec4b299946e3378326710cf5872110b3795cc8498784bd",
  "ant/git-read-config": "7392c22a4c39ccd055b7c592b697e9b15513aac93ef512f47b79046c6f9fac2d",
  "ant/git-read-files": "24e24efeeee9f7db3cb9b8c7536f0960512d1857bcc6fef1c50610c958d6efd1",
  "ant/git-read-metadata": "7cd52ea47abac7d9c62d58115cac2abc9e61a7910f1d5bafb039b82e0a154823",
  "ant/git-read-repository": "5bad73c29ce7c185b3068403505514cffb3bb9fac5e8bff1ab4f9b31531e9fb5",
  "ant/git-read-source": "d421944fac4780a911ab706318f3082e771eb17fde39d0cfaf20add9ed1cfca9",
  "ant/git-read-submodules": "d700319517acda31dbf43d43c4e2e7fb63216b6a0c24b8decd1372358b6269ac",
  "ant/git-url": "e547185f5b49eb2920ed214e65f91595f265435b4c4bf03db710b06238177992",
  "ant/history-append-file": "e996f2185c2e9f169db2f5e9d0064e6e68fc2ecccd9eb7c247722c8ee9bbb401",
  "ant/history-manager": "189e85889e97b95d3c2c97ac84ae17dbc573a37910b222bb47ca8823353b235f",
  "ant/history-model-source": "f3634d036bc50020d67c401272fd84712176b96ab0437d4397da112f31afafb4",
  "ant/history-record": "0079a746937c378f0d8b4ce440f626ca884d33922c1cce3efb62f184c22cf610",
  "ant/history-segment-writer": "f5f8cd05002d6ed4a615ede8f0ff6e45720ab4661713a4d2f47206f246d7999c",
  "ant/history-snapshot": "f0546fb75087eb6ae99dec20c6b907ebe536e34d4a74a38e692195aeae53f066",
  "ant/history-source": "3065bfd53d10f3bbaa62abf88e68c5197d9b9e228cf17f882485449af2f2c82a",
  "ant/hook-action": "8b00671f07555fafe62b223e7acd47ee7df6f414d92ed7ec778453c0ce5a236c",
  "ant/hunt-artifact": "6c5875936a6331d6ce7b1d0b6509cd3995722f1f01b9151c602c2dd90fffeda0",
  "ant/hunt-candidate-verification":
    "77bbe764b8635d1a21256b274d2f29877707d861a4159569b44f6b39354d2d4f",
  "ant/hunt-captured-source-facts":
    "97e17e379f95f91b4f2e7e91a2ef78c5bcccd2baea0192248c6f586df69c3882",
  "ant/hunt-check-dependencies": "7ba2bb67e8480a2eb74aea13c55e4e848ecbd17cf1e95f6741409a72b3b4b5a2",
  "ant/hunt-check-execution": "dcade9e29749adc2013669e5fc04f78bef3c49dd114dacdd401f5ae193ff9bf7",
  "ant/hunt-check-files": "cb92d56ef6b6b05c950045db5fc983132ba77705df4fcb60e8dbfca726ae2851",
  "ant/hunt-check-plan": "9db72518de2c7629b3d3d17466e4e9e59c79079733b4864634c847d282161d2a",
  "ant/hunt-check-report": "816746e931bd85125ff3dfca7eb8cea13ba2bfca284ad3d2a0fc49efb0691b92",
  "ant/hunt-checks": "bdba26eabff2fef539e67a739567a59c60aa8a198756fa87332253c652055581",
  "ant/hunt-execution-filesystem":
    "eeeb65b6672ad17ca538ca6362027bb1a03d0d9614120f928a95e31dff391891",
  "ant/hunt-execution-links": "e5323dec527a1e6f278ff188c37412ef8bb267baf4afb37eba503f3da598921c",
  "ant/hunt-execution-namespace":
    "d8fee49d09467179a3bce3c83d4b490f20a05eda17de41dab19e59b81e3b3f56",
  "ant/hunt-filesystem-three-way":
    "e7dd0af2bff83ee09689745689cf5fa027d98539e1e795609548cc964c0a539a",
  "ant/hunt-git": "08c6fd7b9e61181432899f8b8d1e08192e4602e9f86fdc2c94285f3e89bbc2ad",
  "ant/hunt-git-candidate": "b988d2844b2e2c1411045f83678094465d0b314c24e2cd0e9ec7323e40c4f813",
  "ant/hunt-git-condition-source":
    "74aee21277b4788bc634bed4527e9a5e6201354b4aa20805c45a9f543f4474b8",
  "ant/hunt-git-conditions": "3fbe478f1d48e37b58dfd73bbbf27e22b002420c35421b0f3f7ee9cc2ff9d854",
  "ant/hunt-git-config": "1484db81fe078ffe2c9b2f7c5eaf31015611c01bb3f3a0af49a3a4de70bd5c65",
  "ant/hunt-git-config-reader": "b9a88a92ce9a6b420893bbbedf4bd340cb81b4cfbbbc2433f0e20daab0d131da",
  "ant/hunt-git-context-reader": "4a902110234a4ae0fec581f35bd56b941f868a9f973f6fce33da11524a1670ea",
  "ant/hunt-git-execution": "a26f1b0bc185746b57102f474b0ca17ec3e204d1c168f16d70652f755ea9a9b1",
  "ant/hunt-git-format": "30b335c874511934774f5592b7a0c4c8a4b91d11631b0cfa31007ee1cae0b1bb",
  "ant/hunt-git-ignore": "4a07d5b192030a7dd4417a44540bb63b359cf5095d001e57d9a3cb5c5efb9e87",
  "ant/hunt-git-ignore-inputs": "4aa0947145dc43c8a237cb902bd7913e98a022fec311d503a9a0f90de413305f",
  "ant/hunt-git-includes": "2bb66d62f333a3e85e0f318b10c96aba658f8767066f436606a0b3d6ed9c4c51",
  "ant/hunt-git-index": "7933b7bc93f5a9545a68cb4d9c1fcc0f597cd30fb32c6dabb84b5e04f931435c",
  "ant/hunt-git-inputs": "d8056d1e5904d72ac7dd8313e5d487d35104d274bfc600a61a38a07e5b71c762",
  "ant/hunt-git-inventory": "20ec7ac08e2469910a24c5f943ccd55f1ecf370ac5dfabc40513d8baaa87c22e",
  "ant/hunt-git-metadata-routes":
    "a0d7d8f6560fc092b06c62d9a575d8f272bd34e045446b6f4af7d0dcbb9c1f93",
  "ant/hunt-git-objects": "89b93ca5b124bca353b06668fd2af4e27d6072c42e0286c8d5f801c026e2e128",
  "ant/hunt-git-probe-reader": "3b1cba56ebb12eb6f4258ef4b853dbd949bf67c416b63784b8d7a8821be0bc8f",
  "ant/hunt-git-process": "d6bdedb151e48abb8c149faa50cfe25007ef60348b23ee41ec1fd8d0cd3036a5",
  "ant/hunt-git-readers": "3d6fd07a92ee2736cd072859f96887cbb5e88d5eb14d193b43f490c210003582",
  "ant/hunt-git-ref-closure": "7eefe43fcda54e040bacd6c8cdb57ba8f56ce2b964fd292a69d28c461aed63bc",
  "ant/hunt-git-source-checks": "f3e4305f836204b10bf6eebf77a324970f564c7a69346e74609e8cd6e689c9d8",
  "ant/hunt-git-working-selection":
    "3e3dfe58cdad08236e0a31916fc0aaa327492b3e9a4b5aea3f830ad12f50a7d3",
  "ant/hunt-git-worktree-source":
    "d070bf110745060d14957a9878a75c2447cf7424217527d84a3091f0ce49f5bd",
  "ant/hunt-merge-candidate": "238fbe70d2e622f928c422a33faa22a36d399c2d5300cd65fa348bfe27f2518c",
  "ant/hunt-merge-input": "629172a05236b53ab870db1524f1d76541a8ba724334a6435bef9236fe743f96",
  "ant/hunt-predecessor-coordinates":
    "4639350545277ad26f2b00233e8c1d40a744a4e076a68eaad2d4a5b40677ebf9",
  "ant/hunt-preparation-action": "10ac449dddcc4593f7b13deb0f15a6d4d8d2a6555207ba32928e647f7e44638d",
  "ant/hunt-publication-plan": "bd9d82d554795ff8cb3649b2433fbdc87dd1daf65953e91442fd6c97979ff042",
  "ant/hunt-retained-tree-audit":
    "d95cdec6c69270a62a3fbec6a2c5ffd2349decd32a344a91259fabb7f51a223c",
  "ant/hunt-snapshot": "f566053c2ee3b951d9ec097d21ef3029a4b0ed518bc169fc079c3b884939ed05",
  "ant/hunt-snapshot-baseline": "d5eab97a23ac4320f763bce0c7b47acb39badc97a75f0f4a2900ef611dc82c3d",
  "ant/hunt-snapshot-candidate": "6a5e1b0934052bde608b881e371c8037449eff166e3c6e37a27703fe79c52b5c",
  "ant/hunt-snapshot-execution": "f42f6f3d4a574d671ce94d615f5a7846d34743e60c75cc55538a9a3dd9ed8aae",
  "ant/hunt-snapshot-files": "b2af127381c63e95cedf24314385fd1e02edc47a14fca8b9e579e4857211ee78",
  "ant/hunt-snapshot-filesystem":
    "37617dfc84c5f1aec8b9a7bc3b3cc7bf039b8a7c5f5019b4064c527581f9e9f9",
  "ant/hunt-snapshot-git": "ab6a5495f51f1dd84d06015f10d18a367380c6e4a337b89da7b8179068e6cf45",
  "ant/hunt-snapshot-inputs": "57de824b73fc3a464080789c3feec30bd6391461449adb0b56fb9796990e9b97",
  "ant/hunt-snapshot-io": "916918b9363e5152c27952a4164e4c467f9bbe18a0fe4e40c4ccff57ae10af1e",
  "ant/hunt-snapshot-layout": "7c5184ed5f29b82c9518032c1de938a660a3a32f03844bd02528ca45f81b1939",
  "ant/hunt-snapshot-metadata": "3d800dd8230c2d58e14209c3f3c630c74c977b11cc049589dc11e31e2c75e168",
  "ant/hunt-snapshot-names": "4dc2d3dcb5a9fb81fbc37de08503bf27f71684ad05fac2042f709c04f4f79c27",
  "ant/hunt-snapshot-nested": "4d602c19789fbff5688a913b8e77e459e713594d0c1ee4b8ed1efdb49cdb4c55",
  "ant/hunt-snapshot-objects": "285cd1ecb428b59739de340ab9756a965f6f12a008f26bb60bceed52bf6a1171",
  "ant/hunt-snapshot-outputs": "ce7f938eb2537bbc78732122e2b580193116d399840fd43d9551e6ce7eefe86b",
  "ant/hunt-snapshot-parser": "6b85cc481a17ba002d5a2fe92c07e22bee786fbca9250963a0f62a280586ac0a",
  "ant/hunt-snapshot-private": "9030903b70a7cae05f2ea3574c88cdcbd15fe6a495f0bd8ee76824c12552fa5c",
  "ant/hunt-snapshot-private-objects":
    "2ba9e2f99e6ebdcfc5f4431cdc7237f3b1c39dc1eeca9a9d37d927cf03cf3ac2",
  "ant/hunt-snapshot-results": "625aad8726e3dee4e60fc5153bea77d6690295c7d378d0af5ec65bdb33ddac70",
  "ant/hunt-snapshot-retained": "fe0dd1d7b950efc02caff01099518aab6c466d77977cadb886060806d6df80df",
  "ant/hunt-snapshot-selection": "662c5571905ba50cc8ef7bb5df6de7334e9907ef826910fcc65ae81c8ccf6dc1",
  "ant/hunt-snapshot-source": "0baaef8f1bc157820b8bc084d4d9402d2dc714cb0fec8f6c6ae69c648866f5cf",
  "ant/hunt-snapshot-storage": "7cf55de83497ed1f2540877eec98fb3ad66ab5fd7ec464294abdc0ee182361b1",
  "ant/hunt-snapshot-verification":
    "dcf6d65191165a987f1871739202ac307d8109d579b85c49762e0e58661409fc",
  "ant/hunt-snapshot-workspace": "d9e3c769cbe8cf54549872fb10b20d03e975971b0b9482cc58e904ebbf622ccf",
  "ant/image-files": "b487d5c8d7f1312c5a01cc6d66afde7ad589fec6900844f8c241d2142259af62",
  "ant/image-history": "ccc6edc3e5757ddb1931f5b890dcebafe6e4679241c40dd7fa004ce0cba4f7eb",
  "ant/interrupt": "faa005f4b01a2959ba0bf51e9ddd7d04f594a5320814a3bccdafc0a98fd8b710",
  "ant/lifecycle-hook-owner": "9677ace3b729851970d012f686dbc1b99a192855c660b2c29a3f3bfb39df03be",
  "ant/mailbox": "4f25348fe1ce942b552b626775a28ec450bdb67fce2589b44458f8d94c807ccd",
  "ant/mcp-audit": "b598f9311a4b9dd719fc6f668e024da0bde30b0824e84ed2b1b7b9755fa247c1",
  "ant/mcp-image-history": "f052e9456a60021d84b3717937bbe83feb8d21ef2e8c2bfc48cae95918098dcb",
  "ant/mcp-round": "9be0f5c48d06826fb1abcb58880b93282751351b858f1c769fca56e73a2b5e5a",
  "ant/microcompact": "7e036432c08d9968abe8f50cca5f80d84e69bdbeb6cf87efa4298c017a5332a4",
  "ant/model-step": "36a0e3098f903c19eb4e055b3b4205e0647ba81b88143276e157caa1228a7553",
  "ant/model-view": "9e06c68a7158ea8404741c5e66f16e4d87bb253bb5786c5a7f8ab6d9fe3f3cf1",
  "ant/permission": "a90eff0dc6571fdcb3f334e5e56a998178af59928d61f6bb21a907ced2e22e6d",
  "ant/plan-audit": "3e3f82a06be99c6ffaaa1f3abd722cb2509e91c94f316e8369148245f8f10e69",
  "ant/plan-history": "b98bef929d23a595b649d884fdad4bf78c53a4e7e68b9f2aced7b57625f06002",
  "ant/plan-updates": "52e66aaacd1d17f2d0295873b0049f7859250e99b29d427c986fa5a6476f8c96",
  "ant/read-boundary": "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "ant/retained-context": "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "ant/review-diff": "a36e28d4dcf1cac0570c2037056019ff39a3033db9d10dfdf1245aae307db529",
  "ant/safe-command": "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "ant/scheduler": "afcfd6722f8ee8b0c37dc3b553fb6e436be539e138495888421e111fa8e737b2",
  "ant/scout": "23ca2e72774af7d788f33730187045a85a87cfc9e465fbb12afe45dfa7f559ca",
  "ant/session": "49bd4200362978e605d5dbc8a26c02f9d34133ac5656fe44445faf78f1188734",
  "ant/session-activity-access": "1c5a6a569d22cace66286bb6a5952fc6f4eec382d247f81c2af66a8977783128",
  "ant/session-compaction": "04386b539b34020a7190e8e5d418654bba8ef85a9c1edb2230c5ef369a11e758",
  "ant/session-compaction-persistence":
    "ed5159f7f6d44e325ade28fd3209e58d6a41cb212524860f55426c2ca5bacfe5",
  "ant/session-exit": "06b13984e52c23f6ccef1828442c62f999708cf95437ebecc3de12cf3b7f593a",
  "ant/session-file-history": "ba4ffbf23b7b83e6c4e6c387134d5b6852c4090f6e5a64ea758917023ea074bc",
  "ant/session-file-reader": "ffa8b6519adf46158c7f379878dfb4396292c7092d73156446900d22e2a13147",
  "ant/session-file-suggestion-access":
    "8672b03435ac4aa7af75717efa9491ac819b64352a0f2699e44676ca0a1f4e5a",
  "ant/session-file-suggestions":
    "b9c0640fe8ea7e98e4bfd1f54bc1e6c7b0e3d7f9b6d108aa0c4f1f383649497d",
  "ant/session-guidance": "c02ce921601c40a1eec79b9c3eb7f242dcb7c8ee66ead24ff0e60d808f6f8da9",
  "ant/session-guidance-history":
    "fa19cc4b46aa45cbadabc732e76adfb1597b8d66d12d7dc44e3a05577c5c5e92",
  "ant/session-guidance-reader": "13868f536cf632b63ebee7a2ffb1d8237f77bb5e2acf7a3cba0759e3b6d4b984",
  "ant/session-guidance-recovery":
    "230d7c265d923555db3dbf150ae9f18660f8f352fb1e3e482113267ca6633e37",
  "ant/session-headless": "b61fe787963c2bcc6469450fa8efaca76842736c0bd24fca6f5e79a8fac85176",
  "ant/session-history-access": "3a1278f28559df15fbb41550569d9014a320bd3ec3c40ef6dcd6f71cd06eb42a",
  "ant/session-history-identity":
    "e63e742e34ffd64f763fa8b906b16e5871e4027fc12e7c6c3b631bb2146c57ac",
  "ant/session-history-persistence":
    "4a5e7e4e3b1ef78535a5f7abac29348e26f3c8770236e05fff42621354edcf4d",
  "ant/session-history-source": "f5709188794a77e9feaf756f4f202c86045e5ff2204a4fc68f695aad20c03b83",
  "ant/session-history-writer": "79d599a77b1ae9dd176a89db447e1305ea4a932887fffb0b89680d141a41878d",
  "ant/session-init-owner": "2c8ac2624391f6888f890ac4179b0a631ac46a28bf545d5199145c4adebc37c5",
  "ant/session-init-tools": "07ffccd3e36ddd08ced5e75fabc50cf9b84175bd7c8fe3dd4414e253685e0085",
  "ant/session-lifecycle-hooks": "923cad335bbb275c88ef909a3810bdc2d807dd3c2106143fa8670cdd5ebf06b4",
  "ant/session-message": "1c9c8be549e1e8de290022c807c4f660b057b27d0ff331a243da3a61ab94ee16",
  "ant/session-operation-admission":
    "39ed1681c7c373da97c65ad27ce95f39d958683974839125813933964d61b3ad",
  "ant/session-operations": "9130d95307bf2ff4b4871a6702e562b068a7ed89147edb91aa8916185be8d0c3",
  "ant/session-permission-modes":
    "3275e2bd84c9848faf1e3335ffcb6f8d81b16f925261eb59c184d7d289f3ffba",
  "ant/session-residency": "d4e4e0e2669ff004cb95aa9779366dd4aec72006ccfca42128c45c81eabda444",
  "ant/session-start": "983eaf7cf3568fdcbf0df186cdb05f3bad3059bd304a9de43480740bf52b8d74",
  "ant/session-submissions": "122d51be414ae253f4192aa4ecea09f8444af9938ad9297af1793f11c7cc5b10",
  "ant/session-turn-supervisor": "dd29d76441d5c5f5553d9dc2dba7d9a9c3303dc73a9c6998c9f086c2c733161a",
  "ant/session-types": "3fb62ac176b585c7e6c2eabc79a4d862c13edd3a0285b4db4fb5faa52d8973be",
  "ant/session-user-file-input": "63249d4b05acbdda04141e4169bfd788899b1463ab3595b47cdc73e3d9aab59f",
  "ant/session-user-files-consumer":
    "7648e24c101eb4061d03862f94e888de420e77d3f52b8bc5cb5507b4a83bc0ce",
  "ant/session-workspace-diff-access":
    "6b02fe866e6dbdb7f54d4a20b14404c7852a7dce05b5a18a59b2aa602ea58969",
  "ant/skill-import-action": "3028189701d1a53dabb6b57bb8c9f3a4585e2e565a82c5ecce76197380e70580",
  "ant/skill-package-action": "29bccc6dc9833e6b5044b28c155042e9b07588630808d1b6ad891d00ccd0869f",
  "ant/skill-publish-action": "2d11182530737e1e577e81e4dda706192d13cf1875c029a55f995a2b838f66ea",
  "ant/skill-publish-state": "fcfb4c3f2b3569d17edac804a58a22df69af2cd95c4e3014dc4a2ecbf33e9148",
  "ant/soldier": "696b4515bcf59a44347a549bac6ab54e8de2e6e4416f86c007eddfb48a638ee8",
  "ant/task-context": "16494fe7e21f5c8699c97576e072da31f803f02c9d526d234c2bd43801d24db4",
  "ant/task-history-reader": "bb09adb5c96eb6884dff4234cf42e1916fc59d30eec4a8ed5c6f069c5630ce7a",
  "ant/task-history-redaction": "b91cfc4a2742fa222a8c4cde2ad00790cc014ca8bc0ce193a4ef8738115ea08e",
  "ant/task-history-source": "ed9bab15eb49735e35c815486229ab9c76fec7cf85cfdeac91b9166f36d914b9",
  "ant/task-history-view": "14bbacec70701128bf7723d3d2fc94fdaecb9b87750208b9a75cf165e80d2c67",
  "ant/tool-read": "ee6dc541588de2dde809fd63d860b01346238b62dfd253079072eb73d37a5423",
  "ant/tool-step": "fa362f0a9939638a6e685ff084b9e81341a7be450dabe191c2dc7f16f9515f13",
  "ant/tools": "cfdbe315222b6b19e02dbc4770449c436baf05cbc3a6c59a971a329a8f59161a",
  "ant/web-fetch": "a1da84ac73e476691afa6ab0807c4905ace20dbc1e7376e700f9083f0326ffe7",
  "ant/web-fetch-action": "4e81ceb5c115633ab9cb6b9602a6ba9d13cc4be569efa29ae61344af3adda61a",
  "ant/worker": "ab419ad959c55f3435c1b14d8d582395208edf6c133eb02ba47641ba8c8ce800",
  "ant/worker-desktop": "eef7eae38d8de3399f9f0c924b0dd098eaac7073c0327409be1352b356102735",
  "ant/worker-execution-root": "510ddada3d04eff7750ef0571f7212321a326ec006eda4352bf5ec484d64ad1a",
  "ant/worker-hook-execution": "4bf02666d50962c31d8ebcf97151e46a3aa71a37070851fe065f9556a2138c45",
  "ant/worker-hook-payload": "150649165907d5c867fca921db2860f39b51f0f528dd257715d1e59334182ebe",
  "ant/worker-lifecycle-hooks": "25c2132fe75cd8bf17d38aec3196e9f2bacb478ced8056bb0e23ab16680ddffa",
  "ant/worker-message": "ff82e5ee9681ed2cc28db5e2725e3efe48f283a62dec82f5f523fcf7cb7db62f",
  "ant/worker-policy": "ecbd4bae2f413fbe62a335d0c75cb1fe7298fe1f8a21d3d28b4fca5afde44982",
  "ant/worker-read-only": "82dfd3d53291d9928205de57d7855889a41f1ce6ca40968fb4912b126eb7ef00",
  "ant/worker-role": "ba871bc8d43935abb5ae14e86750e2554214a293644c6db5d7d41715d17dd4c0",
  "ant/worker-task": "3501a8217d33ad2fd58b213f2a2788e3c02dbcb7ab90bfa08fc0606a96f83c32",
  "ant/worker-tool-execution": "4ba352707c5d67389794912e186f4fd6916b6fabbd1fcdb7bbdd649ecfff8397",
  "ant/worker-tool-invocation": "1ec2c35ab39b0445e6d13b5a03d7413cf9cc7c84e21f74166d5a64955406b506",
  "ant/worker-tool-observations":
    "f1e46d697645fc860e9842c8d9e36e5b6fb1722d34f12c50d65c34b316684bdb",
  "ant/worker-turn-hooks": "80e931bac3d9187c648448051401312a98c73916ba5c0f2fda57aedb94375f77",
  "ant/worker-write-authority": "53b325ea7d5412324c93f12746bc05bf8d5696b394060140b5dacd9ad50461b1",
  "ant/workspace-diff-capture": "f40d051082deb3b47254b382354310c1b9faae8e0b3eb6c4b0525b570c2ea7c8",
  "ant/workspace-diff-compare": "9e8b82af7b10ecf793e26935b4a218f54d83020c9364b6a3ae60731c9205fb8f",
  "ant/workspace-diff-conversion-hints":
    "01368e83d393b4fe437c6ce644546cf31fc4e325bde732739638fe8833350bad",
  "ant/workspace-diff-engine": "4e67a829ace806991dff25ad8279f2e6afd9b9147e1fbc41854592397e53a04c",
  "ant/workspace-diff-execution":
    "be01d06a700b2e3bb7685a18dd5ad929bc2f2f2e45f7fc8b740b8c5655b4db8f",
  "ant/workspace-diff-git-budget":
    "deec272a31497b08440c91be8d9d75289aa0afe317dc4b7d1540b2db440b0a45",
  "ant/workspace-diff-index-flags":
    "c5ab148263bd6c0b4f2d14c95906ad61fb2d4cf48ad0f7ddb4c8fdf07c535b92",
  "ant/workspace-diff-pages": "dd07d8e32a6f1fa0eea386d8c5cf2857ca5692944ab26b1da469843c913a22b7",
  "ant/workspace-diff-partial": "69b566c7cfd27be38752d067f2b2c0ead43664a131ad28cccb3e36bbc9105b63",
  "ant/workspace-diff-private": "ae0b3db654f7da42e510d759b4375de2a23d0168c3690a8ff41c44bfa9726a8b",
  "ant/workspace-diff-records": "b9c815abb7a79864319ab41d619200e5730e14d3e605f96c1f00ee06a8caab6b",
  "ant/workspace-diff-source": "d075cd01c135c3500cad791b81341cae429727017785ddbbd3d872dd5c397e3c",
  "ant/write-domain": "15e6ec87ad0270197485960a5b79b745de6ed9e56d9eff8dbbde94b4731666a2",
  "ant/write-publication-scope": "68f3f48e2b1500850ffb53f6789aefa7096d38263b867476c8228c7192a58fbb",
  "ant/write-scope": "bd6c6242ffd6f4c9207e5ed131a745db1078378bf6eadd7270de587eda835693",
  "api/approval-notice-protocol":
    "8cdfe96476fd11674056abc6bf316a1d5c14cced41f5e8ed539ced8257d3fe93",
  "api/command-rule-protocol": "485306e09d675985c1b85d7622bbe4d4d5d31db9d4ee1d5293f5668a5dfc7147",
  "api/daily-protocol": "972e15106924111764fde6aebb4707cdafed112d8fccc0e70edefc9c93bf6fc1",
  "api/desktop-access": "153446bc47160dd9addc8f00fada2d03af25be2039a38a9f67b72773f995d7e7",
  "api/desktop-runtime": "1a31b182b0d25f057f0a13213fc3488801861b41cce19a062d129e038b8a7889",
  "api/exec-completion": "f8c4d6c668c2a619aabf1ea521f98234ce695835a03e2c5b24420d5afbf05543",
  "api/hunt-accepted-task-plan": "b0c2b4d6b18cd051363b051c1d09ef53aee3ae1f13a9badfb2753a60be3c2e60",
  "api/hunt-protocol": "b76e032c11fbc8bfa0511f0b50c74cdb875f6ab0dcb8cdace6f71e03648a47fe",
  "api/permission-ceiling-protocol":
    "a414ce41358b01aa81e87aa55ee2d6d059606c55f3f6556e25858acf1d4be9db",
  "api/scout": "93b1bc0db3934c88acf6a891b49c5dc34d47f72c5230515fe9ea0bec27100cbb",
  "api/scout-ant-registration": "3971962eedbcd15b683fab3fa92a53fd99fc5f1fc0c96faeb3c3ad83ec75c9fb",
  "api/scout-approvals": "ce16ef99cb357fa574d5b2e5bb318b775b9641212b72f220ec070421ed3f32c8",
  "api/scout-artifact": "8c0aec38119066802572870e182d369dc9eb7cf5eb3006bf2a8e9dba267a79c4",
  "api/scout-cancellation": "12ec8a06e2233f15ccff0e49b582625bb0bd83c25e99d781866fe86b4c1b9d48",
  "api/scout-candidate-diff": "ee781cca94a799d96b4f466353c023693a55629097e64aea1ba9df3ee1e3c94d",
  "api/scout-change-review": "21717963d7bb66f6ba941db81c89955d185c256f3a4a837592eef21c5e07603f",
  "api/scout-collaboration": "7caea9eabbd32038e848478bd4eddf61d9fcba976d7996ce5d83edf7c55c389c",
  "api/scout-delegate-bridge": "f001a22d39b811e59254be692d80d75edb75c024a1ed3e6eb3397384d37b1a3a",
  "api/scout-delegation-retirement":
    "2795198e665ef36a2ca599a584c09ac6e39e883dde8d1ece15e42fd766fa69e5",
  "api/scout-evidence": "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "api/scout-execution": "8cee6d4550cc0e8fce7d94e7e7849456caa1bf0f3393e52e3070073e82f8209f",
  "api/scout-handoff": "62791b0adbbdc4680c3b441c8c72c703fb600f669732e6b3bcd71fe12a0789cb",
  "api/scout-handoff-queue": "9950ef35b355913a8550ae7a6e7629976f11e85daf598f94f21394e9c47cdc53",
  "api/scout-lifecycle-hooks": "a7fb7b66f4e8ee98c50111bef46cd96c9677796ab9f068f95c2c8e146fbd1cf3",
  "api/scout-memory": "63d8403b6a197130a0852d7cb7818ac94f88acf0e8f58ce5652514f01929a6a5",
  "api/scout-message-evidence": "02b62627c35d1d698076bf2b820c9156aa8e73557a2e61ef9c4cab564e5e9755",
  "api/scout-publication": "0e5b04d467a1ba90ce3b21e8ac7a527a0a20b10907c5327afeb2c1c988b2ef7f",
  "api/scout-review": "1e967b203ca9b411f145015b925296f444398d1685a42db2fe76ce57f2ea9838",
  "api/scout-root-dispatch": "591f18b44c75ef829162246d0564c23dedcb67c612c6bc1d53f8d2260bebeed5",
  "api/scout-skills": "d54c26a70618ed8a6415f20129afe63392a0c06e499cc6029fea78a450c53374",
  "api/scout-source-parent": "a997390d3d4b18fd46d1335a78857df746ee3a1dc509af46ad1a05664b94c10f",
  "api/scout-subtask-admission": "5e7cad01c63050dad322da81d384e8677f559f930aafef011ba509ff0bc64051",
  "api/scout-subtask-authority": "03e54ea8085bcb51707ac7bba2aff2cc258acbd798b66d4f51790aa0e2809447",
  "api/scout-subtask-budget": "f33ddf009f50ce236e8174ef1f49ba0092737a9da4ac1261e48feaed2e83ed51",
  "api/scout-subtask-completion":
    "986c2b7fbae68a6cdb3be364701148142b6af81ec90d2b9f338281af78e6e6ac",
  "api/scout-subtask-decisions": "5f909e61ef20a0310a57a9cfea686ce6686e0614bda09544adc0c22ced9f43d5",
  "api/scout-subtask-finalization":
    "d3292b3c366395f909be17f98924d39a3c494f725dc3468d7ebe459b309630e1",
  "api/scout-subtask-plan": "f7a9b17e7ace9823ecf61f7c8141e53efea32732fdd04a9595714f52ef70ea10",
  "api/scout-subtask-queue": "52d1254e4603b0435d1a7f23bde59dc0fff542d141efcbfdc56e1312e6315271",
  "api/scout-subtask-wait": "1bcc7ce9da7450be3fe62a892cb11e54c81f0499f69ea438984c1cb13bc5e9be",
  "api/scout-subtasks": "69a50d9398d0afbe9ef21563e051f513508e852f5efecd913ff01ca8dc490902",
  "api/scout-task-context": "32fb88d900b7eca4df231410e4961419ed922d06d65604d87120ce20b9737992",
  "api/scout-task-history": "368cee3d814451e83ffaf618f4560be79ba8752e03ba8f3834866237e5cb6e45",
  "api/scout-task-hooks": "21bef35903ee6b8b64b336a380191db2c50972b4efbc88ed905107b07777e0cd",
  "api/scout-task-owner": "528a11e17273099449365a1ff031b940c841bf4461b704fa973772a8cfee39c9",
  "api/scout-terminal-notifications":
    "fb28449d73ccba8916583a97ab48604fef6f848b54622250a0e6be2dd4af5925",
  "api/scout-threshold-state": "eb4b43be6ca4626d0d352ff89decf4336097b4e599ba13be8c46b203c7f6764b",
  "api/scout-worker": "86139ee0ade1bd514114178a171622b2eb563799b6035a00f44f374cc8dad163",
  "api/skill-catalog": "3f066cc411a20680314ebf119cbc5f6d4a752bb50b08ec7086b72ee11e49c643",
  "api/skills-protocol": "847301f1b3a6e5d44329f8cd13a8373d8db2c36aa251d276d034f6ebef5d49d4",
  "bus/action-commands": "c240b34aab3bd19e4d3c66a9a6a1443c146df4a4ddc00073547f93bf79b81b58",
  "bus/agent-commands": "eec4e0b74d007882848c7b09a1ca5f95f1d47110020c8f2cd0b5b93f54b78c7e",
  "bus/audit-event": "d3ebd0874b50b5d0e5f19628f24c41fef0cffba634eeac149c5660f6378976c0",
  "bus/bus": "17687daf4077169a14670906fd4f0066fb8e0722c0007d59cad535f300356c50",
  "bus/command-draft": "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
  "bus/delegation-commands": "37255a55aa72be1e7dc2347ba00f52bf3c54796a255566c186a625e2c736eec6",
  "bus/delegation-facts": "3c5b452f1ee192b4b71ee5d2bb37145aededaf3bb2434af4e53a7047b679460f",
  "bus/delegation-history": "6d227e677cd01c226172e643eeb99fe83910875d708aff8e3cc05859227c8eaf",
  "bus/delegation-receipts": "04ef3d3b6e2028d6394212ee06636ad10fa8e4ea973dc59a80ff82893d539683",
  "bus/events": "2737c43a1d5d624295c636af7923fb3a6e6b7e293290d10c5c280f13b25c13cb",
  "bus/evidence-commands": "8fc751707c27025c47819ecacf66eb783c11f9f9c9625d75565160a4711e5ae1",
  "bus/execution-state": "f2f34b2b073e377b627531b68df26b351b88a63fbd49e4ba3a46c96a71c77cdc",
  "bus/journal": "50741dec870dfdd1e153b4226fb784fc064544b3730c1aa3301e3b22008ffddc",
  "bus/lease-commands": "3b56dd1625c182a71301b97405333b612984a7d15ff8f59632a1bba8d40c5d34",
  "bus/session-submission": "2a9198b0d1a41f1d6ba4fc3d2647a2bc83c92aee6bf20e06e96d64b1061172a4",
  "bus/session-submission-commands":
    "0d4c1943a2c29c00a18f9c33a23f5495eb10b329209ce85eb93700f3b5e67e6d",
  "bus/signal-commands": "feb5c8361893dcf7c78379cfd970b930502e392ee6dffb84123693b5ea91eaae",
  "bus/signals": "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "bus/task": "913fcb86b1c40186d94dc2f1f8cf04459987e2fed7aca20fce5cdd3d94312dc2",
  "bus/task-permission-ceiling": "16f5dda538d809ab1c610ff25551e093c08dc73879741867feef606fa74854f4",
  "bus/views": "df071ac7e3b782f9b5ef5d297d90301c73a976364d2ee468b7c3ee99a2585abe",
  "context/ant-mail-context": "6d8b7577cfa829d08b2235aa1fee80e1a5c25e31e49c83172816cab7b2b0dcde",
  "context/collaboration-evidence":
    "813da769a40191e1730423ef0a64cd16e4b629029b5ee0e54829f41dde45304e",
  "context/collaboration-tool-schema":
    "11fe516c901969589d28daec4d3bfd8552cf9772472a925d3cbe5577bdab7e05",
  "context/compact-reminder": "5542ffa999d39116d44333e697c555602deea4d9f542c78d2acd304ecab08c83",
  "context/compact-request": "0669bccfc1bbd2205ac04549e2b3f898f1427f01d6bd14d28b6289f450f85877",
  "context/compaction-adoption-schema":
    "25d46b03f779ccf9dec79eec2449f2a81a346e309416c824056f3bce485e6f3b",
  "context/compaction-attempt-schema":
    "7432d12f593b52d3963b2d8e9e68b6e4486b66245640be8085195532ffc2673e",
  "context/compaction-budget-observation":
    "c3e193570fa94821f7cdeedeb7070aaac534e7da96e8afe717435eb792304336",
  "context/desktop-image-fact": "c7d4d09eded4d9cb52319aa4caf65b651493090d64bf78004d814933926e4d7f",
  "context/estimate": "0903380ae6cdb4b3d94fc3201d9eb9dc8334c0add3134cb3db2ad2e10369d12c",
  "context/file-attachment-schema":
    "34f74747654fcc6104d01ff3f14ce97fd8d875cc988206c16bf2dbf0920194e2",
  "context/file-suggestion-schema":
    "5eec7ea4ae81f63950e5c7261937a9b625b691730f5e4a334bb69ec6e7783953",
  "context/git-context": "dc6b79aeb83772e38f5a652d2780185869fefdb816ac6a319feca76498a663ae",
  "context/history-segment-schema":
    "f0efc727641c8ec4a5b6d1cde16ceec1e2833c21ca99db27708ba7bb07a31cd3",
  "context/history-view": "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "context/image-reference-schema":
    "7778299d8cbc15a91e55c332d83605990dd46b73c158ed36807a8e37cd262a89",
  "context/mcp-context": "646cdd1e393fd08510348ad41723b938aef45da29a9343b511fc21dc71984d35",
  "context/memory-task-source-schema":
    "bf5ba878cadd43fd748ba381b4ea3655ebcc0c20b678f70f2ccb07b025f2776f",
  "context/model-view-schema": "fac06f0458eebb73b1e0b2c75dcce77a2c466df8394c35e87f9775f61919e87a",
  "context/native-search-schema":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "context/parallel-session-task":
    "aff35d88c51e2e13ee18227980f5974da40d14748b1dd669ff670137ef9a408d",
  "context/plan-confirmation": "ca302d837de961953f940854854c4410c3ede6b63321acd4021d39300b1ca5fc",
  "context/plan-fact-schema": "e703a2c708c6154cd4c519201bf4cb3b8aab15a7b3e66b13000b750402d6b87b",
  "context/project-doc-config": "1d709650139fe387cacecdfd7551fc06f3a71bb339fe86b9b94acc569d159e47",
  "context/request-view": "a20ccf28dd0cb147a1cbcf3cae7e58cdeeace79fc9e4b2f8ab1db01da3c29f49",
  "context/session-guidance-schema":
    "b21474202bbfb64743fd37cad3d017ffc4fe31c636c700abf6b2d1aad89ca756",
  "context/skill-context": "2902183a16bcd96ef9dace28c331e7bccef4b9474a4e08402e4c9c2335e1df63",
  "context/skill-package-context":
    "00c3a4f482ccda8a2a8cb76e1c10d8725158af91baf9e3a95fb4d9705dbcb22b",
  "context/task-context-schema": "9196d8524ff9b5bd51c2a9119b271a334d943c8e01bd1f5c966897e04e5de33f",
  "context/task-history-schema": "74196330cc3b3efc67c67cbf957a29d665cd1c11d7dc424ebd5eb1a73589f1de",
  "context/user-file-history": "bf991525510a9333cc5444885750095822008cae4ff44dc3fd00467a666fd3e7",
  "context/user-file-projection":
    "4a81ec11bc2cf35a3a8cf4a10e6e3936e3c5ee4ab0b4d0e21773b8a56f5e15ed",
  "context/user-file-status": "65137ea8604cd7c7103188e95a14215ad539c4138bb4f1b424e2033989065f06",
  "context/user-file-view": "0db62619a3b289dd10ca8b0f2045e9f39a66cb74cd35bd35d0a66d010349288f",
  "context/workspace-diff-schema":
    "fbbe1c8eb8956ab7a4ac0927e94f30502f0379942aceffe7c84556269dbe1c6a",
  "context/write-domain-context":
    "6f7ffc6107b1ed25e3a35b13af7a43d2eaf3c915c3daa622938a0a7b2e207be2",
  "desktop/action-protocol": "619b355a6edcf898ed5a962da18b39494ae621ba84ce04cba8086221c3642aca",
  "desktop/action-schema": "5293e415c1501522b238e68754915d83c880c087810e8d92c07cffa4975862b2",
  "desktop/grant": "b479f447696136f4958e53f9395b29a81b9c2523065dbe22b10df1e937d091a9",
  "desktop/grant-schema": "958a64663564b70946e6aae2462dd37ec2a7317f3d3cb6b983d565ce22ccab41",
  "desktop/tool-receipt": "d38cd0582e031b19d645255fd6afa515b685d16e283528acca1a6ab1deca6680",
  "hook-config": "5aa9a28930f9934f6997f23786807bba03ec3a488c4bacead80dac80dc2d20d2",
  hooks: "b32c2c46b4cd3f751609f4553572ea6e57af7910604f9a8a582c37f367bdd6c8",
  "mcp/http-headers": "84ddaa084bf4239aaea1f2c8c57d9aeb353c0a7873093087703e61762503dede",
  "mcp/protocol": "7c6de7aa789abd6fee8d97253735adc30a7e28124925b1758b34a39e6192a406",
  "mcp/redaction": "bccfe7ce42e604ce52bdf12d66900c2c16f023cf25dee867d83136b64eb45a88",
  "mcp/request-error": "b8c8e1688f0db396fa74e23ed3ff61268cb34cccbd00b2f0f6709a761b521c24",
  "mcp/result-view": "25386bc1e793782331daa06243549140fe376cd3768fa7273bc3e59675a94db8",
  "mcp/user-config": "8362bbb71a3359245fd8f900552dbc47e147e27370f5d291b7892e6d694e475c",
  "memory/antibody-source": "119de220aa2da1497651125434c26213130ab92fe27376ea9db451f60da7d039",
  "memory/compaction-trace": "d298ea8c9ca940196dc4194e47ea0893aea7d5eb3df5362337bcf871267bbfd0",
  "memory/jobs": "2ea96654cbe4514d6fbfb2b5af2cbf42e8d882a8934a0e1900103c18baca468f",
  "model/budget-facts": "962f279939eba6af36fe342a9a016245925d51a04f67506145c672c6cfb6945e",
  "model/budget-projection": "7d5e40a9e25f66abd3b16e741ac3a20b63662e530263094caeb41d580f2510a9",
  "model/budget-usage": "17f9dc96333183d3fe0d752be620f3fc16a69b478de46f9d087fd59c1c86e5fa",
  "model/capacity-config": "c9dc0692b0470aba0dee1f17b74f6da8601691b8f8c6bf3692780da8f9cd1e04",
  "model/config": "58b0e7a95a2d2281c308362d7d9e4a7a7d9607eb63e416ea50763b6c91508f51",
  "model/hunt-check-config": "888d6e15403abd7918ef9f78099da77f9013208cc5fa05add49e9cfdfab06abe",
  "model/image-validation": "487bb32823d304d7bf2ac6b945188a86d1a955d9f20f7c18aaf28a3b1e60cb80",
  "model/model-endpoint": "368446cfd00796207a3ea19fee0efe01b65103ce715c24bd3b7c6ed84bcceeaf",
  "model/native-search": "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  "model/token-budget": "904766af9ee4b2c8d5f1ec8989c4b8cbcfbb89741e05c04585f25e957b8501c3",
  "model/types": "30be6dcd93a8ea986f9d82799593c80f46fb034ce485d613953ccb1c999d02c0",
  platform: "56eb37eba908b376a3d27e83f90a26d22d211485e791c49f3d40c8f6728103b3",
  "sandbox/command-rule-schema": "891fa22cc45aa0704d8d5cc140e15c84aa456c39e147c4190c723eb3d20b24a8",
  "sandbox/git-metadata-policy": "fe5ce48daa2a4ada995ad4605443165d376e146ea39bbc93975d030df4c003a3",
  "sandbox/linux-network-artifact":
    "e76864718bc16ba13ba9c8013ed67cb48cbf2f1c5b0956b6e1002e0019bfd3c3",
  "sandbox/linux-network-source":
    "417cbac812b0d4e56aeeaf3d99217dfe01f57f323599ebe58e5f7f102b9ee4ee",
  "sandbox/network-get-resources":
    "b38cd429ad96196ba38dd1d14bf18bbae937d913c38880e94a5ff41621b74a1a",
  "sandbox/network-policy": "ddbe687b417fc2e96fb8078f87f2712b4594f67ad74fee4efe6cccfcfb00473a",
  "sandbox/sandbox-process-owner":
    "6caa9d8af88727164ba0f4df905ba5ed13cea85c9014203b8684005405bb0a40",
  "skills/builtin": "277a88b79dc2f9c7e9c5a046183f9ce6a430fdd7e4d234ec37c460caa9cfdc02",
  "skills/bundle": "18808f0287959d0e08dc525c6d04aff738a8b0c483a7932e590b2d26e56dd3d9",
  "skills/bundle-modes": "511e0d94e0fc0253a9683ce07b04fa80871788f6a1737ac9f2e8f41ef8b773d1",
  "skills/bundle-read": "1b1ce7e1a7ec4c528e1d03b96303e1c05ae3c3c516d53f83e987533e786f1e7b",
  "skills/bundle-write": "d883ebfd63006d4bcb7e01a003d294925011dbe660bfa54b95755498d23a1a6e",
  "skills/discovery": "ebf0a9b1fc73727c3a84391ec1f6a35c6f0a9698b392a3a5691019eb2af4c4bf",
  "skills/execution": "7910fa7c4a5828ad3263cc8b91cb9128db2d90bb09aaa27ec48ceab32fbfa203",
  "skills/github-import-command":
    "4c5112514934f48d531c5adbc48022108136e621867d1f01e9d59469faf5fc65",
  "skills/github-package": "3fc041618af72b51f66ee0cba68416cfc1073e63f0a65fe095e0ca13ca812ee1",
  "skills/inject": "dc70e3c86a442d00f2af98e7b73175caa3d81769c59e6f064c6fb49c9d9fe4b7",
  "skills/matcher": "38f02f1d7391cd889c17b00d67cca8e8be5de3427213f82c0bbcbef81bb565e4",
  "skills/model": "e48d303c93f3d1640d61963b885247f98f81b2c7a2e82642c234a3e311569a67",
  "skills/package-tools": "093a5a402f18b98d82f5ddda30becab5adea03dd908c6521cc03fe840e0d1f23",
  "skills/publication-state": "6beaca7a9b3fec613fbb0e1593d8ac5af52b1f418792e34efcfe05bb8638194f",
  "skills/read": "3b25f3222d6ea861ac652f59a79b9009f9137d72d58921b5485b917bad425df3",
  "skills/resource": "9ff3d074b1392ca293aaaf9132ac5ad7ff42f15ac49ac7fab3b4f1188be06d57",
  "skills/skill-tools": "22408d56e46aff8dc05cf39fba581418f8fd17934e284a9521842e591950a102",
};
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
const zodRoot = new URL("./", pathToFileURL(requireCore.resolve("zod/package.json"))).href;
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
const dir = path.resolve("/.codant-virtual-ddd20-physical-owner");
const workspaceRoot = path.resolve("/.codant-virtual-ddd20-physical-workspace");
const writesDir = path.join(dir, ".writes");
const viewsDir = path.join(dir, "views");
const existingAppend = constants.O_RDWR | constants.O_APPEND;
const plain = (value) => JSON.parse(JSON.stringify(value));
const contains = (error, target) =>
  error === target ||
  (target instanceof RegExp && target.test(String(error))) ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function closed(options = {}) {
  let sessionId, rawPath, metadataDir, Lease, bus, hooks, readFileSpec, grepSpec;
  const storage = new Map(),
    historyLimits = new Map();
  let answerHistory;
  let taskPersistence;
  if (options.workspaceDelivery === true) {
    assert.equal(options.artifactChildBridge, true);
    // This sole native file owner is registered before creating its fresh D fixture.
    taskPersistence = {
      databases: [],
      preflightFDs: new Map(),
      store: undefined,
      inventory: undefined,
      publicationPlans: [],
      publicationFDs: [],
    };
  }
  const ownedOperations = new Set(),
    gates = new Set();
  const runtimeOwners = [],
    managers = new Set(),
    closedLeases = new Set();
  let constructingRuntime, closing;
  const state = {
    files: new Map(),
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
    workerByTask: new Map(),
    taskSetups: new Map(),
    toolFiles: new Map(),
    originalFDs: new Map(),
    parents: new Map(),
  };
  const outside = () => {
    state.outside++;
    const failure = new Error("Outside DDD20 S2b1 owned memory fixture");
    Object.defineProperty(failure, "stack", {
      value: failure.stack,
      configurable: true,
      writable: true,
    });
    throw failure;
  };
  const danger = () => {
    state.danger++;
    return outside();
  };
  const missing = (name, syscall = "lstat") =>
    Object.assign(new Error("Owned entry missing"), {
      code: "ENOENT",
      errno: [...getSystemErrorMap()].find(([, [code]]) => code === "ENOENT")[0],
      path: name,
      syscall,
    });
  const register = (session) => {
    assert.ok(storage.size < 16 || storage.has(session.id));
    assert.match(session.id, /^chat-[a-z0-9]+-[0-9a-f-]{36}$/);
    const value = {
      raw: path.join(dir, session.id + ".jsonl"),
      meta: path.join(writesDir, session.id),
    };
    storage.set(session.id, value);
    state.allowed.add(value.raw);
    return value;
  };
  const rawFiles = () => [...storage.values()].map((value) => value.raw);
  const metaDirs = () => [...storage.values()].map((value) => value.meta);
  const directory = (name) => [dir, writesDir, viewsDir, ...metaDirs()].includes(name);
  const project = (name, text) => {
    assert.match(name, /^(?:一|budget|denied|gone|old|a|b)\.txt$/u);
    const filename = path.join(workspaceRoot, name);
    state.projectFiles.add(filename);
    state.allowed.add(filename);
    if (text !== undefined) put(filename, text);
    return filename;
  };
  const put = (name, bytes, extra = {}) => {
    if (state.projectFiles.has(name)) {
      assert.equal(path.dirname(name), workspaceRoot);
    } else if (path.dirname(name) === viewsDir) {
      const owner = [...storage.keys()].find((id) => path.basename(name).startsWith(id + "."));
      assert.ok(storage.has(owner));
      assert.match(path.basename(name), new RegExp(`^${owner}\\.[0-9a-f-]{36}\\.json$`));
      state.allowed.add(name);
      state.directories.add(viewsDir);
    } else if (path.dirname(name) === dir && !rawFiles().includes(name)) {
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
      state.directories.add(writesDir);
      state.directories.add(path.dirname(name));
    }
    assert.ok(Buffer.byteLength(bytes) <= (historyLimits.get(name) ?? 512 * 1024));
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
    mtimeMs: Number(cell?.mtimeNs ?? 1n) / 1e6,
    ctimeMs: Number(cell?.ctimeNs ?? 1n) / 1e6,
    mode: bigint
      ? BigInt(cell?.mode ?? (directory ? 0o40700 : 0o100600))
      : (cell?.mode ?? (directory ? 0o40700 : 0o100600)),
    uid: bigint ? 7000n : 7000,
    gid: bigint ? 7000n : 7000,
    nlink: bigint
      ? taskPersistence === undefined
        ? 1n
        : (cell?.nlink ?? 1n)
      : Number(taskPersistence === undefined ? 1n : (cell?.nlink ?? 1n)),
    isFile: () => !directory,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  });
  const fault = (which, op, options = {}) => {
    const error = options.error ?? new Error(`Owned ${which} ${op} failure`);
    const when = which.startsWith("project:")
      ? (data) =>
          state.originalFDs.get(data?.handle)?.taskId !== undefined &&
          (options.when?.(data) ?? true)
      : options.when;
    state.faults.push({ which, op, remaining: 1, skip: 0, ...options, error, when });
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
      if (!state.projectFiles.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      assert.ok(cell.bytes.length <= 16384 && state.projectReads < 40);
      state.projectReads++;
      state.events.push({ op: "review-read", name });
      return cell.bytes.toString("utf8");
    },
    stat: async (name, options) => {
      if (name === workspaceRoot) return info(undefined, options?.bigint, true);
      if (state.referenceStats.has(name)) throw missing();
      if (!state.projectFiles.has(name)) return outside();
      const cell = state.files.get(name);
      if (!cell) throw missing();
      return info(cell, options?.bigint);
    },
    mkdir: async (name, options) => {
      if (!directory(name) || options?.recursive !== true) return outside();
      state.directories.add(name);
      state.events.push({ op: "mkdir", name });
    },
    realpath: async (name) => {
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
      if (![dir, writesDir, ...metaDirs()].includes(name)) return outside();
      if (!state.directories.has(name)) throw missing();
      if (name === dir)
        return [...state.files.keys()]
          .filter((file) => path.dirname(file) === dir)
          .map((file) => path.basename(file));
      if (name === writesDir)
        return [...storage]
          .filter(([, value]) => state.directories.has(value.meta))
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
        stat: async (options) => {
          live();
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
            assert.ok(state.projectReads < 40 && cell.bytes.length <= 16384);
            state.projectReads++;
          }
          const rule = hit(which, "read", { name, handle });
          if (rule) throw rule.error;
          const start = position === null ? cursor : position;
          await state.onIO?.({ op: "read", which, name, position: start, length });
          const count = Math.max(0, Math.min(length, cell.bytes.length - start));
          cell.bytes.copy(buffer, offset, start, start + count);
          if (position === null) cursor += count;
          state.events.push({ op: "read", which, name, position: start, length, count });
          return { bytesRead: count, buffer };
        },
        writeFile: async (text, encoding) => {
          live();
          assert.equal(which, "view");
          assert.equal(flags, "wx");
          assert.equal(encoding, "utf8");
          assert.equal(typeof text, "string");
          assert.ok(Buffer.byteLength(text) <= (historyLimits.get(name) ?? 512 * 1024));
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
          assert.ok(
            count >= 0 &&
              count <= bytes.length &&
              cell.bytes.length + count <= (historyLimits.get(name) ?? 512 * 1024),
            JSON.stringify({
              which,
              bytes: cell.bytes.length,
              count,
              cap: historyLimits.get(name) ?? 512 * 1024,
              rawLimit: answerHistory?.raw,
              intentLimit: answerHistory?.intent,
              name: name.slice(0, 512),
            }),
          );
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
          state.events.push({ op: "close", which });
          await state.onIO?.({ op: "close", which, name });
          const rule = hit(which, "close", { name, handle });
          if (rule) throw rule.error;
          ended = true;
          state.handles.delete(handle);
        },
      };
      const original = {
        name,
        which,
        taskId: state.toolFiles.get(name)?.taskId,
        handle,
        cell,
        closes: [],
        closed: false,
      };
      state.originalFDs.set(handle, original);
      const nativeClose = handle.close;
      handle.close = (...args) => {
        const promise = nativeClose.apply(handle, args);
        original.closes.push(promise);
        void promise.then(
          () => {
            original.closed = true;
          },
          () => {},
        );
        return promise;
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
    rename: danger,
    writeFile: danger,
    rm: danger,
    unlink: danger,
    truncate: danger,
  };
  // Original history/tool FD implementation stays below this finite managed-artifact adapter.
  const artifactsRoot = path.join(dir, "artifacts"),
    taskHistoryRoot = path.join(dir, "task-history"),
    managedRoots = new Set(),
    directoryCells = new Map(),
    managedHandles = new Set();
  state.managedHandles = managedHandles;
  const ancestorNames = new Set();
  for (let name = workspaceRoot; ; name = path.dirname(name)) {
    ancestorNames.add(name);
    ancestorNames.add(path.join(name, ".git"));
    ancestorNames.add(path.join(name, "HEAD"));
    if (name === path.dirname(name)) break;
  }
  const managedPath = (name) => {
    if (name === artifactsRoot) return true;
    const rel = path.relative(artifactsRoot, name),
      parts = rel.split(path.sep);
    if (rel.startsWith("..") || path.isAbsolute(rel) || parts.length > 10) return false;
    const match = /^(.*)\.g([1-9][0-9]*)\.([0-9a-f-]{36})$/u.exec(parts[0]);
    if (match === null || parts.some((part) => !/^[A-Za-z0-9._-]{1,180}$/u.test(part)))
      return false;
    const root = path.join(artifactsRoot, parts[0]);
    if (!managedRoots.has(root)) {
      const original = bus.delegationHistory(match[1]);
      assert.equal(original.sourceComplete, true);
      assert.equal(original.identity.generation, Number(match[2]));
      managedRoots.add(root);
    }
    return true;
  };
  const checkerRuntimePath = (name) =>
    options.artifactChildBridge === true &&
    /^(?:|runtime(?:\/[0-9a-f-]{36}(?:\/[0-9a-f-]{36}(?:\/(?:work|facts\.jsonl))?)?)?)$/u.test(
      path.relative(path.join(dir, "sandbox"), name).split(path.sep).join("/"),
    );
  const historyName = (name) => {
    let base = taskHistoryRoot,
      rel = path.relative(base, name);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      base = dir;
      rel = path.relative(base, name);
      if (rel !== ".segments" && !rel.startsWith(".segments" + path.sep)) return false;
    }
    const parts = rel.split(path.sep);
    if (rel === "" || rel === ".segments" || rel === ".writes") return true;
    const uuid = /^[0-9a-f-]{36}$/u,
      writer = /^(?:index|[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2})$/u;
    let root = base,
      owner,
      tail = parts;
    if (parts[0] === ".segments") {
      const id = parts[1] ?? "";
      if (base === taskHistoryRoot) {
        if (!uuid.test(id)) return false;
        bus.taskGet(id);
      } else if (
        !/^chat-[a-z0-9]+-[0-9a-f-]{36}$/u.test(id) ||
        storage.get(id)?.raw !== path.join(dir, id + ".jsonl")
      )
        return false;
      root = path.join(base, ".segments", id);
      tail = parts.slice(2);
      if (tail.length === 0 || (tail.length === 1 && tail[0] === ".writes")) return true;
      owner = tail[0] === ".writes" ? tail[1] : tail[0]?.replace(/\.jsonl$/u, "");
      if (!writer.test(owner ?? "")) return false;
    } else {
      owner = parts[0] === ".writes" ? parts[1] : parts[0]?.replace(/\.jsonl$/u, "");
      if (!uuid.test(owner ?? "")) return false;
      bus.taskGet(owner);
    }
    const key = root + path.sep + owner,
      raw = path.join(root, owner + ".jsonl"),
      meta = path.join(root, ".writes", owner);
    if (!storage.has(key)) {
      assert.ok(storage.size < 32);
      storage.set(key, { raw, meta });
      state.allowed.add(raw);
    }
    // Only this original task's already registered segment storage receives extra capacity.
    if (
      answerHistory !== undefined &&
      answerHistory.taskId === parts[1] &&
      base === taskHistoryRoot &&
      root === path.join(taskHistoryRoot, ".segments", answerHistory.taskId) &&
      /^[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(owner) &&
      storage.get(key)?.raw === raw &&
      storage.get(key)?.meta === meta
    ) {
      historyLimits.set(raw, answerHistory.raw);
      if (
        tail.length === 3 &&
        tail[0] === ".writes" &&
        path.dirname(name) === meta &&
        /^[0-9a-f-]{36}\.json$/u.test(tail[2])
      )
        historyLimits.set(name, answerHistory.intent);
    }
    if (tail[0] !== ".writes") return tail.length === 1 && name === raw;
    if (tail.length === 2) return true;
    return tail.length === 3 && /^[0-9a-f-]{36}\.(?:json|done)$/u.test(tail[2]);
  };
  const publicationPath = (name) =>
    taskPersistence?.publicationPlans.some(
      (plan) =>
        name === plan.backupRoot ||
        ["capability.file", "capability.link"].some(
          (part) => name === path.join(plan.backupRoot, part),
        ) ||
        plan.operations.some(
          (op) =>
            name === op.backupPath ||
            name === op.stagingPath ||
            name === path.join(plan.semanticRoot, ...op.path.split("/")),
        ),
    ) === true;
  const allowedName = (name) =>
    name === workspaceRoot ||
    publicationPath(name) ||
    directory(name) ||
    state.allowed.has(name) ||
    state.directories.has(name) ||
    managedPath(name) ||
    checkerRuntimePath(name) ||
    historyName(name) ||
    ancestorNames.has(name) ||
    [
      path.join(dir, "config.toml"),
      path.join(dir, "execpolicy.rules"),
      path.join(workspaceRoot, "codant.toml"),
    ].includes(name);
  for (const [name, bytes] of checkRuntimeBytes) {
    state.allowed.add(name);
    state.files.set(name, { bytes, ino: ++state.inode, mode: 0o100700, mtimeNs: 1n, ctimeNs: 1n });
  }
  const cellForDirectory = (name) => {
    if (!directoryCells.has(name))
      directoryCells.set(name, { ino: ++state.inode, mode: 0o40700, bytes: Buffer.alloc(0) });
    return directoryCells.get(name);
  };
  state.directories.add(workspaceRoot);
  const stat = (name, settings) => {
    if (!allowedName(name)) return outside();
    if (state.directories.has(name) || name === path.parse(workspaceRoot).root)
      return info(cellForDirectory(name), settings?.bigint, true);
    const value = state.files.get(name);
    if (value === undefined) throw missing(name);
    return info(value, settings?.bigint);
  };
  if (taskPersistence !== undefined) {
    state.allowed.add(path.join(dir, "worktrees"));
    state.directories.add(path.dirname(workspaceRoot)); // RAM parent contains only this fixture's names.
  }
  const touchPublicationParent = (name) => {
    const parent = path.dirname(name);
    assert.ok(state.directories.has(parent));
    const cell = cellForDirectory(parent);
    cell.mtimeNs = cell.ctimeNs = ++state.clock;
  };
  const checkerPlatformAliases = new Map();
  const realpath = (name) => {
    name = checkerPlatformAliases.get(name) ?? checkRuntimeAliases.get(name) ?? name;
    stat(name, { bigint: true });
    return name;
  };
  const callbackRealpath = Object.assign(
    (name, callback) => {
      try {
        callback(null, realpath(name));
      } catch (cause) {
        callback(cause);
      }
    },
    {
      native: (name, callback) => {
        try {
          callback(null, realpath(name));
        } catch (cause) {
          callback(cause);
        }
      },
    },
  );
  const syncRealpath = Object.assign(realpath, { native: realpath });
  const currentFS = {
    access: outside,
    mkdtemp: outside,
    rmdir: outside,
    unlink: outside,
    writeFile: outside,
    ...memoryFS,
    lstat: async (name, settings) => stat(name, settings),
    stat: async (name, settings) => stat(name, settings),
    realpath: async (name) => realpath(name),
    readFile: async (name, encoding) => {
      if (!allowedName(name)) return outside();
      const value = state.files.get(name);
      if (value === undefined) throw missing(name, "open");
      return encoding === "utf8" ? value.bytes.toString("utf8") : Buffer.from(value.bytes);
    },
    mkdir: async (name, options) => {
      if (!allowedName(name)) return outside();
      assert.ok(options?.mode === 0o700 || options?.recursive === true);
      if (state.directories.has(name)) {
        if (options.recursive) return;
        throw Object.assign(new Error("Original owned directory exists"), { code: "EEXIST" });
      }
      state.directories.add(name);
      cellForDirectory(name);
      state.events.push({ op: "mkdir", name });
      if (publicationPath(name)) touchPublicationParent(name);
    },
    readdir: async (name, options) => {
      if (!allowedName(name)) return outside();
      if (!state.directories.has(name)) throw missing(name, "scandir");
      return [...new Set([...state.directories, ...state.files.keys()])]
        .filter((entry) => entry !== name && path.dirname(entry) === name)
        .map((entry) =>
          options?.withFileTypes
            ? {
                name:
                  options.encoding === "buffer"
                    ? Buffer.from(path.basename(entry))
                    : path.basename(entry),
                isDirectory: () => state.directories.has(entry),
                isFile: () => state.files.has(entry),
                isSymbolicLink: () => false,
              }
            : path.basename(entry),
        );
    },
    opendir: async (name, options) => {
      const rows = await currentFS.readdir(name, { ...options, withFileTypes: true });
      let index = 0;
      const record = { name, kind: "Dir", closes: 0, closed: false };
      managedHandles.add(record);
      return {
        read: async () => {
          assert.equal(record.closed, false);
          return rows[index++] ?? null;
        },
        close: () => {
          assert.equal(++record.closes, 1);
          const original = Promise.resolve();
          record.firstClose = original;
          void original.then(() => {
            record.closed = true;
            managedHandles.delete(record);
          });
          return original;
        },
      };
    },
    open: async (name, requestedFlags, mode) => {
      if (answerHistory !== undefined) historyName(name);
      if (!allowedName(name)) return outside();
      const readonly =
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const inventoryReadonly = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
      let flags =
        requestedFlags === readonly ||
        (taskPersistence !== undefined && requestedFlags === inventoryReadonly)
          ? "r"
          : requestedFlags;
      const tool = state.toolFiles.get(name);
      if (tool !== undefined) {
        assert.equal(flags, "r");
        state.workerByTask.get(tool.taskId).execution.assertCurrent();
        return memoryFS.open(name, flags, mode);
      }
      if (!managedPath(name) && !checkerRuntimePath(name) && !publicationPath(name)) {
        return memoryFS.open(name, flags, mode);
      }
      const isDirectory = state.directories.has(name);
      if (isDirectory) assert.equal(requestedFlags, "r");
      const reportFlags =
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
      if (requestedFlags === reportFlags) flags = "wx+";
      assert.ok(["r", "wx", "wx+"].includes(flags));
      let cell = isDirectory ? cellForDirectory(name) : state.files.get(name);
      if (flags !== "r") {
        assert.equal(mode, 0o600);
        if (cell !== undefined)
          throw Object.assign(new Error("Original owned file exists"), { code: "EEXIST" });
        cell = {
          bytes: Buffer.alloc(0),
          ino: ++state.inode,
          mode: 0o100600,
          mtimeNs: ++state.clock,
          ctimeNs: state.clock,
        };
        state.files.set(name, cell);
        if (publicationPath(name)) touchPublicationParent(name);
      } else if (cell === undefined) throw missing(name, "open");
      const record = { name, flags: requestedFlags, kind: "FD", closes: 0, closed: false };
      managedHandles.add(record);
      if (publicationPath(name)) taskPersistence.publicationFDs.push(record);
      const live = () => assert.equal(record.closed, false);
      return {
        fd: Number(cell.ino % 100000n),
        stat: async (settings) => {
          live();
          return info(cell, settings?.bigint, isDirectory);
        },
        read: async (buffer, offset, length, position) => {
          live();
          assert.equal(isDirectory, false);
          assert.ok(["r", "wx+"].includes(flags));
          assert.ok(Number.isSafeInteger(position) && position >= 0);
          const count = Math.max(0, Math.min(length, cell.bytes.length - position, 11003));
          cell.bytes.copy(buffer, offset, position, position + count);
          return { bytesRead: count, buffer };
        },
        write: async (buffer, offset, length, position) => {
          live();
          assert.equal(isDirectory, false);
          assert.notEqual(flags, "r");
          if (checkerRuntimePath(name) && position === null) position = cell.bytes.length;
          assert.ok(position >= 0 && position + length <= 512 * 1024);
          const count = Math.min(length, 7001),
            next = Buffer.alloc(Math.max(cell.bytes.length, position + count));
          cell.bytes.copy(next);
          buffer.copy(next, position, offset, offset + count);
          cell.bytes = next;
          cell.mtimeNs = cell.ctimeNs = ++state.clock;
          if (state.onIO !== undefined) await state.onIO({ op: "write", name, which: "artifact" });
          return { bytesWritten: count, buffer };
        },
        chmod: async (permissions) => {
          live();
          assert.ok(isDirectory || flags !== "r");
          cell.mode = (isDirectory ? 0o040000 : 0o100000) | permissions;
          cell.ctimeNs = ++state.clock;
        },
        sync: async () => {
          live();
        },
        close: () => {
          assert.equal(++record.closes, 1);
          const original = Promise.resolve();
          record.firstClose = original;
          void original.then(() => {
            record.closed = true;
            managedHandles.delete(record);
          });
          return original;
        },
      };
    },
    rename:
      taskPersistence === undefined
        ? memoryFS.rename
        : async (from, to) => {
            const plan = taskPersistence.publicationPlans.find((plan) =>
              plan.operations.some(
                (op) =>
                  from === path.join(plan.semanticRoot, ...op.path.split("/")) &&
                  to === op.backupPath,
              ),
            );
            assert.ok(plan && publicationPath(from) && publicationPath(to));
            const cell = state.files.get(from);
            assert.ok(cell && !state.files.has(to) && !state.directories.has(to));
            assert.ok(state.directories.has(path.dirname(to)));
            state.files.delete(from);
            state.files.set(to, cell); // Preserve the exact original entity; no copied preimage.
            cell.ctimeNs = ++state.clock;
            touchPublicationParent(from);
            touchPublicationParent(to);
            state.events.push({ op: "publication-rename", from, to, cell });
          },
    link:
      taskPersistence === undefined
        ? outside
        : async (from, to) => {
            const plan = taskPersistence.publicationPlans.find(
              (plan) =>
                (from === path.join(plan.backupRoot, "capability.file") &&
                  to === path.join(plan.backupRoot, "capability.link")) ||
                plan.operations.some(
                  (op) =>
                    op.next?.type === "file" &&
                    from === op.stagingPath &&
                    to === path.join(plan.semanticRoot, ...op.path.split("/")),
                ),
            );
            assert.ok(plan && publicationPath(from) && publicationPath(to));
            const cell = state.files.get(from);
            assert.ok(cell && !state.files.has(to) && !state.directories.has(to));
            assert.ok(state.directories.has(path.dirname(to)));
            cell.nlink = (cell.nlink ?? 1n) + 1n;
            cell.ctimeNs = ++state.clock;
            state.files.set(to, cell); // Both names reference the same inode and mutable metadata.
            touchPublicationParent(to);
            state.events.push({ op: "publication-link", from, to, cell });
          },
    readlink: outside,
    symlink: outside,
    appendFile: outside,
  };
  // Opt-in external process/OS ports only. The original Manager/Runtime/ProcessOwner
  // still own this RAM child; no claim is made about a real OS sandbox or endpoint.
  let artifactBridge;
  if (options.artifactChildBridge === true) {
    const syncFDs = new Map(),
      children = new Set(),
      grants = new Set();
    const diagnosticPhases = new Set();
    let diagnosticBytes = 0,
      diagnosticTruncated = false;
    const diagnostic = (phase, child, details = {}) => {
      if (diagnosticPhases.has(phase) || diagnosticTruncated) return;
      diagnosticPhases.add(phase);
      const row = {
        phase,
        ...details,
        ...(child === undefined
          ? {}
          : {
              pipes: child.stdio.map((pipe) => [
                pipe.readableEnded === true,
                pipe.writableFinished === true,
                pipe.closed === true,
              ]),
            }),
      };
      const line = "ARTIFACT-CHILD-DIAG " + JSON.stringify(row) + "\n",
        truncated = 'ARTIFACT-CHILD-DIAG {"truncated":true}\n';
      if (diagnosticBytes + Buffer.byteLength(line) > 2048 - Buffer.byteLength(truncated)) {
        diagnosticTruncated = true;
        diagnosticBytes += Buffer.byteLength(truncated);
        process.stderr.write(truncated);
        return;
      }
      diagnosticBytes += Buffer.byteLength(line);
      process.stderr.write(line); // Host diagnostic stream only; never the checker raw channel.
    };
    const setupDiagnostic = (observed, ok, error) => {
      const seen = new Set(),
        pending = [error],
        failure = [];
      while (pending.length && seen.size < 4) {
        const item = pending.shift();
        if (!(item instanceof Error) || seen.has(item)) continue;
        seen.add(item);
        failure.push({
          type: [
            "Error",
            "TypeError",
            "RangeError",
            "AssertionError",
            "AggregateError",
            "BusStorageError",
          ].includes(item.name)
            ? item.name
            : "other",
          at: String(item.stack ?? "")
            .split("\n")
            .slice(1)
            .flatMap((line) => {
              const frame = /([A-Za-z0-9_.-]+\.(?:mjs|[cm]?[jt]s)):(\d+):(\d+)/u.exec(line);
              return frame === null ? [] : [frame[1] + ":" + frame[2] + ":" + frame[3]];
            })
            .slice(0, 3),
        });
        pending.push(
          item.cause,
          ...(item instanceof AggregateError ? Array.from(item.errors).slice(0, 4) : []),
        );
      }
      diagnostic("setup-settled", [...children][0], {
        ok,
        failure,
        returned: observed.record?.returned === true,
        counts: {
          models: state.modelCalls,
          runningModels: state.runningModels,
          tasks: state.runningTasks,
          children: children.size,
          readonlyFDs: syncFDs.size,
          FDs: state.handles.size,
          managedFDs: managedHandles.size,
          owned: ownedOperations.size,
          timers: state.timers.size,
          timeouts: state.timeouts.size,
          outside: state.outside,
        },
      });
    };
    let nextFD = 700000;
    const names = (name, settings) => {
      stat(name);
      const values = [...new Set([...state.directories, ...state.files.keys()])]
        .filter((entry) => entry !== name && path.dirname(entry) === name)
        .map((entry) => path.basename(entry));
      return settings?.encoding === "buffer" ? values.map((value) => Buffer.from(value)) : values;
    };
    const fs = {
      lstatSync: stat,
      statSync: stat,
      realpathSync: syncRealpath,
      existsSync: (name) => {
        try {
          stat(name);
          return true;
        } catch (error) {
          if (error.code === "ENOENT") return false;
          throw error;
        }
      },
      readdirSync: names,
      readlinkSync: outside,
      openSync(name, flags) {
        assert.ok(grants.size > 0);
        assert.ok([...grants].some((root) => name === root || name.startsWith(root + path.sep)));
        assert.equal(flags, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const cell = state.files.get(name);
        assert.ok(cell && stat(name, { bigint: true }).isFile());
        const record = { name, cell, closes: 0, closed: false, kind: "checker-sync-FD" };
        const fd = ++nextFD;
        syncFDs.set(fd, record);
        managedHandles.add(record);
        return fd;
      },
      fstatSync(fd, settings) {
        const record = syncFDs.get(fd);
        assert.ok(record && !record.closed);
        return info(record.cell, settings?.bigint);
      },
      readSync(fd, buffer, offset, length, position) {
        const record = syncFDs.get(fd);
        assert.ok(record && !record.closed);
        assert.ok(Number.isSafeInteger(position) && position >= 0 && length <= 65536);
        const count = Math.max(0, Math.min(length, record.cell.bytes.length - position));
        record.cell.bytes.copy(buffer, offset, position, position + count);
        return count;
      },
      closeSync(fd) {
        const record = syncFDs.get(fd);
        assert.ok(record && !record.closed);
        assert.equal(++record.closes, 1);
        record.closed = true;
        syncFDs.delete(fd);
        managedHandles.delete(record);
      },
    };
    const bwrap = path.join(dir, "external", "bwrap"),
      bin = "/codant-closed-artifact-child-bin",
      linuxCwd = path.posix.resolve(workspaceRoot);
    checkerPlatformAliases.set(linuxCwd, workspaceRoot);
    checkerPlatformAliases.set(path.posix.resolve(linuxCwd, bin, "bwrap"), bwrap);
    state.allowed.add(path.join(bin, "git")); // Known absent; no Git entity or executable.
    state.allowed.add(bwrap);
    state.files.set(bwrap, {
      bytes: Buffer.from("RAM platform primitive"),
      ino: ++state.inode,
      mode: 0o100700,
    });
    const launch = (original, executable, args) => {
      assert.equal(executable, bwrap);
      assert.ok(args.includes("--unshare-net"));
      assert.equal(original.mode, "read-only");
      assert.equal(original.dataDirectory, dir);
      assert.equal(original.command.length, 2);
      const [node, bootstrap] = original.command;
      assert.ok(
        checkRuntimeBytes.has(node) && path.basename(bootstrap) === "hunt-check-bootstrap.js",
      );
      assert.ok(checkRuntimeBytes.has(bootstrap));
      const held = { original, child: undefined, settled: false, artifactClosed: false };
      state.events.push({ op: "checker-ram-launch", held });
      return {
        file: node,
        args: [bootstrap],
        env: original.env,
        stdio: ["pipe", "pipe", "pipe"],
        output: "direct",
        retainArtifactUntilClose: true,
        start(child, hooks) {
          assert.equal(held.child, undefined);
          held.child = child;
          child.begin = async () => {
            hooks.state("prepared");
            diagnostic("authorize", child);
            await hooks.authorize();
            hooks.state("spawned");
            child.emit("spawn");
            await runBootstrap(child, original, bootstrap);
            child.exitCode = child.requestedExitCode ?? 0;
            hooks.state("target-exit", child.exitCode);
          };
          child.start();
          return {
            requestStop: () => child.kill(),
            drain: async () => {
              await child.done;
              assert.equal(child.closed, true);
              assert.equal(syncFDs.size, 0);
              assert.equal(held.artifactClosed, true);
              held.settled = true;
            },
            assertTreeSettled: () => assert.equal(held.settled, true),
          };
        },
        closeArtifact() {
          if (!held.child) assert.fail("Original RAM launch not registered");
          // This external RAM primitive owns no installed native file; retain its original record.
          held.artifactClosed = true;
        },
      };
    };
    async function runBootstrap(child, original, bootstrap) {
      const units = new Map(),
        sources = new Map(
          [...checkRuntimeBytes]
            .filter(([name]) => name !== process.execPath)
            .map(([name, bytes]) => [pathToFileURL(name).href, bytes.toString("utf8")]),
        );
      const entry = pathToFileURL(bootstrap).href,
        source = sources.get(entry);
      const marker = "void main().catch(",
        observed = "export const originalMain = main().catch(";
      assert.equal(source.split(marker).length, 2);
      const instrumented = source.replace(marker, observed);
      assert.equal(hash(instrumented.replace(observed, marker)), hash(source));
      sources.set(entry, instrumented);
      state.events.push({
        op: "bootstrap-original-main",
        originalSHA256: hash(source),
        inverseExact: true,
      });
      const realm = createContext(
        {
          Buffer,
          Error,
          TypeError,
          RangeError,
          AggregateError,
          TextDecoder,
          URL,
          process: {
            stdin: child.stdin,
            stdout: child.stdout,
            stderr: child.stderr,
            version: process.version,
            execPath: original.command[0],
            platform: "linux",
            get exitCode() {
              return child.requestedExitCode;
            },
            set exitCode(value) {
              child.requestedExitCode = value;
            },
          },
        },
        { codeGeneration: { strings: false, wasm: false } },
      );
      const deniedClass = class {
        constructor() {
          outside();
        }
      };
      const ports = new Map([
        ["node:fs", { ...fs, constants }],
        ["node:path", path],
        ["node:crypto", { createHash, createHmac }],
        ["node:util", { isDeepStrictEqual }],
        ["node:url", { fileURLToPath, pathToFileURL }],
        ["node:module", { isBuiltin, registerHooks: outside }],
        ["node:os", { homedir: outside }],
        ["node:fs/promises", { mkdir: outside }],
      ]);
      for (const [file, names] of [
        ["windows-private-directory", ["WindowsPrivateDirectory"]],
        ["windows-checker-input", ["WindowsCheckerInputLease"]],
      ])
        ports.set(
          new URL("../sandbox/" + file + ".js", entry).href,
          Object.fromEntries(names.map((name) => [name, deniedClass])),
        );
      const unit = (id) => {
        if (units.has(id)) return units.get(id);
        const exports = ports.get(id),
          text = sources.get(id);
        assert.ok(exports !== undefined || text !== undefined, "Unapproved checker import: " + id);
        const value =
          exports !== undefined
            ? new SyntheticModule(
                Object.keys(exports),
                function () {
                  for (const [name, item] of Object.entries(exports)) this.setExport(name, item);
                },
                { context: realm, identifier: id },
              )
            : new SourceTextModule(text, {
                context: realm,
                identifier: id,
                initializeImportMeta: (meta) => {
                  meta.url = id;
                },
                importModuleDynamically: outside,
              });
        units.set(id, value);
        return value;
      };
      for (const root of [original.workspaceRoot, ...original.readOnlyRoots]) grants.add(root);
      try {
        const main = unit(entry);
        diagnostic("bootstrap-link", child);
        await main.link((specifier, parent) =>
          unit(ports.has(specifier) ? specifier : new URL(specifier, parent.identifier).href),
        );
        diagnostic("bootstrap-evaluate", child);
        await main.evaluate();
        diagnostic("bootstrap-main", child);
        await main.namespace.originalMain;
        diagnostic("main-settled", child);
      } finally {
        grants.clear();
      }
    }
    const spawn = (file, args, settings) => {
      assert.equal(children.size, 0);
      assert.ok(checkRuntimeBytes.has(file));
      assert.equal(args.length, 1);
      assert.equal(path.basename(args[0]), "hunt-check-bootstrap.js");
      assert.equal(settings.windowsHide, true);
      assert.deepEqual(settings.stdio, ["pipe", "pipe", "pipe"]);
      const child = new EventEmitter();
      Object.assign(child, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: 700001,
        exitCode: null,
        requestedExitCode: undefined,
        signalCode: null,
        killed: false,
        closed: false,
        begin: undefined,
      });
      child.stdio = [child.stdin, child.stdout, child.stderr];
      children.add(child);
      state.events.push({ op: "checker-ram-child", child });
      const pipes = [child.stdin, child.stdout, child.stderr],
        closed = pipes.map((pipe) => new Promise((resolve) => pipe.once("close", resolve)));
      child.kill = () => {
        if (!child.closed && !child.stdin.destroyed) {
          child.killed = true;
          child.stdin.destroy(new Error("Original RAM checker stopped"));
        }
        return true;
      };
      child.start = () => {
        assert.equal(child.done, undefined);
        child.done = own(
          (async () => {
            try {
              await child.begin();
            } catch (cause) {
              child.exitCode = 1;
              child.emit("error", cause);
            } finally {
              diagnostic("pipes", child);
              for (const pipe of pipes) {
                if (!pipe.writableEnded) pipe.end();
                pipe.resume();
              }
              await Promise.all(closed);
              assert.equal(syncFDs.size, 0);
              child.closed = true;
              diagnostic("child-close", child);
              children.delete(child);
              child.emit("exit", child.exitCode, null);
              child.emit("close", child.exitCode, null);
            }
          })(),
        );
      };
      return child;
    };
    artifactBridge = { fs, spawn, launch, bwrap, bin, children, syncFDs, setupDiagnostic };
    state.artifactBridge = artifactBridge;
  }
  class MemoryDate extends Date {
    static now() {
      assert.ok(state.now < 2000);
      state.now++;
      return state.virtualNow++;
    }
  }
  const timer = (callback, milliseconds) => {
    assert.ok(state.timers.size < 8 && [30_000, 60_000].includes(milliseconds));
    const value = { callback, milliseconds, unref: () => value };
    state.timers.add(value);
    return value;
  };
  const untimer = (value) => {
    state.timers.delete(value);
  };
  const nativeTimeouts = new WeakSet();
  const timeout = (callback, milliseconds) => {
    if (artifactBridge !== undefined && [5000, 30000, 120000].includes(milliseconds)) {
      const original = setTimeout(() => {
        state.timeouts.delete(original);
        callback();
      }, milliseconds);
      nativeTimeouts.add(original);
      state.timeouts.add(original);
      return original;
    }
    assert.ok([500, 1000, 2000].includes(milliseconds));
    assert.ok(state.timeouts.size < 4);
    if (milliseconds === 1000 || milliseconds === 2000) {
      const original = setTimeout(function (...args) {
        state.timeouts.delete(original);
        return callback.apply(this, args);
      }, milliseconds);
      nativeTimeouts.add(original);
      state.timeouts.add(original);
      return original;
    }
    const value = { callback, milliseconds };
    state.timeouts.add(value);
    return value;
  };
  const fireWait = (advance = 500) => {
    assert.ok(Number.isSafeInteger(advance) && advance >= 500 && advance <= 120_001);
    const value = [...state.timeouts].find(
      (item) => !nativeTimeouts.has(item) && item.milliseconds === 500,
    );
    assert.ok(value, "The actual completion gate must have dispatched its 500ms wait");
    state.timeouts.delete(value);
    state.virtualNow += advance;
    value.callback();
  };
  let registry;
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
      releases: 0,
      release() {
        assert.equal(++value.releases, 1);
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
    readHuntCheckConfig: async () => {
      const configSource = path.join(dir, "config.toml"),
        original = state.files.get(configSource),
        parsed = (await loadCore("model/config")).parseUserConfig(
          original?.bytes.toString("utf8") ?? "",
          configSource,
        );
      return { configSource, huntChecks: parsed.hunt_checks ?? [] };
    },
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
          if (
            state.parents.size > 0 &&
            ![...state.workerByTask.values()].some((item) => item.running) &&
            !(
              taskPersistence !== undefined &&
              Array.isArray(request.tools) &&
              request.tools.length === 0 &&
              [...state.registry.values()].some(
                (actor) => actor.caste === "soldier" && actor.status === "running",
              )
            )
          ) {
            for (const parent of state.parents.values()) parent.modelCalls++;
            assert.fail("The accepted parent barrier must prevent parent model dispatch");
          }
          request.signal?.throwIfAborted();
          assert.ok(state.modelCalls < 8);
          assert.ok(
            (request.tools ?? []).every((tool) => ["read_file", "grep"].includes(tool.name)),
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
          if (state.parents.size > 0) {
            for (const parent of state.parents.values()) parent.streamCalls++;
            assert.fail("The accepted parent barrier must prevent parent stream dispatch");
          }
          request.signal?.throwIfAborted();
          assert.ok(
            (request.tools ?? []).every((tool) =>
              ["read_file", "grep", "glob", "list_dir"].includes(tool.name),
            ),
          );
          assert.ok(state.streamCalls < 8);
          state.streamCalls++;
          state.streamRequests.push(plain({ ...request, signal: undefined }));
          const plan = state.streamPlans.shift();
          assert.ok(plan && typeof plan === "object", "Only explicitly scripted owned streams");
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
  let taskDatabaseClass;
  if (taskPersistence !== undefined) {
    state.taskPersistence = taskPersistence;
    try {
      const parent = fileURLToPath(fixtureEvidenceDirectory("CODANT_TEST_HUNT_EVIDENCE_DIR"));
      assert.equal(path.parse(parent).root.toLowerCase(), "d:\\");
      assert.equal(path.resolve(taskFileFS.realpathSync.native(parent)), path.resolve(parent));
      const parentFacts = taskFileFS.lstatSync(parent);
      assert.ok(parentFacts.isDirectory() && !parentFacts.isSymbolicLink());
      taskPersistence.directory = taskFileFS.mkdtempSync(path.join(parent, "workspace-store-"));
      assert.equal(path.dirname(taskPersistence.directory), path.resolve(parent));
      taskPersistence.path = path.join(taskPersistence.directory, "task-state.sqlite");
      taskPersistence.exactFiles = new Set(
        ["", "-wal", "-shm", "-journal"].map((suffix) => taskPersistence.path + suffix),
      );
      taskDatabaseClass = class extends DatabaseSync {
        constructor(filename, ...args) {
          assert.equal(filename, taskPersistence.path);
          assert.equal(args.length, 0); // Fresh file only; no reopen or alternate SQLite modes.
          super(filename);
          taskPersistence.databases.push({ db: this, closeStarted: false, closeReturned: false });
        }
        close() {
          const original = taskPersistence.databases.find((record) => record.db === this);
          assert.ok(original);
          if (original.closeStarted)
            throw new Error("Original TaskStore DB close already attempted", {
              cause: original.error,
            });
          original.closeStarted = true;
          try {
            super.close();
            assert.equal(this.isOpen, false);
            original.closeReturned = true;
          } catch (cause) {
            original.error = cause;
            throw cause;
          }
        }
      };
    } catch (cause) {
      const failure = new Error("Original persistent TaskStore fixture preparation failed", {
        cause,
      });
      Object.defineProperty(failure, "originalResources", { value: { taskPersistence, state } });
      throw failure;
    }
  }
  const databaseStat = (name, settings, lstat) => {
    assert.ok(taskPersistence.exactFiles.has(name));
    assert.equal(settings?.throwIfNoEntry, false);
    assert.deepEqual(Object.keys(settings), ["throwIfNoEntry"]);
    return (lstat ? taskFileFS.lstatSync : taskFileFS.statSync)(name, settings);
  };
  const databaseOpen = (name, flags) => {
    assert.equal(name, taskPersistence.path);
    assert.equal(flags, "r");
    const fd = taskFileFS.openSync(name, flags);
    taskPersistence.preflightFDs.set(fd, { fd, closeStarted: false, closeReturned: false });
    return fd;
  };
  const databaseRead = (fd, buffer, offset, length, position) => {
    const original = taskPersistence.preflightFDs.get(fd);
    assert.ok(original && !original.closeStarted);
    assert.equal(buffer.length, 100);
    assert.equal(offset, 0);
    assert.equal(length, 100);
    assert.equal(position, 0);
    return taskFileFS.readSync(fd, buffer, offset, length, position);
  };
  const databaseClose = (fd) => {
    const original = taskPersistence.preflightFDs.get(fd);
    assert.ok(original);
    if (original.closeStarted)
      throw new Error("Original preflight FD close already attempted", {
        cause: original.error,
      });
    original.closeStarted = true;
    try {
      taskFileFS.closeSync(fd);
      original.closeReturned = true;
    } catch (cause) {
      original.error = cause;
      throw cause;
    }
  };
  const context = createContext(
    {
      URL,
      Error,
      TypeError,
      RangeError,
      AggregateError,
      SyntaxError,
      TextDecoder,
      TextEncoder,
      queueMicrotask,
      performance,
      AbortController,
      AbortSignal,
      structuredClone,
      Date: MemoryDate,
      Buffer: Object.freeze({
        isBuffer: Buffer.isBuffer,
        compare: Buffer.compare,
        concat: Buffer.concat,
        byteLength: Buffer.byteLength,
        from: (value, encoding) =>
          artifactBridge === undefined ? Buffer.from(value) : Buffer.from(value, encoding),
        alloc: (size) => {
          assert.ok(Number.isSafeInteger(size) && size >= 0);
          if (size > 512 * 1024) {
            assert.ok(answerHistory !== undefined);
            const active = [...state.originalFDs.values()].filter(
              (fd) => state.handles.has(fd.handle) && !fd.closed,
            );
            assert.equal(active.length, 1);
            const original = active[0],
              cell = state.files.get(original.name),
              limit = historyLimits.get(original.name);
            assert.equal(original.closes.length, 0);
            assert.ok(cell && cell === original.cell);
            assert.ok(
              Number.isSafeInteger(limit) &&
                size <= cell.bytes.length &&
                cell.bytes.length <= limit &&
                limit <= 8 * 1024 * 1024,
            );
            state.events.push({ op: "history-buffer", original, size, limit });
          }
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
            if (key === "env")
              return Object.freeze({
                CODANT_DATA_DIR: dir,
                ...(artifactBridge === undefined ? {} : { PATH: artifactBridge.bin }),
              });
            if (key === "platform") return "linux";
            if (key === "version") return process.version;
            if (key === "versions" && artifactBridge !== undefined)
              return Object.freeze({ node: process.versions.node });
            if (key === "execPath") return process.execPath;
            if (key === "cwd") return () => workspaceRoot;
            if (["getuid", "geteuid", "getgid"].includes(key)) return () => 7000;
            return outside();
          },
        },
      ),
      fetch: outside,
      setTimeout: timeout,
      clearTimeout: (value) => {
        if (nativeTimeouts.has(value)) clearTimeout(value);
        state.timeouts.delete(value);
      },
      setInterval: timer,
      clearInterval: untimer,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    [
      "node:fs",
      {
        constants: Object.freeze({
          ...constants,
          O_RDWR: constants.O_RDWR,
          O_APPEND: constants.O_APPEND,
          COPYFILE_EXCL: constants.COPYFILE_EXCL,
        }),
        existsSync: artifactBridge?.fs.existsSync ?? outside,
        mkdirSync: outside,
        realpathSync: syncRealpath,
        lstatSync: (name, settings) =>
          taskPersistence?.exactFiles.has(name)
            ? databaseStat(name, settings, true)
            : stat(name, settings),
        statSync: (name, settings) =>
          taskPersistence?.exactFiles.has(name)
            ? databaseStat(name, settings, false)
            : stat(name, settings),
        realpath: callbackRealpath,
        accessSync:
          artifactBridge === undefined
            ? outside
            : (name) => assert.equal(name, artifactBridge.bwrap),
        readFileSync:
          artifactBridge === undefined
            ? outside
            : (name, encoding) => {
                assert.equal(name, "/proc/version");
                assert.equal(encoding, "utf8");
                return "RAM Linux";
              },
        readlinkSync: outside,
        openSync:
          taskPersistence === undefined
            ? (artifactBridge?.fs.openSync ?? outside)
            : (name, ...args) =>
                taskPersistence.exactFiles.has(name)
                  ? databaseOpen(name, ...args)
                  : (artifactBridge?.fs.openSync ?? outside)(name, ...args),
        closeSync:
          taskPersistence === undefined
            ? (artifactBridge?.fs.closeSync ?? outside)
            : (fd) =>
                taskPersistence.preflightFDs.has(fd)
                  ? databaseClose(fd)
                  : (artifactBridge?.fs.closeSync ?? outside)(fd),
        fstatSync: artifactBridge?.fs.fstatSync ?? outside,
        readSync:
          taskPersistence === undefined
            ? (artifactBridge?.fs.readSync ?? outside)
            : (fd, ...args) =>
                taskPersistence.preflightFDs.has(fd)
                  ? databaseRead(fd, ...args)
                  : (artifactBridge?.fs.readSync ?? outside)(fd, ...args),
        readdirSync: artifactBridge?.fs.readdirSync ?? outside,
      },
    ],
    ["node:fs/promises", currentFS],
    [
      "node:path",
      {
        ...path,
        join: path.join,
        resolve: path.resolve,
        isAbsolute: path.isAbsolute,
        basename: path.basename,
        dirname: path.dirname,
        relative: path.relative,
        sep: path.sep,
        posix: path.posix,
        win32: path.win32,
      },
    ],
    ["node:os", { homedir: outside }],
    ["node:async_hooks", { AsyncLocalStorage }],
    ["node:buffer", { Buffer, isUtf8 }],
    ["node:util", { getSystemErrorMap, isDeepStrictEqual, promisify }],
    ["node:url", { fileURLToPath, domainToASCII }],
    ["node:child_process", { spawn: artifactBridge?.spawn ?? outside, spawnSync: outside }],
    ["node:net", { BlockList: outside, isIP }],
    ["which", { default: outside }],
    ["smol-toml", { parse: parseToml }],
    [
      "re2js",
      {
        RE2JS: {
          compile(pattern) {
            assert.ok(["(?:)", "^(read_file|grep)$"].includes(pattern));
            return {
              programSize: () => 32,
              test: (text) => pattern === "(?:)" || ["read_file", "grep"].includes(text),
            };
          },
        },
      },
    ],
    ["node:string_decoder", { StringDecoder }],
    [
      "node:module",
      {
        createRequire: (url) => {
          if (taskPersistence !== undefined && url === new URL("bus/task-store.ts", core).href)
            return (name) => {
              assert.equal(name, "node:sqlite");
              return { DatabaseSync: taskDatabaseClass };
            };
          assert.equal(url, new URL("ant/hunt-check-plan.ts", core).href);
          return Object.assign(() => outside(), { resolve: outside });
        },
      },
    ],
    ["node:timers/promises", { setTimeout: outside, setImmediate: async () => {} }],
    [
      new URL("model/image.ts", core).href,
      {
        MAX_IMAGE_BYTES: 5 * 1024 * 1024,
        MAX_IMAGES_BYTES: 20 * 1024 * 1024,
        MAX_IMAGE_B64_CHARS: 4 * Math.ceil((5 * 1024 * 1024) / 3),
        contentText: (content) => {
          assert.equal(typeof content, "string");
          return content;
        },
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
        randomBytes: (size) => {
          assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 64);
          return Buffer.alloc(size, 0x71);
        },
        randomUUID: () => {
          assert.ok(state.uuids < 256);
          const sequence = (++state.uuids).toString(16),
            id = `${sequence.padStart(8, "0")}-0000-4000-8000-${sequence.padStart(12, "0")}`;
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
          assert.equal(requested, workspaceRoot);
          assert.equal(config, projectConfig);
          return { content: "", files: [], truncated: false };
        },
        estimateTokens: (text) => Math.ceil(text.length / 4),
      },
    ],

    [
      new URL("ant/image-session.ts", core).href,
      {
        persistImage: outside,
        persistedText: outside,
        attachmentsDir: outside,
        loadImage: outside,
      },
    ],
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
      new URL("ant/session-history-reader.ts", core).href,
      {
        SessionHistoryReader: class {
          constructor() {
            outside();
          }
          static open = outside;
        },
      },
    ],
    [
      new URL("bus/task-store-query.ts", core).href,
      { signalsFromStore: outside, taskTreeFromStore: outside, taskListFromStore: outside },
    ],
  ]);
  const replace = (name, exports) => replacements.set(new URL(name + ".ts", core).href, exports);
  if (taskPersistence === undefined)
    replace("bus/task-bootstrap", { preparePersistentBus: outside });
  else replacements.delete(new URL("bus/task-store-query.ts", core).href);
  if (artifactBridge === undefined) {
    replace("sandbox/policy-manager", { ExecPolicyManager: MemoryPolicy });
    replace("sandbox/manager", { SandboxManager: MemorySandbox });
  }
  // These new current-platform imports remain unselected; no native host is exposed.
  for (const [name, names] of [
    ["sandbox/windows-private-directory", ["WindowsPrivateDirectory"]],
    ["sandbox/windows-checker-input", ["WindowsCheckerInputLease"]],
  ])
    replace(
      name,
      Object.fromEntries(
        names.map((name) => [
          name,
          class {
            constructor() {
              outside();
            }
          },
        ]),
      ),
    );
  replace("skills/index", {
    buildSkillIndexSection: outside,
    buildSkillInjections: outside,
    discoverSkills: outside,
    matchSkills: outside,
  });
  replace("ant/git-info", {
    collectGitInfo: async (requested) => {
      assert.equal(typeof requested, "object");
      assert.ok(requested.workspaceRoot === workspaceRoot || managedPath(requested.workspaceRoot));
      requested.assertCurrent();
      return undefined; // Explicit no-Git informational dependency; original Hunt source probe remains real.
    },
    gitContextLine: outside,
  });
  replace("ant/file-action", { executeFileActionResult: outside });
  replace("ant/command-action", {
    executeCommandActionResult: outside,
    commandScopeLocality: outside,
  });
  replace("ant/mcp-action", { executeMcpActionResult: outside, preflightMcpAction: outside });
  replace("ant/tool-pattern", {
    compileToolGlob: outside,
    compileToolRegex: (pattern) => {
      assert.equal(pattern, "needle");
      return { test: (text) => text.includes("needle") }; // Fixed literal; regex engine is outside S1.
    },
    ToolPatternError: class extends Error {},
  });
  replace("ant/exec-tools", { executeWebFetch: outside, webFetchTarget: outside });
  replace("ant/memory-tools", {
    executeMemoryToolV2: outside,
    memoryToolSpecsV2: () => [],
    memoryReadingEnabled: (memory) => memory !== undefined,
    searchWorkspaceMemory: outside,
  });
  replace("ant/git-tools", { executeGitTool: outside, gitToolSpecs: () => [] });
  replace("ant/worker-tool-specs", {
    workerToolSpecs: () => [readFileSpec, grepSpec],
    taskTools: (plan) => {
      assert.equal(plan.mode, "none");
      return [readFileSpec, grepSpec]; // Finite tool catalog only; actual Worker/namespace remains original.
    },
  });
  replace("ant/patch-format", { parsePatch: outside });
  replace("ant/plan-history-record", { PlanHistoryRecord: outside });
  replace("ant/compaction-history-record", { CompactionHistoryRecord: outside });
  replace("ant/task-history-record", { TaskHistoryRecord: outside });
  replace("skills/parser", { parseSkillDocument: outside, parseSkillMd: outside });
  for (const [name, names] of [
    ["ant/git-read-frozen", ["GitReadFrozen"]],
    ["ant/git-sandbox-read", ["GitSandboxRead"]],
    ["ant/windows-git-read-execution", ["WindowsGitReadExecution"]],
    ["sandbox/linux-read-scope", ["isLinuxReadScopePlatform"]],
    ["sandbox/macos-read-scope", ["isMacosReadScopePlatform"]],
    ["sandbox/windows-git-read-scope", ["isWindowsGitReadPlatform"]],
    ["ant/hunt-predecessor", ["HuntSnapshotPredecessor"]],
    ["ant/hunt-retained-artifact-loader", ["HuntRetainedArtifactLoader"]],
    ["ant/hunt-candidate-install", ["HuntCandidateInstaller"]],
    ["ant/hunt-publication-inputs", ["HuntPublicationInputs"]],
    ["ant/hunt-publication-target", ["createHuntPublicationTarget"]],
  ])
    if (
      taskPersistence === undefined ||
      ![
        "ant/hunt-candidate-install",
        "ant/hunt-publication-inputs",
        "ant/hunt-publication-target",
      ].includes(name)
    )
      replace(name, Object.fromEntries(names.map((name) => [name, outside])));
  if (artifactBridge !== undefined) {
    for (const [name, names] of [
      ["sandbox/win32-native-runtime", ["WindowsNativeRuntime"]],
      ["sandbox/windows-git-read-scope", ["WindowsGitReadScope", "isWindowsGitReadPlatform"]],
      ["sandbox/sandbox-network", ["SandboxNetworkBinding"]],
      ["sandbox/macos-read-scope", ["MacosReadScope", "isMacosReadScopePlatform"]],
      ["sandbox/linux-read-scope", ["LinuxReadScope", "isLinuxReadScopePlatform"]],
    ])
      replace(
        name,
        Object.fromEntries(
          names.map((name) => [
            name,
            class {
              constructor() {
                outside();
              }
            },
          ]),
        ),
      );
    for (const [name, names] of [
      ["sandbox/windows-git-launch", ["prepareWindowsGitLaunch"]],
      ["sandbox/win32-native", ["prepareWindowsNativeLaunch"]],
      ["sandbox/macos-git-launch", ["prepareMacosGitLaunch"]],
      ["sandbox/macos-tree-launch", ["prepareMacosTreeLaunch", "hasMacosTreeInstallation"]],
      [
        "sandbox/macos-sandbox",
        ["buildSeatbeltCommandArgs", "buildSeatbeltProfile", "MACOS_PATH_TO_SEATBELT_EXECUTABLE"],
      ],
    ])
      replace(name, Object.fromEntries(names.map((name) => [name, outside])));
    replace("sandbox/linux-native-launch", {
      prepareLinuxNativeLaunch: artifactBridge.launch,
      inspectBwrapPath: (name) => {
        assert.equal(name, artifactBridge.bwrap);
        return name;
      },
    });
  }
  replace("ant/plan", { parsePlanArgs: outside, renderPlan: outside });
  replace("search/kimi", { executeKimiWebSearch: outside });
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
    const source = code.get(identifier) ?? zodCode.get(identifier);
    if (source === undefined) return outside();
    const value = new SourceTextModule(source, {
      context,
      identifier,
      initializeImportMeta: (meta) => {
        meta.url = identifier;
      },
      importModuleDynamically: async (specifier, parent) => {
        // Sole dynamic port: Worker policy setup. Homedir is DENY, env only has the virtual data root.
        if (
          specifier !== "node:os" ||
          parent.identifier !== new URL("ant/worker-policy.ts", core).href
        )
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
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    const aliases = {
      "@codant/core/command-rules/schema": "sandbox/command-rule-schema.ts",
      "@codant/core/desktop/grant": "desktop/grant.ts",
      "@codant/core/desktop/action-schema": "desktop/action-schema.ts",
      "@codant/core/desktop/tool-receipt": "desktop/tool-receipt.ts",
    };
    if (aliases[specifier] !== undefined) return module(new URL(aliases[specifier], core).href);
    if (specifier.startsWith(".")) {
      const resolved = new URL(specifier, parent.identifier).href;
      const identifier = parent.identifier.startsWith(zodRoot)
        ? resolved
        : resolved.replace(/\.js$/, ".ts");
      if (code.has(identifier) || zodCode.has(identifier) || replacements.has(identifier))
        return module(identifier);
    }
    try {
      return outside();
    } catch (cause) {
      const requested = typeof specifier === "string" ? specifier.slice(0, 256) : "<non-string>",
        owner =
          typeof parent?.identifier === "string"
            ? parent.identifier.slice(0, 1024)
            : "<unknown parent>";
      throw new Error("Owned link denied: " + requested + " from " + owner, {
        cause,
      });
    }
  };
  async function loadCore(name) {
    const unit = module(new URL(name + ".ts", core).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate();
    return unit.namespace;
  }
  registry = new (await loadCore("ant/registry")).AntRegistry();
  const registerAnt = registry.register.bind(registry),
    setAntStatus = registry.setStatus.bind(registry),
    setAntDetail = registry.setDetail.bind(registry),
    unregisterAnt = registry.unregister.bind(registry);
  registry.register = (...args) => {
    assert.ok(["worker", "scout", "soldier"].includes(args[0]));
    if (state.registryFailure) throw state.registryFailure;
    assert.ok(state.registry.size < 8 && state.workerConstructs < 16);
    const handle = registerAnt(...args);
    state.workerConstructs++;
    state.registry.set(handle.id, handle);
    return handle;
  };
  registry.setStatus = (...args) => {
    const handle = registry.get(args[0]),
      result = setAntStatus(...args);
    if (handle !== undefined)
      state.events.push({ op: "registry-status", id: args[0], status: args[1] });
    return result;
  };
  registry.setDetail = (...args) => {
    const handle = registry.get(args[0]),
      result = setAntDetail(...args);
    if (handle !== undefined)
      state.events.push({ op: "registry-detail", id: args[0], detail: args[1] });
    return result;
  };
  registry.unregister = (...args) => {
    const handle = registry.get(args[0]),
      result = unregisterAnt(...args);
    if (handle !== undefined) {
      state.registry.delete(args[0]);
      state.events.push({ op: "registry-release", id: args[0], reason: args[1] });
    }
    return result;
  };
  const busModule = module(new URL("bus/bus.ts", core).href);
  await busModule.link(link);
  await busModule.evaluate();
  try {
    if (taskPersistence !== undefined) {
      const { TaskStore } = await loadCore("bus/task-store");
      taskPersistence.store = new TaskStore(taskPersistence.path);
    }
    bus = new busModule.namespace.PheromoneBus(
      { now: () => state.busNow },
      {
        limits: { eventLogCapacity: 256 },
        ...(taskPersistence === undefined ? {} : { store: taskPersistence.store }),
      },
    );
  } catch (cause) {
    if (taskPersistence === undefined) throw cause;
    const failure = new Error("Original persistent TaskStore/Bus assembly failed", { cause });
    Object.defineProperty(failure, "originalResources", { value: { taskPersistence, state } });
    throw failure; // Preserve the same DB and file; no reopen or cleanup-only replacement.
  }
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
  const originalLeaseClose = Lease.prototype.close;
  Lease.prototype.close = function (...args) {
    const result = originalLeaseClose.apply(this, args);
    closedLeases.add(this); // Observe the original close; never supply a replacement close.
    return result;
  };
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
  function closeOwned() {
    if (closing !== undefined) return closing;
    closing = (async () => {
      const errors = [],
        writers = new Set();
      errors.push(
        ...runtimeOwners.flatMap((owner) => (owner.failure === undefined ? [] : [owner.failure])),
      );
      const attempt = (operation) => {
        try {
          return operation();
        } catch (cause) {
          errors.push(cause);
        }
      };
      for (const value of managers)
        for (const session of value.list()) {
          const entry = value.get(session.id);
          if (entry?.historyWriter !== undefined) writers.add(entry.historyWriter);
        }
      for (const owner of runtimeOwners)
        if (owner.runtime !== undefined) attempt(() => owner.runtime.stop());
      const internalManagers = new Set(runtimeOwners.flatMap((owner) => [...owner.managers]));
      for (const value of managers) if (!internalManagers.has(value)) attempt(() => value.stop());
      if (taskPersistence?.inventory !== undefined) attempt(() => taskPersistence.inventory.stop());
      // These are fixture-only barriers for already accepted work. Product owners stay original.
      for (const value of [...gates]) value.release();
      for (const engine of engines) attempt(() => engine.close());
      const drains = [
        ...runtimeOwners.flatMap((owner) => {
          if (owner.runtime === undefined) return [];
          owner.drain = attempt(() => owner.runtime.drain());
          return owner.drain === undefined ? [] : [owner.drain];
        }),
        ...[...managers]
          .filter((value) => !internalManagers.has(value))
          .map((value) => attempt(() => value.drain())),
        ...runtimeOwners.flatMap((owner) =>
          owner.runtime === undefined
            ? [...owner.managers].map((value) => {
                attempt(() => value.stop());
                return attempt(() => value.drain());
              })
            : [],
        ),
        ...[...engines].map((engine) => attempt(() => engine.drain())),
        ...(taskPersistence?.inventory === undefined
          ? []
          : [attempt(() => taskPersistence.inventory.drain())]),
      ].filter((value) => value !== undefined);
      let settled;
      void Promise.allSettled(drains).then((value) => {
        settled = value;
      });
      try {
        await until(() => settled !== undefined);
        errors.push(
          ...settled.flatMap((item) => (item.status === "rejected" ? [item.reason] : [])),
        );
        assert.equal(ownedOperations.size, 0);
        for (const owner of runtimeOwners)
          if (owner.runtime !== undefined) assert.equal(owner.runtime.hasActiveWork(), false);
        for (const value of managers) {
          assert.equal(value.activeTurns, 0);
          assert.equal(value.hasActiveWork, false);
          assert.equal(value.list().length, 0);
        }
        for (const writer of writers) assert.equal(writer.hasUnconfirmedWork, false);
        for (const lease of state.leases) assert.ok(closedLeases.has(lease));
        for (const parent of state.parents.values()) {
          assert.equal(parent.returned, true);
          assert.equal(parent.physical, true);
          assert.equal(parent.submissionDone, true);
          assert.equal(parent.modelCalls, 0);
          assert.equal(parent.streamCalls, 0);
          assert.equal(parent.gate.releases, 1);
          assert.equal(parent.outcome.ok, false);
          assert.ok(contains(parent.outcome.error, parent.original.execution.signal.reason));
          assert.equal(parent.original.execution.signal.aborted, true);
        }
        assert.equal(state.registry.size, 0);
        assert.equal(registry.list().length, 0);
        assert.equal(gates.size, 0);
        assert.equal(state.runningModels, 0);
        assert.equal(state.runningTasks, 0);
        assert.equal(state.handles.size, 0);
        assert.equal(managedHandles.size, 0);
        if (artifactBridge !== undefined) {
          assert.equal(artifactBridge.children.size, 0);
          assert.equal(artifactBridge.syncFDs.size, 0);
        }
        if (taskPersistence !== undefined) {
          if (taskPersistence.inventory !== undefined)
            assert.equal(taskPersistence.inventory.resourcesConfirmed, true);
          for (const original of taskPersistence.preflightFDs.values())
            assert.equal(original.closeReturned, true);
        }
        assert.equal(state.timers.size, 0);
        assert.equal(state.timeouts.size, 0);
        assert.equal(state.outside, 0);
        assert.equal(state.danger, 0);
      } catch (cause) {
        errors.push(cause);
      }
      if (errors.length === 0 && taskPersistence !== undefined) {
        attempt(() => taskPersistence.store.close());
        attempt(() => {
          assert.equal(taskPersistence.databases.length, 1);
          const original = taskPersistence.databases[0];
          assert.equal(original.closeReturned, true);
          assert.equal(original.db.isOpen, false);
        });
      }
      if (errors.length !== 0) {
        const failure = new AggregateError(errors, "Original physical owners remain unconfirmed", {
          cause: errors[0],
        });
        Object.defineProperty(failure, "originalResources", {
          value: {
            runtimeOwners,
            managers,
            closedLeases,
            drains,
            ownedOperations,
            state,
            db,
            audit,
            ...(taskPersistence === undefined ? {} : { taskPersistence }),
          },
        });
        throw failure; // Keep the same objects and database; no cleanup-only repair.
      }
      attempt(() => audit.close());
      attempt(() => db.close());
      if (errors.length !== 0)
        throw new AggregateError(errors, "Confirmed owners' audit/database closure failed", {
          cause: errors[0],
        });
    })();
    return closing;
  }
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
    try {
      await closeOwned();
    } catch (cause) {
      throw new AggregateError([error, cause], "Original Manager startup and closure failed", {
        cause: error,
      });
    }
    throw error;
  }
  sessionId = session.id;
  const firstStorage = register(session);
  rawPath = firstStorage.raw;
  metadataDir = firstStorage.meta;
  const entry = manager.get(sessionId);
  assert.equal(entry.session, session);
  assert.equal(entry.scout.id, entry.antId);
  assert.equal(registry.get(entry.antId)?.id, entry.scout.id);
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
  const toolsFor = (actor, signal) =>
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
    });
  const disabledHooks = () => {
    const engine = new hookModule.namespace.HookEngine(undefined, { log: outside });
    engines.add(engine);
    return engine;
  };
  const proxyEnv = Object.freeze({ HTTP_PROXY: "http://owned-memory.invalid" });
  async function runtime(runtimeOptions = {}) {
    if (runtimeOptions.answerHistory !== undefined) {
      assert.equal(answerHistory, undefined);
      const { taskId, reply } = runtimeOptions.answerHistory;
      assert.equal(bus.taskGet(taskId).task.rootTaskId, taskId);
      assert.equal(typeof reply, "string");
      const raw = 3 * Buffer.byteLength(JSON.stringify(reply)) + 512 * 1024,
        intent = 2 * raw + 16 * 1024;
      assert.ok(Number.isSafeInteger(intent) && intent <= 8 * 1024 * 1024);
      answerHistory = Object.freeze({ taskId, raw, intent });
    }
    const actorDeps = new WeakMap();
    const scopeModule = module(new URL("ant/write-scope.ts", core).href);
    if (scopeModule.status === "unlinked") await scopeModule.link(link);
    await scopeModule.evaluate();
    const pure = {};
    for (const name of [
      "ant/soldier",
      "ant/review-diff",
      "ant/scheduler",
      "ant/permission",
      "ant/write-domain",
      "ant/hunt-artifact",
      "ant/hunt-git",
      "ant/hunt-git-inputs",
      "ant/hunt-git-inventory",
      "ant/hunt-snapshot",
      "ant/hunt-preparation-action",
      "ant/hunt-merge-candidate",
      "ant/hunt-checks",
      "ant/events",
      "ant/lifecycle-hook-owner",
      "ant/hunt-publication-plan",
      ...(taskPersistence === undefined
        ? []
        : [
            "ant/hunt-candidate-install",
            "ant/hunt-publication-inputs",
            "ant/hunt-publication-target",
          ]),
      "ant/worker-task",
      "ant/history-manager",
      "ant/scout",
      "ant/tools",
      "context/ant-mail-context",
      "ant/history-record",
      "ant/mcp-audit",
      "ant/session-history-writer",
      "ant/session-history-persistence",
      "ant/worker-message",
      "ant/image-files",
      "ant/plan-history",
      "ant/task-history-reader",
      "ant/compact-session",
      "context/task-context-schema",
      "context/compaction-attempt-schema",
    ]) {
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
    class ObservedWorker extends Worker {
      constructor(deps) {
        super(deps); // Real Worker owns tools, lease and the actual consumer-object scope.
        assert.ok(state.runtimeWorkers.length < 8);
        state.runtimeWorkers.push(this);
        state.runtimeDeps.push(deps);
        actorDeps.set(this, deps);
      }
      runTask(...args) {
        assert.ok(args[2]?.execution, "Runtime must lend its actual original ExecutionLease");
        state.leases.add(args[2].execution);
        state.events.push({
          op: "run-task",
          taskId: args[0],
          id: this.id,
          execution: args[2].execution,
        });
        state.runningTasks++;
        const observed = {
          taskId: args[0],
          actor: this,
          deps: actorDeps.get(this),
          execution: args[2].execution,
          running: true,
        };
        state.workerByTask.set(args[0], observed);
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
              observed.running = false;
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
    install("@codant/core/ant", {
      ...pure,
      ...(taskPersistence === undefined
        ? {}
        : {
            createHuntPublicationPlan: (...args) => {
              const original = pure.createHuntPublicationPlan(...args);
              assert.equal(taskPersistence.publicationPlans.length, 0);
              taskPersistence.publicationPlans.push(original); // Transparent observer; same original plan.
              return original;
            },
          }),
      HuntRetainedArtifactLoader: outside,
      compileToolGlob: outside,
      compileToolRegex: replacements.get(new URL("ant/tool-pattern.ts", core).href)
        .compileToolRegex,
      SessionManager: class extends managerModule.namespace.SessionManager {
        constructor(deps) {
          super(deps);
          managers.add(this);
          assert.ok(constructingRuntime !== undefined);
          constructingRuntime.managers.add(this);
        }
      },
      WorkerAnt: ObservedWorker,
      ExecutionLease: Lease,
      ToolReadOwner,
      WriteScopeRegistry: scopeModule.namespace.WriteScopeRegistry,
      mergeBack: async (worktree) => {
        assert.equal(worktree.dir, workspaceRoot);
        state.mergeCalls++;
        return { ok: false, conflicts: ["owned-fixture.txt"], diffBytes: 12 };
      },
      prepareWorktree: async (taskId, root, dataDir) => {
        assert.equal(root, workspaceRoot);
        assert.equal(dataDir, dir);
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
    install("@codant/core/hooks", { hookEngine: outside });
    install("@codant/core/bus", {
      ActionResourceConflict: (await loadCore("bus/action-commands")).ActionResourceConflict,
      ...(taskPersistence === undefined
        ? {}
        : { projectFacts: (await loadCore("bus/journal")).projectFacts }),
      BusStorageError,
      BusError: modules.get(new URL("bus/signals.ts", core).href).namespace.BusError,
      TERMINAL_STATUSES: modules.get(new URL("bus/task.ts", core).href).namespace.TERMINAL_STATUSES,
      originalDelegationSchema: (await loadCore("bus/delegation-facts")).originalDelegationSchema,
      abandonChildInputSchema: (await loadCore("bus/delegation-facts")).abandonChildInputSchema,
      retryChildInputSchema: (await loadCore("bus/delegation-facts")).retryChildInputSchema,
      retryDescription: (await loadCore("bus/delegation-facts")).retryDescription,
      issueCollaborationEvidence: (await loadCore("context/collaboration-evidence"))
        .issueCollaborationEvidence,
    });
    install("@codant/core/model", {
      ConfigError,
      ...(await loadCore("model/token-budget")),
      loadProjectConfig: (await loadCore("model/config")).loadProjectConfig,
    });
    install("@codant/core/platform", await loadCore("platform"));
    install("@codant/core/skills", { discoverSkills: outside, builtinBody: outside });
    install("@codant/core/memory", {
      MemoryPipeline: outside,
      MemoryScheduler: outside,
      MemoryAntibodyBindingError: (await loadCore("memory/antibody-source"))
        .MemoryAntibodyBindingError,
      memoryAntibodyWatermark: outside,
      memoryTaskCaptureSchema: (await loadCore("context/memory-task-source-schema"))
        .memoryTaskCaptureSchema,
    });
    install("@codant/core/desktop/native-host", { DesktopNativeHost: outside });
    const memoryModule = module(new URL("scout-memory.ts", api).href);
    if (memoryModule.status === "unlinked") await memoryModule.link(link);
    if (memoryModule.status === "linked") await memoryModule.evaluate();
    const originalAntibody = memoryModule.namespace.ScoutMemory.prototype.extractAntibodyOnFailure;
    memoryModule.namespace.ScoutMemory.prototype.extractAntibodyOnFailure = function (...args) {
      state.events.push({ op: "antibody-observation", taskId: args[0] });
      return originalAntibody.apply(this, args);
    };
    const ownerModule = module(new URL("scout-task-owner.ts", api).href);
    if (ownerModule.status === "unlinked") await ownerModule.link(link);
    await ownerModule.evaluate();
    const originalStart = ownerModule.namespace.ScoutTaskOwner.prototype.start;
    ownerModule.namespace.ScoutTaskOwner.prototype.start = function (...args) {
      // Observe the actual owner constructed by Runtime; delegate unchanged to its real start.
      assert.ok(state.taskOwner === undefined || state.taskOwner === this);
      state.taskOwner = this;
      const captureOriginal = this.capture.bind(this),
        setup = args[1],
        observed = { taskId: args[0] };
      state.taskSetups.set(args[0], observed);
      args[1] = function (...setupArgs) {
        observed.record = captureOriginal(observed.taskId);
        let original;
        try {
          original = setup.apply(this, setupArgs);
        } catch (error) {
          observed.settled = { status: "threw", error };
          throw error;
        }
        observed.promise = original;
        void original.then(
          () => {
            observed.settled = { status: "fulfilled" };
            artifactBridge?.setupDiagnostic(observed, true);
          },
          (error) => {
            observed.settled = { status: "rejected", error };
            artifactBridge?.setupDiagnostic(observed, false, error);
          },
        );
        return original;
      };
      return originalStart.apply(this, args);
    };
    const runtimeModule = module(new URL("scout.ts", api).href);
    if (runtimeModule.status === "unlinked") await runtimeModule.link(link);
    await runtimeModule.evaluate();
    if (runtimeOptions.observeRetirement === true) {
      const Retirement = modules.get(new URL("scout-delegation-retirement.ts", api).href).namespace
        .ScoutDelegationRetirement;
      const originalSettle = Retirement.prototype.settle;
      state.retirements = new Map();
      Retirement.prototype.settle = function (...args) {
        assert.ok(state.retirements.size < 8 || state.retirements.has(args[0]));
        state.retirements.set(args[0], this); // Observe the real Runtime-owned instance only.
        return originalSettle.apply(this, args);
      };
    }
    state.HuntAcceptedTaskPlan = modules.get(
      new URL("hunt-accepted-task-plan.ts", api).href,
    ).namespace.HuntAcceptedTaskPlan;
    state.writeDomain = modules.get(new URL("ant/write-domain.ts", core).href).namespace;
    state.delegationFacts = modules.get(new URL("bus/delegation-facts.ts", core).href).namespace;
    state.Review = modules.get(new URL("scout-review.ts", api).href).namespace.ScoutReview;
    if (artifactBridge !== undefined) {
      state.HuntChecks = pure.HuntChecks;
      state.CheckProcessOwner = (
        await loadCore("sandbox/sandbox-process-owner")
      ).SandboxProcessOwner;
    }
    state.Subtasks = modules.get(new URL("scout-subtasks.ts", api).href).namespace.ScoutSubtasks;
    const holder = { runtime: undefined, managers: new Set(), drain: undefined };
    runtimeOwners.push(holder); // Register construction before any Runtime-owned Manager appears.
    constructingRuntime = holder;
    try {
      if (taskPersistence !== undefined) {
        assert.equal(taskPersistence.inventory, undefined);
        const queryModule = module(new URL("task-query-source.ts", api).href);
        if (queryModule.status === "unlinked") await queryModule.link(link);
        if (queryModule.status === "linked") await queryModule.evaluate();
        taskPersistence.source = new queryModule.namespace.TaskQuerySource({
          store: taskPersistence.store,
          bus,
          scheduler: () => {
            assert.ok(holder.runtime);
            return holder.runtime.schedulerObservation();
          },
          live: (taskId) => {
            assert.ok(holder.runtime);
            return holder.runtime.liveObservation(taskId);
          },
        });
        const inventoryModule = module(new URL("hunt-artifact-inventory.ts", api).href);
        if (inventoryModule.status === "unlinked") await inventoryModule.link(link);
        if (inventoryModule.status === "linked") await inventoryModule.evaluate();
        taskPersistence.inventory = new inventoryModule.namespace.HuntArtifactInventory(
          taskPersistence.source,
          dir,
          () => {
            if (closing !== undefined)
              throw new Error("Original inventory fixture admission closed");
          },
        );
        taskPersistence.startup = await taskPersistence.inventory.startup();
        assert.equal(taskPersistence.inventory.resourcesConfirmed, true);
      }
      holder.runtime = new runtimeModule.namespace.ScoutRuntime({
        bus,
        modelClient,
        hooks,
        registry: runtimeOptions.noRegistry ? undefined : registry,
        onFatal: (error) => state.fatal.push(error),
        proxyEnv,
        schedulerConfig: {
          ...pure.DEFAULT_SCHEDULER_CONFIG,
          enabled: true,
          thresholdPersist: false,
        },
        limits: {
          maxTurns: runtimeOptions.maxTurns ?? 1,
          maxToolRounds: 3,
          trailAmount: 1,
          idleTimeoutS: 600,
        },
        dataDir: dir,
        ...(taskPersistence === undefined ? {} : { artifactInventory: taskPersistence.inventory }),
      });
      holder.runtime.setPermissionMode(runtimeOptions.mode ?? "confirm");
      holder.runtime.approvals.connect("owned-fixture-connection", outside);
      assert.ok(holder.managers.has(holder.runtime.sessions));
      return holder.runtime;
    } catch (cause) {
      holder.failure = cause;
      throw cause;
    } finally {
      constructingRuntime = undefined;
    }
  }
  return {
    manager,
    entry,
    session,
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
    async createParent(runtime) {
      const parent = {
        runtime,
        modelCalls: 0,
        streamCalls: 0,
        returned: false,
        physical: false,
        submissionDone: false,
      };
      state.parents.set(runtime, parent);
      const session = (parent.session = await runtime.sessions.start(workspaceRoot));
      register(session);
      parent.gate = gate();
      const submissionId = replacements.get("node:crypto").randomUUID();
      parent.node = runtime.sessions.admitSubmission(
        session.id,
        submissionId,
        async () => ({ text: "建立原子任务父来源；宿主门前不派父模型", options: { submissionId } }),
        {
          beforeTaskStart: (receipt) => {
            const original = runtime.sessions.captureTask(receipt.taskId);
            assert.ok(original?.execution);
            original.execution.assertCurrent();
            original.assertSourceCurrent();
            assert.equal(original.workspaceRoot, workspaceRoot);
            assert.equal(original.sourceExecutionRoot, workspaceRoot);
            parent.taskId = receipt.taskId;
            parent.original = original;
            state.leases.add(original.execution);
            void original.done.then(() => {
              parent.physical = true;
              parent.returned = true;
            });
            return parent.gate.wait;
          },
        },
      );
      parent.submission = own(parent.node.result);
      void parent.submission.then(
        (value) => {
          parent.outcome = { ok: true, value };
          parent.returned = true;
        },
        (error) => {
          parent.outcome = { ok: false, error };
          parent.returned = true;
        },
      );
      void parent.node.done.then(() => {
        parent.submissionDone = true;
      });
      await until(() => parent.original !== undefined || parent.outcome !== undefined);
      if (parent.original === undefined) throw parent.outcome.error;
      assert.equal(parent.physical, false);
      assert.equal(parent.modelCalls, 0);
      assert.equal(parent.streamCalls, 0);
      const configSource = path.join(dir, "config.toml"),
        definition = {
          id: "owned-read",
          checker: "artifact",
          project_roots: [workspaceRoot],
          input_paths: ["a.txt"],
          timeout_ms: 30000,
          conditions: [{ kind: "exists", path: "a.txt", type: "file" }],
        },
        bytes = Buffer.from(
          "[[" +
            'hunt_checks]]\nid="owned-read"\nchecker="artifact"\nproject_roots=[' +
            JSON.stringify(workspaceRoot) +
            ']\ninput_paths=["a.txt"]\ntimeout_ms=30000\n[[hunt_checks.conditions]]\nkind="exists"\npath="a.txt"\ntype="file"\n',
        );
      state.allowed.add(configSource);
      state.files.set(configSource, {
        bytes,
        ino: ++state.inode,
        mode: 0o100600,
        mtimeNs: ++state.clock,
        ctimeNs: state.clock,
      });
      const parsed = await modelClient.readHuntCheckConfig();
      assert.deepEqual(plain(parsed.huntChecks), [definition]);
      return parent;
    },
    releaseParent(runtime) {
      const parent = state.parents.get(runtime);
      assert.ok(parent?.original);
      assert.equal(
        parent.original.execution.signal.aborted,
        true,
        "Only original Runtime.stop may seal the accepted parent",
      );
      parent.gate.release();
    },
    completeTool(name, args) {
      assert.ok(["read_file", "grep"].includes(name));
      state.modelPlans.push(async () => {
        const active = [...state.workerByTask.values()].filter((value) => value.running);
        assert.equal(active.length, 1);
        const original = active[0];
        assert.equal(args.path, path.join(workspaceRoot, "a.txt"));
        const target = path.join(original.deps.workspaceRoot, "a.txt");
        assert.ok(state.files.get(target).bytes.equals(state.files.get(args.path).bytes));
        state.toolFiles.set(target, { taskId: original.taskId });
        state.allowed.add(target);
        state.projectFiles.add(target);
        return {
          text: "",
          model: bound.model,
          finishReason: "tool_use",
          usage: { inputTokens: 12, outputTokens: 8 },
          toolCalls: [
            {
              callId: "owned-complete-" + state.modelCalls,
              name,
              arguments: JSON.stringify({ ...args, path: target }),
            },
          ],
        };
      });
    },
    close: closeOwned,
  };
}
async function using(operation, options) {
  let h, bodyError, releaseError;
  try {
    h = await closed(options);
    await operation(h);
  } catch (error) {
    bodyError = error;
  }
  try {
    if (h !== undefined) await h.close();
  } catch (error) {
    releaseError = error;
  }
  const failure =
    bodyError && releaseError
      ? new AggregateError([bodyError, releaseError], "Fixture body and owned release failed", {
          cause: bodyError,
        })
      : (bodyError ?? releaseError);
  if (failure !== undefined) {
    try {
      const seen = new Set();
      const tree = (error, depth = 0) => {
        if (depth === 6 || seen.has(error)) return { truncated: true };
        if (typeof error !== "object" || error === null)
          return { primitive: typeof error === "string" ? error.slice(0, 512) : typeof error };
        seen.add(error);
        const data = (name) => Object.getOwnPropertyDescriptor(error, name)?.value;
        const result = {};
        for (const name of ["name", "message", "stack"])
          if (typeof data(name) === "string")
            result[name] = data(name).slice(0, name === "stack" ? 1500 : 512);
        if (error instanceof assert.AssertionError) {
          try {
            const stack = error.stack;
            if (typeof stack === "string") result.stack = stack.slice(0, 1500);
          } catch {
            result.stackUnavailable = true;
          }
        }
        if (data("cause") !== undefined) result.cause = tree(data("cause"), depth + 1);
        if (Array.isArray(data("errors")))
          result.errors = data("errors")
            .slice(0, 12)
            .map((item) => tree(item, depth + 1));
        return result;
      };
      const prefix = "Original hunt physical failure: ",
        suffix = "\n",
        bytes = Buffer.from(
          inspect(tree(failure), {
            depth: 8,
            maxArrayLength: 12,
            maxStringLength: 1500,
            getters: false,
            customInspect: false,
            colors: false,
          }),
        );
      let end = Math.min(bytes.length, 8192 - Buffer.byteLength(prefix + suffix));
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
      process.stderr.write(prefix + bytes.subarray(0, end).toString("utf8") + suffix);
    } catch {
      /* Diagnostics cannot replace the original failure. */
    }
    throw failure;
  }
}
const outcome = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
async function until(predicate) {
  for (let round = 0; round < 2000; round++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned operation did not reach its exact gate");
}
const call = (name, args) => ({ callId: "only-owned-read", name, arguments: JSON.stringify(args) });
const evidence = (h, taskId) =>
  h.bus.evidence(taskId, undefined, 100).data.map((entry) => entry.text);
async function dispatched(h, runtime, entrypoint) {
  if (entrypoint !== "child") {
    const card = h.bus.submit({ title: "真实有限围猎结果", acceptance: "仅已有宿主回执可完成" });
    runtime.approvals.run("owned-fixture-connection", () =>
      runtime[entrypoint](card.id, workspaceRoot),
    );
    return card.id;
  }
  const parent = await h.createParent(runtime);
  const handle = await runtime.approvals.run("owned-fixture-connection", () =>
    runtime.spawnSubtask({
      parentTaskId: parent.taskId,
      parentSignal: parent.original.execution.signal,
      workspaceRoot,
      task: "真实有限子任务",
      caste: "worker",
      kind: "code",
      files: ["a.txt"],
      turns: 1,
      checkIds: ["owned-read"],
    }),
  );
  assert.equal(handle.decision, "dispatch");
  return handle.taskId;
}

const closes = (h, which) =>
  h.state.events.filter((item) => item.op === "close" && item.which === which).length;
const antibodyCalls = (h) =>
  h.state.events.filter((item) => item.op === "antibody-observation").length;

async function failedRead(h, runtime, entrypoint) {
  const file = h.project("a.txt", "有限原文件正文\n");
  const read = h.fault("project:a.txt", "read", {
    error: Object.assign(new Error("原读取 EIO"), { code: "EIO" }),
  });
  const close = h.fault("project:a.txt", "close", { error: new Error("原 FD close 未确认") });
  h.completeTool("read_file", { path: file });
  const taskId = await dispatched(h, runtime, entrypoint);
  const original = h.state.taskOwner.capture(taskId);
  await h.state.taskOwner.drainBusiness();
  const owner = h.state.taskOwner.capture(taskId);
  if (!h.state.workerByTask.has(taskId) && original?.startup !== undefined)
    throw original.startup.failure;
  if (!h.state.workerByTask.has(taskId)) {
    const observed = h.state.taskSetups.get(taskId);
    try {
      const message =
        "Original Hunt setup observation: " +
        JSON.stringify({
          taskId: typeof taskId === "string" ? taskId.slice(0, 96) : "<non-string>",
          record: observed?.record !== undefined,
          sameRecord: original !== undefined && observed?.record === original,
          returned: observed?.record?.returned === true,
          startup: observed?.record?.startup !== undefined,
          promise: observed?.promise !== undefined,
          fulfilled: observed?.settled?.status === "fulfilled",
          rejected: observed?.settled?.status === "rejected",
          threw: observed?.settled?.status === "threw",
          workerConstructed: h.state.runtimeDeps.some(
            (deps) => deps.id === observed?.record?.antId,
          ),
          runTask: false,
        }) +
        "\n";
      if (Buffer.byteLength(message) <= 1024) process.stderr.write(message);
    } catch {
      /* Observation cannot replace the original setup failure. */
    }
    if (observed?.settled?.status === "rejected") throw observed.settled.error;
  }
  const actor = h.state.workerByTask.get(taskId).actor;
  const execution = h.state.events.find(
    (item) => item.op === "run-task" && item.taskId === taskId,
  ).execution;
  let physical = false;
  void owner.done.then(() => {
    physical = true;
  });
  assert.equal(owner.antId, actor.id);
  assert.equal(owner.identity.agentId, actor.id);
  assert.equal(owner.identity.generation, h.bus.taskGet(taskId).lease.generation);
  assert.equal(h.registry.get(actor.id).id, owner.antId);
  const toolFDs = [...h.state.originalFDs.values()].filter((value) => value.taskId === taskId);
  assert.equal(toolFDs.length, 1);
  const toolFD = toolFDs[0];
  assert.equal(toolFD.closed, false);
  assert.equal(toolFD.closes.length, 1);
  assert.equal((await outcome(toolFD.closes[0])).error, close);
  assert.ok(h.state.handles.has(toolFD.handle));
  assert.ok(actor.readResources.hasActiveWork);
  assert.ok(contains(h.state.taskErrors.find((value) => value.taskId === taskId).error, read));
  assert.ok(contains(h.state.taskErrors.find((value) => value.taskId === taskId).error, close));
  assert.equal(h.state.modelCalls, 1);
  assert.equal(h.state.postTools, 0);
  assert.equal(h.state.failures, 0);
  assert.equal(antibodyCalls(h), 0);
  assert.ok(runtime.hasActiveWork());
  assert.equal(physical, false);
  return { taskId, owner, actor, execution, read, close, physical: () => physical };
}

test("DDD20 S2b1: actual API FD, original lease and registry remain owned until explicit resource settlement", async () => {
  await using(
    async (h) => {
      const runtime = await h.runtime();
      const item = await failedRead(h, runtime, "runWorkerHunt");
      const scope = h.state.workerByTask.get(item.taskId).deps.writeScope;
      scope.acquireWildcard(item.taskId, item.owner.identity.generation);
      assert.equal(scope.check(workspaceRoot, [], "foreign-task", true).taskId, item.taskId);
      assert.equal(item.execution.signal.aborted, false);
      item.execution.assertCurrent();
      const renewal = [...h.state.timers].find((timer) => timer.milliseconds === 30_000);
      assert.ok(renewal);
      const renewals = h.state.renewals;
      renewal.callback();
      assert.equal(
        h.state.renewals,
        renewals + 1,
        "The original live lease remains the renewable owner",
      );
      const beforeReads = h.state.projectReads;
      const beforeClose = closes(h, "project:a.txt");
      const retryClose = h.fault("project:a.txt", "close", {
        error: new Error("原 close 再次未确认"),
      });
      const draining = runtime.drain();
      assert.strictEqual(
        runtime.drain(),
        draining,
        "Explicit concurrent passes share the same drain",
      );
      const rejected = await outcome(h.own(draining));
      assert.equal(rejected.ok, false);
      assert.ok(contains(rejected.error, item.read));
      assert.ok(contains(rejected.error, item.close));
      assert.ok(contains(rejected.error, retryClose));
      assert.equal(closes(h, "project:a.txt"), beforeClose + 1);
      assert.equal(h.state.projectReads, beforeReads);
      assert.equal(h.state.taskOwner.capture(item.taskId), item.owner);
      assert.equal(item.physical(), false);
      assert.equal(h.registry.get(item.actor.id).id, item.owner.antId);
      assert.equal(scope.check(workspaceRoot, [], "foreign-task", true).taskId, item.taskId);
      assert.equal(item.execution.signal.aborted, false);
      assert.equal(h.state.failures, 0);
      await h.own(runtime.drain());
      await item.owner.done;
      assert.equal(item.physical(), true);
      assert.equal(h.state.taskOwner.capture(item.taskId), undefined);
      assert.equal(h.registry.get(item.actor.id), undefined);
      assert.equal(scope.check(workspaceRoot, [], "foreign-task", true), undefined);
      assert.equal(h.state.handles.size, 0);
      assert.equal(item.execution.signal.aborted, true);
      assert.throws(() => item.execution.assertCurrent(), /closed/);
      assert.equal(h.state.failures, 1);
      assert.equal(h.bus.taskGet(item.taskId).task.status, "failed");
      assert.equal(h.state.completes, 0);
      assert.equal(antibodyCalls(h), 0, "Deferred settlement dispatches no new memory/model work");
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.state.projectReads, beforeReads);
      assert.equal(closes(h, "project:a.txt"), beforeClose + 2);
      assert.equal(runtime.hasActiveWork(), false);
    },
    { hooksEnabled: true },
  );

  await using(async (h) => {
    const initialRegistrySize = h.state.registry.size;
    const runtime = await h.runtime();
    h.state.modelPlans.push(async () => {
      const taskId = h.state.events.find((item) => item.op === "run-task").taskId;
      h.accept(taskId);
      return h.result("有实际同代宿主验收的有限回答");
    });
    const taskId = await dispatched(h, runtime, "runHunt");
    await h.state.taskOwner.drainBusiness();
    await h.own(runtime.drain());
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.completes, 1);
    assert.equal(h.bus.taskGet(taskId).task.status, "completed");
    assert.equal(h.state.registry.size, initialRegistrySize);
    assert.equal(h.state.handles.size, 0);
    assert.equal(h.state.taskOwner.capture(taskId), undefined);
    assert.equal(runtime.hasActiveWork(), false);
    const execution = h.state.events.find((item) => item.op === "run-task").execution;
    assert.equal(execution.signal.aborted, true);
    assert.equal(h.state.projectReads, 0);
    assert.equal(antibodyCalls(h), 0);
  });
});

test("DDD20 S2b1: actual cancellation waits for physical owners and never overwrites a later generation", async () => {
  await using(async (h) => {
    const runtime = await h.runtime();
    const model = h.gate();
    const modelEntered = Promise.withResolvers();
    h.state.modelPlans.push(async () => {
      modelEntered.resolve();
      await model.wait;
      return h.result("已取消的原模型返回");
    });
    const taskId = await dispatched(h, runtime, "runHunt");
    const originalSetup = h.state.taskSetups.get(taskId);
    assert.ok(originalSetup?.record);
    const returnedBeforeModel = () => {
      const result = originalSetup.settled;
      if (result?.status === "rejected" || result?.status === "threw") throw result.error;
      throw new Error("Original setup returned before held model admission");
    };
    const admission = [
      modelEntered.promise,
      originalSetup.record.businessDone.then(returnedBeforeModel),
    ];
    if (originalSetup.promise !== undefined)
      admission.push(originalSetup.promise.then(returnedBeforeModel));
    await Promise.race(admission);
    assert.equal(h.state.runningModels, 1);
    const owner = h.state.taskOwner.capture(taskId);
    assert.equal(owner, originalSetup.record);
    const originalID = owner.antId;
    const execution = h.state.events.find((item) => item.op === "run-task").execution;
    let physical = false;
    void owner.done.then(() => {
      physical = true;
    });
    const accepted = await runtime.cancelHunt(taskId, "有限原任务取消");
    assert.deepEqual(plain(accepted), { ok: true, converged: false });
    assert.ok(h.bus.executionSnapshot(taskId).execution.cancel);
    assert.equal(physical, false);
    assert.equal(h.state.taskOwner.capture(taskId), owner);
    assert.ok(h.registry.get(originalID));
    assert.equal(execution.signal.aborted, true);
    assert.equal([...h.state.timers].filter((timer) => timer.milliseconds === 30_000).length, 0);
    const renewals = h.state.renewals;
    runtime.stop();
    assert.ok(
      h.registry.get(originalID),
      "Stop aborts the original ant but does not unregister it early",
    );
    assert.equal(h.state.taskOwner.capture(taskId), owner);
    assert.equal(physical, false);
    assert.ok(runtime.hasActiveWork());
    model.release();
    await h.own(runtime.drain());
    await owner.done;
    assert.equal(physical, true);
    assert.equal(h.registry.get(originalID), undefined);
    assert.equal(h.state.taskOwner.capture(taskId), undefined);
    assert.equal(h.state.renewals, renewals);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.completes, 0);
    assert.equal(h.state.failures, 0);
    assert.equal(antibodyCalls(h), 0);
    assert.equal(h.bus.executionSnapshot(taskId).status, "cancelled");
    assert.equal(runtime.hasActiveWork(), false);
  });

  await using(async (h) => {
    const runtime = await h.runtime();
    const item = await failedRead(h, runtime, "child");
    const scope = h.state.workerByTask.get(item.taskId).deps.writeScope;
    scope.acquireWildcard(item.taskId, item.owner.identity.generation);
    // Real action metadata only: no file/action producer or executor is dispatched.
    const identity = {
      actionId: "owned-action",
      ...plain(item.owner.identity),
      fingerprint: "f".repeat(64),
    };
    const action = { ...identity, kind: "file", resources: [{ kind: "global" }] };
    h.bus.beginAction(item.taskId, action, { kind: "policy" });
    h.bus.settleAction(item.taskId, {
      ...identity,
      outcome: "unknown",
      message: "有限原动作凭据未确认",
    });
    assert.equal(h.bus.executionSnapshot(item.taskId).execution.receipt.outcome, "unknown");
    const accepted = await runtime.cancelHunt(item.taskId, "有限子任务取消");
    assert.deepEqual(plain(accepted), { ok: true, converged: false });
    runtime.stop();
    h.releaseParent(runtime);
    assert.ok(h.registry.get(item.actor.id));
    assert.equal(item.physical(), false);
    const rejected = await outcome(h.own(runtime.drain()));
    assert.equal(rejected.ok, false);
    assert.ok(contains(rejected.error, /原执行动作仍未确认/u));
    assert.equal(
      h.state.handles.size,
      0,
      "The FD may settle while its original action is still unknown",
    );
    assert.equal(h.state.taskOwner.capture(item.taskId), item.owner);
    assert.equal(item.physical(), false);
    assert.ok(h.registry.get(item.actor.id));
    assert.equal(scope.check(workspaceRoot, [], "foreign-task", true).taskId, item.taskId);
    h.bus.settleAction(item.taskId, { ...identity, outcome: "notDispatched" });
    await h.own(runtime.drain());
    await item.owner.done;
    assert.equal(item.physical(), true);
    assert.equal(h.registry.get(item.actor.id), undefined);
    assert.equal(h.state.taskOwner.capture(item.taskId), undefined);
    assert.equal(scope.check(workspaceRoot, [], "foreign-task", true), undefined);
    assert.equal(h.state.failures, 0);
    assert.equal(h.state.completes, 0);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(antibodyCalls(h), 0);
    assert.notEqual(
      h.bus.executionSnapshot(item.taskId).status,
      "cancelled",
      "Existing unknown-action blocking is not forged into terminal cancellation",
    );
    assert.equal(runtime.hasActiveWork(), false);
  });

  await using(async (h) => {
    const runtime = await h.runtime();
    const initialIDs = new Set(h.state.registry.keys());
    const initError = new Error("固定 registry detail 尾失败");
    const releaseError = new Error("固定 registry unregister 暂态失败");
    const unregister = h.registry.unregister.bind(h.registry);
    let remaining = 1;
    h.registry.setDetail = () => {
      throw initError;
    };
    h.registry.unregister = (...args) => {
      if (remaining-- > 0) throw releaseError;
      return unregister(...args);
    };
    const taskId = await dispatched(h, runtime, "runWorkerHunt");
    await h.state.taskOwner.drainBusiness();
    const owner = h.state.taskOwner.capture(taskId);
    assert.ok(owner, "Failed initialization remains owned when unregister has not confirmed");
    assert.equal(owner.identity, undefined);
    assert.equal(
      owner.antId,
      [...h.state.registry.keys()].find((id) => !initialIDs.has(id)),
    );
    assert.ok(h.registry.get(owner.antId));
    assert.equal(h.state.runtimeWorkers.length, 0);
    assert.equal(h.state.modelCalls, 0);
    runtime.stop();
    assert.ok(h.registry.get(owner.antId));
    await h.own(runtime.drain());
    await owner.done;
    assert.equal(h.registry.get(owner.antId), undefined);
    assert.equal(h.state.taskOwner.capture(taskId), undefined);
    assert.equal(
      h.state.events.filter((event) => event.op === "registry-release" && event.id === owner.antId)
        .length,
      1,
    );
    assert.equal(runtime.hasActiveWork(), false);
    assert.equal(h.state.failures, 0);
    assert.equal(h.state.modelCalls, 0);
  });

  await using(async (h) => {
    const runtime = await h.runtime();
    const item = await failedRead(h, runtime, "runWorkerHunt");
    const scope = h.state.workerByTask.get(item.taskId).deps.writeScope;
    scope.acquireWildcard(item.taskId, item.owner.identity.generation);
    h.bus.release(item.taskId, item.owner.identity.agentId, item.owner.identity.generation);
    const peer = h.bus.claim(item.taskId, "new-generation-peer");
    assert.ok(peer.generation > item.owner.identity.generation);
    h.bus.beginAction(
      item.taskId,
      {
        actionId: "peer-action",
        agentId: peer.agentId,
        generation: peer.generation,
        fingerprint: "a".repeat(64),
        kind: "file",
        resources: [{ kind: "global" }],
      },
      { kind: "policy" },
    ); // Existing Bus metadata only; never dispatches a real action.
    assert.equal(
      scope.check(workspaceRoot, [], "foreign-task", true).taskId,
      item.taskId,
      "A new Bus lease cannot discard the old physical FD occupation",
    );
    const peerBefore = plain(h.bus.executionSnapshot(item.taskId));
    const beforeReads = h.state.projectReads;
    await h.own(runtime.drain());
    await item.owner.done;
    assert.deepEqual(plain(h.bus.executionSnapshot(item.taskId)), peerBefore);
    assert.equal(h.state.failures, 0);
    assert.equal(h.state.completes, 0);
    assert.equal(h.state.projectReads, beforeReads);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(antibodyCalls(h), 0);
    assert.ok(
      evidence(h, item.taskId).some(
        (text) =>
          text.startsWith("执行未完成：") &&
          text.includes("原读取 EIO") &&
          text.includes("原 FD close 未确认"),
      ),
    );
    assert.equal(h.registry.get(item.actor.id), undefined);
    assert.equal(h.state.taskOwner.capture(item.taskId), undefined);
    assert.equal(scope.check(workspaceRoot, [], "foreign-task", true), undefined);
    assert.equal(runtime.hasActiveWork(), false);
  });
});

test("DDD29 S1A superseded child: original physical done grants no replay retirement", async () => {
  await using(async (h) => {
    const runtime = await h.runtime({ observeRetirement: true });
    const item = await failedRead(h, runtime, "child");
    const scope = h.state.workerByTask.get(item.taskId).deps.writeScope;
    const parent = h.state.parents.get(runtime);
    const originalDone = item.owner.done;
    assert.equal(item.owner.returned, true);
    assert.equal(parent.modelCalls, 0);
    assert.equal(parent.streamCalls, 0);
    assert.equal(parent.physical, false);
    assert.ok(h.bus.delegationHistory(item.taskId).task.originalDelegation);
    assert.equal(h.bus.delegationHistory(item.taskId).retirement, undefined);
    scope.acquireWildcard(item.taskId, item.owner.identity.generation);
    h.bus.release(item.taskId, item.owner.identity.agentId, item.owner.identity.generation);
    const peer = h.bus.claim(item.taskId, "new-generation-child-peer");
    assert.ok(peer.generation > item.owner.identity.generation);
    h.bus.beginAction(
      item.taskId,
      {
        actionId: "peer-child-action",
        agentId: peer.agentId,
        generation: peer.generation,
        fingerprint: "b".repeat(64),
        kind: "file",
        resources: [{ kind: "global" }],
      },
      { kind: "policy" },
    ); // Original Bus metadata only; no peer executor is dispatched.
    const peerBefore = plain(h.bus.executionSnapshot(item.taskId));
    const rootId = h.bus.taskGet(item.taskId).task.rootTaskId;
    const budgetBefore = plain(runtime.budgetOwner.peek(rootId));
    assert.ok(budgetBefore);
    const beforeReads = h.state.projectReads;
    let retireCalls = 0;
    const retireDelegation = h.bus.retireDelegation;
    h.bus.retireDelegation = function (...args) {
      retireCalls++;
      return retireDelegation.apply(this, args);
    };
    assert.equal(h.state.taskOwner.capture(item.taskId), item.owner);
    assert.equal(scope.check(workspaceRoot, [], "foreign-task", true).taskId, item.taskId);
    // Confirm only the original transferred FD close, then ask the actual owner to settle.
    const readFailures = await h.own(item.actor.readResources.settle(item.actor, new Set()));
    assert.equal(readFailures.length, 0);
    item.actor.readResources.assertSettled(item.actor);
    const toolFDs = [...h.state.originalFDs.values()].filter(
      (value) => value.taskId === item.taskId,
    );
    assert.equal(toolFDs.length, 1);
    assert.equal(toolFDs[0].closed, true);
    assert.equal(toolFDs[0].closes.length, 2);
    assert.equal(h.state.taskOwner.settleResources().length, 0);
    await originalDone;
    assert.equal(item.owner.done, originalDone);
    assert.equal(item.physical(), true);
    assert.equal(h.state.taskOwner.capture(item.taskId), undefined);
    assert.equal(h.registry.get(item.actor.id), undefined);
    assert.equal(scope.check(workspaceRoot, [], "foreign-task", true), undefined);
    assert.deepEqual(plain(h.bus.executionSnapshot(item.taskId)), peerBefore);
    assert.deepEqual(plain(runtime.budgetOwner.peek(rootId)), budgetBefore);
    assert.equal(retireCalls, 0);
    const original = h.bus.delegationHistory(item.taskId);
    assert.equal(original.retirement, undefined);
    const retirement = h.state.retirements.get(item.taskId);
    assert.ok(retirement);
    assert.throws(
      () => retirement.qualification(item.taskId, original),
      /缺原owner.done与完整工具轨迹收据/u,
    );
    assert.equal(h.state.projectReads, beforeReads);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.failures, 0);
    assert.equal(h.state.completes, 0);
    assert.equal(antibodyCalls(h), 0);
    assert.equal(parent.physical, false);
    assert.equal(parent.modelCalls, 0);
    assert.equal(parent.streamCalls, 0);
    const originalSetup = h.state.taskSetups.get(item.taskId);
    assert.equal(originalSetup.settled.status, "rejected");
    runtime.stop();
    h.releaseParent(runtime);
    const reported = await outcome(h.own(runtime.drain()));
    assert.equal(reported.ok, false);
    assert.equal(reported.error.errors.length, 1);
    assert.equal(reported.error.errors[0], originalSetup.settled.error);
    assert.ok(contains(reported.error, item.read));
    assert.ok(contains(reported.error, item.close));
    const parentResult = await outcome(parent.submission);
    assert.equal(parentResult.ok, false);
    assert.ok(contains(parentResult.error, parent.original.execution.signal.reason));
    await parent.original.done;
    await parent.node.done;
    assert.equal(parent.returned, true);
    assert.equal(parent.physical, true);
    assert.equal(parent.submissionDone, true);
    assert.equal(parent.gate.releases, 1);
    assert.equal(parent.modelCalls, 0);
    assert.equal(parent.streamCalls, 0);
    // Existing using/close must confirm the remaining original drain before closing audit/DB.
  });
});

for (const kind of ["pass", "fail", "cancel"]) {
  test("DDD20 S2a reviewSession: " + kind, async () => {
    await using(async (h) => {
      await h.runtime();
      const actor = h.worker(),
        controller = new AbortController(),
        review = h.review(),
        timersBefore = new Set(h.state.timers),
        current = h.active(actor, controller.signal);
      let soldier,
        operation,
        observed,
        bodyError,
        wait,
        stopAttempted = false;
      const cleanupErrors = [];
      try {
        const renewals = [...h.state.timers].filter((timer) => !timersBefore.has(timer));
        assert.equal(renewals.length, 1);
        const renewal = renewals[0];
        assert.equal(renewal.milliseconds, 30_000);
        const before = h.project("old.txt", "原始正文\n"),
          after = h.project("a.txt", "真实新正文\n");
        actor.takeChanged = () => new Map([[after, { backupPath: before }]]);
        const report = {
          verdict: kind === "fail" ? "fail" : "pass",
          findings:
            kind === "fail"
              ? [
                  {
                    severity: "critical",
                    file: "a.txt",
                    line: 1,
                    description: "完整实际审查原因",
                    suggestion: "保留原建议",
                  },
                ]
              : [],
        };
        const entered = Promise.withResolvers(),
          original = new Error("审查等待时取消原监督者");
        wait = kind === "cancel" ? h.gate() : undefined;
        const statusBefore = h.bus.taskGet(current.taskId).task.status,
          acceptanceBefore = h.bus.taskGet(current.taskId).task.acceptanceMet;
        h.state.modelPlans.push(async (request) => {
          assert.equal(request.tools.length, 0);
          assert.equal(request.messages.length, 2);
          const card = h.bus.taskGet(current.taskId).task;
          assert.equal(card.status, statusBefore);
          assert.equal(
            request.messages[1].content,
            `任务卡：\n标题：${card.title}\n验收：${card.acceptance}\n\n代码变更：\n--- a.txt ---\n- 原始正文\n+ 真实新正文`,
          );
          const soldiers = h.registry.list().filter((handle) => handle.caste === "soldier");
          assert.equal(soldiers.length, 1);
          soldier = soldiers[0];
          entered.resolve();
          if (wait !== undefined) await wait.wait;
          return h.result(JSON.stringify(report));
        });
        operation = h.own(
          review.reviewSession(
            current.taskId,
            workspaceRoot,
            actor,
            current.execution,
            current.generation,
          ),
        );
        if (kind === "cancel") {
          await Promise.race([
            entered.promise,
            operation.then(() => {
              throw new Error("Original review returned before its accepted model gate");
            }),
          ]);
          assert.equal(h.registry.get(soldier.id), soldier);
          const leaseBefore = h.bus.taskGet(current.taskId).lease,
            renewalsBefore = h.state.renewals;
          current.execution.assertCurrent();
          renewal.callback(); // Only the timer acquired by this exact h.active call.
          assert.equal(h.state.renewals, renewalsBefore + 1);
          assert.equal(h.bus.taskGet(current.taskId).lease.agentId, leaseBefore.agentId);
          assert.equal(h.bus.taskGet(current.taskId).lease.generation, leaseBefore.generation);
          controller.abort(original);
          stopAttempted = true;
          review.stop();
          assert.equal(
            h.registry.get(soldier.id),
            soldier,
            "Review.stop requests abort; its original operation finally unregisters",
          );
          wait.release();
        }
        observed = await outcome(operation);
        assert.equal(observed.ok, kind === "pass");
        assert.ok(soldier);
        assert.equal(h.registry.get(soldier.id), undefined);
        if (kind === "cancel") {
          assert.ok(contains(observed.error, original));
          assert.equal(h.state.deposits.length, 0);
          assert.ok(!evidence(h, current.taskId).some((text) => text.includes('"verdict":"pass"')));
        } else {
          if (kind === "fail") assert.match(observed.error.message, /兵蚁审查阻断/u);
          assert.ok(
            evidence(h, current.taskId).some((text) => text.includes(JSON.stringify(report))),
          );
          assert.deepEqual(h.state.deposits, [
            {
              taskId: current.taskId,
              agentId: actor.id,
              generation: current.generation,
              type: kind === "pass" ? "success" : "alarm",
              amount: kind === "pass" ? 3 : 8,
            },
          ]);
        }
        assert.ok(
          h.state.events.some(
            (event) =>
              event.op === "registry-release" &&
              event.id === soldier.id &&
              event.reason ===
                (kind === "cancel" ? "shutdown" : kind === "pass" ? "completed" : "failed"),
          ),
        );
        assert.equal(h.state.modelCalls, 1);
        assert.equal(h.state.events.filter((event) => event.op === "external-deposit").length, 0);
        assert.equal(statusBefore, "claimed");
        assert.equal(
          h.bus.taskGet(current.taskId).task.status,
          kind === "cancel" ? statusBefore : "running",
        );
        if (kind !== "cancel") current.execution.assertCurrent();
        assert.equal(acceptanceBefore, false);
        assert.equal(h.bus.taskGet(current.taskId).task.acceptanceMet, acceptanceBefore);
        assert.equal(h.state.completes, 0);
        assert.equal(h.state.outside, 0);
      } catch (error) {
        bodyError = error;
      } finally {
        if (!stopAttempted) {
          try {
            stopAttempted = true;
            review.stop();
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
        if (wait !== undefined && wait.releases === 0) {
          try {
            wait.release(); // Only this already accepted RAM model barrier.
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
        if (operation !== undefined) {
          const returned = await outcome(operation);
          if (
            !returned.ok &&
            returned.error !== bodyError &&
            (bodyError !== undefined || observed?.error !== returned.error)
          )
            cleanupErrors.push(returned.error);
        }
        try {
          assert.equal(h.registry.list().filter((handle) => handle.caste === "soldier").length, 0);
          current.execution.close(); // Caller owns only this lease, after its original review settled.
          assert.equal(current.execution.signal.aborted, true);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      const failures = [...(bodyError === undefined ? [] : [bodyError]), ...cleanupErrors];
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(
          failures,
          "Original S2a review and caller resource settlement failed",
          {
            cause: failures[0],
          },
        );
    });
  });
}

// Answer-capable entries only; original worker-child workspace/result C remain unmaintained.
function answerFacts(h, taskId) {
  const facts = [],
    chunks = new Map();
  for (const text of evidence(h, taskId)) {
    let item;
    try {
      item = JSON.parse(text);
    } catch {
      continue;
    }
    if (item?.source !== "scout-evidence-chunk") {
      facts.push(item);
      continue;
    }
    assert.equal(item.version, 1);
    assert.match(item.factId, /^[0-9a-f-]{36}$/u);
    assert.ok(Buffer.byteLength(text, "utf8") <= 512 * 1024);
    assert.ok(Number.isSafeInteger(item.offset) && item.offset >= 0);
    assert.ok(Number.isSafeInteger(item.totalCodeUnits) && item.totalCodeUnits > 0);
    assert.equal(typeof item.text, "string");
    const fact = chunks.get(item.factId) ?? { text: "", total: item.totalCodeUnits };
    assert.equal(item.totalCodeUnits, fact.total);
    assert.equal(item.offset, fact.text.length, "Original chunks must remain contiguous");
    fact.text += item.text;
    assert.ok(fact.text.length <= fact.total);
    chunks.set(item.factId, fact);
  }
  for (const fact of chunks.values()) {
    assert.equal(fact.text.length, fact.total, "Partial evidence is not a returned fact");
    facts.push(JSON.parse(fact.text));
  }
  return facts;
}
for (const entrypoint of ["runHunt", "runWorkerHunt", "child"]) {
  for (const kind of ["answer", "exhausted", "error"]) {
    test("DDD20 S2a result A: " + entrypoint + " " + kind, async () => {
      await using(async (h) => {
        const fullAnswer =
          entrypoint === "runHunt" && kind === "answer"
            ? "完整回答：" + '中文\\"\n😀'.repeat(40_000) + "：完整末尾"
            : "完整回答：" + "可核对的原文内容".repeat(1100) + "：完整末尾";
        const original = new Error("真实普通模型失败，不能被误称正常返回");
        const card =
          entrypoint === "child"
            ? undefined
            : h.bus.submit({
                title: "真实有限围猎结果",
                acceptance: "仅已有宿主回执可完成",
              });
        const large = entrypoint === "runHunt" && kind === "answer";
        const runtime = await h.runtime({
          mode: "plan",
          ...(large
            ? {
                answerHistory: { taskId: card.id, reply: fullAnswer },
              }
            : {}),
        });
        if (kind === "exhausted") {
          const path = h.project("a.txt", "有界读取后耗尽\n");
          h.completeTool("read_file", { path });
        } else
          h.state.modelPlans.push(async () => {
            if (kind === "error") throw original;
            return h.result(fullAnswer);
          });
        let completionCalls = 0,
          completion;
        if (kind === "answer") {
          const complete = h.bus.complete;
          h.bus.complete = function (...args) {
            const returned = complete.apply(this, args);
            if (++completionCalls === 1) completion = args;
            return returned;
          };
        }
        let parent, taskId, parentCeiling, queuedClaim;
        if (entrypoint === "child") {
          parent = await h.createParent(runtime);
          parentCeiling = runtime.sessions.permissionModeForTask(parent.taskId);
          const fromSeq = h.bus.lastSeq() + 1;
          const handle = await runtime.approvals.run("owned-fixture-connection", () =>
            runtime.spawnSubtask({
              parentTaskId: parent.taskId,
              parentSignal: parent.original.execution.signal,
              workspaceRoot,
              task: "真实有限子任务",
              caste: "scout",
              kind: "code",
              files: kind === "exhausted" ? ["a.txt"] : [],
              turns: 1,
            }),
          );
          taskId = handle.taskId;
          if (handle.decision === "queue") {
            assert.equal(handle.reason, "刺激值 5 未达阈值 6");
            assert.ok(taskId);
            let resolveClaim, watchdog;
            const claimed = new Promise((resolve) => {
              resolveClaim = resolve;
            });
            const observe = (event) => {
              if (event.kind === "lease/claimed" && event.taskId === taskId) resolveClaim(event);
            };
            const subscription = h.bus.subscribe(fromSeq, observe);
            try {
              for (const event of subscription.replay) observe(event);
              queuedClaim = await Promise.race([
                claimed,
                new Promise((_, reject) => {
                  watchdog = setTimeout(
                    () => reject(new Error("原子任务在20秒内未从阈值队列取得原执行租约")),
                    20_000,
                  );
                }),
              ]);
            } finally {
              clearTimeout(watchdog);
              subscription.unsubscribe();
            }
          } else assert.equal(handle.decision, "dispatch", handle.reason);
          assert.equal(parent.physical, false);
        } else {
          taskId = card.id;
          const plan =
            entrypoint === "runWorkerHunt"
              ? h.state.HuntAcceptedTaskPlan.accept(
                  {
                    title: card.title,
                    real: true,
                    cwd: workspaceRoot,
                    deliverable: "answer",
                  },
                  "plan",
                )
              : undefined;
          runtime.approvals.run("owned-fixture-connection", () => {
            if (entrypoint === "runWorkerHunt")
              runtime.runWorkerHunt(taskId, workspaceRoot, false, plan);
            else runtime.runHunt(taskId, workspaceRoot);
          });
        }
        const observed = h.state.taskSetups.get(taskId),
          record = observed?.record;
        assert.ok(record && observed.promise);
        assert.equal(h.state.taskOwner.capture(taskId), record);
        if (queuedClaim !== undefined) {
          assert.equal(queuedClaim.taskId, taskId);
          assert.equal(queuedClaim.rootTaskId, h.bus.taskGet(taskId).task.rootTaskId);
          assert.equal(queuedClaim.agentId, record.identity.agentId);
          assert.equal(queuedClaim.generation, record.identity.generation);
        }
        const setup = await outcome(observed.promise);
        await record.businessDone;
        if (entrypoint !== "child") {
          const drained = await outcome(h.own(runtime.drain()));
          if (!drained.ok) {
            if (!setup.ok)
              throw new AggregateError(
                [setup.error, drained.error],
                "Root setup and drain failed",
                {
                  cause: setup.error,
                },
              );
            throw drained.error;
          }
          if (kind === "answer" && !setup.ok) throw setup.error;
        } else if (kind === "answer" && !setup.ok) throw setup.error;
        assert.equal(record.returned, true);
        assert.equal(observed.record, record);
        assert.equal(observed.settled.status, kind === "answer" ? "fulfilled" : "rejected");
        assert.equal(setup.ok, kind === "answer");
        if (!setup.ok) assert.equal(setup.error, observed.settled.error);
        await record.done;
        assert.equal(h.state.taskOwner.capture(taskId), undefined);
        const actual = h.state.workerByTask.get(taskId);
        assert.ok(actual);
        const { actor, deps, execution } = actual;
        const start = h.state.events.find(
          (event) => event.op === "run-task" && event.taskId === taskId,
        );
        assert.equal(actor.id, deps.id);
        assert.equal(deps.caste, entrypoint === "runWorkerHunt" ? "worker" : "scout");
        assert.equal(start.id, actor.id);
        assert.equal(start.execution, execution);
        assert.equal(execution.taskId, taskId);
        assert.equal(record.execution, execution);
        assert.equal(record.antId, actor.id);
        assert.equal(record.identity.agentId, actor.id);
        assert.equal(record.identity.generation, 1);
        assert.equal(deps.getMode(), parent === undefined ? "plan" : parentCeiling);
        if (parent !== undefined) assert.equal(record.huntPlan.permissionCeiling, parentCeiling);
        assert.equal(deps.proxyEnv, h.proxyEnv);
        assert.equal(deps.approvalHandler, runtime.requestApproval);
        assert.ok(deps.readResources && deps.writeScope);
        assert.equal(h.registry.get(actor.id), undefined);
        assert.equal(h.state.modelCalls, 1);
        assert.equal(h.state.outside, 0);
        const facts = answerFacts(h, taskId),
          results = facts.filter((item) => item?.source === "worker-task-result"),
          deliveries = facts.filter((item) => item?.source === "hunt-delivery-confirmed"),
          result = h.state.taskResults.find((item) => item.taskId === taskId)?.result;
        if (kind === "error") {
          assert.equal(h.state.taskErrors.find((item) => item.taskId === taskId).error, original);
          assert.ok(contains(setup.error, original));
          assert.equal(results.length, 0);
          assert.equal(result, undefined);
          assert.ok(evidence(h, taskId).some((text) => text.includes(original.message)));
        } else {
          assert.equal(results.length, 1);
          const fact = results[0];
          assert.equal(fact.version, 1);
          assert.equal(fact.agentId, actor.id);
          assert.equal(fact.generation, record.identity.generation);
          assert.equal(fact.kind, kind);
          assert.equal(result.kind, kind);
          assert.equal(fact.hadToolActivity, kind === "exhausted");
          if (kind === "answer") {
            assert.equal(fact.reply, fullAnswer);
            assert.equal(result.reply, fullAnswer);
            if (large) {
              const parts = evidence(h, taskId)
                .map((text) => {
                  try {
                    return JSON.parse(text);
                  } catch {
                    return undefined;
                  }
                })
                .filter((item) => item?.source === "scout-evidence-chunk");
              assert.ok(parts.length > 1);
              assert.ok(Buffer.byteLength(JSON.stringify(fact), "utf8") > 512 * 1024);
              assert.equal(new Set(parts.map((item) => item.factId)).size, 1);
              const allocations = h.state.events.filter((event) => event.op === "history-buffer");
              assert.ok(allocations.length > 0);
              for (const { original, size, limit } of allocations) {
                assert.equal(h.state.originalFDs.get(original.handle), original);
                assert.ok(size > 512 * 1024 && size <= limit && limit <= 8 * 1024 * 1024);
                assert.equal(h.state.files.get(original.name), original.cell);
                assert.equal(original.closed, true);
                assert.equal(original.closes.length, 1);
                const reads = h.state.events.filter(
                  (event) => event.op === "read" && event.name === original.name,
                );
                assert.ok(reads.length > 0);
                assert.ok(reads.every((event) => event.length <= 64 * 1024));
              }
              const segmentRoot = path.join(dir, "task-history", ".segments", taskId),
                rawNames = [...new Set(allocations.map((event) => event.original.name))].filter(
                  (name) => path.dirname(name) === segmentRoot && name.endsWith(".jsonl"),
                );
              assert.ok(rawNames.length > 0);
              const assistants = [];
              for (const name of rawNames) {
                const raw = h.state.files.get(name).bytes;
                for (const line of raw.toString("utf8").trimEnd().split("\n")) {
                  const row = JSON.parse(line);
                  if (row.role === "assistant") assistants.push(row);
                }
                const intentDir = path.join(segmentRoot, ".writes", path.basename(name, ".jsonl"));
                const intents = [...h.state.files].filter(
                  ([filename]) =>
                    path.dirname(filename) === intentDir && filename.endsWith(".json"),
                );
                assert.ok(intents.length > 0);
                for (const [filename, cell] of intents) {
                  const batch = JSON.parse(cell.bytes.toString("utf8")),
                    payload = Buffer.from(batch.payload);
                  assert.equal(createHash("sha256").update(payload).digest("hex"), batch.hash);
                  assert.ok(
                    raw.subarray(batch.offset, batch.offset + payload.length).equals(payload),
                  );
                  const done = JSON.parse(
                    h.state.files.get(filename.replace(/\.json$/u, ".done")).bytes.toString("utf8"),
                  );
                  assert.equal(done.batchId, batch.batchId);
                  assert.equal(done.hash, batch.hash);
                }
              }
              assert.equal(assistants.length, 1);
              const assistant = assistants[0];
              assert.equal(assistant.source, "worker-task-history");
              assert.equal(assistant.taskId, taskId);
              assert.equal(assistant.rootTaskId, taskId);
              assert.equal(assistant.agentId, actor.id);
              assert.equal(assistant.generation, record.identity.generation);
              assert.equal(assistant.content, fullAnswer);
              assert.equal(assistant.envelope.message.content, fullAnswer);
              assert.equal(assistant.message.content, fullAnswer);
            }
          } else {
            assert.equal(fact.reason, result.reason);
            assert.match(fact.reason, /最大轮次/u);
            assert.equal(setup.error.message, fact.reason);
            const fds = [...h.state.originalFDs.values()].filter((fd) => fd.taskId === taskId);
            assert.equal(fds.length, 1);
            assert.equal(fds[0].closed, true);
            assert.equal(fds[0].closes.length, 1);
            const target = [...h.state.toolFiles].find(([, owner]) => owner.taskId === taskId)[0];
            assert.equal(
              h.state.events
                .filter((event) => event.op === "read" && event.name === target)
                .reduce((count, event) => count + event.count, 0),
              Buffer.byteLength("有界读取后耗尽\n"),
            );
          }
        }
        const terminal = h.bus.taskGet(taskId).task;
        assert.equal(terminal.status, kind === "answer" ? "completed" : "failed");
        assert.equal(h.state.completes, kind === "answer" ? 1 : 0);
        assert.equal(deliveries.length, kind === "answer" ? 1 : 0);
        if (kind === "answer") {
          const delivery = deliveries[0];
          assert.equal(completionCalls, 1);
          assert.ok(completion);
          assert.equal(completion.length, 4);
          assert.deepEqual(completion.slice(0, 3), [taskId, actor.id, record.identity.generation]);
          assert.equal(typeof completion[3], "string");
          assert.ok(Buffer.byteLength(completion[3], "utf8") <= 512 * 1024);
          const complete = JSON.parse(completion[3]);
          assert.equal(terminal.acceptanceMet, true);
          assert.equal(delivery.version, 1);
          assert.equal(delivery.taskId, taskId);
          assert.equal(delivery.rootTaskId, terminal.rootTaskId);
          assert.equal(delivery.parentTaskId, parent?.taskId ?? null);
          assert.equal(delivery.agentId, record.identity.agentId);
          assert.equal(delivery.generation, record.identity.generation);
          assert.equal(delivery.deliverable, "answer");
          assert.equal(delivery.validation, "actual-safe-answer");
          assert.match(delivery.candidateSHA256, /^[0-9a-f]{64}$/u);
          assert.match(delivery.checkPlanSHA256, /^[0-9a-f]{64}$/u);
          assert.equal(complete.source, "hunt-delivery-confirmed");
          assert.equal(complete.artifactId, delivery.artifactId);
          assert.equal(complete.candidateSHA256, delivery.candidateSHA256);
          assert.equal(complete.checkPlanSHA256, delivery.checkPlanSHA256);
          assert.equal(complete.deliverable, "answer");
          assert.equal(delivery.activity.approvalDenied, false);
          assert.equal(delivery.activity.effects.length, 0);
          assert.equal(delivery.activity.failedEffects, 0);
          assert.equal(delivery.activity.unknownEffects, 0);
          assert.equal(delivery.activity.unclassifiedCalls, 0);
        }
        assert.throws(() => execution.assertCurrent());
        runtime.stop();
        if (parent !== undefined) h.releaseParent(runtime);
        const drained = await outcome(h.own(runtime.drain()));
        if (!drained.ok) throw drained.error;
        if (parent !== undefined) {
          const submitted = await outcome(parent.submission);
          assert.equal(submitted.ok, false);
          assert.ok(contains(submitted.error, parent.original.execution.signal.reason));
          await parent.original.done;
          await parent.node.done;
          assert.equal(parent.returned, true);
          assert.equal(parent.physical, true);
          assert.equal(parent.submissionDone, true);
          assert.equal(parent.gate.releases, 1);
          assert.equal(parent.modelCalls, 0);
          assert.equal(parent.streamCalls, 0);
        }
      });
    });
  }
}
test("DDD20 S2a result A: registry rejection", async () => {
  await using(async (h) => {
    const runtime = await h.runtime({ mode: "plan" }),
      original = new Error("固定注册拒绝"),
      card = h.bus.submit({ title: "真实有限围猎结果", acceptance: "仅已有宿主回执可完成" });
    h.state.registryFailure = original;
    runtime.approvals.run("owned-fixture-connection", () =>
      runtime.runHunt(card.id, workspaceRoot),
    );
    const observed = h.state.taskSetups.get(card.id),
      record = observed?.record;
    assert.ok(record && observed.promise);
    const setup = await outcome(observed.promise);
    assert.equal(setup.ok, false);
    assert.equal(setup.error, original);
    await record.businessDone;
    await record.done;
    assert.equal(record.returned, true);
    assert.equal(record.startup.failure, original);
    assert.equal(record.startup.factConfirmed, true);
    assert.equal(record.startup.terminal, "confirmed");
    assert.equal(record.identity, undefined);
    assert.equal(h.bus.taskGet(card.id).task.status, "cancelled");
    assert.equal(h.state.taskOwner.capture(card.id), undefined);
    assert.equal(h.state.runtimeWorkers.length, 0);
    assert.equal(h.state.modelCalls, 0);
    assert.equal(h.state.completes, 0);
    assert.equal(
      answerFacts(h, card.id).filter((item) => item?.source === "worker-task-result").length,
      0,
    );
    assert.equal(
      answerFacts(h, card.id).filter((item) => item?.source === "hunt-delivery-confirmed").length,
      0,
    );
    runtime.stop();
    await h.own(runtime.drain());
  });
});

test("DDD29 readonly delegation: file hints remain read-only", async () => {
  await using(async (h) => {
    const file = h.project("a.txt", "只读提示仍是原始文件\n");
    const runtime = await h.runtime();
    const { createWriteDomain, resolveWriteTargets } = h.state.writeDomain;
    const { originalDelegationSchema } = h.state.delegationFacts;
    const domain = createWriteDomain(workspaceRoot, ["a.txt"], "scout");
    assert.equal(domain.kind, "read-only");
    assert.equal(domain.targets.length, 0);
    assert.equal(domain.root.path, workspaceRoot);
    assert.equal(Object.isFrozen(domain), true);
    assert.equal(Object.isFrozen(domain.targets), true);
    // These are serializable schema fields, never a parent, lease or execution issuer.
    const parsed = originalDelegationSchema.parse({
      version: 1,
      intentId: "10000000-0000-4000-8000-000000000001",
      parentTaskId: "schema-only-parent",
      parentAgentId: "schema-only-agent",
      parentGeneration: 1,
      task: "保留真实文件读提示，不能取得写权限",
      caste: "scout",
      kind: "search",
      turns: 1,
      workspaceRoot,
      files: ["a.txt"],
      writeDomain: plain(domain),
      permissionCeiling: "confirm",
    });
    assert.deepEqual(plain(parsed.files), ["a.txt"]);
    assert.deepEqual(plain(parsed.writeDomain), plain(domain));
    assert.throws(
      () => resolveWriteTargets(domain, domain.root, ["a.txt"]),
      /声明只读，不能写入文件/u,
    );
    const worker = createWriteDomain(workspaceRoot, ["a.txt"], "worker");
    assert.equal(worker.kind, "files");
    assert.equal(worker.targets.length, 1);
    assert.equal(worker.targets[0].path, file);
    assert.throws(() => createWriteDomain(workspaceRoot, [""], "scout"), /路径为空/u);
    assert.throws(
      () => createWriteDomain(workspaceRoot, ["../outside.txt"], "scout"),
      /越出逻辑工作区/u,
    );
    assert.throws(
      () => createWriteDomain(workspaceRoot, Array(129).fill("a.txt"), "scout"),
      /超过128项/u,
    );
    assert.equal(h.state.runtimeWorkers.length, 0);
    assert.equal(h.state.modelCalls, 0);
    assert.equal(h.state.leases.size, 0);
    assert.equal(h.state.completes, 0);
    assert.equal(h.state.outside, 0);
    assert.equal(runtime.hasActiveWork(), false);
  });
});

// Original worker-child outcomes use the default workspace plan and explicit trusted checks.
for (const kind of ["exhausted", "error"]) {
  test("DDD20 S2a result A workspace child: " + kind, async () => {
    await using(async (h) => {
      const content = "有界读取后耗尽\n",
        target = h.project("a.txt", content),
        original = new Error("真实普通模型失败，不能被误称正常返回"),
        runtime = await h.runtime({ mode: "plan" });
      if (kind === "exhausted") h.completeTool("read_file", { path: target });
      else
        h.state.modelPlans.push(async () => {
          throw original;
        });
      const taskId = await dispatched(h, runtime, "child"),
        parent = h.state.parents.get(runtime),
        observed = h.state.taskSetups.get(taskId),
        record = observed?.record;
      assert.ok(parent?.original && record && observed.promise);
      assert.equal(parent.physical, false);
      assert.equal(h.state.taskOwner.capture(taskId), record);
      const setup = await outcome(observed.promise);
      await record.businessDone;
      assert.equal(setup.ok, false);
      assert.equal(observed.settled.status, "rejected");
      assert.equal(observed.settled.error, setup.error);
      assert.equal(record.returned, true);
      await record.done;
      assert.equal(h.state.taskOwner.capture(taskId), undefined);
      const actual = h.state.workerByTask.get(taskId);
      assert.ok(actual);
      const { actor, deps, execution } = actual,
        start = h.state.events.find((event) => event.op === "run-task" && event.taskId === taskId),
        terminal = h.bus.taskGet(taskId).task,
        parentCeiling = runtime.sessions.permissionModeForTask(parent.taskId);
      assert.equal(deps.caste, "worker");
      assert.equal(actor.id, deps.id);
      assert.equal(start.id, actor.id);
      assert.equal(start.execution, execution);
      assert.equal(record.execution, execution);
      assert.equal(execution.taskId, taskId);
      assert.equal(record.antId, actor.id);
      assert.equal(record.identity.agentId, actor.id);
      assert.equal(record.identity.generation, 1);
      assert.equal(record.huntPlan.deliverable, "workspace");
      assert.deepEqual(plain(record.huntPlan.checkIds), ["owned-read"]);
      assert.equal(record.huntPlan.permissionCeiling, parentCeiling);
      assert.equal(deps.getMode(), parentCeiling);
      assert.equal(deps.proxyEnv, h.proxyEnv);
      assert.equal(deps.approvalHandler, runtime.requestApproval);
      assert.ok(deps.readResources && deps.writeScope);
      assert.notEqual(deps.workspaceRoot, workspaceRoot);
      assert.equal(terminal.parentTaskId, parent.taskId);
      assert.equal(terminal.rootTaskId, h.bus.taskGet(parent.taskId).task.rootTaskId);
      const plans = [...h.state.files]
        .filter(([name]) => path.basename(name) === "frozen-plan.json")
        .map(([, cell]) => JSON.parse(cell.bytes.toString("utf8")))
        .filter((plan) => plan.identity.taskId === taskId);
      assert.equal(plans.length, 1);
      const plan = plans[0];
      assert.equal(plan.version, 1);
      assert.equal(plan.source, "trusted-user-config");
      assert.equal(plan.identity.taskId, taskId);
      assert.equal(plan.identity.agentId, actor.id);
      assert.equal(plan.identity.generation, record.identity.generation);
      assert.equal(plan.artifactId, record.artifact.retained.artifactId);
      assert.equal(plan.semanticRoot, workspaceRoot);
      assert.equal(plan.baselineExecutionRoot, deps.workspaceRoot);
      assert.deepEqual(
        plan.checks.map((check) => check.definition.id),
        ["owned-read"],
      );
      assert.equal(plan.missingReason, null);
      const facts = answerFacts(h, taskId),
        results = facts.filter((fact) => fact?.source === "worker-task-result"),
        result = h.state.taskResults.find((entry) => entry.taskId === taskId)?.result;
      assert.equal(h.state.modelCalls, 1);
      if (kind === "error") {
        assert.equal(h.state.taskErrors.find((entry) => entry.taskId === taskId).error, original);
        assert.ok(contains(setup.error, original));
        assert.equal(results.length, 0);
        assert.equal(result, undefined);
        assert.ok(evidence(h, taskId).some((text) => text.includes(original.message)));
      } else {
        assert.equal(results.length, 1);
        assert.equal(results[0].agentId, actor.id);
        assert.equal(results[0].generation, record.identity.generation);
        assert.equal(results[0].kind, "exhausted");
        assert.equal(results[0].hadToolActivity, true);
        assert.equal(result.kind, "exhausted");
        assert.equal(results[0].reason, result.reason);
        assert.match(result.reason, /最大轮次/u);
        assert.equal(setup.error.message, result.reason);
        const toolTarget = path.join(deps.workspaceRoot, "a.txt"),
          tool = h.state.toolFiles.get(toolTarget),
          fds = [...h.state.originalFDs.values()].filter(
            (fd) => fd.taskId === taskId && fd.name === toolTarget,
          );
        assert.equal(tool.taskId, taskId);
        assert.equal(fds.length, 1);
        assert.equal(fds[0].closed, true);
        assert.equal(fds[0].closes.length, 1);
        assert.equal(h.state.files.get(toolTarget), fds[0].cell);
        assert.equal(
          h.state.events
            .filter((event) => event.op === "read" && event.name === toolTarget)
            .reduce((count, event) => count + event.count, 0),
          Buffer.byteLength(content),
        );
      }
      assert.equal(terminal.status, "failed");
      assert.equal(h.state.completes, 0);
      assert.equal(
        facts.some((fact) => fact?.kind === "hunt-check-certificate"),
        false,
      );
      assert.equal(
        facts.some((fact) => fact?.source === "hunt-delivery-confirmed"),
        false,
      );
      assert.equal(h.state.commands.length, 0);
      assert.equal(h.state.outside, 0);
      assert.equal(h.state.danger, 0);
      assert.equal(h.registry.get(actor.id), undefined);
      assert.throws(() => execution.assertCurrent());
      runtime.stop();
      h.releaseParent(runtime);
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) throw drained.error;
      const submitted = await outcome(parent.submission);
      assert.equal(submitted.ok, false);
      assert.ok(contains(submitted.error, parent.original.execution.signal.reason));
      await parent.original.done;
      await parent.node.done;
      assert.equal(parent.returned, true);
      assert.equal(parent.physical, true);
      assert.equal(parent.submissionDone, true);
      assert.equal(parent.gate.releases, 1);
      assert.equal(parent.modelCalls, 0);
      assert.equal(parent.streamCalls, 0);
    });
  });
}

// An old acceptance marker or a model review pass cannot replace selected host checks.
for (const acceptance of ["missing", "previous-generation"]) {
  test("DDD20 S2a result C mandatory checks: " + acceptance, async () => {
    await using(async (h) => {
      h.project("a.txt", "保留真实基线文件\n");
      const runtime = await h.runtime(),
        card = h.bus.submit({ title: "必须消费已有验收", acceptance: "无验证器不得成功" }),
        reply = "已有回答必须完整保留；并未取得本代宿主验证",
        expectedGeneration = acceptance === "missing" ? 1 : 2;
      let oldAlarm, diff, head, tail;
      if (acceptance === "previous-generation") {
        const old = h.bus.claim(card.id, "old-owner");
        h.bus.setAcceptance(card.id, "old-owner", old.generation, "上一世代真实回执");
        oldAlarm = h.bus.deposit(
          card.id,
          "old-owner",
          old.generation,
          "alarm",
          1,
          "阻止旧release完成",
        );
        h.bus.release(card.id, "old-owner", old.generation);
        const previous = h.bus.taskGet(card.id);
        assert.equal(previous.task.status, "pending");
        assert.equal(previous.task.acceptanceMet, true);
        assert.equal(previous.lease, undefined);
      }
      h.state.modelPlans.push(async () => {
        const current = h.bus.taskGet(card.id);
        assert.equal(current.lease.generation, expectedGeneration);
        assert.equal(current.task.acceptanceMet, false);
        if (oldAlarm !== undefined) {
          h.bus.resolveAlarm(oldAlarm.id, current.lease.agentId, current.lease.generation);
          const resolved = h.bus.taskGet(card.id);
          assert.ok(
            resolved.signals.find((signal) => signal.id === oldAlarm.id).resolved !== undefined,
          );
          assert.equal(resolved.task.acceptanceMet, false);
        }
        return h.result(reply);
      });
      h.state.modelPlans.push(async (request) => {
        assert.equal(request.tools.length, 0);
        assert.equal(request.messages.length, 2);
        const prefix = "代码变更：\n",
          content = request.messages[1].content,
          at = content.indexOf(prefix);
        assert.ok(at >= 0);
        diff = content.slice(at + prefix.length);
        const sections = diff.split("\n\n");
        head = JSON.parse(sections[0]);
        tail = JSON.parse(sections.at(-1));
        assert.equal(head.source, "complete-host-candidate-diff");
        assert.equal(head.identity.taskId, card.id);
        assert.equal(head.identity.generation, expectedGeneration);
        assert.equal(head.complete, true);
        assert.ok(head.totalBeforeEntries >= 1 && head.totalCandidateEntries >= 1);
        assert.equal(tail.complete, true);
        assert.equal(tail.truncated, false);
        assert.deepEqual(tail.changedPaths, []);
        return h.result('{"verdict":"pass","findings":[]}');
      });
      runtime.approvals.run("owned-fixture-connection", () =>
        runtime.runWorkerHunt(card.id, workspaceRoot),
      );
      const observed = h.state.taskSetups.get(card.id),
        record = observed?.record;
      assert.ok(record && observed.promise);
      assert.equal(h.state.taskOwner.capture(card.id), record);
      const setup = await outcome(observed.promise);
      await record.businessDone;
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) {
        if (!setup.ok)
          throw new AggregateError([setup.error, drained.error], "Root setup and drain failed", {
            cause: setup.error,
          });
        throw drained.error;
      }
      assert.equal(setup.ok, false);
      assert.equal(observed.settled.error, setup.error);
      assert.equal(record.returned, true);
      await record.done;
      assert.equal(h.state.taskOwner.capture(card.id), undefined);
      const actual = h.state.workerByTask.get(card.id);
      assert.ok(actual && head && tail);
      const { actor, deps, execution } = actual,
        terminal = h.bus.taskGet(card.id).task,
        facts = answerFacts(h, card.id),
        results = facts.filter((fact) => fact?.source === "worker-task-result");
      assert.equal(deps.caste, "worker");
      assert.equal(record.huntPlan, undefined);
      assert.equal(record.execution, execution);
      assert.equal(execution.taskId, card.id);
      assert.equal(record.identity.agentId, actor.id);
      assert.equal(record.identity.generation, expectedGeneration);
      assert.notEqual(deps.workspaceRoot, workspaceRoot);
      assert.equal(head.identity.agentId, actor.id);
      assert.equal(head.identity.rootTaskId, card.id);
      assert.equal(head.identity.parentTaskId, null);
      assert.equal(head.artifactId, record.artifact.retained.artifactId);
      const plans = [...h.state.files]
        .filter(([name]) => path.basename(name) === "frozen-plan.json")
        .map(([, cell]) => JSON.parse(cell.bytes.toString("utf8")))
        .filter((plan) => plan.identity.taskId === card.id);
      assert.equal(plans.length, 1);
      const plan = plans[0];
      assert.deepEqual(plan.identity, head.identity);
      assert.equal(plan.artifactId, head.artifactId);
      assert.equal(plan.baselineExecutionRoot, deps.workspaceRoot);
      assert.deepEqual(plan.checks, []);
      assert.equal(
        plan.missingReason,
        "No trusted checks were selected before Worker; retain workspace output without acceptance",
      );
      assert.equal(setup.error.message, plan.missingReason);
      assert.equal(results.length, 1);
      assert.equal(results[0].kind, "answer");
      assert.equal(results[0].reply, reply);
      assert.equal(results[0].agentId, actor.id);
      assert.equal(results[0].generation, expectedGeneration);
      assert.equal(
        h.state.taskResults.find((entry) => entry.taskId === card.id).result.reply,
        reply,
      );
      assert.equal(h.state.taskErrors.length, 0);
      const reviewPrefix = "── 完整候选兵蚁审查（pass）──\n",
        reviews = evidence(h, card.id).filter((text) => text.startsWith(reviewPrefix));
      assert.equal(reviews.length, 1);
      const review = JSON.parse(reviews[0].slice(reviewPrefix.length).split("\n")[0]);
      assert.equal(review.source, "soldier-candidate-review");
      assert.deepEqual(review.identity, head.identity);
      assert.equal(review.artifactId, head.artifactId);
      assert.equal(review.candidateSHA256, head.candidateSHA256);
      assert.equal(review.diffSHA256, createHash("sha256").update(diff).digest("hex"));
      assert.equal(review.complete, true);
      assert.equal(review.truncated, false);
      assert.deepEqual(review.report, { verdict: "pass", findings: [] });
      assert.equal(h.state.modelCalls, 2);
      assert.equal(h.state.deposits.filter((entry) => entry.type === "success").length, 0);
      assert.equal(
        facts.some((fact) => fact?.kind === "hunt-check-certificate"),
        false,
      );
      assert.equal(
        facts.some(
          (fact) =>
            fact?.source === "host-candidate-validation" ||
            fact?.source === "hunt-delivery-confirmed",
        ),
        false,
      );
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.acceptanceMet, false);
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.commands.length, 0);
      assert.equal(h.state.outside, 0);
      assert.equal(h.registry.get(actor.id), undefined);
      assert.equal(
        [...h.state.registry.values()].filter((handle) => handle.kind === "soldier").length,
        0,
      );
      assert.throws(() => execution.assertCurrent());
      runtime.stop();
      await h.own(runtime.drain());
    });
  });
}

test("DDD20 S2a result C dependency: waits for original child", async () => {
  await using(async (h) => {
    h.project("a.txt", "保留同原父子基线\n");
    const runtime = await h.runtime(),
      card = h.bus.submit({ title: "完成前等待真实子卡", acceptance: "原子物理完成后才能交付" }),
      plan = h.state.HuntAcceptedTaskPlan.accept(
        { title: card.title, real: true, cwd: workspaceRoot, deliverable: "answer" },
        "confirm",
      ),
      rootReply = "回答已经取得，子卡仍未完成",
      childReply = "原子任务完成；父监督者可继续",
      childGate = h.gate(),
      gateEntered = Promise.withResolvers(),
      childEntered = Promise.withResolvers(),
      prototype = h.state.Subtasks.prototype,
      originalGate = prototype.completionGate,
      cleanupErrors = [];
    let child,
      observed,
      record,
      rootGate,
      gateResult,
      bodyError,
      watchdog,
      released = false;
    prototype.completionGate = function (...args) {
      const before = new Set(h.state.timeouts),
        original = originalGate.apply(this, args);
      if (args[0] === card.id) {
        const timers = [...h.state.timeouts].filter(
          (timer) => !before.has(timer) && timer.milliseconds === 500,
        );
        rootGate = { owner: this, promise: original, timers, timer: timers[0] };
        void original.then(
          (value) => {
            gateResult = { ok: true, value };
          },
          (error) => {
            gateResult = { ok: false, error };
          },
        );
        gateEntered.resolve();
      }
      return original;
    };
    const deadline = new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("原完成门/子队列20秒内未到达实际模型")), 20_000);
    });
    try {
      h.state.modelPlans.push(
        async () => {
          const original = h.state.taskSetups.get(card.id).record;
          child = await runtime.approvals.run("owned-fixture-connection", () =>
            runtime.spawnSubtask({
              parentTaskId: card.id,
              parentSignal: original.execution.signal,
              workspaceRoot,
              task: "真实有限待完成子任务",
              caste: "scout",
              kind: "code",
              files: [],
              turns: 1,
            }),
          );
          assert.equal(child.decision, "queue");
          assert.equal(child.reason, "刺激值 5 未达阈值 6");
          return h.result(rootReply);
        },
        async (request) => {
          const actual = h.state.workerByTask.get(child.taskId);
          assert.equal(actual.deps.caste, "scout");
          childEntered.resolve();
          await childGate.wait;
          request.signal.throwIfAborted();
          return h.result(childReply);
        },
      );
      runtime.approvals.run("owned-fixture-connection", () =>
        runtime.runWorkerHunt(card.id, workspaceRoot, false, plan),
      );
      observed = h.state.taskSetups.get(card.id);
      record = observed?.record;
      assert.ok(record && observed.promise);
      await Promise.race([gateEntered.promise, deadline]);
      assert.equal(rootGate.owner.constructor, h.state.Subtasks);
      assert.equal(rootGate.timers.length, 1);
      assert.deepEqual(
        [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
        [rootGate.timer],
      );
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(record.huntPlan, plan);
      assert.equal(record.returned, false);
      record.execution.assertFor(
        h.bus,
        card.id,
        record.identity.agentId,
        record.identity.generation,
      );
      assert.equal(gateResult, undefined);
      assert.equal(h.state.completes, 0);
      assert.equal(
        answerFacts(h, card.id).find((fact) => fact?.source === "worker-task-result").reply,
        rootReply,
      );
      await Promise.race([childEntered.promise, deadline]);
      clearTimeout(watchdog);
      watchdog = undefined;
      const childObserved = h.state.taskSetups.get(child.taskId),
        childRecord = childObserved?.record;
      assert.ok(childRecord && childObserved.promise);
      assert.equal(h.state.taskOwner.capture(child.taskId), childRecord);
      assert.equal(h.bus.taskGet(child.taskId).task.parentTaskId, card.id);
      assert.equal(childRecord.huntPlan.deliverable, "answer");
      assert.equal(childRecord.huntPlan.permissionCeiling, "confirm");
      assert.equal(childRecord.returned, false);
      assert.equal(gateResult, undefined);
      assert.equal(h.state.completes, 0);
      released = true;
      childGate.release();
      const childSetup = await outcome(childObserved.promise);
      if (!childSetup.ok) throw childSetup.error;
      await childRecord.businessDone;
      await childRecord.done;
      assert.equal(h.bus.taskGet(child.taskId).task.status, "completed");
      assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
      assert.equal(h.state.completes, 1);
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(record.returned, false);
      record.execution.assertFor(
        h.bus,
        card.id,
        record.identity.agentId,
        record.identity.generation,
      );
      assert.equal(gateResult, undefined);
      assert.deepEqual(
        [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
        [rootGate.timer],
      );
      h.fireWait(500);
      const setup = await outcome(observed.promise);
      if (!setup.ok) throw setup.error;
      await record.businessDone;
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) throw drained.error;
      await record.done;
      assert.deepEqual(gateResult, { ok: true, value: true });
      assert.equal(h.state.completes, 2);
      assert.equal(h.state.modelCalls, 2);
      for (const [id, reply, original] of [
        [card.id, rootReply, record],
        [child.taskId, childReply, childRecord],
      ]) {
        const facts = answerFacts(h, id),
          results = facts.filter((fact) => fact?.source === "worker-task-result"),
          deliveries = facts.filter((fact) => fact?.source === "hunt-delivery-confirmed");
        assert.equal(results.length, 1);
        assert.equal(results[0].kind, "answer");
        assert.equal(results[0].reply, reply);
        assert.equal(results[0].agentId, original.identity.agentId);
        assert.equal(results[0].generation, original.identity.generation);
        assert.equal(deliveries.length, 1);
        assert.equal(deliveries[0].taskId, id);
        assert.equal(deliveries[0].rootTaskId, card.id);
        assert.equal(deliveries[0].agentId, original.identity.agentId);
        assert.equal(deliveries[0].generation, original.identity.generation);
        assert.equal(deliveries[0].deliverable, "answer");
        assert.equal(deliveries[0].validation, "actual-safe-answer");
        assert.equal(deliveries[0].parentTaskId, id === card.id ? null : card.id);
        assert.equal(h.bus.taskGet(id).task.status, "completed");
        assert.equal(h.state.taskOwner.capture(id), undefined);
        assert.equal(h.registry.get(original.identity.agentId), undefined);
        assert.throws(() => original.execution.assertCurrent());
      }
      assert.equal(h.state.outside, 0);
    } catch (error) {
      const setupError =
        observed?.settled?.status === "rejected" ? observed.settled.error : undefined;
      bodyError =
        setupError !== undefined && !contains(error, setupError)
          ? new AggregateError([setupError, error], "Setup failed", { cause: setupError })
          : error;
    } finally {
      clearTimeout(watchdog);
      prototype.completionGate = originalGate;
      try {
        runtime.stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (!released) {
        released = true;
        try {
          childGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (
        rootGate !== undefined &&
        gateResult === undefined &&
        h.state.timeouts.has(rootGate.timer)
      ) {
        try {
          assert.equal(rootGate.timers.length, 1);
          assert.deepEqual(
            [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
            [rootGate.timer],
          );
          h.fireWait(500);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      const originals = [
        observed,
        child === undefined ? undefined : h.state.taskSetups.get(child.taskId),
      ];
      for (const original of originals) {
        if (original?.promise === undefined) continue;
        const settled = await outcome(original.promise);
        if (!settled.ok && !contains(bodyError, settled.error)) cleanupErrors.push(settled.error);
      }
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) cleanupErrors.push(drained.error);
    }
    const failures = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
    if (failures.length > 1)
      throw new AggregateError(failures, "Dependency/release failed", { cause: failures[0] });
    if (failures.length === 1) throw failures[0];
  });
});

test("DDD20 S2a result C dependency: cancellation preserves original cause", async () => {
  await using(async (h) => {
    h.project("a.txt", "保留同原取消基线\n");
    const runtime = await h.runtime(),
      card = h.bus.submit({ title: "完成门等待时取消", acceptance: "取消回执不得代替原物理完成" }),
      plan = h.state.HuntAcceptedTaskPlan.accept(
        { title: card.title, real: true, cwd: workspaceRoot, deliverable: "answer" },
        "confirm",
      ),
      reply = "回答已经取得，子卡仍未完成",
      reason = "完成门等待时取消原监督者",
      rootReplyGate = h.gate(),
      preparationGate = h.gate(),
      childModelGate = h.gate(),
      preparationEntered = Promise.withResolvers(),
      childModelEntered = Promise.withResolvers(),
      gateEntered = Promise.withResolvers(),
      terminalReached = Promise.withResolvers(),
      terminals = new Set(),
      prototype = h.state.Subtasks.prototype,
      originalGate = prototype.completionGate,
      originalIO = h.state.onIO,
      cleanupErrors = [];
    let child,
      childModelSignal,
      childModelThrow,
      childFailureAtThrow,
      held,
      observed,
      record,
      rootGate,
      gateResult,
      originalCause,
      bodyError,
      expectedRootError,
      expectedChildError,
      watchdog,
      physical = false;
    let rootReleased = false,
      preparationReleased = false,
      modelReleased = false;
    const observe = (event) => {
      if (event.kind !== "task/cancelled") return;
      if (event.taskId === card.id || event.taskId === child?.taskId) terminals.add(event.taskId);
      if (terminals.has(card.id) && terminals.has(child?.taskId)) terminalReached.resolve();
    };
    const subscription = h.bus.subscribe(h.bus.lastSeq() + 1, observe);
    for (const event of subscription.replay) observe(event);
    h.state.onIO = async (event) => {
      if (originalIO !== undefined) await originalIO(event);
      if (
        held !== undefined ||
        child === undefined ||
        event.which !== "artifact" ||
        event.op !== "write"
      )
        return;
      const original = h.state.taskOwner.capture(child.taskId),
        dir = original?.artifact?.retained.dir;
      if (dir === undefined) return;
      const relative = path.relative(dir, event.name);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return;
      const snapshot = h.bus.executionSnapshot(child.taskId);
      if (snapshot.execution?.activeAction === undefined) return;
      held = { record: original, snapshot, event };
      preparationEntered.resolve();
      await preparationGate.wait;
    };
    prototype.completionGate = function (...args) {
      const before = new Set(h.state.timeouts),
        original = originalGate.apply(this, args);
      if (args[0] === card.id) {
        const timers = [...h.state.timeouts].filter(
          (timer) => !before.has(timer) && timer.milliseconds === 500,
        );
        rootGate = { owner: this, promise: original, timers, timer: timers[0] };
        void original.then(
          (value) => {
            gateResult = { ok: true, value };
          },
          (error) => {
            gateResult = { ok: false, error };
          },
        );
        gateEntered.resolve();
      }
      return original;
    };
    let deadline = new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("原子准备IO20秒内未进入")), 20_000);
    });
    try {
      h.state.modelPlans.push(
        async () => {
          const original = h.state.taskSetups.get(card.id).record;
          child = await runtime.approvals.run("owned-fixture-connection", () =>
            runtime.spawnSubtask({
              parentTaskId: card.id,
              parentSignal: original.execution.signal,
              workspaceRoot,
              task: "取消前已受理原子任务",
              caste: "scout",
              kind: "code",
              files: [],
              turns: 1,
            }),
          );
          assert.equal(child.decision, "queue");
          assert.equal(child.reason, "刺激值 5 未达阈值 6");
          await rootReplyGate.wait;
          return h.result(reply);
        },
        async (request) => {
          assert.equal(h.state.workerByTask.get(child.taskId).deps.caste, "scout");
          childModelSignal = request.signal;
          childModelEntered.resolve();
          await childModelGate.wait;
          try {
            request.signal.throwIfAborted();
          } catch (error) {
            childModelThrow = error;
            childFailureAtThrow = childRecord.execution.failure;
            throw error;
          }
          return h.result("取消受理后不可形成迟到子交付");
        },
      );
      runtime.approvals.run("owned-fixture-connection", () =>
        runtime.runWorkerHunt(card.id, workspaceRoot, false, plan),
      );
      observed = h.state.taskSetups.get(card.id);
      record = observed?.record;
      assert.ok(record && observed.promise);
      void record.done.then(() => {
        physical = true;
      });
      await Promise.race([preparationEntered.promise, deadline]);
      const childObserved = h.state.taskSetups.get(child.taskId),
        childRecord = childObserved?.record;
      assert.equal(childRecord, held.record);
      assert.equal(h.state.taskOwner.capture(child.taskId), childRecord);
      assert.equal(childRecord.returned, false);
      assert.equal(held.snapshot.status, "claimed");
      assert.equal(held.snapshot.execution.blocked, undefined);
      assert.notEqual(held.snapshot.execution.receipt?.outcome, "unknown");
      assert.equal(held.snapshot.lease.agentId, childRecord.identity.agentId);
      assert.equal(held.snapshot.lease.generation, childRecord.identity.generation);
      assert.equal(held.snapshot.execution.activeAction.agentId, childRecord.identity.agentId);
      assert.equal(
        held.snapshot.execution.activeAction.generation,
        childRecord.identity.generation,
      );
      h.bus.assertExecution(
        child.taskId,
        childRecord.identity.agentId,
        childRecord.identity.generation,
      );
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("原父完成门20秒内未等待在途子动作")), 20_000);
      });
      rootReleased = true;
      rootReplyGate.release();
      await Promise.race([gateEntered.promise, deadline]);
      assert.equal(rootGate.owner.constructor, h.state.Subtasks);
      assert.equal(rootGate.timers.length, 1);
      assert.deepEqual(
        [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
        [rootGate.timer],
      );
      assert.equal(gateResult, undefined);
      assert.equal(
        h.bus.executionSnapshot(child.taskId).execution.activeAction.actionId,
        held.snapshot.execution.activeAction.actionId,
      );
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(record.huntPlan, plan);
      record.execution.assertFor(
        h.bus,
        card.id,
        record.identity.agentId,
        record.identity.generation,
      );
      assert.equal(record.returned, false);
      assert.equal(physical, false);
      assert.equal(h.state.completes, 0);
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("原子模型20秒内未进入")), 20_000);
      });
      preparationReleased = true;
      preparationGate.release();
      await Promise.race([childModelEntered.promise, deadline]);
      assert.equal(childRecord.returned, false);
      assert.equal(childRecord.execution.signal.aborted, false);
      const ready = h.bus.executionSnapshot(child.taskId);
      assert.equal(ready.execution?.activeAction, undefined);
      assert.equal(ready.execution?.blocked, undefined);
      assert.notEqual(ready.execution?.receipt?.outcome, "unknown");
      assert.equal(gateResult, undefined);
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("原取消终态20秒内未确认")), 20_000);
      });
      const accepted = await h.own(runtime.cancelHunt(card.id, reason));
      assert.deepEqual(plain(accepted), { ok: true, converged: false });
      originalCause = record.execution.signal.reason;
      assert.ok(originalCause instanceof Error);
      assert.equal(originalCause.message, reason);
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(physical, false);
      assert.equal(gateResult, undefined);
      assert.equal(h.bus.executionSnapshot(card.id).execution.cancel.reason, reason);
      h.fireWait(500);
      const rejected = await Promise.race([outcome(rootGate.promise), deadline]);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.error, originalCause);
      assert.equal(gateResult.error, originalCause);
      modelReleased = true;
      childModelGate.release();
      await Promise.race([terminalReached.promise, deadline]);
      assert.equal(h.bus.taskGet(child.taskId).task.status, "cancelled");
      assert.equal(h.bus.taskGet(card.id).task.status, "cancelled");
      await h.own(rootGate.owner.drain());
      assert.equal(rootGate.owner.hasActiveWork, false);
      const setup = await outcome(observed.promise),
        childSetup = await outcome(childObserved.promise);
      assert.equal(setup.ok, false);
      assert.equal(childSetup.ok, false);
      assert.equal(setup.error, observed.settled.error);
      assert.equal(childSetup.error, childObserved.settled.error);
      assert.ok(contains(setup.error, originalCause));
      assert.ok(contains(childSetup.error, originalCause));
      await childRecord.businessDone;
      await childRecord.done;
      await record.businessDone;
      await record.done;
      assert.equal(record.returned, true);
      assert.equal(childRecord.returned, true);
      assert.equal(physical, true);
      assert.equal(h.state.taskOwner.capture(card.id), undefined);
      assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
      expectedRootError = setup.error;
      expectedChildError = childSetup.error;
      const actual = h.state.workerByTask.get(card.id),
        facts = answerFacts(h, card.id),
        results = facts.filter((fact) => fact?.source === "worker-task-result");
      assert.equal(actual.deps.caste, "worker");
      assert.equal(actual.execution, record.execution);
      assert.equal(actual.actor.id, record.identity.agentId);
      assert.equal(results.length, 1);
      assert.equal(results[0].kind, "answer");
      assert.equal(results[0].reply, reply);
      assert.equal(results[0].agentId, record.identity.agentId);
      assert.equal(results[0].generation, record.identity.generation);
      assert.equal(
        h.state.taskResults.find((entry) => entry.taskId === card.id).result.reply,
        reply,
      );
      for (const [id, original] of [
        [card.id, record],
        [child.taskId, childRecord],
      ]) {
        assert.equal(
          answerFacts(h, id).some((fact) => fact?.source === "hunt-delivery-confirmed"),
          false,
        );
        assert.equal(h.registry.get(original.identity.agentId), undefined);
        assert.throws(() => original.execution.assertCurrent());
      }
      assert.ok(childModelThrow instanceof Error);
      assert.equal(childModelThrow, childModelSignal.reason);
      assert.equal(childModelThrow.message, reason);
      assert.equal(
        h.state.taskErrors.find((entry) => entry.taskId === child.taskId).error,
        childFailureAtThrow ?? childModelThrow,
      );
      assert.equal(h.state.modelCalls, 2);
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.outside, 0);
    } catch (error) {
      const setupError =
        observed?.settled?.status === "rejected" ? observed.settled.error : undefined;
      bodyError =
        setupError !== undefined && !contains(error, setupError)
          ? new AggregateError([setupError, error], "Setup and cancellation failed", {
              cause: setupError,
            })
          : error;
    } finally {
      h.state.onIO = originalIO;
      if (!rootReleased) {
        rootReleased = true;
        try {
          rootReplyGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (!preparationReleased) {
        preparationReleased = true;
        try {
          preparationGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (child !== undefined && !terminals.has(child.taskId)) {
        try {
          if (h.bus.executionSnapshot(card.id).execution?.cancel === undefined) {
            try {
              await Promise.race([childModelEntered.promise, deadline]);
            } catch (error) {
              cleanupErrors.push(error);
            }
            await h.own(runtime.cancelHunt(card.id, "本例失败后收束原任务树"));
          }
          if (
            rootGate !== undefined &&
            gateResult === undefined &&
            h.state.timeouts.has(rootGate.timer)
          ) {
            assert.equal(rootGate.timers.length, 1);
            assert.deepEqual(
              [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
              [rootGate.timer],
            );
            h.fireWait(500);
          }
          if (!modelReleased) {
            modelReleased = true;
            childModelGate.release();
          }
          await Promise.race([terminalReached.promise, deadline]);
          if (rootGate !== undefined) await h.own(rootGate.owner.drain());
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (!modelReleased) {
        modelReleased = true;
        try {
          childModelGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      clearTimeout(watchdog);
      subscription.unsubscribe();
      prototype.completionGate = originalGate;
      try {
        runtime.stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (
        rootGate !== undefined &&
        gateResult === undefined &&
        h.state.timeouts.has(rootGate.timer)
      ) {
        try {
          assert.equal(rootGate.timers.length, 1);
          assert.deepEqual(
            [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
            [rootGate.timer],
          );
          h.fireWait(500);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const [original, expected] of [
        [observed, expectedRootError],
        [
          child === undefined ? undefined : h.state.taskSetups.get(child.taskId),
          expectedChildError,
        ],
      ]) {
        if (original?.promise === undefined) continue;
        const settled = await outcome(original.promise);
        if (!settled.ok && settled.error !== expected && !contains(bodyError, settled.error))
          cleanupErrors.push(settled.error);
      }
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) cleanupErrors.push(drained.error);
    }
    const failures = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
    if (failures.length > 1)
      throw new AggregateError(failures, "Cancellation/release failed", { cause: failures[0] });
    if (failures.length === 1) throw failures[0];
  });
});

test("DDD20 S2a result C dependency: lease loss prevents late cancellation", async () => {
  await using(async (h) => {
    h.project("a.txt", "失租前原文件\n");
    const runtime = await h.runtime(),
      card = h.bus.submit({ title: "完成门失租", acceptance: "旧执行者不得继续取消原子任务" }),
      plan = h.state.HuntAcceptedTaskPlan.accept(
        { title: card.title, real: true, cwd: workspaceRoot, deliverable: "answer" },
        "confirm",
      ),
      reply = "失租前取得的完整回答保留🌱",
      reason = "失租控制结束后显式取消原任务树",
      timeoutReason = "根任务完成门超时——残余子任务取消",
      rootReplyGate = h.gate(),
      childModelGate = h.gate(),
      childModelEntered = Promise.withResolvers(),
      gateEntered = Promise.withResolvers(),
      terminalReached = Promise.withResolvers(),
      terminals = new Set(),
      cancelRequests = [],
      prototype = h.state.Subtasks.prototype,
      originalGate = prototype.completionGate,
      originalCancel = runtime.cancelHunt,
      cleanupErrors = [];
    let child,
      childModelSignal,
      childModelThrow,
      childFailureAtThrow,
      observed,
      record,
      rootGate,
      gateResult,
      originalCause,
      bodyError,
      expectedRootError,
      expectedChildError,
      watchdog,
      physical = false,
      rootReleased = false,
      modelReleased = false;
    const observe = (event) => {
      if (event.kind !== "task/cancelled") return;
      if (event.taskId === card.id || event.taskId === child?.taskId) terminals.add(event.taskId);
      if (terminals.has(card.id) && terminals.has(child?.taskId)) terminalReached.resolve();
    };
    const subscription = h.bus.subscribe(h.bus.lastSeq() + 1, observe);
    for (const event of subscription.replay) observe(event);
    runtime.cancelHunt = function (...args) {
      cancelRequests.push({ taskId: args[0], reason: args[1] });
      return originalCancel.apply(this, args);
    };
    prototype.completionGate = function (...args) {
      const before = new Set(h.state.timeouts),
        original = originalGate.apply(this, args);
      if (args[0] === card.id) {
        const timers = [...h.state.timeouts].filter(
          (timer) => !before.has(timer) && timer.milliseconds === 500,
        );
        rootGate = { owner: this, promise: original, timers, timer: timers[0] };
        void original.then(
          (value) => {
            gateResult = { ok: true, value };
          },
          (error) => {
            gateResult = { ok: false, error };
          },
        );
        gateEntered.resolve();
      }
      return original;
    };
    let deadline = new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("原子模型20秒内未就绪")), 20_000);
    });
    try {
      h.state.modelPlans.push(
        async () => {
          const original = h.state.taskSetups.get(card.id).record;
          child = await runtime.approvals.run("owned-fixture-connection", () =>
            runtime.spawnSubtask({
              parentTaskId: card.id,
              parentSignal: original.execution.signal,
              workspaceRoot,
              task: "原父失租时仍在运行的子任务",
              caste: "scout",
              kind: "code",
              files: [],
              turns: 1,
            }),
          );
          assert.equal(child.decision, "queue");
          assert.equal(child.reason, "刺激值 5 未达阈值 6");
          await rootReplyGate.wait;
          return h.result(reply);
        },
        async (request) => {
          childModelSignal = request.signal;
          childModelEntered.resolve();
          await childModelGate.wait;
          try {
            request.signal.throwIfAborted();
          } catch (error) {
            childModelThrow = error;
            childFailureAtThrow = childRecord.execution.failure;
            throw error;
          }
          return h.result("失租后不能生成迟到成果");
        },
      );
      runtime.approvals.run("owned-fixture-connection", () =>
        runtime.runWorkerHunt(card.id, workspaceRoot, false, plan),
      );
      observed = h.state.taskSetups.get(card.id);
      record = observed?.record;
      assert.ok(record && observed.promise);
      void record.done.then(() => {
        physical = true;
      });
      await Promise.race([childModelEntered.promise, deadline]);
      const childObserved = h.state.taskSetups.get(child.taskId),
        childRecord = childObserved?.record;
      assert.ok(childRecord && childObserved.promise);
      assert.equal(h.state.taskOwner.capture(child.taskId), childRecord);
      assert.equal(childRecord.returned, false);
      assert.equal(childRecord.execution.signal.aborted, false);
      assert.equal(h.state.workerByTask.get(child.taskId).deps.caste, "scout");
      const ready = h.bus.executionSnapshot(child.taskId);
      assert.equal(ready.execution?.activeAction, undefined);
      assert.equal(ready.execution?.blocked, undefined);
      assert.notEqual(ready.execution?.receipt?.outcome, "unknown");
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("原父完成门20秒内未开始等待")), 20_000);
      });
      rootReleased = true;
      rootReplyGate.release();
      await Promise.race([gateEntered.promise, deadline]);
      assert.equal(rootGate.owner.constructor, h.state.Subtasks);
      assert.equal(rootGate.timers.length, 1);
      assert.deepEqual(
        [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
        [rootGate.timer],
      );
      assert.equal(gateResult, undefined);
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(record.huntPlan, plan);
      record.execution.assertFor(
        h.bus,
        card.id,
        record.identity.agentId,
        record.identity.generation,
      );
      assert.equal(physical, false);
      assert.equal(h.state.completes, 0);
      h.bus.release(card.id, record.identity.agentId, record.identity.generation);
      const lost = h.bus.executionSnapshot(card.id);
      assert.equal(lost.status, "pending");
      assert.equal(lost.lease, undefined);
      assert.equal(h.bus.taskGet(card.id).task.acceptanceMet, false);
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(record.execution.failure, undefined);
      assert.equal(gateResult, undefined);
      h.fireWait(120_001);
      const rejected = await Promise.race([outcome(rootGate.promise), deadline]);
      assert.equal(rejected.ok, false);
      originalCause = rejected.error;
      assert.ok(originalCause instanceof Error);
      assert.equal(originalCause.code, "invalidTaskState");
      assert.equal(originalCause, record.execution.failure);
      assert.equal(originalCause, record.execution.signal.reason);
      assert.equal(gateResult.error, originalCause);
      assert.equal(h.bus.executionSnapshot(child.taskId).execution?.cancel, undefined);
      assert.equal(cancelRequests.filter((request) => request.reason === timeoutReason).length, 0);
      assert.equal(h.state.completes, 0);
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("原失租任务树20秒内未取消收束")), 20_000);
      });
      const accepted = await h.own(runtime.cancelHunt(card.id, reason));
      assert.deepEqual(plain(accepted), { ok: true, converged: false });
      modelReleased = true;
      childModelGate.release();
      await Promise.race([terminalReached.promise, deadline]);
      assert.equal(h.bus.taskGet(card.id).task.status, "cancelled");
      assert.equal(h.bus.taskGet(child.taskId).task.status, "cancelled");
      await h.own(rootGate.owner.drain());
      assert.equal(rootGate.owner.hasActiveWork, false);
      const setup = await outcome(observed.promise),
        childSetup = await outcome(childObserved.promise);
      assert.equal(setup.ok, false);
      assert.equal(childSetup.ok, false);
      assert.equal(setup.error, observed.settled.error);
      assert.equal(childSetup.error, childObserved.settled.error);
      assert.ok(contains(setup.error, originalCause));
      expectedRootError = setup.error;
      expectedChildError = childSetup.error;
      assert.ok(childModelThrow instanceof Error);
      assert.equal(childModelThrow, childModelSignal.reason);
      const workerError = h.state.taskErrors.find((entry) => entry.taskId === child.taskId).error;
      assert.equal(workerError, childFailureAtThrow ?? childModelThrow);
      assert.ok(contains(childSetup.error, workerError));
      await childRecord.businessDone;
      await childRecord.done;
      await record.businessDone;
      await record.done;
      assert.equal(record.returned, true);
      assert.equal(childRecord.returned, true);
      assert.equal(physical, true);
      const results = answerFacts(h, card.id).filter(
        (fact) => fact?.source === "worker-task-result",
      );
      assert.equal(results.length, 1);
      assert.equal(results[0].kind, "answer");
      assert.equal(results[0].reply, reply);
      assert.equal(results[0].agentId, record.identity.agentId);
      assert.equal(results[0].generation, record.identity.generation);
      assert.equal(
        h.state.taskResults.find((entry) => entry.taskId === card.id).result.reply,
        reply,
      );
      for (const [id, original] of [
        [card.id, record],
        [child.taskId, childRecord],
      ]) {
        assert.equal(h.state.taskOwner.capture(id), undefined);
        assert.equal(
          answerFacts(h, id).some((fact) => fact?.source === "hunt-delivery-confirmed"),
          false,
        );
        assert.equal(h.registry.get(original.identity.agentId), undefined);
        assert.throws(() => original.execution.assertCurrent());
      }
      assert.equal(cancelRequests.filter((request) => request.reason === timeoutReason).length, 0);
      assert.equal(cancelRequests.filter((request) => request.reason === reason).length, 1);
      assert.equal(h.state.modelCalls, 2);
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.outside, 0);
    } catch (error) {
      const setupError =
        observed?.settled?.status === "rejected" ? observed.settled.error : undefined;
      bodyError =
        setupError !== undefined && !contains(error, setupError)
          ? new AggregateError([setupError, error], "Setup and lease-loss control failed", {
              cause: setupError,
            })
          : error;
    } finally {
      if (!rootReleased) {
        rootReleased = true;
        try {
          rootReplyGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (child !== undefined && !terminals.has(child.taskId)) {
        try {
          if (h.bus.executionSnapshot(card.id).execution?.cancel === undefined) {
            try {
              await Promise.race([childModelEntered.promise, deadline]);
            } catch (error) {
              cleanupErrors.push(error);
            }
            await h.own(runtime.cancelHunt(card.id, "失租控制失败后显式收束原任务树"));
          }
          if (
            rootGate !== undefined &&
            gateResult === undefined &&
            h.state.timeouts.has(rootGate.timer)
          ) {
            assert.equal(rootGate.timers.length, 1);
            assert.deepEqual(
              [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
              [rootGate.timer],
            );
            h.fireWait(500);
          }
          if (!modelReleased) {
            modelReleased = true;
            childModelGate.release();
          }
          await Promise.race([terminalReached.promise, deadline]);
          if (rootGate !== undefined) await h.own(rootGate.owner.drain());
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (!modelReleased) {
        modelReleased = true;
        try {
          childModelGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      clearTimeout(watchdog);
      subscription.unsubscribe();
      prototype.completionGate = originalGate;
      runtime.cancelHunt = originalCancel;
      try {
        runtime.stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (
        rootGate !== undefined &&
        gateResult === undefined &&
        h.state.timeouts.has(rootGate.timer)
      ) {
        try {
          assert.equal(rootGate.timers.length, 1);
          assert.deepEqual(
            [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
            [rootGate.timer],
          );
          h.fireWait(500);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const [original, expected] of [
        [observed, expectedRootError],
        [
          child === undefined ? undefined : h.state.taskSetups.get(child.taskId),
          expectedChildError,
        ],
      ]) {
        if (original?.promise === undefined) continue;
        const settled = await outcome(original.promise);
        if (!settled.ok && settled.error !== expected && !contains(bodyError, settled.error))
          cleanupErrors.push(settled.error);
      }
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) cleanupErrors.push(drained.error);
    }
    const failures = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
    if (failures.length > 1)
      throw new AggregateError(failures, "Lease-loss/release failed", { cause: failures[0] });
    if (failures.length === 1) throw failures[0];
  });
});

test("DDD20 S2a result C dependency: first cancellation cannot touch next child after lease loss", async () => {
  await using(async (h) => {
    h.project("a.txt", "原两子任务的安全基线\n");
    const runtime = await h.runtime(),
      card = h.bus.submit({ title: "首个取消后监督者失租", acceptance: "不得取消下一原子任务" }),
      plan = h.state.HuntAcceptedTaskPlan.accept(
        { title: card.title, real: true, cwd: workspaceRoot, deliverable: "answer" },
        "confirm",
      ),
      reply = "监督者失租后原完整回答仍保留🌱",
      timeoutReason = "根任务完成门超时——残余子任务取消",
      cleanupReason = "首取消失租控制结束后公开收束原树",
      rootReplyGate = h.gate(),
      childModelsGate = h.gate(),
      modelsEntered = Promise.withResolvers(),
      gateEntered = Promise.withResolvers(),
      terminalReached = Promise.withResolvers(),
      children = [],
      models = new Map(),
      terminals = new Set(),
      timeoutRequests = [],
      prototype = h.state.Subtasks.prototype,
      originalGate = prototype.completionGate,
      originalCancel = runtime.cancelHunt,
      cleanupErrors = [];
    let observed,
      record,
      rootGate,
      gateResult,
      firstCancelObservation,
      firstAccepted,
      observationError,
      originalCause,
      bodyError,
      expectedRootError,
      watchdog,
      rootReleased = false,
      modelsReleased = false,
      physical = false;
    const expectedChildErrors = new Map();
    const observe = (event) => {
      if (event.kind !== "task/cancelled") return;
      if (event.taskId === card.id || children.some((child) => child.taskId === event.taskId))
        terminals.add(event.taskId);
      if (
        terminals.has(card.id) &&
        children.length === 2 &&
        children.every((child) => terminals.has(child.taskId))
      )
        terminalReached.resolve();
    };
    const subscription = h.bus.subscribe(h.bus.lastSeq() + 1, observe);
    for (const event of subscription.replay) observe(event);
    runtime.cancelHunt = function (...args) {
      const original = originalCancel.apply(this, args);
      if (args[1] === timeoutReason) {
        timeoutRequests.push({ taskId: args[0], promise: original });
        if (firstCancelObservation === undefined) {
          firstCancelObservation = h.own(
            original.then((accepted) => {
              firstAccepted = accepted;
              h.bus.release(card.id, record.identity.agentId, record.identity.generation);
              return accepted;
            }),
          );
          void firstCancelObservation.catch((error) => {
            observationError = error;
          });
        }
      }
      return original;
    };
    prototype.completionGate = function (...args) {
      const before = new Set(h.state.timeouts),
        original = originalGate.apply(this, args);
      if (args[0] === card.id) {
        const timers = [...h.state.timeouts].filter(
          (timer) => !before.has(timer) && timer.milliseconds === 500,
        );
        rootGate = { owner: this, promise: original, timers, timer: timers[0] };
        void original.then(
          (value) => {
            gateResult = { ok: true, value };
          },
          (error) => {
            gateResult = { ok: false, error };
          },
        );
        gateEntered.resolve();
      }
      return original;
    };
    let deadline = new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("原两个子模型25秒内未就绪")), 25_000);
    });
    try {
      h.state.modelPlans.push(async () => {
        const original = h.state.taskSetups.get(card.id).record;
        for (const task of ["首个完成门取消的原子任务", "失权后不得再取消的原子任务"]) {
          const child = await runtime.approvals.run("owned-fixture-connection", () =>
            runtime.spawnSubtask({
              parentTaskId: card.id,
              parentSignal: original.execution.signal,
              workspaceRoot,
              task,
              caste: "scout",
              kind: "code",
              files: [],
              turns: 1,
            }),
          );
          assert.equal(child.decision, "queue");
          assert.equal(child.reason, "刺激值 5 未达阈值 6");
          children.push(child);
        }
        await rootReplyGate.wait;
        return h.result(reply);
      });
      for (let index = 0; index < 2; index++) {
        h.state.modelPlans.push(async (request) => {
          const matches = children.filter((child) => {
            const title = h.bus.taskGet(child.taskId).task.title;
            return request.messages.some(
              (message) =>
                message.role === "user" &&
                typeof message.content === "string" &&
                message.content.startsWith("任务：" + title),
            );
          });
          assert.equal(matches.length, 1);
          const id = matches[0].taskId,
            original = h.state.taskOwner.capture(id);
          assert.ok(original);
          assert.equal(models.has(id), false);
          assert.equal(h.state.workerByTask.get(id).execution, original.execution);
          const model = { record: original, signal: request.signal };
          models.set(id, model);
          if (models.size === 2) modelsEntered.resolve();
          await childModelsGate.wait;
          try {
            request.signal.throwIfAborted();
          } catch (error) {
            model.throw = error;
            model.failureAtThrow = original.execution.failure;
            throw error;
          }
          return h.result("取消后不得形成迟到子交付");
        });
      }
      runtime.approvals.run("owned-fixture-connection", () =>
        runtime.runWorkerHunt(card.id, workspaceRoot, false, plan),
      );
      observed = h.state.taskSetups.get(card.id);
      record = observed?.record;
      assert.ok(record && observed.promise);
      void record.done.then(() => {
        physical = true;
      });
      await Promise.race([modelsEntered.promise, deadline]);
      assert.equal(children.length, 2);
      for (const child of children) {
        const model = models.get(child.taskId),
          ready = h.bus.executionSnapshot(child.taskId);
        assert.equal(h.state.taskOwner.capture(child.taskId), model.record);
        assert.equal(model.record.returned, false);
        assert.equal(model.signal.aborted, false);
        assert.equal(h.state.workerByTask.get(child.taskId).deps.caste, "scout");
        assert.equal(ready.lease.agentId, model.record.identity.agentId);
        assert.equal(ready.lease.generation, model.record.identity.generation);
        assert.equal(ready.execution?.activeAction, undefined);
        assert.equal(ready.execution?.blocked, undefined);
        assert.notEqual(ready.execution?.receipt?.outcome, "unknown");
      }
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("原父完成门20秒内未等待")), 20_000);
      });
      rootReleased = true;
      rootReplyGate.release();
      await Promise.race([gateEntered.promise, deadline]);
      assert.equal(rootGate.owner.constructor, h.state.Subtasks);
      assert.equal(rootGate.timers.length, 1);
      assert.deepEqual(
        [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
        [rootGate.timer],
      );
      assert.equal(gateResult, undefined);
      assert.equal(timeoutRequests.length, 0);
      assert.equal(physical, false);
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(record.huntPlan, plan);
      record.execution.assertFor(
        h.bus,
        card.id,
        record.identity.agentId,
        record.identity.generation,
      );
      assert.equal(h.state.completes, 0);
      h.fireWait(120_001);
      const rejected = await Promise.race([outcome(rootGate.promise), deadline]);
      assert.equal(rejected.ok, false);
      assert.ok(firstCancelObservation);
      const cancellation = await outcome(firstCancelObservation);
      if (!cancellation.ok) throw cancellation.error;
      assert.equal(observationError, undefined);
      assert.deepEqual(plain(firstAccepted), { ok: true, converged: false });
      assert.equal(timeoutRequests.length, 1);
      assert.equal(timeoutRequests[0].taskId, children[0].taskId);
      const lost = h.bus.executionSnapshot(card.id);
      assert.equal(lost.status, "pending");
      assert.equal(lost.lease, undefined);
      originalCause = rejected.error;
      assert.ok(originalCause instanceof Error);
      assert.equal(originalCause.code, "invalidTaskState");
      assert.equal(originalCause, record.execution.failure);
      assert.equal(originalCause, record.execution.signal.reason);
      assert.equal(gateResult.error, originalCause);
      assert.equal(
        h.bus.executionSnapshot(children[0].taskId).execution.cancel.reason,
        timeoutReason,
      );
      assert.equal(h.bus.executionSnapshot(children[1].taskId).execution?.cancel, undefined);
      assert.equal(h.state.completes, 0);
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("原两子任务20秒内未收束")), 20_000);
      });
      const accepted = await h.own(runtime.cancelHunt(card.id, cleanupReason));
      assert.deepEqual(plain(accepted), { ok: true, converged: false });
      modelsReleased = true;
      childModelsGate.release();
      await Promise.race([terminalReached.promise, deadline]);
      await h.own(rootGate.owner.drain());
      assert.equal(rootGate.owner.hasActiveWork, false);
      const setup = await outcome(observed.promise);
      assert.equal(setup.ok, false);
      assert.equal(setup.error, observed.settled.error);
      assert.ok(contains(setup.error, originalCause));
      expectedRootError = setup.error;
      for (const child of children) {
        const original = h.state.taskSetups.get(child.taskId),
          model = models.get(child.taskId),
          settled = await outcome(original.promise);
        assert.equal(settled.ok, false);
        assert.equal(settled.error, original.settled.error);
        expectedChildErrors.set(child.taskId, settled.error);
        assert.ok(model.throw instanceof Error);
        assert.equal(model.throw, model.signal.reason);
        const workerError = h.state.taskErrors.find((entry) => entry.taskId === child.taskId).error;
        assert.equal(workerError, model.failureAtThrow ?? model.throw);
        assert.ok(contains(settled.error, workerError));
        await model.record.businessDone;
        await model.record.done;
        assert.equal(model.record.returned, true);
        assert.equal(h.state.taskOwner.capture(child.taskId), undefined);
        assert.equal(h.registry.get(model.record.identity.agentId), undefined);
        assert.equal(h.bus.taskGet(child.taskId).task.status, "cancelled");
        assert.equal(
          answerFacts(h, child.taskId).some((fact) => fact?.source === "hunt-delivery-confirmed"),
          false,
        );
      }
      await record.businessDone;
      await record.done;
      assert.equal(physical, true);
      assert.equal(record.returned, true);
      assert.equal(h.state.taskOwner.capture(card.id), undefined);
      assert.equal(h.registry.get(record.identity.agentId), undefined);
      assert.equal(h.bus.taskGet(card.id).task.status, "cancelled");
      const results = answerFacts(h, card.id).filter(
        (fact) => fact?.source === "worker-task-result",
      );
      assert.equal(results.length, 1);
      assert.equal(results[0].kind, "answer");
      assert.equal(results[0].reply, reply);
      assert.equal(results[0].agentId, record.identity.agentId);
      assert.equal(results[0].generation, record.identity.generation);
      assert.equal(
        h.state.taskResults.find((entry) => entry.taskId === card.id).result.reply,
        reply,
      );
      assert.equal(
        answerFacts(h, card.id).some((fact) => fact?.source === "hunt-delivery-confirmed"),
        false,
      );
      assert.equal(timeoutRequests.length, 1);
      assert.equal(h.state.modelCalls, 3);
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.outside, 0);
    } catch (error) {
      const setupError =
        observed?.settled?.status === "rejected" ? observed.settled.error : undefined;
      bodyError =
        setupError !== undefined && !contains(error, setupError)
          ? new AggregateError([setupError, error], "Setup and first-cancel lease-loss failed", {
              cause: setupError,
            })
          : error;
    } finally {
      if (!rootReleased) {
        rootReleased = true;
        try {
          rootReplyGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (children.length > 0 && !children.every((child) => terminals.has(child.taskId))) {
        try {
          if (h.bus.executionSnapshot(card.id).execution?.cancel === undefined) {
            try {
              await Promise.race([modelsEntered.promise, deadline]);
            } catch (error) {
              cleanupErrors.push(error);
            }
            await h.own(runtime.cancelHunt(card.id, "首取消失租控制失败后公开收束"));
          }
          if (
            rootGate !== undefined &&
            gateResult === undefined &&
            h.state.timeouts.has(rootGate.timer)
          ) {
            assert.equal(rootGate.timers.length, 1);
            assert.deepEqual(
              [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
              [rootGate.timer],
            );
            h.fireWait(500);
          }
          if (!modelsReleased) {
            modelsReleased = true;
            childModelsGate.release();
          }
          await Promise.race([terminalReached.promise, deadline]);
          if (rootGate !== undefined) await h.own(rootGate.owner.drain());
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (!modelsReleased) {
        modelsReleased = true;
        try {
          childModelsGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (firstCancelObservation !== undefined) {
        const settled = await outcome(firstCancelObservation);
        if (!settled.ok && !contains(bodyError, settled.error)) cleanupErrors.push(settled.error);
      }
      clearTimeout(watchdog);
      subscription.unsubscribe();
      prototype.completionGate = originalGate;
      runtime.cancelHunt = originalCancel;
      try {
        runtime.stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (
        rootGate !== undefined &&
        gateResult === undefined &&
        h.state.timeouts.has(rootGate.timer)
      ) {
        try {
          assert.equal(rootGate.timers.length, 1);
          assert.deepEqual(
            [...h.state.timeouts].filter((timer) => timer.milliseconds === 500),
            [rootGate.timer],
          );
          h.fireWait(500);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const [original, expected] of [
        [observed, expectedRootError],
        ...children.map((child) => [
          h.state.taskSetups.get(child.taskId),
          expectedChildErrors.get(child.taskId),
        ]),
      ]) {
        if (original?.promise === undefined) continue;
        const settled = await outcome(original.promise);
        if (!settled.ok && settled.error !== expected && !contains(bodyError, settled.error))
          cleanupErrors.push(settled.error);
      }
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) cleanupErrors.push(drained.error);
    }
    const failures = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
    if (failures.length > 1)
      throw new AggregateError(failures, "First cancellation/release failed", {
        cause: failures[0],
      });
    if (failures.length === 1) throw failures[0];
  });
});

test("DDD20 S2a startup: ancestor cancellation releases prepared original owner", async () => {
  await using(async (h) => {
    h.project("a.txt", "保留准备期取消的原文件\n");
    const runtime = await h.runtime(),
      card = h.bus.submit({
        title: "准备原子工件时取消祖先",
        acceptance: "原FD确认后才能物理完成",
      }),
      plan = h.state.HuntAcceptedTaskPlan.accept(
        { title: card.title, real: true, cwd: workspaceRoot, deliverable: "answer" },
        "confirm",
      ),
      reason = "原子工件准备期间取消根任务",
      rootModelGate = h.gate(),
      preparationGate = h.gate(),
      preparationEntered = Promise.withResolvers(),
      terminalReached = Promise.withResolvers(),
      terminals = new Set(),
      originalIO = h.state.onIO,
      cleanupErrors = [];
    let child,
      held,
      observed,
      record,
      childObserved,
      childRecord,
      rootModelSignal,
      rootModelThrow,
      rootFailureAtThrow,
      originalCause,
      bodyError,
      expectedRootError,
      expectedChildError,
      watchdog,
      rootDone = false,
      childDone = false,
      rootReleased = false,
      preparationReleased = false;
    const observe = (event) => {
      if (event.kind !== "task/cancelled") return;
      if (event.taskId === card.id || event.taskId === child?.taskId) terminals.add(event.taskId);
      if (terminals.has(card.id) && terminals.has(child?.taskId)) terminalReached.resolve();
    };
    const subscription = h.bus.subscribe(h.bus.lastSeq() + 1, observe);
    for (const event of subscription.replay) observe(event);
    h.state.onIO = async (event) => {
      if (originalIO !== undefined) await originalIO(event);
      if (
        held !== undefined ||
        child === undefined ||
        event.which !== "artifact" ||
        event.op !== "write"
      )
        return;
      const original = h.state.taskOwner.capture(child.taskId),
        dir = original?.artifact?.retained.dir;
      if (dir === undefined) return;
      const relative = path.relative(dir, event.name);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return;
      const snapshot = h.bus.executionSnapshot(child.taskId);
      if (snapshot.execution?.activeAction === undefined) return;
      held = {
        returned: false,
        record: original,
        snapshot,
        event,
        fds: [...h.state.managedHandles].filter(
          (fd) => fd.kind === "FD" && fd.name === event.name && !fd.closed,
        ),
      };
      preparationEntered.resolve();
      await preparationGate.wait;
      held.returned = true;
    };
    let deadline = new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("原准备FD20秒内未进入")), 20_000);
    });
    try {
      h.state.modelPlans.push(async (request) => {
        rootModelSignal = request.signal;
        const original = h.state.taskSetups.get(card.id).record;
        child = await runtime.approvals.run("owned-fixture-connection", () =>
          runtime.spawnSubtask({
            parentTaskId: card.id,
            parentSignal: original.execution.signal,
            workspaceRoot,
            task: "原准备动作尚未返回的子任务",
            caste: "scout",
            kind: "code",
            files: [],
            turns: 1,
          }),
        );
        assert.equal(child.decision, "queue");
        assert.equal(child.reason, "刺激值 5 未达阈值 6");
        await rootModelGate.wait;
        try {
          request.signal.throwIfAborted();
        } catch (error) {
          rootModelThrow = error;
          rootFailureAtThrow = record.execution.failure;
          throw error;
        }
        return h.result("已取消任务不得形成迟到回答");
      });
      runtime.approvals.run("owned-fixture-connection", () =>
        runtime.runWorkerHunt(card.id, workspaceRoot, false, plan),
      );
      observed = h.state.taskSetups.get(card.id);
      record = observed?.record;
      assert.ok(record && observed.promise);
      void record.done.then(() => {
        rootDone = true;
      });
      await Promise.race([preparationEntered.promise, deadline]);
      childObserved = h.state.taskSetups.get(child.taskId);
      childRecord = childObserved?.record;
      assert.equal(childRecord, held.record);
      assert.ok(childObserved.promise);
      void childRecord.done.then(() => {
        childDone = true;
      });
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(h.state.taskOwner.capture(child.taskId), childRecord);
      assert.equal(record.huntPlan, plan);
      record.execution.assertFor(
        h.bus,
        card.id,
        record.identity.agentId,
        record.identity.generation,
      );
      childRecord.execution.assertFor(
        h.bus,
        child.taskId,
        childRecord.identity.agentId,
        childRecord.identity.generation,
      );
      assert.equal(held.snapshot.status, "claimed");
      assert.equal(held.snapshot.lease.agentId, childRecord.identity.agentId);
      assert.equal(held.snapshot.lease.generation, childRecord.identity.generation);
      assert.equal(held.snapshot.execution.activeAction.agentId, childRecord.identity.agentId);
      assert.equal(
        held.snapshot.execution.activeAction.generation,
        childRecord.identity.generation,
      );
      assert.equal(held.snapshot.execution.blocked, undefined);
      assert.notEqual(held.snapshot.execution.receipt?.outcome, "unknown");
      assert.equal(held.fds.length, 1);
      const fd = held.fds[0];
      assert.ok(h.state.managedHandles.has(fd));
      assert.equal(fd.closed, false);
      assert.equal(fd.closes, 0);
      assert.equal(fd.firstClose, undefined);
      assert.equal(record.returned, false);
      assert.equal(childRecord.returned, false);
      assert.equal(rootDone, false);
      assert.equal(childDone, false);
      assert.equal(childRecord.startup, undefined);
      assert.equal(h.state.workerByTask.has(child.taskId), false);
      assert.equal(h.state.runtimeWorkers.length, 1);
      assert.equal(h.state.modelCalls, 1);
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("准备取消原物理终态20秒内未确认")), 20_000);
      });
      const accepted = await h.own(runtime.cancelHunt(card.id, reason));
      assert.deepEqual(plain(accepted), { ok: true, converged: false });
      originalCause = record.execution.signal.reason;
      assert.ok(originalCause instanceof Error);
      assert.equal(originalCause.message, reason);
      assert.equal(h.bus.executionSnapshot(card.id).execution.cancel.reason, reason);
      assert.equal(h.bus.executionSnapshot(child.taskId).execution?.cancel, undefined);
      assert.equal(
        h.bus.executionSnapshot(child.taskId).execution.activeAction.actionId,
        held.snapshot.execution.activeAction.actionId,
      );
      assert.equal(h.state.taskOwner.capture(card.id), record);
      assert.equal(h.state.taskOwner.capture(child.taskId), childRecord);
      assert.equal(record.returned, false);
      assert.equal(childRecord.returned, false);
      assert.equal(rootDone, false);
      assert.equal(childDone, false);
      assert.equal(rootModelGate.releases, 0);
      assert.equal(preparationGate.releases, 0);
      assert.equal(held.returned, false);
      assert.ok(fd.closes === 0 || fd.closes === 1);
      const firstCloseAtCancel = fd.firstClose;
      assert.equal(fd.closes === 1, firstCloseAtCancel !== undefined);
      assert.equal(terminals.size, 0);
      assert.equal(h.state.completes, 0);
      rootReleased = true;
      rootModelGate.release();
      preparationReleased = true;
      preparationGate.release();
      await Promise.race([terminalReached.promise, deadline]);
      const setup = await outcome(observed.promise),
        childSetup = await outcome(childObserved.promise);
      assert.equal(setup.ok, false);
      assert.equal(childSetup.ok, false);
      assert.equal(setup.error, observed.settled.error);
      assert.equal(childSetup.error, childObserved.settled.error);
      assert.ok(contains(setup.error, originalCause));
      assert.ok(contains(childSetup.error, childRecord.execution.signal.reason));
      await record.businessDone;
      await childRecord.businessDone;
      await childRecord.done;
      await record.done;
      assert.equal(record.returned, true);
      assert.equal(childRecord.returned, true);
      assert.equal(rootDone, true);
      assert.equal(childDone, true);
      expectedRootError = setup.error;
      expectedChildError = childSetup.error;
      assert.equal(childRecord.startup.factConfirmed, true);
      assert.equal(childRecord.startup.terminal, "superseded");
      assert.equal(childRecord.startup.failure, childSetup.error);
      const facts = answerFacts(h, child.taskId).filter(
        (fact) => fact?.source === "task-startup-failure",
      );
      assert.equal(facts.length, 1);
      assert.equal(facts[0].taskId, child.taskId);
      assert.equal(facts[0].rootTaskId, card.id);
      assert.equal(facts[0].agentId, childRecord.identity.agentId);
      assert.equal(facts[0].generation, childRecord.identity.generation);
      assert.equal(facts[0].error, String(childRecord.startup.failure));
      assert.equal(rootModelThrow, rootModelSignal.reason);
      assert.ok(rootModelThrow instanceof Error);
      assert.equal(rootModelThrow.message, reason);
      assert.equal(
        h.state.taskErrors.find((entry) => entry.taskId === card.id).error,
        rootFailureAtThrow ?? rootModelThrow,
      );
      assert.equal(
        h.state.taskErrors.some((entry) => entry.taskId === child.taskId),
        false,
      );
      assert.equal(h.state.workerByTask.has(child.taskId), false);
      assert.equal(h.state.runtimeWorkers.length, 1);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.state.modelPlans.length, 0);
      const firstClose = fd.firstClose;
      assert.ok(firstClose);
      if (firstCloseAtCancel !== undefined) assert.equal(firstClose, firstCloseAtCancel);
      await firstClose;
      assert.equal(fd.firstClose, firstClose);
      assert.equal(fd.closes, 1);
      assert.equal(fd.closed, true);
      assert.equal(held.returned, true);
      assert.equal(h.state.managedHandles.has(fd), false);
      for (const [id, original] of [
        [card.id, record],
        [child.taskId, childRecord],
      ]) {
        assert.equal(h.bus.taskGet(id).task.status, "cancelled");
        assert.equal(h.bus.executionSnapshot(id).lease, undefined);
        assert.equal(h.bus.executionSnapshot(id).execution?.activeAction, undefined);
        assert.equal(h.bus.executionSnapshot(id).execution?.blocked, undefined);
        assert.notEqual(h.bus.executionSnapshot(id).execution?.receipt?.outcome, "unknown");
        assert.equal(h.state.taskOwner.capture(id), undefined);
        assert.equal(h.registry.get(original.identity.agentId), undefined);
        assert.equal(
          answerFacts(h, id).some((fact) => fact?.source === "hunt-delivery-confirmed"),
          false,
        );
      }
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.outside, 0);
    } catch (error) {
      const setupError =
        observed?.settled?.status === "rejected" ? observed.settled.error : undefined;
      bodyError =
        setupError && setupError !== error
          ? new AggregateError([setupError, error], "Preparation cancellation failed", {
              cause: setupError,
            })
          : error;
    } finally {
      h.state.onIO = originalIO;
      clearTimeout(watchdog);
      deadline = new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("准备取消清理20秒内未确认")), 20_000);
      });
      try {
        const current = h.bus.executionSnapshot(card.id);
        if (!terminals.has(card.id) && current.execution?.cancel === undefined)
          await h.own(runtime.cancelHunt(card.id, "本例失败后公开收束原准备任务树"));
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (!rootReleased) {
        rootReleased = true;
        try {
          rootModelGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (!preparationReleased) {
        preparationReleased = true;
        try {
          preparationGate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (child !== undefined) {
        try {
          await Promise.race([terminalReached.promise, deadline]);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      clearTimeout(watchdog);
      subscription.unsubscribe();
      try {
        runtime.stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
      for (const [original, expected] of [
        [observed, expectedRootError],
        [childObserved, expectedChildError],
      ]) {
        if (original?.promise === undefined) continue;
        const settled = await outcome(original.promise);
        if (!settled.ok && settled.error !== expected && !contains(bodyError, settled.error))
          cleanupErrors.push(settled.error);
      }
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) cleanupErrors.push(drained.error);
    }
    const failures = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
    if (failures.length > 1)
      throw new AggregateError(failures, "Startup cancellation/release failed", {
        cause: failures[0],
      });
    if (failures.length === 1) throw failures[0];
  });
});

test("DDD20 S2a result C integration: conflicting candidate preserves original answer", async () => {
  await using(async (h) => {
    const baseline = "原三方共同正文\n",
      ours = "用户现场的独立修改\n",
      theirs = "隔离执行区的独立修改\n",
      semanticPath = h.project("a.txt", baseline),
      runtime = await h.runtime(),
      card = h.bus.submit({ title: "保留真实候选冲突", acceptance: "有冲突不得形成交付" }),
      reply = "原任务完整回答已取得；真实三方冲突必须保留，不能假称合并成功",
      refusal = "完整三方候选有真实冲突/失败；原stage/graph保留，未获准交接";
    let observed, record, semanticCell, executionCell, executionPath, expectedError, bodyError;
    const cleanupErrors = [];
    try {
      h.state.modelPlans.push(async () => {
        const actual = h.state.workerByTask.get(card.id),
          original = h.state.taskSetups.get(card.id).record;
        assert.equal(actual.execution, original.execution);
        original.execution.assertFor(h.bus, card.id, actual.actor.id, original.identity.generation);
        assert.equal(actual.deps.caste, "worker");
        assert.notEqual(actual.deps.workspaceRoot, workspaceRoot);
        assert.equal(original.huntPlan, undefined);
        executionPath = path.join(actual.deps.workspaceRoot, "a.txt");
        semanticCell = h.state.files.get(semanticPath);
        executionCell = h.state.files.get(executionPath);
        assert.ok(semanticCell && executionCell);
        assert.notEqual(semanticPath, executionPath);
        assert.notEqual(semanticCell, executionCell);
        assert.notEqual(semanticCell.ino, executionCell.ino);
        assert.equal(semanticCell.bytes.toString("utf8"), baseline);
        assert.equal(executionCell.bytes.toString("utf8"), baseline);
        // Explicit RAM external-file changes; no Worker editing tool or task state is simulated.
        semanticCell.bytes = Buffer.from(ours);
        semanticCell.mtimeNs = semanticCell.ctimeNs = ++h.state.clock;
        executionCell.bytes = Buffer.from(theirs);
        executionCell.mtimeNs = executionCell.ctimeNs = ++h.state.clock;
        return h.result(reply);
      });
      runtime.approvals.run("owned-fixture-connection", () =>
        runtime.runWorkerHunt(card.id, workspaceRoot),
      );
      observed = h.state.taskSetups.get(card.id);
      record = observed?.record;
      assert.ok(record && observed.promise);
      assert.equal(h.state.taskOwner.capture(card.id), record);
      const setup = await outcome(observed.promise);
      await record.businessDone;
      assert.equal(setup.ok, false);
      assert.equal(setup.error, observed.settled.error);
      assert.equal(setup.error.message, refusal);
      expectedError = setup.error;
      await record.done;
      assert.equal(record.returned, true);
      assert.equal(h.state.taskOwner.capture(card.id), undefined);
      const actual = h.state.workerByTask.get(card.id),
        retained = record.artifact.retained,
        facts = answerFacts(h, card.id),
        results = facts.filter((fact) => fact?.source === "worker-task-result");
      assert.equal(actual.execution, record.execution);
      assert.equal(actual.actor.id, record.identity.agentId);
      assert.equal(actual.execution.generation, record.identity.generation);
      assert.equal(record.huntPlan, undefined);
      assert.equal(results.length, 1);
      assert.equal(results[0].kind, "answer");
      assert.equal(results[0].reply, reply);
      const originalResults = h.bus
        .evidence(card.id, undefined, 100)
        .data.filter((entry) => entry.text === JSON.stringify(results[0]));
      assert.equal(originalResults.length, 1);
      assert.equal(originalResults[0].version, 1);
      assert.equal(originalResults[0].source, "appendEvidence");
      assert.equal(originalResults[0].complete, true);
      assert.equal(originalResults[0].observedGeneration, record.identity.generation);
      assert.equal(record.execution.taskId, card.id);
      assert.equal(results[0].agentId, record.identity.agentId);
      assert.equal(results[0].generation, record.identity.generation);
      assert.equal(
        h.state.taskResults.find((entry) => entry.taskId === card.id).result.reply,
        reply,
      );
      assert.equal(h.state.taskErrors.length, 0);
      const manifestCell = h.state.files.get(retained.path);
      assert.ok(manifestCell && manifestCell.bytes.length > 0);
      const manifest = manifestCell.bytes
          .toString("utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line)),
        header = manifest[0];
      assert.equal(header.source, "hunt-artifact");
      assert.equal(header.kind, "header");
      assert.equal(header.taskId, card.id);
      assert.equal(header.rootTaskId, card.id);
      assert.equal(header.agentId, record.identity.agentId);
      assert.equal(header.generation, record.identity.generation);
      assert.equal(header.artifactId, retained.artifactId);
      const candidates = manifest.filter((row) => row.phase === "candidate-complete");
      assert.equal(candidates.length, 1);
      const candidate = candidates[0].data;
      assert.equal(candidate.kind, "candidate-complete");
      assert.equal(candidate.artifactId, retained.artifactId);
      assert.equal(candidate.mode, "fs");
      assert.equal(candidate.status, "conflicted");
      assert.equal(candidate.complete, false);
      assert.equal(candidate.conflicts, 1);
      assert.equal(candidate.published, false);
      assert.equal(candidate.originalIndexWritten, false);
      assert.ok(candidate.changedPaths.includes("a.txt"));
      assert.equal(
        new Set([candidate.baseSHA256, candidate.oursSHA256, candidate.theirsSHA256]).size,
        3,
      );
      const graphBytes = h.state.files.get(candidate.graph.path).bytes;
      assert.equal(graphBytes.length, candidate.graph.bytes);
      assert.equal(hash(graphBytes), candidate.graph.sha256);
      assert.equal(candidate.sha256, candidate.graph.sha256);
      const graph = graphBytes
          .toString("utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line)),
        graphHeader = graph[0];
      assert.equal(graphHeader.kind, "header");
      assert.equal(graphHeader.status, "conflicted");
      assert.equal(graphHeader.complete, false);
      assert.equal(graphHeader.base, candidate.baseSHA256);
      assert.equal(graphHeader.ours, candidate.oursSHA256);
      assert.equal(graphHeader.theirs, candidate.theirsSHA256);
      const conflicts = graph.filter((row) => row.path === "a.txt" && row.kind === "content");
      assert.equal(conflicts.length, 1);
      const conflict = conflicts[0];
      for (const [entry, text] of [
        [conflict.base, baseline],
        [conflict.ours, ours],
        [conflict.theirs, theirs],
      ]) {
        const expected = Buffer.from(text),
          digest = hash(expected);
        assert.equal(entry.path, "a.txt");
        assert.equal(entry.type, "file");
        assert.equal(entry.bytes, expected.length);
        assert.equal(entry.sha256, digest);
        assert.equal(entry.comparisonSHA256, digest);
        const payload = entry.original.payload,
          relative = path.relative(retained.dir, payload.path);
        assert.equal(path.isAbsolute(relative), false);
        assert.equal(relative.startsWith(".."), false);
        assert.equal(h.state.files.get(payload.path).bytes.equals(expected), true);
        assert.equal(hash(h.state.files.get(payload.path).bytes), digest);
        const originals = manifest.filter(
          (row) => row.data?.kind === "snapshot-entry" && row.data.payload?.path === payload.path,
        );
        assert.equal(originals.length, 1);
        assert.equal(originals[0].data.payload.sha256, digest);
        assert.equal(originals[0].data.path, "a.txt");
      }
      const baselineRows = manifest
        .filter((row) => row.data?.kind === "retained-tree-entry")
        .map((row) => JSON.parse(row.data.entryJSON));
      assert.equal(baselineRows.filter((entry) => entry.path === "a.txt").length, 1);
      assert.equal(
        baselineRows.find((entry) => entry.path === "a.txt").sha256,
        hash(Buffer.from(baseline)),
      );
      assert.equal(h.state.files.get(semanticPath), semanticCell);
      assert.equal(h.state.files.get(executionPath), executionCell);
      assert.equal(semanticCell.bytes.toString("utf8"), ours);
      assert.equal(executionCell.bytes.toString("utf8"), theirs);
      assert.equal(h.state.modelCalls, 1);
      assert.equal(h.state.modelPlans.length, 0);
      assert.equal(h.state.runtimeWorkers.length, 1);
      assert.equal(
        evidence(h, card.id).some((text) => text.includes('"source":"soldier-candidate-review"')),
        false,
      );
      assert.equal(
        facts.some(
          (fact) =>
            fact?.kind === "hunt-check-certificate" ||
            fact?.source === "host-candidate-validation" ||
            fact?.source === "hunt-delivery-confirmed",
        ),
        false,
      );
      assert.equal(
        manifest.some(
          (row) => row.phase?.startsWith("publication-") || row.data?.kind === "hunt-publication",
        ),
        false,
      );
      assert.equal(
        [...h.state.files.keys()].some(
          (name) => name.startsWith(retained.dir + path.sep) && name.endsWith(".invocation.json"),
        ),
        false,
      );
      const terminal = h.bus.taskGet(card.id).task,
        control = h.bus.executionSnapshot(card.id);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.failure, String(setup.error));
      assert.equal(terminal.acceptanceMet, false);
      assert.equal(control.lease, undefined);
      assert.equal(control.execution?.activeAction, undefined);
      assert.equal(control.execution?.blocked, undefined);
      assert.notEqual(control.execution?.receipt?.outcome, "unknown");
      assert.equal(h.registry.get(record.identity.agentId), undefined);
      assert.equal(h.state.completes, 0);
      assert.equal(h.state.mergeCalls, 0);
      assert.equal(h.state.prepareCalls, 0);
      assert.equal(h.state.outside, 0);
    } catch (error) {
      const setupError =
        observed?.settled?.status === "rejected" ? observed.settled.error : undefined;
      bodyError =
        setupError && setupError !== error
          ? new AggregateError([setupError, error], "Conflict refusal observation failed", {
              cause: setupError,
            })
          : error;
    } finally {
      try {
        runtime.stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (observed?.promise !== undefined) {
        const setup = await outcome(observed.promise);
        if (!setup.ok && setup.error !== expectedError && !contains(bodyError, setup.error))
          cleanupErrors.push(setup.error);
      }
      const drained = await outcome(h.own(runtime.drain()));
      if (!drained.ok) cleanupErrors.push(drained.error);
    }
    const failures = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
    if (failures.length > 1)
      throw new AggregateError(failures, "Conflict refusal/release failed", { cause: failures[0] });
    if (failures.length === 1) throw failures[0];
  });
});

test("DDD20 S2a result A workspace: original artifact check precedes publication", async () => {
  await using(
    async (h) => {
      const baseline = "原默认workspace基线\n",
        changed = "原Artifact checker实际读取的候选正文\n",
        reply = "原Worker完整回答：隔离候选已修改，真实检查与交付必须分别确认。",
        semanticPath = h.project("a.txt", baseline),
        runtime = await h.runtime(),
        card = h.bus.submit({
          title: "默认workspace真实检查",
          acceptance: "原文件正文检查后才可交付",
        }),
        configPath = path.join(dir, "config.toml"),
        definition = {
          id: "owned-utf8",
          checker: "artifact",
          project_roots: [workspaceRoot],
          input_paths: ["a.txt"],
          timeout_ms: 30000,
          conditions: [{ kind: "utf8", path: "a.txt", text: changed }],
        };
      h.state.allowed.add(configPath);
      h.state.files.set(configPath, {
        bytes: Buffer.from(
          '[[hunt_checks]]\nid="owned-utf8"\nchecker="artifact"\nproject_roots=[' +
            JSON.stringify(workspaceRoot) +
            ']\ninput_paths=["a.txt"]\ntimeout_ms=30000\n[[hunt_checks.conditions]]\nkind="utf8"\npath="a.txt"\ntext=' +
            JSON.stringify(changed) +
            "\n",
        ),
        ino: ++h.state.inode,
        mode: 0o100600,
        mtimeNs: ++h.state.clock,
        ctimeNs: h.state.clock,
      });
      assert.deepEqual(plain((await h.modelClient.readHuntCheckConfig()).huntChecks), [definition]);
      const plan = h.state.HuntAcceptedTaskPlan.accept(
        { title: card.title, real: true, cwd: workspaceRoot, checkIds: [definition.id] },
        "confirm",
      ); // Omitted deliverable is the real workspace default.
      assert.equal(plan.deliverable, "workspace");
      h.state.HuntAcceptedTaskPlan.assert(plan);
      const checks = [],
        processes = [],
        Checks = h.state.HuntChecks,
        ProcessOwner = h.state.CheckProcessOwner,
        originalRun = Checks.prototype.run,
        originalBind = ProcessOwner.prototype.bind;
      Checks.prototype.run = function (...args) {
        const original = originalRun.apply(this, args),
          observation = { owner: this, args, original };
        checks.push(observation);
        void original.then(
          (value) => {
            observation.certificate = value;
          },
          (error) => {
            observation.error = error;
          },
        );
        return original;
      };
      ProcessOwner.prototype.bind = function (...args) {
        const result = originalBind.apply(this, args);
        processes.push({ owner: this, child: args[0], input: args[1].input });
        return result;
      };
      runtime.approvals.disconnect("owned-fixture-connection");
      runtime.approvals.connect("owned-fixture-connection", (notice) => {
        assert.equal(notice.tool, "bash");
        assert.ok(notice.path.includes("hunt-check-bootstrap.js"));
        h.state.approvals.push(plain(notice));
        assert.equal(
          runtime.approvals.resolveApproval(
            notice.approvalId,
            "approved",
            "owned-fixture-connection",
          ),
          true,
        );
      });
      let observed, record, expectedError, bodyError, executionPath;
      const cleanupErrors = [];
      try {
        h.state.modelPlans.push(
          async () => {
            const actual = h.state.workerByTask.get(card.id),
              original = h.state.taskSetups.get(card.id).record;
            assert.equal(actual.execution, original.execution);
            assert.equal(original.huntPlan, plan);
            original.execution.assertFor(
              h.bus,
              card.id,
              actual.actor.id,
              original.identity.generation,
            );
            assert.equal(actual.deps.caste, "worker");
            assert.notEqual(actual.deps.workspaceRoot, workspaceRoot);
            executionPath = path.join(actual.deps.workspaceRoot, "a.txt");
            const source = h.state.files.get(semanticPath),
              isolated = h.state.files.get(executionPath);
            assert.ok(source && isolated);
            assert.notEqual(source, isolated);
            assert.notEqual(source.ino, isolated.ino);
            assert.equal(source.bytes.toString("utf8"), baseline);
            assert.equal(isolated.bytes.toString("utf8"), baseline);
            // Explicit external RAM file mutation; no Worker edit tool or acceptance fact is fabricated.
            isolated.bytes = Buffer.from(changed);
            isolated.mtimeNs = isolated.ctimeNs = ++h.state.clock;
            return h.result(reply);
          },
          async (request) => {
            assert.deepEqual(plain(request.tools), []);
            assert.ok(request.messages[1].content.includes("a.txt"));
            assert.ok(request.messages[1].content.includes(changed.trim()));
            assert.equal(h.registry.list().filter((actor) => actor.caste === "soldier").length, 1);
            return h.result('{"verdict":"pass","findings":[]}');
          },
        );
        runtime.approvals.run("owned-fixture-connection", () =>
          runtime.runWorkerHunt(card.id, workspaceRoot, false, plan),
        );
        observed = h.state.taskSetups.get(card.id);
        record = observed?.record;
        assert.ok(record && observed.promise);
        assert.equal(h.state.taskOwner.capture(card.id), record);
        const setup = await outcome(observed.promise);
        await record.businessDone;
        await record.done;
        assert.equal(setup.ok, false);
        assert.equal(setup.error, observed.settled.error);
        assert.equal(setup.error.message, "缺同默认启动库存，保留成果且拒绝集成");
        expectedError = setup.error;
        assert.equal(record.huntPlan, plan);
        assert.equal(record.returned, true);
        assert.equal(h.state.taskOwner.capture(card.id), undefined);
        const retained = record.artifact.retained,
          facts = answerFacts(h, card.id),
          results = facts.filter((fact) => fact?.source === "worker-task-result"),
          certificates = facts.filter((fact) => fact?.kind === "hunt-check-certificate"),
          validations = facts.filter((fact) => fact?.source === "host-candidate-validation");
        assert.equal(results.length, 1);
        assert.equal(results[0].reply, reply);
        assert.equal(results[0].agentId, record.identity.agentId);
        assert.equal(results[0].generation, record.identity.generation);
        assert.equal(h.state.modelCalls, 2);
        assert.equal(h.state.modelPlans.length, 0);
        assert.equal(h.state.runtimeWorkers.length, 1);
        assert.equal(h.state.runtimeWorkers[0].id, record.identity.agentId);
        assert.equal(
          evidence(h, card.id).filter((text) =>
            text.includes('"source":"soldier-candidate-review"'),
          ).length,
          1,
        );
        assert.equal(checks.length, 1);
        assert.equal(processes.length, 1);
        assert.equal(certificates.length, 1);
        assert.equal(validations.length, 1);
        const original = checks[0],
          certificate = original.certificate,
          candidate = original.args[1],
          receipt = certificate.receipts[0];
        assert.equal(certificate.plan, original.args[0]);
        assert.equal(certificate.candidate, candidate);
        assert.equal(certificate.identity, retained.identity);
        assert.equal(candidate.identity, retained.identity);
        assert.equal(certificate.artifactId, retained.artifactId);
        assert.equal(certificate.plan.identity, retained.identity);
        assert.equal(certificate.plan.checks.length, 1);
        assert.deepEqual(plain(certificate.plan.checks[0].definition), definition);
        assert.equal(candidate.status, "clean");
        assert.equal(candidate.complete, true);
        assert.deepEqual(plain(candidate.changedPaths), ["a.txt"]);
        assert.equal(certificates[0].certificateSHA256, certificate.sha256);
        assert.equal(validations[0].checkCertificateSHA256, certificate.sha256);
        assert.equal(validations[0].published, false);
        assert.equal(certificate.receipts.length, 1);
        assert.equal(receipt.planSHA256, certificate.plan.sha256);
        assert.equal(receipt.candidateSHA256, candidate.sha256);
        assert.equal(receipt.action.outcome, "succeeded");
        assert.equal(receipt.facts.checker, "artifact");
        assert.equal(receipt.facts.passed, true);
        assert.deepEqual(plain(receipt.facts.counts), {
          total: 1,
          passed: 1,
          failed: 0,
          skipped: 0,
          pending: 0,
        });
        assert.deepEqual(plain(receipt.facts.actualFiles), [
          path.join(candidate.candidateRoot, "a.txt"),
        ]);
        assert.equal(receipt.facts.actualInputs.length, 1);
        assert.equal(
          receipt.facts.actualInputs[0].path,
          path.join(receipt.dependencies.descriptor.resolutionRoot, "a.txt"),
        );
        assert.equal(receipt.facts.actualInputs[0].sha256, hash(Buffer.from(changed)));
        const process = processes[0],
          child = process.child,
          snapshot = process.owner.snapshot;
        process.owner.assertSettled();
        assert.equal(process.owner.hasFailure, false);
        assert.equal(snapshot.childRecorded, true);
        assert.equal(snapshot.childClosed, true);
        assert.deepEqual(plain(snapshot.pipes), { stdin: true, stdout: true, stderr: true });
        assert.equal(snapshot.inputAccepted, true);
        assert.equal(snapshot.inputCallbackSettled, true);
        assert.equal(snapshot.inputSHA256, hash(process.input));
        assert.equal(snapshot.exitCode, 0);
        assert.equal(snapshot.exitSignal, null);
        assert.deepEqual(plain(receipt.process), plain(snapshot));
        assert.equal(child.closed, true);
        assert.ok(child.stdio.every((pipe) => pipe.closed));
        await child.done;
        const raw = h.state.files.get(receipt.stdout.path).bytes;
        assert.equal(hash(raw), receipt.stdout.sha256);
        assert.equal(raw.length, snapshot.rawBytes.stdout);
        assert.ok(raw.includes(Buffer.from("\nCODANT-CHECK-V1 ")));
        assert.ok(raw.includes(Buffer.from("\nCODANT-CHECK-END\n")));
        assert.equal(h.state.files.get(receipt.stderr.path).bytes.length, 0);
        assert.equal(
          h.state.events.filter(
            (event) => event.op === "bootstrap-original-main" && event.inverseExact,
          ).length,
          1,
        );
        assert.equal(h.state.artifactBridge.children.size, 0);
        assert.equal(h.state.artifactBridge.syncFDs.size, 0);
        assert.equal(h.state.approvals.length, 1);
        assert.equal(h.state.approvals[0].executionIdentity.taskId, card.id);
        assert.equal(h.state.approvals[0].executionIdentity.agentId, record.identity.agentId);
        assert.equal(h.state.approvals[0].executionIdentity.generation, record.identity.generation);
        const manifest = h.state.files
            .get(path.join(retained.dir, "manifest.jsonl"))
            .bytes.toString("utf8")
            .trim()
            .split("\n")
            .map(JSON.parse),
          candidateRows = manifest.filter((row) => row.data?.kind === "candidate-complete");
        assert.equal(candidateRows.length, 1);
        assert.equal(candidateRows[0].data.sha256, candidate.sha256);
        assert.equal(candidateRows[0].data.status, "clean");
        assert.equal(candidateRows[0].data.published, false);
        assert.equal(
          manifest.some(
            (row) => row.phase?.startsWith("publication-") || row.data?.kind === "hunt-publication",
          ),
          false,
        );
        assert.equal(
          facts.some((fact) => fact?.source === "hunt-delivery-confirmed"),
          false,
        );
        assert.equal(h.state.files.get(semanticPath).bytes.toString("utf8"), baseline);
        assert.equal(h.state.files.get(executionPath).bytes.toString("utf8"), changed);
        const terminal = h.bus.taskGet(card.id).task,
          control = h.bus.executionSnapshot(card.id);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure, String(setup.error));
        assert.equal(control.lease, undefined);
        assert.equal(control.execution?.activeAction, undefined);
        assert.equal(control.execution?.blocked, undefined);
        assert.notEqual(control.execution?.receipt?.outcome, "unknown");
        assert.equal(h.state.completes, 0);
        assert.equal(h.state.mergeCalls, 0);
        assert.equal(h.state.prepareCalls, 0);
        assert.equal(h.registry.get(record.identity.agentId), undefined);
        assert.equal(h.state.outside, 0);
      } catch (error) {
        bodyError = error;
      } finally {
        Checks.prototype.run = originalRun;
        ProcessOwner.prototype.bind = originalBind;
        try {
          runtime.stop();
        } catch (error) {
          cleanupErrors.push(error);
        }
        if (observed?.promise !== undefined) {
          const setup = await outcome(observed.promise);
          if (!setup.ok && setup.error !== expectedError && !contains(bodyError, setup.error))
            cleanupErrors.push(setup.error);
        }
        const drained = await outcome(h.own(runtime.drain()));
        if (!drained.ok) cleanupErrors.push(drained.error);
      }
      const failures = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
      if (failures.length > 1)
        throw new AggregateError(failures, "Original artifact check/release failed", {
          cause: failures[0],
        });
      if (failures.length === 1) throw failures[0];
    },
    { artifactChildBridge: true },
  );
});

test("DDD20 S2a result A workspace integration: original checks and retained publication deliver", async () => {
  let persistence;
  await using(
    async (h) => {
      persistence = h.state.taskPersistence;
      const baseline = "原默认workspace交付前像\n",
        changed = "真实候选检查后发布的完整正文\n",
        reply = "原Worker完整回答：仅修改隔离候选，最终交付由真实检查与独立发布审批确认。",
        semanticPath = h.project("a.txt", baseline),
        originalCell = h.state.files.get(semanticPath),
        runtime = await h.runtime(),
        card = h.bus.submit({
          title: "默认workspace完整交付",
          acceptance: "保留前像并交付已检查正文",
        }),
        definition = {
          id: "delivery-utf8",
          checker: "artifact",
          project_roots: [workspaceRoot],
          input_paths: ["a.txt"],
          timeout_ms: 30000,
          conditions: [{ kind: "utf8", path: "a.txt", text: changed }],
        },
        configPath = path.join(dir, "config.toml");
      assert.ok(persistence.store.isOpen);
      assert.equal(persistence.databases.length, 1);
      const database = persistence.databases[0].db;
      assert.equal(database.isOpen, true);
      assert.equal(persistence.source.deps.store, persistence.store);
      assert.equal(persistence.source.deps.bus, h.bus);
      assert.equal(persistence.inventory.source, persistence.source);
      assert.equal(persistence.startup.source, "retained-hunt-artifact-inventory");
      h.state.allowed.add(configPath);
      h.state.files.set(configPath, {
        bytes: Buffer.from(
          '[[hunt_checks]]\nid="delivery-utf8"\nchecker="artifact"\nproject_roots=[' +
            JSON.stringify(workspaceRoot) +
            ']\ninput_paths=["a.txt"]\ntimeout_ms=30000\n' +
            '[[hunt_checks.conditions]]\nkind="utf8"\npath="a.txt"\ntext=' +
            JSON.stringify(changed) +
            "\n",
        ),
        ino: ++h.state.inode,
        mode: 0o100600,
        mtimeNs: ++h.state.clock,
        ctimeNs: h.state.clock,
      });
      assert.deepEqual(plain((await h.modelClient.readHuntCheckConfig()).huntChecks), [definition]);
      const plan = h.state.HuntAcceptedTaskPlan.accept(
        { title: card.title, real: true, cwd: workspaceRoot, checkIds: [definition.id] },
        "confirm",
      );
      assert.equal(plan.deliverable, "workspace");
      h.state.HuntAcceptedTaskPlan.assert(plan);
      const checks = [],
        Checks = h.state.HuntChecks,
        originalRun = Checks.prototype.run;
      Checks.prototype.run = function (...args) {
        const original = originalRun.apply(this, args),
          observation = { owner: this, args, original };
        checks.push(observation);
        void original.then(
          (certificate) => {
            observation.certificate = certificate;
          },
          (error) => {
            observation.error = error;
          },
        );
        return original;
      };
      runtime.approvals.disconnect("owned-fixture-connection");
      runtime.approvals.connect("owned-fixture-connection", (notice) => {
        assert.ok(["bash", "hunt_publish"].includes(notice.tool));
        if (notice.tool === "bash") assert.ok(notice.path.includes("hunt-check-bootstrap.js"));
        else {
          assert.equal(notice.path, workspaceRoot);
          const original = persistence.publicationPlans[0],
            preview = JSON.parse(notice.preview);
          assert.equal(original.candidate, checks[0].certificate.candidate);
          assert.equal(preview.fingerprint, original.fingerprint);
          assert.equal(preview.checkPlanSHA256, checks[0].certificate.plan.sha256);
          assert.equal(h.state.files.get(semanticPath), originalCell);
          assert.equal(originalCell.bytes.toString("utf8"), baseline);
        }
        h.state.approvals.push(plain(notice));
        assert.equal(
          runtime.approvals.resolveApproval(
            notice.approvalId,
            "approved",
            "owned-fixture-connection",
          ),
          true,
        );
      });
      let observed, record, bodyError, executionPath;
      const cleanupErrors = [];
      try {
        h.state.modelPlans.push(
          async () => {
            const actual = h.state.workerByTask.get(card.id),
              owned = h.state.taskSetups.get(card.id).record;
            assert.equal(actual.execution, owned.execution);
            assert.equal(owned.huntPlan, plan);
            owned.execution.assertFor(h.bus, card.id, actual.actor.id, owned.identity.generation);
            assert.notEqual(actual.deps.workspaceRoot, workspaceRoot);
            executionPath = path.join(actual.deps.workspaceRoot, "a.txt");
            const isolated = h.state.files.get(executionPath);
            assert.notEqual(isolated, originalCell);
            assert.notEqual(isolated.ino, originalCell.ino);
            assert.equal(isolated.bytes.toString("utf8"), baseline);
            isolated.bytes = Buffer.from(changed); // External RAM FS only; original candidate pipeline consumes it.
            isolated.mtimeNs = isolated.ctimeNs = ++h.state.clock;
            return h.result(reply);
          },
          async (request) => {
            assert.deepEqual(plain(request.tools), []);
            assert.ok(request.messages[1].content.includes("a.txt"));
            assert.ok(request.messages[1].content.includes(changed.trim()));
            assert.equal(h.registry.list().filter((actor) => actor.caste === "soldier").length, 1);
            return h.result('{"verdict":"pass","findings":[]}');
          },
        );
        runtime.approvals.run("owned-fixture-connection", () =>
          runtime.runWorkerHunt(card.id, workspaceRoot, false, plan),
        );
        observed = h.state.taskSetups.get(card.id);
        record = observed?.record;
        assert.ok(record && observed.promise);
        const setup = await outcome(observed.promise);
        if (!setup.ok) throw setup.error;
        await record.businessDone;
        await record.done;
        assert.equal(record.returned, true);
        assert.equal(record.huntPlan, plan);
        assert.equal(h.state.taskOwner.capture(card.id), undefined);
        const retained = record.artifact.retained,
          facts = answerFacts(h, card.id),
          result = facts.filter((fact) => fact?.source === "worker-task-result"),
          validations = facts.filter((fact) => fact?.source === "host-candidate-validation"),
          certFacts = facts.filter((fact) => fact?.kind === "hunt-check-certificate"),
          deliveries = facts.filter((fact) => fact?.source === "hunt-delivery-confirmed");
        assert.equal(result.length, 1);
        assert.equal(result[0].reply, reply);
        assert.equal(result[0].agentId, record.identity.agentId);
        assert.equal(result[0].generation, record.identity.generation);
        assert.equal(checks.length, 1);
        const certificate = checks[0].certificate,
          candidate = certificate.candidate;
        assert.equal(certificate.plan, checks[0].args[0]);
        assert.equal(candidate, checks[0].args[1]);
        assert.equal(certificate.identity, retained.identity);
        assert.equal(candidate.identity, retained.identity);
        assert.equal(certificate.plan.identity, retained.identity);
        assert.equal(retained.identity.rootTaskId, card.id);
        assert.equal(retained.identity.parentTaskId, null);
        const reviewTexts = evidence(h, card.id).filter((text) =>
          text.startsWith("── 完整候选兵蚁审查（pass）──\n"),
        );
        assert.equal(reviewTexts.length, 1);
        const review = JSON.parse(reviewTexts[0].split("\n")[1]);
        assert.equal(review.source, "soldier-candidate-review");
        assert.deepEqual(review.identity, plain(candidate.identity));
        assert.equal(review.artifactId, retained.artifactId);
        assert.equal(review.candidateSHA256, candidate.sha256);
        assert.equal(review.complete, true);
        assert.equal(review.truncated, false);
        assert.equal(review.report.verdict, "pass");
        assert.deepEqual(review.report.findings, []);
        assert.equal(review.reportSHA256, hash(Buffer.from(JSON.stringify(review.report))));
        assert.equal(validations[0].reviewReportSHA256, review.reportSHA256);
        assert.equal(validations[0].diffSHA256, review.diffSHA256);
        assert.equal(candidate.status, "clean");
        assert.deepEqual(plain(candidate.changedPaths), ["a.txt"]);
        assert.deepEqual(plain(certificate.plan.checks[0].definition), definition);
        assert.equal(certFacts.length, 1);
        assert.equal(certFacts[0].certificateSHA256, certificate.sha256);
        assert.equal(validations.length, 1);
        assert.equal(validations[0].checkCertificateSHA256, certificate.sha256);
        assert.equal(certificate.receipts[0].facts.passed, true);
        assert.equal(certificate.receipts[0].process.childClosed, true);
        assert.deepEqual(plain(certificate.receipts[0].process.pipes), {
          stdin: true,
          stdout: true,
          stderr: true,
        });
        assert.equal(certificate.receipts[0].process.exitCode, 0);
        assert.equal(deliveries.length, 1);
        assert.equal(deliveries[0].deliverable, "workspace");
        assert.equal(deliveries[0].candidateSHA256, candidate.sha256);
        assert.equal(deliveries[0].checkPlanSHA256, certificate.plan.sha256);
        assert.equal(persistence.publicationPlans.length, 1);
        const publication = persistence.publicationPlans[0],
          operation = publication.operations[0];
        assert.equal(publication.candidate, candidate);
        assert.equal(publication.checkPlanSHA256, certificate.plan.sha256);
        assert.equal(publication.operations.length, 1);
        assert.equal(operation.kind, "update");
        assert.equal(operation.path, "a.txt");
        assert.equal(h.state.files.get(operation.backupPath), originalCell);
        assert.equal(originalCell.bytes.toString("utf8"), baseline);
        const delivered = h.state.files.get(semanticPath),
          stage = h.state.files.get(operation.stagingPath);
        assert.equal(delivered, stage);
        assert.notEqual(delivered, originalCell);
        assert.notEqual(delivered.ino, originalCell.ino);
        assert.equal(delivered.nlink, 2n);
        assert.equal(delivered.bytes.toString("utf8"), changed);
        assert.equal(h.state.files.get(executionPath).bytes.toString("utf8"), changed);
        assert.equal(
          h.state.events.filter(
            (event) => event.op === "publication-rename" && event.cell === originalCell,
          ).length,
          1,
        );
        assert.equal(h.state.events.filter((event) => event.op === "publication-link").length, 2);
        assert.ok(persistence.publicationFDs.length > 0);
        for (const fd of persistence.publicationFDs) {
          assert.equal(fd.closed, true);
          assert.equal(fd.closes, 1);
          await fd.firstClose;
        }
        assert.deepEqual(
          h.state.approvals.map((notice) => notice.tool),
          ["bash", "hunt_publish"],
        );
        assert.notEqual(h.state.approvals[0].approvalId, h.state.approvals[1].approvalId);
        const publicationFacts = facts.filter((fact) => fact?.kind === "hunt-publication");
        assert.equal(
          publicationFacts.filter((fact) => fact.phase === "operation-confirmed").length,
          1,
        );
        const completed = publicationFacts.filter((fact) => fact.phase === "complete");
        assert.equal(completed.length, 1);
        assert.equal(completed[0].resourcesClosed, true);
        assert.equal(completed[0].outcome, "succeeded");
        assert.equal(completed[0].fingerprint, publication.fingerprint);
        const page = await persistence.inventory.list({ taskId: card.id });
        assert.equal(page.complete, true);
        assert.equal(page.prefix.source, "task-store-journal");
        assert.equal(page.prefix.throughSeq, persistence.store.watermarks.lastJournalSeq);
        assert.ok(page.prefix.throughSeq > persistence.startup.prefix.throughSeq);
        const row = page.data.find((row) => row.header?.artifactId === retained.artifactId);
        assert.ok(row);
        assert.equal(row.binding.bound, true);
        assert.equal(row.binding.closeConfirmed, true);
        assert.equal(row.binding.manifestConfirmed, true);
        assert.equal(row.resourceObservation, "original-owner-close-evidence");
        assert.equal(row.publications.length, 1);
        assert.equal(row.publications[0].confirmedOperations, 1);
        assert.equal(row.publications[0].pendingOperations, 0);
        assert.equal(row.publications[0].unknown, false);
        assert.equal(row.publications[0].resourcesClosed, true);
        assert.equal(persistence.inventory.resourcesConfirmed, true);
        const control = h.bus.executionSnapshot(card.id),
          terminal = h.bus.taskGet(card.id).task;
        assert.equal(terminal.status, "completed");
        assert.equal(terminal.acceptanceMet, true);
        assert.equal(control.lease, undefined);
        assert.equal(control.execution?.activeAction, undefined);
        assert.equal(control.execution?.blocked, undefined);
        assert.equal(h.state.completes, 1);
        assert.equal(h.state.failures, 0);
        assert.equal(h.state.modelCalls, 2);
        assert.equal(h.state.modelPlans.length, 0);
        assert.equal(h.registry.get(record.identity.agentId), undefined);
        assert.equal(h.state.artifactBridge.children.size, 0);
        assert.equal(h.state.artifactBridge.syncFDs.size, 0);
        assert.equal(h.state.outside, 0);
      } catch (error) {
        bodyError = error;
      } finally {
        Checks.prototype.run = originalRun;
        try {
          runtime.stop();
        } catch (error) {
          cleanupErrors.push(error);
        }
        if (observed?.promise !== undefined) {
          const setup = await outcome(observed.promise);
          if (!setup.ok && !contains(bodyError, setup.error)) cleanupErrors.push(setup.error);
        }
        const drained = await outcome(h.own(runtime.drain()));
        if (!drained.ok) cleanupErrors.push(drained.error);
      }
      const errors = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
      if (errors.length > 0)
        throw new AggregateError(errors, "Original workspace delivery/release failed", {
          cause: errors[0],
        });
    },
    { artifactChildBridge: true, workspaceDelivery: true },
  );
  assert.equal(persistence.inventory.resourcesConfirmed, true);
  assert.equal(persistence.store.isOpen, false);
  assert.equal(persistence.databases[0].closeReturned, true);
  assert.equal(persistence.databases[0].db.isOpen, false);
});

test("DDD20 S2a result A workspace integration: live parent worker child delivers original publication", async () => {
  let persistence;
  await using(
    async (h) => {
      persistence = h.state.taskPersistence;
      const baselineHandles = [...h.state.handles],
        baselineActors = h.registry.list(),
        baseline = "原活父现场前像\n",
        changed = "原worker子任务真实完整交付正文\n",
        reply = "原worker子任务完整回答：成果仅由同原父来源、实际检查及新发布审批交付。",
        semanticPath = h.project("a.txt", baseline),
        originalCell = h.state.files.get(semanticPath),
        runtime = await h.runtime(),
        Checks = h.state.HuntChecks,
        Subtasks = h.state.Subtasks,
        originalRun = Checks.prototype.run,
        originalInstall = Subtasks.prototype.installHandoff,
        checks = [],
        borrowed = [],
        cleanupErrors = [];
      Checks.prototype.run = function (...args) {
        const original = originalRun.apply(this, args),
          observation = { owner: this, args, original };
        checks.push(observation);
        void original.then(
          (certificate) => {
            observation.certificate = certificate;
          },
          (error) => {
            observation.error = error;
          },
        );
        return original;
      };
      Subtasks.prototype.installHandoff = function (taskId, candidate, checkValidated, publish) {
        return originalInstall.call(this, taskId, candidate, checkValidated, (parent) => {
          parent.assertCurrent();
          borrowed.push({ taskId, candidate, parent }); // Original Handoff supplies this original capability.
          return publish(parent);
        });
      };
      runtime.approvals.disconnect("owned-fixture-connection");
      runtime.approvals.connect("owned-fixture-connection", (notice) => {
        const parent = h.state.parents.get(runtime);
        assert.ok(parent?.original && !parent.physical);
        parent.original.execution.assertCurrent();
        parent.original.assertSourceCurrent();
        assert.ok(["bash", "hunt_publish"].includes(notice.tool));
        if (notice.tool === "bash") assert.ok(notice.path.includes("hunt-check-bootstrap.js"));
        else {
          const plan = persistence.publicationPlans[0],
            preview = JSON.parse(notice.preview);
          assert.equal(notice.path, workspaceRoot);
          assert.equal(plan.candidate, checks[0].certificate.candidate);
          assert.equal(preview.fingerprint, plan.fingerprint);
          assert.equal(preview.checkPlanSHA256, checks[0].certificate.plan.sha256);
          assert.equal(h.state.files.get(semanticPath), originalCell);
        }
        h.state.approvals.push(plain(notice));
        assert.equal(
          runtime.approvals.resolveApproval(
            notice.approvalId,
            "approved",
            "owned-fixture-connection",
          ),
          true,
        );
      });
      let taskId, parent, observed, record, executionPath, actualExecution, bodyError;
      try {
        h.state.modelPlans.push(
          async () => {
            const active = [...h.state.workerByTask.values()].filter((item) => item.running);
            assert.equal(active.length, 1);
            const actual = active[0],
              source = h.state.parents.get(runtime),
              owned = h.state.taskSetups.get(actual.taskId).record;
            assert.ok(source?.original && !source.physical && !source.returned);
            assert.equal(
              runtime.sessions.captureTask(source.taskId).execution,
              source.original.execution,
            );
            source.original.execution.assertCurrent();
            source.original.assertSourceCurrent();
            assert.equal(actual.deps.caste, "worker");
            assert.equal(actual.execution, owned.execution);
            assert.notEqual(actual.execution, source.original.execution);
            actualExecution = actual.execution;
            owned.execution.assertFor(
              h.bus,
              actual.taskId,
              actual.actor.id,
              owned.identity.generation,
            );
            assert.equal(owned.artifact.retained.identity.rootTaskId, source.taskId);
            assert.equal(owned.artifact.retained.identity.parentTaskId, source.taskId);
            assert.equal(owned.huntPlan.deliverable, "workspace");
            assert.deepEqual(plain(owned.huntPlan.checkIds), ["owned-read"]);
            h.state.HuntAcceptedTaskPlan.assert(owned.huntPlan);
            assert.equal(
              owned.huntPlan.permissionCeiling,
              runtime.sessions.permissionModeForTask(source.taskId),
            );
            assert.notEqual(actual.deps.workspaceRoot, workspaceRoot);
            executionPath = path.join(actual.deps.workspaceRoot, "a.txt");
            const isolated = h.state.files.get(executionPath);
            assert.notEqual(isolated, originalCell);
            assert.notEqual(isolated.ino, originalCell.ino);
            assert.equal(isolated.bytes.toString("utf8"), baseline);
            isolated.bytes = Buffer.from(changed); // RAM FS mutation, consumed by original child candidate capture.
            isolated.mtimeNs = isolated.ctimeNs = ++h.state.clock;
            return h.result(reply);
          },
          async (request) => {
            assert.deepEqual(plain(request.tools), []);
            assert.equal(request.messages.length, 2);
            assert.ok(request.messages[1].content.includes("a.txt"));
            assert.ok(request.messages[1].content.includes(changed.trim()));
            const soldiers = h.registry.list().filter((actor) => actor.caste === "soldier");
            assert.equal(soldiers.length, 1);
            assert.equal(soldiers[0].status, "running");
            assert.equal(h.state.parents.get(runtime).modelCalls, 0);
            return h.result('{"verdict":"pass","findings":[]}');
          },
        );
        taskId = await dispatched(h, runtime, "child");
        parent = h.state.parents.get(runtime);
        observed = h.state.taskSetups.get(taskId);
        record = observed?.record;
        assert.ok(parent?.original && record && observed.promise);
        const setup = await outcome(observed.promise);
        if (!setup.ok) throw setup.error;
        await record.businessDone;
        await record.done;
        assert.equal(record.returned, true);
        assert.equal(h.state.taskOwner.capture(taskId), undefined);
        assert.equal(record.execution, actualExecution);
        assert.throws(() => record.execution.assertCurrent());
        parent.original.execution.assertCurrent();
        parent.original.assertSourceCurrent();
        assert.equal(parent.returned, false);
        assert.equal(parent.physical, false);
        assert.equal(parent.submissionDone, false);
        assert.equal(parent.outcome, undefined);
        assert.equal(parent.gate.releases, 0);
        assert.equal(parent.modelCalls, 0);
        assert.equal(parent.streamCalls, 0);
        const history = h.bus.delegationHistory(taskId),
          card = h.bus.taskGet(taskId).task,
          delegation = history.task.originalDelegation,
          retained = record.artifact.retained,
          facts = answerFacts(h, taskId),
          result = facts.filter((fact) => fact?.source === "worker-task-result"),
          validation = facts.filter((fact) => fact?.source === "host-candidate-validation"),
          deliveries = facts.filter((fact) => fact?.source === "hunt-delivery-confirmed"),
          selections = facts.filter((fact) => fact?.source === "subtask-check-selection");
        assert.equal(history.sourceComplete, true);
        assert.equal(history.source, "journal");
        assert.equal(history.task.id, taskId);
        assert.ok(delegation);
        assert.equal(card.rootTaskId, parent.taskId);
        assert.equal(card.parentTaskId, parent.taskId);
        assert.equal(delegation.parentTaskId, parent.taskId);
        assert.equal(delegation.parentAgentId, parent.original.identity.agentId);
        assert.equal(delegation.parentGeneration, parent.original.identity.generation);
        assert.equal(delegation.caste, "worker");
        assert.deepEqual(plain(delegation.files), ["a.txt"]);
        assert.equal(result.length, 1);
        assert.equal(result[0].reply, reply);
        assert.equal(result[0].agentId, record.identity.agentId);
        assert.equal(result[0].generation, record.identity.generation);
        assert.equal(selections.length, 1);
        assert.equal(selections[0].parentKind, "session");
        assert.equal(selections[0].selection, "explicit");
        assert.equal(selections[0].deliverable, "workspace");
        assert.deepEqual(selections[0].checkIds, ["owned-read"]);
        assert.equal(checks.length, 1);
        const certificate = checks[0].certificate,
          candidate = certificate.candidate,
          receipt = certificate.receipts[0];
        assert.equal(certificate.plan, checks[0].args[0]);
        assert.equal(candidate, checks[0].args[1]);
        assert.equal(candidate.identity, retained.identity);
        assert.equal(certificate.identity, retained.identity);
        assert.equal(certificate.plan.identity, retained.identity);
        assert.equal(candidate.identity.taskId, taskId);
        assert.equal(candidate.identity.rootTaskId, parent.taskId);
        assert.equal(candidate.identity.parentTaskId, parent.taskId);
        assert.equal(candidate.complete, true);
        assert.equal(candidate.status, "clean");
        assert.deepEqual(plain(candidate.changedPaths), ["a.txt"]);
        assert.equal(receipt.facts.passed, true);
        assert.equal(receipt.facts.counts.total, 1);
        assert.deepEqual(plain(receipt.facts.actualInputs), []);
        assert.equal(receipt.process.childClosed, true);
        assert.deepEqual(plain(receipt.process.pipes), { stdin: true, stdout: true, stderr: true });
        assert.equal(receipt.process.exitCode, 0);
        const reviewTexts = evidence(h, taskId).filter((text) =>
          text.startsWith("── 完整候选兵蚁审查（pass）──\n"),
        );
        assert.equal(reviewTexts.length, 1);
        const review = JSON.parse(reviewTexts[0].split("\n")[1]);
        assert.deepEqual(review.identity, plain(candidate.identity));
        assert.equal(review.candidateSHA256, candidate.sha256);
        assert.equal(review.complete, true);
        assert.equal(review.truncated, false);
        assert.equal(review.report.verdict, "pass");
        assert.equal(validation.length, 1);
        assert.equal(validation[0].checkCertificateSHA256, certificate.sha256);
        assert.equal(validation[0].reviewReportSHA256, review.reportSHA256);
        assert.equal(borrowed.length, 1);
        assert.equal(borrowed[0].taskId, taskId);
        assert.equal(borrowed[0].candidate, candidate);
        assert.equal(borrowed[0].parent.taskId, parent.taskId);
        assert.equal(borrowed[0].parent.execution, parent.original.execution);
        assert.equal(persistence.publicationPlans.length, 1);
        const publication = persistence.publicationPlans[0],
          op = publication.operations[0],
          completed = facts.filter(
            (fact) => fact?.kind === "hunt-publication" && fact.phase === "complete",
          );
        assert.equal(publication.candidate, candidate);
        assert.equal(publication.checkPlanSHA256, certificate.plan.sha256);
        assert.equal(publication.operations.length, 1);
        assert.equal(op.kind, "update");
        assert.equal(op.path, "a.txt");
        assert.equal(op.next.type, "file");
        assert.equal(op.next.sha256, hash(Buffer.from(changed)));
        assert.equal(h.state.files.get(op.backupPath), originalCell);
        assert.equal(originalCell.bytes.toString("utf8"), baseline);
        const installed = h.state.files.get(semanticPath);
        assert.equal(installed, h.state.files.get(op.stagingPath));
        assert.notEqual(installed.ino, originalCell.ino);
        assert.equal(installed.nlink, 2n);
        assert.equal(installed.bytes.toString("utf8"), changed);
        assert.equal(hash(installed.bytes), op.next.sha256);
        assert.equal(completed.length, 1);
        assert.equal(completed[0].resourcesClosed, true);
        assert.equal(completed[0].outcome, "succeeded");
        assert.equal(completed[0].rootTaskId, parent.taskId);
        assert.equal(completed[0].parentTaskId, parent.taskId);
        assert.equal(deliveries.length, 1);
        assert.equal(deliveries[0].taskId, taskId);
        assert.equal(deliveries[0].rootTaskId, parent.taskId);
        assert.equal(deliveries[0].parentTaskId, parent.taskId);
        assert.equal(deliveries[0].candidateSHA256, candidate.sha256);
        assert.equal(deliveries[0].checkPlanSHA256, certificate.plan.sha256);
        assert.equal(deliveries[0].deliverable, "workspace");
        assert.deepEqual(
          h.state.approvals.map((notice) => notice.tool),
          ["bash", "hunt_publish"],
        );
        assert.notEqual(h.state.approvals[0].approvalId, h.state.approvals[1].approvalId);
        for (const notice of h.state.approvals)
          assert.equal(notice.executionIdentity.taskId, taskId);
        const page = await persistence.inventory.list({ taskId }),
          row = page.data.find((row) => row.header?.artifactId === retained.artifactId);
        assert.ok(row);
        assert.equal(page.complete, true);
        assert.equal(page.prefix.throughSeq, persistence.store.watermarks.lastJournalSeq);
        assert.equal(row.binding.bound, true);
        assert.equal(row.binding.closeConfirmed, true);
        assert.equal(row.binding.manifestConfirmed, true);
        assert.equal(row.binding.origin.rootTaskId, parent.taskId);
        assert.equal(row.binding.origin.parentTaskId, parent.taskId);
        assert.equal(row.publications.length, 1);
        assert.equal(row.publications[0].confirmedOperations, 1);
        assert.equal(row.publications[0].unknown, false);
        assert.equal(row.publications[0].resourcesClosed, true);
        assert.equal(card.status, "completed");
        assert.equal(card.acceptanceMet, true);
        const control = h.bus.executionSnapshot(taskId);
        assert.equal(control.lease, undefined);
        assert.equal(control.execution?.activeAction, undefined);
        assert.equal(control.execution?.blocked, undefined);
        assert.notEqual(control.execution?.receipt?.outcome, "unknown");
        assert.equal(h.state.completes, 1);
        assert.equal(h.state.failures, 0);
        assert.equal(h.state.modelCalls, 2);
        assert.equal(h.state.modelPlans.length, 0);
        assert.equal(h.registry.get(record.identity.agentId), undefined);
        assert.equal(h.state.artifactBridge.children.size, 0);
        assert.equal(h.state.artifactBridge.syncFDs.size, 0);
        for (const fd of persistence.publicationFDs) {
          assert.equal(fd.closed, true);
          await fd.firstClose;
        }
        assert.equal(runtime.hasActiveWork(), true); // Original parent is still live; no synthetic all-close.
        assert.equal(h.state.outside, 0);
      } catch (error) {
        bodyError = error;
      } finally {
        Checks.prototype.run = originalRun;
        Subtasks.prototype.installHandoff = originalInstall;
        try {
          runtime.stop();
        } catch (error) {
          cleanupErrors.push(error);
        }
        parent ??= h.state.parents.get(runtime);
        if (parent?.original && parent.gate.releases === 0) {
          try {
            h.releaseParent(runtime);
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
        observed ??= taskId === undefined ? undefined : h.state.taskSetups.get(taskId);
        if (observed?.promise !== undefined) {
          const setup = await outcome(observed.promise);
          if (!setup.ok && !contains(bodyError, setup.error)) cleanupErrors.push(setup.error);
        }
        const drained = await outcome(h.own(runtime.drain()));
        if (!drained.ok) cleanupErrors.push(drained.error);
        if (parent?.original) {
          const submitted = await outcome(parent.submission);
          if (submitted.ok)
            cleanupErrors.push(new Error("Original held parent unexpectedly dispatched"));
          else if (!contains(submitted.error, parent.original.execution.signal.reason))
            cleanupErrors.push(submitted.error);
          await parent.original.done;
          await parent.node.done;
        }
      }
      const errors = [bodyError, ...cleanupErrors].filter((error) => error !== undefined);
      if (errors.length)
        throw new AggregateError(
          errors,
          "Original live parent/worker child delivery retirement failed",
          { cause: errors[0] },
        );
      assert.equal(parent.returned, true);
      assert.equal(parent.physical, true);
      assert.equal(parent.submissionDone, true);
      assert.equal(parent.gate.releases, 1);
      assert.equal(parent.modelCalls, 0);
      assert.equal(parent.streamCalls, 0);
      assert.equal(runtime.hasActiveWork(), false);
      // Runtime retires its own resources; the original fixture Manager remains owned by using().
      assert.equal(h.state.handles.size, baselineHandles.length);
      for (const handle of baselineHandles) assert.equal(h.state.handles.has(handle), true);
      assert.equal(h.registry.list().length, baselineActors.length);
      for (const actor of baselineActors) assert.equal(h.registry.get(actor.id), actor);
    },
    { artifactChildBridge: true, workspaceDelivery: true },
  );
  assert.equal(persistence.inventory.resourcesConfirmed, true);
  assert.equal(persistence.store.isOpen, false);
  assert.equal(persistence.databases[0].closeReturned, true);
  assert.equal(persistence.databases[0].db.isOpen, false);
});
