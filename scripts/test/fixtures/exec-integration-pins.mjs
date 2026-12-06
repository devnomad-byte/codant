// DDD24 B/C3: metadata admission remains empty until exact source/fixture freeze.
export const integrationSourcePins = Object.freeze({
  "packages/core/src/bus/clock.ts":
    "7c99aa6746a13a37ecb025cb057ac4beaa5974efb56eabdbe32594b318e7535a",
  "packages/api/src/exec-transfer.ts":
    "9a6967167211520ccb6b95b993cdc2be8aa4cecd0e0b4e6d0ebbbb5c454a0d9f",
  "packages/api/src/bus-subscription-pump.ts":
    "eeefda62b4c78a68ad2fbfdc21162e8d95292bfd4734841b9c2c4c06cd2df911",
  "packages/api/src/connection-drain.ts":
    "81cb357347c3b180031e5a7609c1fe04eb0692f2b6f60ae283df18f0f6facec6",
  "packages/api/src/connection.ts":
    "ef99d3110b037bc17eeae366b42dc47449fc611c28a79f3fd24c4fc1bf94ce20",
  "packages/api/src/daemon-lifecycle-rpc.ts":
    "fc767e4865617c44dbc39ffef06d692d1328ccfdfdf9ec90cbf1c9ddba59e5fd",
  "packages/api/src/event-redaction.ts":
    "5c9172467f4e0446780db1b560560d5c89c42fa6cccbb8b45d412ae26b12ad4f",
  "packages/api/src/exec-client.ts":
    "296b43c24de791a9d7b7a393f402c303858ee3c694f0bb671e12afafcd486979",
  "packages/api/src/exec-completion.ts":
    "4be9b011cb4f4937779bcc64162dba0c84ae1f906c6df0ab88c5cdd8efadf19a",
  "packages/api/src/exec-ipc.ts":
    "e872453747b4263cabec9347790e0cef1c15480b7a4ea90cb37e0d9417078b00",
  "packages/api/src/exec-protocol.ts":
    "507d7a3bb9c88b50de9c1e78dca7e1f3b5b41c09722901b405937c19071149d8",
  "packages/api/src/exec-rpc.ts":
    "fbf3a58f4e7415b0c2ba471ee0cc95c386b54199533b015189ea0795979ca972",
  "packages/api/src/exec-runtime.ts":
    "bc1a17e3a1604c8a7d363fca9b74b6f6e3fd940601c78ed95aec5a74bb0d8235",
  "packages/api/src/exec.ts": "546b6fa38bd1cfa0621b4285c3286559669e36c47a5bd91fce59a36608b82d6b",
  "packages/api/src/framing.ts": "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  "packages/api/src/history-rpc.ts":
    "574e9fca85f5bf9a86f842cfa2480efee902877ebbb4c2a973335ae74fcd539a",
  "packages/api/src/mcp-protocol.ts":
    "6bc97e5ffa5f8936f33aa8d527e225d010527872a29bb5606f2afc0162883a10",
  "packages/api/src/mcp-query.ts":
    "822ac30d847cdc4c0ccd755bae9ed21c28ccd572e237012a4b459b9eb6527bcd",
  "packages/api/src/mcp-rpc.ts": "fdf051c33c9701e0186583c08861cf2619d3f9fc848adce37515ce3afd229796",
  "packages/api/src/memory-rpc.ts":
    "06efde6a47b1bb82000916652730bb67fff76ca1c7ca74dff713dfc69b489504",
  "packages/api/src/protocol-initialization.ts":
    "97b431090dd93c9172f0e3c5a3ddfaa38113fa87b4f9ca10e7ca6dc0bb887b56",
  "packages/api/src/protocol.ts":
    "67b632398935323cc74b142856d80681996536dfe939d47bb42fcc9d9b4b618c",
  "packages/api/src/scheduler-protocol.ts":
    "aeb9c8b8a03608d1ea4b95f5e3d17820f6feec94d4e607962d442abd63f6c2dc",
  "packages/api/src/scout-ant-registration.ts":
    "3971962eedbcd15b683fab3fa92a53fd99fc5f1fc0c96faeb3c3ad83ec75c9fb",
  "packages/api/src/scout-approvals.ts":
    "07a6ed2cfd49c2ee543749946d25c1456fd218ed8fd1d215eac80df55b3a7393",
  "packages/api/src/scout-cancellation.ts":
    "a9352912963c5123a38e0c62a8b05daf07a95abd2d5c09cba33bc6a8b5fa2159",
  "packages/api/src/scout-delegate-bridge.ts":
    "f001a22d39b811e59254be692d80d75edb75c024a1ed3e6eb3397384d37b1a3a",
  "packages/api/src/scout-delegation-retirement.ts":
    "a6614d4e8590731f19cdcf4b067b0af0ff6b935f0d65c3fb88969a02c07dbcdf",
  "packages/api/src/scout-evidence.ts":
    "c7915515b03968de89cf33aefe656d094e6764be3ab63bdbb999ca3f4a3bc29e",
  "packages/api/src/scout-execution.ts":
    "7dc861a33cf6b5db083f6d9b8d1499d0e2c91b301c1fab7f55227ff856c99ea6",
  "packages/api/src/scout-memory.ts":
    "76b0e242b6492cad4f68f6e3632eab0dd8d749fa6d15f407893738bb92e95f71",
  "packages/api/src/scout-review.ts":
    "8d4ddf942d4ceefbfd27e46e29815e6a442b37da3e4a6b80cc082fab037db277",
  "packages/api/src/scout-skills.ts":
    "d54c26a70618ed8a6415f20129afe63392a0c06e499cc6029fea78a450c53374",
  "packages/api/src/scout-subtask-admission.ts":
    "5e7cad01c63050dad322da81d384e8677f559f930aafef011ba509ff0bc64051",
  "packages/api/src/scout-subtask-authority.ts":
    "03e54ea8085bcb51707ac7bba2aff2cc258acbd798b66d4f51790aa0e2809447",
  "packages/api/src/scout-subtask-budget.ts":
    "f33ddf009f50ce236e8174ef1f49ba0092737a9da4ac1261e48feaed2e83ed51",
  "packages/api/src/scout-subtask-completion.ts":
    "dfdff15549b927fefd3fe2c7265587ad71dc3c2622b74387624e4a2229489295",
  "packages/api/src/scout-subtask-decisions.ts":
    "874245cffab9e03ace509b8e3c180cb6a24db13ce7cf388fa3d88bda55804395",
  "packages/api/src/scout-subtask-queue.ts":
    "188751ef869bb876fcb338450cdfe733c0673909e01514ee5ba95f15e99f2772",
  "packages/api/src/scout-subtask-wait.ts":
    "1bcc7ce9da7450be3fe62a892cb11e54c81f0499f69ea438984c1cb13bc5e9be",
  "packages/api/src/scout-subtasks.ts":
    "636d19cadac711167a7310eb744a796bb39d2a70c0729b659c4478b65bcfedb9",
  "packages/api/src/scout-task-history.ts":
    "62eda4e0f9870df76dc64a73356c848f72680c6e8689a03872b1962e636aa00d",
  "packages/api/src/scout-task-owner.ts":
    "acb463afb31f6b74853930e271ca25258f101c3a44e29a4fea1bed54fd5cfecd",
  "packages/api/src/scout-threshold-state.ts":
    "eb4b43be6ca4626d0d352ff89decf4336097b4e599ba13be8c46b203c7f6764b",
  "packages/api/src/scout-worker.ts":
    "281f5b17aa9e318126abf086b4e85299e2fd0794d670548da7f3a6ed3dac23e0",
  "packages/api/src/scout.ts": "f69d4d85b8d5c21d5c9ddb870bfcf27a8d1d68615ac8d238d969a674fa5c5431",
  "packages/api/src/session-attach.ts":
    "ed2c7d7928a850bb431125365025409a941c62bb60913c5a23050c3cb280fa06",
  "packages/api/src/session-event-protocol.ts":
    "a799ca819392f49c4608bd9950365a3fef5989231b8467b08db0f596a8ec9920",
  "packages/api/src/session-events.ts":
    "d96ac1c79462c0b272c0aff4530aeef440b9c9ec3d93fb6d2883ca254b6e01d2",
  "packages/api/src/session-lifecycle-rpc.ts":
    "d78d5a84de7f39962091fd3c30eaa697a15a77b48062f8dd9de5a25cd922c32b",
  "packages/api/src/session-send-rpc.ts":
    "43d6665126906b90896084a310213dee6b34953f1bf9505e5cd976574afa8d5f",
  "packages/api/src/skill-catalog.ts":
    "3f066cc411a20680314ebf119cbc5f6d4a752bb50b08ec7086b72ee11e49c643",
  "packages/api/src/skills-protocol.ts":
    "847301f1b3a6e5d44329f8cd13a8373d8db2c36aa251d276d034f6ebef5d49d4",
  "packages/api/src/skills-rpc.ts":
    "fd26374a2331f3292e1eac19a5004db636fb10b45fa9dfd198db5a9cf3380599",
  "packages/api/src/submission-protocol.ts":
    "78b84f4226974cd20da61db16df20c2c824a88b326e31f73a9e4f981ad7cb995",
  "packages/api/src/task-query-rpc.ts":
    "397b11e1d90217e4c7938463c4bc68bf7a65cf60f87398037653bbaeeaed2589",
  "packages/api/src/task-query-source.ts":
    "015212e917537495cd66e1dab9690c81a15de95c274f7a208cb437a13670d88b",
  "packages/cli/src/exec-arguments.ts":
    "85581c4beb0ea0b76c84fde8fefc90e67e182313a78d5638c78e25d375a672ff",
  "packages/cli/src/exec-input.ts":
    "076314740b1a262a723fe2680dd5f21488828a4f3b7ed011a75494b16cc16754",
  "packages/cli/src/exec-output.ts":
    "9aadcc5551d5a850c2e81ae0496510da2d7d4a6a41e6825f38ebb62191877c00",
  "packages/cli/src/exec.ts": "ee7ffbf3de7a1c4aef6528a6cb825ff103c08b10e6787b795f4d05cf8e46257f",
  "packages/cli/src/index.ts": "42ebca5277bc700fa585f39537e9b4527ddddfc7e3c746788679a49f89897f0d",
  "packages/core/src/ant/caste.ts":
    "5f15050991cfb576ecd42b4c3d657c51756938aaec4b26511eb6b065b26dcf14",
  "packages/core/src/ant/command-action.ts":
    "8d4564a2dd374cc3da75c84c5a7727f0933f7c908a45ad2c8b90fc93384084b3",
  "packages/core/src/ant/compact-enhanced.ts":
    "8632abeab9f98d68a03500589265ef17517731c20e79b0120d85454a63a7b404",
  "packages/core/src/ant/compact-session.ts":
    "704e129a4c49c11cf7f4ddf5dc86b0642561caf09872c5e6d5f12e2235865595",
  "packages/core/src/ant/context-budget.ts":
    "6e1666e206570a6c72ef6bec0974a5440e70dba927bd9f1e3566596f3b0932e2",
  "packages/core/src/ant/context.ts":
    "ddbec88504338f7445942efea075485994cdaa326b85618f03745f27da3822ec",
  "packages/core/src/ant/delegate.ts":
    "f1c84decbb2eb9d222f97574d7e94039d8bbd39c843a6a495f620f4fe8635014",
  "packages/core/src/ant/edit-tools.ts":
    "8ce9625476d194ac07aa5d91bdd6449a9e4de25035c3cce7780a10503a10577a",
  "packages/core/src/ant/events.ts":
    "c6280a538378d427c0c0fe640aeb239d51b4e9749781e07eecaedcf594057962",
  "packages/core/src/ant/exec-tools.ts":
    "20eb9edd3ab0db36e0084d456c3df7a0b0f115b958f0ffa547c0b2eac31d0f70",
  "packages/core/src/ant/execution-lease.ts":
    "c185c1114c87fe3f80ea4c3207fbfc779d8090516af683bf5616815015e8c874",
  "packages/core/src/ant/file-action.ts":
    "4ecd535d5396126ed99caccca3c25beffb9ca2eda3838e0db1e02528852fb19d",
  "packages/core/src/ant/file-version.ts":
    "a9074b2f1980e2ddc3b65775d264099cbb026338459442728a1457d542d1a1b3",
  "packages/core/src/ant/git-info.ts":
    "cb8c753936d4e7c19cb189c7bdc41b6a738c889ca4b45bea4a56220262c5a981",
  "packages/core/src/ant/git-tools.ts":
    "47613c1f4bb7bc6817497bf802a4fccb45fc8f14ed8d093c8e95d14445d67d2a",
  "packages/core/src/ant/history-catalog.ts":
    "521fdbb727f7b471ad796096d5bf49c2c768ddc13b7331813a91fca31c0b9252",
  "packages/core/src/ant/history-jsonl-filter.ts":
    "aae98f58029e4231ad42127dc3e5354bc0b71894f9feb57443ac4c4df344ec0e",
  "packages/core/src/ant/history-manager.ts":
    "7b44ce03d6e48bb4b52996490babbd30a27748661fde2b8b15131805c8080d0c",
  "packages/core/src/ant/history-record.ts":
    "fbc468414d63e11a809e6c8f4c167ee4e13abfda3f3e22ee37c093c3c663d5c4",
  "packages/core/src/ant/hook-action.ts":
    "7903151a49a5628e48a7e1cee821f0ee641972ada658119e050d7b4973245048",
  "packages/core/src/ant/image-session.ts":
    "bf43ccf04903ba867d7d7340d9499c5c61a4b67465a73b685117d059610f3ac6",
  "packages/core/src/ant/interrupt.ts":
    "faa005f4b01a2959ba0bf51e9ddd7d04f594a5320814a3bccdafc0a98fd8b710",
  "packages/core/src/ant/mailbox.ts":
    "2cfb76e4a9d6e0e372416e4cef093eae8fbbc5a7bc7cf5630a261a948e7bab54",
  "packages/core/src/ant/mcp-action.ts":
    "aed0b3beb4b13258c66ef50970050d2b40f11736231805485d5e05336b9141b5",
  "packages/core/src/ant/mcp-audit.ts":
    "bfdeb6d6438b1f9ddfb41b31ef13d5b81a040f7d8e20e57a8c296bd28505f04f",
  "packages/core/src/ant/mcp-round.ts":
    "9be0f5c48d06826fb1abcb58880b93282751351b858f1c769fca56e73a2b5e5a",
  "packages/core/src/ant/memory-tools.ts":
    "b609cc9eefe21466d0758a4d5d9f120eae2015fe8d21e85260675b77e3508b8d",
  "packages/core/src/ant/microcompact.ts":
    "7e036432c08d9968abe8f50cca5f80d84e69bdbeb6cf87efa4298c017a5332a4",
  "packages/core/src/ant/model-step.ts":
    "36a0e3098f903c19eb4e055b3b4205e0647ba81b88143276e157caa1228a7553",
  "packages/core/src/ant/model-view.ts":
    "826d733971959fbd0bbba50f8f910eb073f9a93994c941eb2c151b1af6f3111b",
  "packages/core/src/ant/patch-apply.ts":
    "03bc8de640f381a9112efbacbf73871c5b64c2003b0f12a00ba8ce15bee9a948",
  "packages/core/src/ant/patch-format.ts":
    "eee47e87124b41af1388aa094ba9f3b870406057cb2e6b8437b236ee62a6e9e3",
  "packages/core/src/ant/patch-seek.ts":
    "6c4f846d631a7a0489f6f03ab92556e2c5edc1b1108c7d4d4c7aed4a0ec97e68",
  "packages/core/src/ant/permission.ts":
    "cbd2ae51c1e0b3afe3252ca233c030e9739d2596f2f8e53c5636c61bb94657bd",
  "packages/core/src/ant/plan.ts":
    "476faaa2ef0904f8e075b97c935fffce24f4548cdb84e6296f2421851584d816",
  "packages/core/src/ant/registry.ts":
    "30bae09aaef121b5ca11cc6fa13f30ef459a90444e49bb713ba0f092df2ec741",
  "packages/core/src/ant/retained-context.ts":
    "92adc922734f7f8cf1e7870e9bcfe89a8dc0b662132da045125ef83a624486a0",
  "packages/core/src/ant/review-diff.ts":
    "a36e28d4dcf1cac0570c2037056019ff39a3033db9d10dfdf1245aae307db529",
  "packages/core/src/ant/safe-command.ts":
    "b303a7f123457fe1d10f3a58b2db87c19e152c925daed0883d2ba5eade47072b",
  "packages/core/src/ant/scheduler.ts":
    "afcfd6722f8ee8b0c37dc3b553fb6e436be539e138495888421e111fa8e737b2",
  "packages/core/src/ant/scout.ts":
    "8822991286af3bd69508aeeb2ac27433a6d6c51343fd2d61ed2e8b1877bfc9e5",
  "packages/core/src/ant/session-compaction-persistence.ts":
    "ed5159f7f6d44e325ade28fd3209e58d6a41cb212524860f55426c2ca5bacfe5",
  "packages/core/src/ant/session-compaction.ts":
    "13b887816328d9805f0503f006bad9a308e04287406befcb988588ec4b240209",
  "packages/core/src/ant/session-headless.ts":
    "1b0af10d49a7d8fba12872001d24f50563496560627376ff8c57d20085ce2f6f",
  "packages/core/src/ant/session-history-access.ts":
    "981ba3b4fed7088d7af36695958627b46086f99e11e1dc52a32be1d106a0a73b",
  "packages/core/src/ant/session-history-persistence.ts":
    "1093219ddc93fc75a6da26f94ae2a0b3d2025f09cfebbb5dea02906f2a445750",
  "packages/core/src/ant/session-history-reader.ts":
    "acde91801aafb8c9199223df1dc83a40356e8e7c9a87b9d249dbebf1ac4e212d",
  "packages/core/src/ant/session-history-source.ts":
    "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "packages/core/src/ant/session-history-writer.ts":
    "0eea9ddd603b3f7160e9cbc291cdc635ab6212c7b5d3b003d63e7f5e21964d41",
  "packages/core/src/ant/session-history.ts":
    "a754955f3e5029a604cb64b73d0d92cadad706df91c4cd52daf55c03403517d9",
  "packages/core/src/ant/session-operations.ts":
    "4b5ecc9ae21115cc1f131d413dd0c0b47381c7437468a8cbc1235525d405acf8",
  "packages/core/src/ant/session-residency.ts":
    "0364ac2bd71c98699b787515c47b38c216ed65dcc536fc3253c1b9a60e58806d",
  "packages/core/src/ant/session-start.ts":
    "674d104aa9447360244b55fcb3bcb728cb28692f32f36ac60d631d8828cb222d",
  "packages/core/src/ant/session-submissions.ts":
    "c832eb1050f45c0315e87db1e09064bb112b5187d1c74973aadac1d9d36b3341",
  "packages/core/src/ant/session-turn-supervisor.ts":
    "915613894994b7ff4859e11a58d3851768ec37f8cd7b34a91e5eafae4b4d7009",
  "packages/core/src/ant/session.ts":
    "26f037b6d66abe6f5ebfcf9390004e5074b544a673e623d95307ab6004918b30",
  "packages/core/src/ant/skill-import-action.ts":
    "51fb5c27bab470ceeb0d3e7dffb1c5a0ca7c139a94e0e33999d3c77b6b51ad70",
  "packages/core/src/ant/skill-package-action.ts":
    "29bccc6dc9833e6b5044b28c155042e9b07588630808d1b6ad891d00ccd0869f",
  "packages/core/src/ant/skill-publish-action.ts":
    "2d11182530737e1e577e81e4dda706192d13cf1875c029a55f995a2b838f66ea",
  "packages/core/src/ant/skill-publish-state.ts":
    "fcfb4c3f2b3569d17edac804a58a22df69af2cd95c4e3014dc4a2ecbf33e9148",
  "packages/core/src/ant/soldier.ts":
    "4b01e659bc5c499352db6b3c9e9e008fd71c8ecd547f055480373f88a80b3b7a",
  "packages/core/src/ant/tool-pattern.ts":
    "24fded0b515d0130e35bcaa7df5f4bbd8f3d1baae0faf1a9c65f8ee21d478332",
  "packages/core/src/ant/tool-read.ts":
    "bb01d95b634e96c090dd83faf22be162468ea7db2be345e85ce60ebc6ed6b03f",
  "packages/core/src/ant/tool-step.ts":
    "95a5c46b32a5fe10c046d056a421cf69a9dcc5876e7ee6e44d6b7f7e44db3e96",
  "packages/core/src/ant/tools.ts":
    "8d7a4bb69280fb2e5a5259d5f2106bd711f17b0be3bc9472d95a917e15c525ed",
  "packages/core/src/ant/worker-message.ts":
    "a68d780b19220f5ab6611c6b502dd0c8c1da8cd2cf8567925af38944bdc27a93",
  "packages/core/src/ant/worker-policy.ts":
    "2ca2ac4af7949d41f67eb3187ab5382e8f423d79af8301a2696d4cf1f49ff2b3",
  "packages/core/src/ant/worker-read-only.ts":
    "fa5164ae802609fee708fb6946fc675e47ab8666abe075afe0d4ca78f7b60a66",
  "packages/core/src/ant/worker-role.ts":
    "263f83dace85f269e0b27825398d0fdc1b223c830bfa7988c6054be345d00784",
  "packages/core/src/ant/worker-task.ts":
    "d957415c8f52fc24f18d8ce2bccc9801098c66c8d807748f8d4773ce68279701",
  "packages/core/src/ant/worker-tool-execution.ts":
    "6e4a10f2e3b4f0815047d2e66754ed86f489c4a06a036f007949400afbaaa927",
  "packages/core/src/ant/worker-tool-specs.ts":
    "92334c62cec02c90d2a6a2c9e7414fd5a50bee6e5c1c81235eb9b71e2a69150d",
  "packages/core/src/ant/worker-write-authority.ts":
    "63682fb7722121e4ca61fd6fb170aa887c8a7c26e26bd8647012cd8de136d568",
  "packages/core/src/ant/worker.ts":
    "0bd29db23b8a00f687584c6bebe1f614277ff664f527e1927ec993bdd78c86a3",
  "packages/core/src/ant/worktree.ts":
    "89c0528cbb714af6d86d629045491bdad88bfc28ff86d730da3633a7cb2236a5",
  "packages/core/src/ant/write-domain.ts":
    "ed6d62dc80b5e520af23c096a868dfca6f0fd0d76bbfb2951dc09d488b85de5a",
  "packages/core/src/ant/write-scope.ts":
    "362feb3488cb9a0d1acbc974025398a89d7a0005eef4e219d4a8c6d7fbf2a49c",
  "packages/core/src/bus/action-commands.ts":
    "593db90800418c4f6b88305aba8a5ca47280525eb50e5ff33285d7e473629e1a",
  "packages/core/src/bus/agent-commands.ts":
    "eec4e0b74d007882848c7b09a1ca5f95f1d47110020c8f2cd0b5b93f54b78c7e",
  "packages/core/src/bus/audit-event.ts":
    "d3ebd0874b50b5d0e5f19628f24c41fef0cffba634eeac149c5660f6378976c0",
  "packages/core/src/bus/bus.ts":
    "5f02ab2eba4865f58c03372f3bde5ac97e6eb682a3023dc368344233904d305b",
  "packages/core/src/bus/command-draft.ts":
    "8c09bdb3b916fb0c996207cdb510d75764a15231ca4339c078736f92447ba2c1",
  "packages/core/src/bus/delegation-commands.ts":
    "37255a55aa72be1e7dc2347ba00f52bf3c54796a255566c186a625e2c736eec6",
  "packages/core/src/bus/delegation-facts.ts":
    "3c5b452f1ee192b4b71ee5d2bb37145aededaf3bb2434af4e53a7047b679460f",
  "packages/core/src/bus/delegation-history.ts":
    "6d227e677cd01c226172e643eeb99fe83910875d708aff8e3cc05859227c8eaf",
  "packages/core/src/bus/delegation-receipts.ts":
    "04ef3d3b6e2028d6394212ee06636ad10fa8e4ea973dc59a80ff82893d539683",
  "packages/core/src/bus/events.ts":
    "2737c43a1d5d624295c636af7923fb3a6e6b7e293290d10c5c280f13b25c13cb",
  "packages/core/src/bus/evidence-commands.ts":
    "f199b5e58dd3d701594c6a98f180ccc3cbaf82601d532154033ad250f43b36ba",
  "packages/core/src/bus/execution-state.ts":
    "a9143e77d74e5ade3638098dcb286f40fd312aff86a02100079a05bef5b84458",
  "packages/core/src/bus/journal.ts":
    "4dc7ece6dbe14024d5abcadab9da103f854677b1293ae86fa86cc664c2513e34",
  "packages/core/src/bus/lease-commands.ts":
    "3b56dd1625c182a71301b97405333b612984a7d15ff8f59632a1bba8d40c5d34",
  "packages/core/src/bus/session-submission-commands.ts":
    "5aaa9adcb889010c50fa60f29208d92eb411a40ceebe0fae92486daad65a3869",
  "packages/core/src/bus/session-submission.ts":
    "2a9198b0d1a41f1d6ba4fc3d2647a2bc83c92aee6bf20e06e96d64b1061172a4",
  "packages/core/src/bus/signal-commands.ts":
    "feb5c8361893dcf7c78379cfd970b930502e392ee6dffb84123693b5ea91eaae",
  "packages/core/src/bus/signals.ts":
    "1bc1007344330c810a60da3990c4ed498adf2401d85cce4e4e3ec862a085822c",
  "packages/core/src/bus/task-bootstrap.ts":
    "62ec1b13d74d41a59c3593abad0b6dc0727a302a96ca65208edd7e0e14da0e5d",
  "packages/core/src/bus/task-recovery.ts":
    "2577d8ecefba23481b7d9f0f947b096abcef2316cb8898dd768719dd0b2883ff",
  "packages/core/src/bus/task-store-query.ts":
    "e631c274b1ca888785126bf5330939b310f1eaed7bd2027410c838777050cce0",
  "packages/core/src/bus/task-store-verify.ts":
    "bc8c99ed384a7b8c4dcaf32c5ba197841d2b656b1b1c982957d13b8f39e769c8",
  "packages/core/src/bus/task.ts":
    "423410a10ee1b7a9e57896a68194114b6f4d84a56774dcb8ac58b393750b9506",
  "packages/core/src/bus/views.ts":
    "df071ac7e3b782f9b5ef5d297d90301c73a976364d2ee468b7c3ee99a2585abe",
  "packages/core/src/context/ant-mail-context.ts":
    "0ad104443b9a774a036521abd17927c59914d9da150e6f3b4c8baf0c9ddfe7ba",
  "packages/core/src/context/compact-reminder.ts":
    "5542ffa999d39116d44333e697c555602deea4d9f542c78d2acd304ecab08c83",
  "packages/core/src/context/compact-request.ts":
    "d61c7a8760897d4e87b4c4a743f5163e2610c5ae8e94d0ed7f60f786ea604a43",
  "packages/core/src/context/compaction-adoption-schema.ts":
    "25d46b03f779ccf9dec79eec2449f2a81a346e309416c824056f3bce485e6f3b",
  "packages/core/src/context/compaction-attempt-schema.ts":
    "23cf9157b5b45676035d08f8d594edc9f028c2f22054d083c961db5ce2db43b2",
  "packages/core/src/context/estimate.ts":
    "7e785f79ceb1f75a48036a753fe20a7fd25a5e59ef77dc495079613b88da32fb",
  "packages/core/src/context/history-view.ts":
    "d2e833b1a865c77487cc72eeb8a0f29206d2cb8b0b07322ee64735670fc9e81e",
  "packages/core/src/context/mcp-context.ts":
    "646cdd1e393fd08510348ad41723b938aef45da29a9343b511fc21dc71984d35",
  "packages/core/src/context/model-view-schema.ts":
    "4132c706cdf4217156c4497b83411cce26ca1c920778242c948da9c899395b47",
  "packages/core/src/context/native-search-schema.ts":
    "ca7b994607949ea952525ff8f08b16664261a3128db6624c2993cb6d02f87918",
  "packages/core/src/context/parallel-session-task.ts":
    "aff35d88c51e2e13ee18227980f5974da40d14748b1dd669ff670137ef9a408d",
  "packages/core/src/context/project-doc-config.ts":
    "1d709650139fe387cacecdfd7551fc06f3a71bb339fe86b9b94acc569d159e47",
  "packages/core/src/context/request-view.ts":
    "939598a6661299280e6c37db662c0401b8b141e3447a5702a2a17767762bc687",
  "packages/core/src/context/skill-context.ts":
    "2902183a16bcd96ef9dace28c331e7bccef4b9474a4e08402e4c9c2335e1df63",
  "packages/core/src/context/skill-package-context.ts":
    "00c3a4f482ccda8a2a8cb76e1c10d8725158af91baf9e3a95fb4d9705dbcb22b",
  "packages/core/src/context/write-domain-context.ts":
    "6f7ffc6107b1ed25e3a35b13af7a43d2eaf3c915c3daa622938a0a7b2e207be2",
  "packages/core/src/hooks.ts": "e1308e3f3c96678bc5b6221000ac632fdf273a22b587ef115119f7d05d7541d5",
  "packages/core/src/mcp/credentials.ts":
    "624fe9a3baae31e82ecff770d4f615a2b7f3ce47313ca6838397c18541899e68",
  "packages/core/src/mcp/http-headers.ts":
    "84ddaa084bf4239aaea1f2c8c57d9aeb353c0a7873093087703e61762503dede",
  "packages/core/src/mcp/manager-inspection.ts":
    "34bf7aeb7f18c90b49bca3e243f181f101eb42c3c5f14682016c47aa3ee80b32",
  "packages/core/src/mcp/manager-management.ts":
    "0b693badf354d25430f558a7ddbf3b8be9355806eff6786d463fa24927f00e4f",
  "packages/core/src/mcp/manager-state.ts":
    "d27d001597a53ae1f625537f2abb043e33bdaedb5796c1ae22bc6d316a5619fe",
  "packages/core/src/mcp/protocol.ts":
    "7c6de7aa789abd6fee8d97253735adc30a7e28124925b1758b34a39e6192a406",
  "packages/core/src/mcp/redaction.ts":
    "bccfe7ce42e604ce52bdf12d66900c2c16f023cf25dee867d83136b64eb45a88",
  "packages/core/src/mcp/request-error.ts":
    "b8c8e1688f0db396fa74e23ed3ff61268cb34cccbd00b2f0f6709a761b521c24",
  "packages/core/src/mcp/result-view.ts":
    "25386bc1e793782331daa06243549140fe376cd3768fa7273bc3e59675a94db8",
  "packages/core/src/mcp/user-config.ts":
    "62e889de85091a0b87b0efb33cb732626d819d86303b89092d019a75d1815fd6",
  "packages/core/src/memory/antibody-source.ts":
    "119de220aa2da1497651125434c26213130ab92fe27376ea9db451f60da7d039",
  "packages/core/src/memory/audit-reader.ts":
    "bdb44cc55eace435868cdcf6deeeff391b244d881b7533679d6b6841e8aa8d18",
  "packages/core/src/memory/audit-record.ts":
    "19c0c80867f943098e900ff187e754fe40df8e5a7a1aa97277ebfc4606ecd388",
  "packages/core/src/memory/automatic-mutations.ts":
    "6d53e4cf3a3038d37d779db91bad97ef2c4b51757453b6457a1b560c900bc400",
  "packages/core/src/memory/card-edit.ts":
    "80bfbddf483156a346ddad1a1f7184b4d248526c1cd37a80ef7bb351e0c48765",
  "packages/core/src/memory/card-file.ts":
    "5cea7da180e4f7c29c6401cc456fa16bb96358cc51a42c034e4e0fefc93bb9ff",
  "packages/core/src/memory/commit-audit.ts":
    "7b1f944b9dd6e97ecb14e0ca7f0a716e7ca20ef84b5dcd43801d24fb2a077800",
  "packages/core/src/memory/commit-cards.ts":
    "6a94c8cf330c020a0bcf8a1cac7ba28d166fbeba7e12fd679d18a08390093d30",
  "packages/core/src/memory/commit-effects.ts":
    "55e6f1d633e33075978004594b3b09310ede02ead4ef8e39bbc5bd8506a9cea8",
  "packages/core/src/memory/commit-engine.ts":
    "2d138f0815b5d39e0b0cf3a4cc6f5e761e51cf6fbfd5592c1761815e1ba63242",
  "packages/core/src/memory/commit-files.ts":
    "2ea6b183c1ebc8f0b7961c7f149a9af074be456b152fa1a10125e5a9c0a5ec7e",
  "packages/core/src/memory/commit-journal.ts":
    "425b4f155ba83fedb527531819b54bfeccf30cf3104461d6cffa78d52a1c19c8",
  "packages/core/src/memory/commit-plan.ts":
    "2ad21e77587cd31bda8f191f5417a236682d360685c55649c68c6383fc80c1c7",
  "packages/core/src/memory/commit-planner.ts":
    "743d23c2e71fd27268da96ff95631cdf7deca0a1c8b0031d1d8b2db2d56bd11c",
  "packages/core/src/memory/commit-receipts.ts":
    "9430a56cbe300775daad83f3cfeaee6b244c2cc0e31b964dc0480e2094fdd382",
  "packages/core/src/memory/commit-source-index.ts":
    "20f079faade88fc12f775ce29bc2be08eb49f5303a6102db24c7818c7f3a710a",
  "packages/core/src/memory/compaction-trace.ts":
    "d298ea8c9ca940196dc4194e47ea0893aea7d5eb3df5362337bcf871267bbfd0",
  "packages/core/src/memory/jobs.ts":
    "be33aadb57a699a77c736dc7d0bb3da61a4c72a1b15628abc651072aeb14f849",
  "packages/core/src/memory/pipeline.ts":
    "a8722793cbef78b5d7ef0e57b210874daae620e51e281ee6d88af8fe98bffdd1",
  "packages/core/src/memory/rollback.ts":
    "3b42514fccfd7e1e154e8d7e8cd6c7270cb522900ae3849ee94df12a9b6d0520",
  "packages/core/src/memory/scheduler.ts":
    "647fd39c00900bfc2cba912cd6c5b2c55512e508517b6f5a58d977355244c89c",
  "packages/core/src/memory/scoring.ts":
    "30b042171b2766d15ddddcd75c2ea021ea1ac91d8ba097232a649cc56fcfc236",
  "packages/core/src/memory/search-index.ts":
    "cb7d2834ad1c9594c6a0953bde1dce7d04b23edd92dcd737d51797b751398923",
  "packages/core/src/memory/session-source.ts":
    "3e08cb63cc94f2d4768b4fa484f3af303c28eaeef10d3b30da9312840b6ee6c8",
  "packages/core/src/memory/settings.ts":
    "884d1bb6d7c4716eda630397d0db4d5664861bc24b6f5d8a2cc102ccc616730b",
  "packages/core/src/memory/store.ts":
    "1b8494508315209126043ac164a4564308df73c532d137c33890b8762ea43e5e",
  "packages/core/src/memory/summary.ts":
    "704cf26fe566acd70a747aa62345451f9e4ab00d2ff1466baf3d73895149b4ed",
  "packages/core/src/memory/workspace.ts":
    "422639644f8bfe8546455499e6a1491ace2148a81462b1443c6d7a1e29f9faa8",
  "packages/core/src/model/anthropic-native.ts":
    "4049137c03b96caf501143ad5eae78eb532a9176b69b83fe516053b8acdece02",
  "packages/core/src/model/anthropic-search.ts":
    "4fbbebf9353e23cfc619eed019e4e789fdec3d33fc3adfb4c3fa650ada48eb69",
  "packages/core/src/model/anthropic.ts":
    "17172e5e174f1a4944a32ea657afac14c101a562eec8832fabfe72c373762fa2",
  "packages/core/src/model/auth.ts":
    "72713079c4de86d08e3d39c64d2ccdf4f012063f10c49d1f72abc1dab5f632a0",
  "packages/core/src/model/budget-facts.ts":
    "962f279939eba6af36fe342a9a016245925d51a04f67506145c672c6cfb6945e",
  "packages/core/src/model/budget-projection.ts":
    "7d5e40a9e25f66abd3b16e741ac3a20b63662e530263094caeb41d580f2510a9",
  "packages/core/src/model/budget-usage.ts":
    "17f9dc96333183d3fe0d752be620f3fc16a69b478de46f9d087fd59c1c86e5fa",
  "packages/core/src/model/chat.ts":
    "cc58e12a03217791c31c46b8d5336797a54955fe0753058e31a9d2b4963af170",
  "packages/core/src/model/client.ts":
    "47dbec747bcf79ed5ec51aea076efa781bfdf67d3851d81103bdd07f0497508d",
  "packages/core/src/model/config.ts":
    "d4c8630ac5e1dfddc67dbf35849d55ca792f9ac7b8df1d4459b0a7a7152f58bd",
  "packages/core/src/model/http.ts":
    "1824423504205516ac3ffc4af1da6016b93944c89ce75f46caa98c210680455b",
  "packages/core/src/model/image.ts":
    "07d42c8946d39204b53424549a997e3769bc3d672a3150b5d91046e3c7017921",
  "packages/core/src/model/keyring.ts":
    "c805a99d4451c40343adb07dd97e70cc240d19dda9ac8fb19841580ed2cf035f",
  "packages/core/src/model/native-citations.ts":
    "28691537000aaeabd459b747822b1df6041ceef0292f5348e268f7bf5ec72482",
  "packages/core/src/model/native-search.ts":
    "aa43ccdf847480d8ab9417e71687b7695e01f3e3214f8f5f97860ff32f9c15e1",
  "packages/core/src/model/request-budget.ts":
    "a07c61f783e7b898f79cc8f9e4a4171aa924240ce5ded6789a5f345337c45ed5",
  "packages/core/src/model/responses-native.ts":
    "c221cdb128b211cb59f709c6dbc2e675ab8789228f88ba223fc1085fbba4f68d",
  "packages/core/src/model/responses-search.ts":
    "69e45232616908b68a0fc465e77447e8e95c3a72c0aa934d15e954ed5d1a8621",
  "packages/core/src/model/responses.ts":
    "5e125ce6e5e2af8d4e50774caa47743d64fe40250da0d1fc9f05ab3618559049",
  "packages/core/src/model/smoke.ts":
    "7d2f6a6922b1fcd4601745874ccc3304ad62103b940af47265a9694e9c8c58f4",
  "packages/core/src/model/sse.ts":
    "4472f2376796fd602b3e94838b30c97a8efcd0d3d3b662d9b6f4239a1acb773d",
  "packages/core/src/model/token-budget.ts":
    "904766af9ee4b2c8d5f1ec8989c4b8cbcfbb89741e05c04585f25e957b8501c3",
  "packages/core/src/model/tool-calls.ts":
    "d7d6b7ff7abfc11c6b537bd6a7e308f6abe75363d8552a630bc8972d666792a8",
  "packages/core/src/model/types.ts":
    "9b079f6f8de11c97c0125b934a211e2fed388113b19214f6e9c55303d015bb17",
  "packages/core/src/platform.ts":
    "6170dbb1007d727c28397c6a92d5fa8c4cf3a7d25de9c91c8cf780cc8e381cd3",
  "packages/core/src/sandbox/dangerous.ts":
    "6833002e3f336672dc57dabb3182ff87dcdfd569557a9f1ff7f5d676478ccbe4",
  "packages/core/src/sandbox/execpolicy.ts":
    "9090748375e7e21a5f38c6a211539ce07aa8eb45fcd026903c99cf887074da88",
  "packages/core/src/sandbox/execute.ts":
    "09467e43130aada21f7d6b4beca1f891ba3ba2fb87cc9b55d322815830dc8e0c",
  "packages/core/src/sandbox/linux-sandbox.ts":
    "601c992a9740634c937939addf51e335434c7877ec31510cca80edc73cd6329b",
  "packages/core/src/sandbox/macos-sandbox.ts":
    "1f618314a7cebadc503434462a02499d472b312415011787815aa4379f25396e",
  "packages/core/src/sandbox/manager.ts":
    "7039481835aac2067123d3783a794b21597e3ec53eacf50fb9f57956160951ca",
  "packages/core/src/sandbox/parse-command.ts":
    "3c9f6345cdbc5a134b02e9e0ad94461cfb2cb878b8688706135567cc33fe5fd3",
  "packages/core/src/sandbox/policy-manager.ts":
    "f08804baad2e40757ae72fd98cb150fca89258295466d1d7550d89023544c573",
  "packages/core/src/sandbox/win32-abi.ts":
    "8dd2c97fc0f7b3dfa3d8aa5ecc1164372ab07b892457a95558e7312b65d02097",
  "packages/core/src/sandbox/win32-acl.ts":
    "c644a9f09815d4214e3fb9dd6a95dd1f9272f6043cc0c05bc58a7ec5f3398bb8",
  "packages/core/src/sandbox/win32-boundary.ts":
    "154725422a277a2466983d9ea2dfbd49aba50be78f4339b9338b75a1d1b7a952",
  "packages/core/src/sandbox/win32-ffi.ts":
    "def1c9c4908aea0175793c912ec2dbef8703af08a495fd075b31ee82accf205a",
  "packages/core/src/sandbox/win32-proc.ts":
    "2e348d85a8f7258a104f04629f35cf251e165345b909d8c745f90b8a751ce73d",
  "packages/core/src/sandbox/win32-runner.ts":
    "14f5a7a5a7f3be290c1b9e9d1933c65c7ee8e0a8e3dbc8f16dcb330f856ff9fc",
  "packages/core/src/sandbox/win32-sandbox.ts":
    "194c0d2d22ab7786d1cc82457cdb364a496fdbb61b67a24089ff28f8d42b14eb",
  "packages/core/src/sandbox/win32-sid.ts":
    "691f681969c9979488e6acc68e19fedbb916757f7e249bb19376145cff2015b8",
  "packages/core/src/sandbox/win32-token.ts":
    "5f0dfdbf62bd0dffb5fe9bce268deed4bd864145ff4b3719dcd6bc3f041e6d60",
  "packages/core/src/search/kimi-input.ts":
    "030511b5b281c741705990c75d972c8b6847520d65c36d3baa09c47abb969ba3",
  "packages/core/src/search/kimi.ts":
    "21b6d8ec48aed5aa68b2ddc02a1a2a8dea8d586f120706273a046be22121e117",
  "packages/core/src/search/plan.ts":
    "64b26a9214e676f241778e95d16f51442bdb3b5f0a82b0e26b84ae5f01a52316",
  "packages/core/src/skills/builtin.ts":
    "277a88b79dc2f9c7e9c5a046183f9ce6a430fdd7e4d234ec37c460caa9cfdc02",
  "packages/core/src/skills/bundle-modes.ts":
    "511e0d94e0fc0253a9683ce07b04fa80871788f6a1737ac9f2e8f41ef8b773d1",
  "packages/core/src/skills/bundle-read.ts":
    "1b1ce7e1a7ec4c528e1d03b96303e1c05ae3c3c516d53f83e987533e786f1e7b",
  "packages/core/src/skills/bundle-write.ts":
    "d883ebfd63006d4bcb7e01a003d294925011dbe660bfa54b95755498d23a1a6e",
  "packages/core/src/skills/bundle.ts":
    "18808f0287959d0e08dc525c6d04aff738a8b0c483a7932e590b2d26e56dd3d9",
  "packages/core/src/skills/discovery.ts":
    "ebf0a9b1fc73727c3a84391ec1f6a35c6f0a9698b392a3a5691019eb2af4c4bf",
  "packages/core/src/skills/execution.ts":
    "7910fa7c4a5828ad3263cc8b91cb9128db2d90bb09aaa27ec48ceab32fbfa203",
  "packages/core/src/skills/github-import-command.ts":
    "4c5112514934f48d531c5adbc48022108136e621867d1f01e9d59469faf5fc65",
  "packages/core/src/skills/github-package.ts":
    "11474ad5bada59bf4b88eb1418d0f2c888f6b2e86bc2c43fc68abd2591cbbd94",
  "packages/core/src/skills/inject.ts":
    "dc70e3c86a442d00f2af98e7b73175caa3d81769c59e6f064c6fb49c9d9fe4b7",
  "packages/core/src/skills/matcher.ts":
    "38f02f1d7391cd889c17b00d67cca8e8be5de3427213f82c0bbcbef81bb565e4",
  "packages/core/src/skills/model.ts":
    "e48d303c93f3d1640d61963b885247f98f81b2c7a2e82642c234a3e311569a67",
  "packages/core/src/skills/package-tools.ts":
    "093a5a402f18b98d82f5ddda30becab5adea03dd908c6521cc03fe840e0d1f23",
  "packages/core/src/skills/parser.ts":
    "9257a512fd11b15a00a128c9a764b0b0cf23eaec5b086e1f453807a9252ddb07",
  "packages/core/src/skills/publication-state.ts":
    "6beaca7a9b3fec613fbb0e1593d8ac5af52b1f418792e34efcfe05bb8638194f",
  "packages/core/src/skills/read.ts":
    "3b25f3222d6ea861ac652f59a79b9009f9137d72d58921b5485b917bad425df3",
  "packages/core/src/skills/resource.ts":
    "9ff3d074b1392ca293aaaf9132ac5ad7ff42f15ac49ac7fab3b4f1188be06d57",
  "packages/core/src/skills/skill-tools.ts":
    "22408d56e46aff8dc05cf39fba581418f8fd17934e284a9521842e591950a102",
});
export const integrationFixturePins = Object.freeze({
  "scripts/test/exec-integration.test.mjs":
    "2fcabfac0c1763ceae1c02a1ad7d8c8a1e1f01d4ad53ffccde5c1c72f8d448c4",
  "scripts/test/fixtures/exec-integration-ports.mjs":
    "aaa9b527ba5fc71bf7a52785af7f97fd4891137ff9f0b3c054c358c1e10283c8",
  "scripts/test/fixtures/exec-integration-files.mjs":
    "5c2b78346fc7ea0724df128147cd36f5e0ff2dbd8269c091fcb2f7d16f5809b6",
  "scripts/test/fixtures/exec-integration-native.mjs":
    "ad89e5437a6933f38875c15a819ef856c3adcb2a3fa3cf8ac9cc8356a964397a",
  "scripts/test/fixtures/exec-integration-host.mjs":
    "ecee0a00680b6a2587f3f820e2d552cabf6da4b9e82cf71006a28e51a59a3aca",
  "scripts/test/fixtures/exec-integration-peer.mjs":
    "7ca6abedca592d68d11bdec15a6c53c59a4e844aba69d3bc330f47924b343829",
  "scripts/test/fixtures/exec-integration-vendors.mjs":
    "2872adc096bf2896304c22e080b119047d7efaf10d02bd4875d872f61919f5db",
  "scripts/test/fixtures/exec-runtime-ports.mjs":
    "40a04794a987f923ec48e1ca27853420a6d28b3cb6910132f908ea3a5e5a7960",
  "scripts/test/fixtures/exec-io-streams.mjs":
    "f482533a704684832cdedfa41fd217f9d0e0e288b481e715faafa8e805cf4e2f",
  "scripts/test/fixtures/mcp-runtime-vendors.mjs":
    "c3a99b639be4ba052ae104377e5bc7c8dfc1d2d8ce5670a2b91cbaa3597d9e2d",
});
export const integrationAliases = Object.freeze({
  "@codant/core/ant": Object.freeze({
    AGENTS_MD_FILENAME: "packages/core/src/ant/context.ts",
    AGENTS_OVERRIDE_FILENAME: "packages/core/src/ant/context.ts",
    appendPersist: "packages/core/src/ant/history-manager.ts",
    assembleSystemMessage: "packages/core/src/ant/context.ts",
    atomicRewrite: "packages/core/src/ant/history-manager.ts",
    budgetFor: "packages/core/src/ant/context.ts",
    buildChangeDiff: "packages/core/src/ant/review-diff.ts",
    checkBashCommandPolicy: "packages/core/src/ant/worker.ts",
    CIRCUIT_ALARM_THRESHOLD: "packages/core/src/ant/scheduler.ts",
    circuitBreakerUntil: "packages/core/src/ant/scheduler.ts",
    cleanupOrphanWorktrees: "packages/core/src/ant/worktree.ts",
    cleanupWorktree: "packages/core/src/ant/worktree.ts",
    CompactEmitter: "packages/core/src/ant/events.ts",
    compileToolGlob: "packages/core/src/ant/tool-pattern.ts",
    compileToolRegex: "packages/core/src/ant/tool-pattern.ts",
    confirmMcpAudit: "packages/core/src/ant/mcp-audit.ts",
    createWriteDomain: "packages/core/src/ant/write-domain.ts",
    DEFAULT_PROJECT_DOC_CONFIG: "packages/core/src/ant/context.ts",
    DEFAULT_SCHEDULER_CONFIG: "packages/core/src/ant/scheduler.ts",
    DEFAULT_SCOUT_LIMITS: "packages/core/src/ant/scout.ts",
    diffLines: "packages/core/src/ant/review-diff.ts",
    discoverProjectDoc: "packages/core/src/ant/context.ts",
    ensurePairing: "packages/core/src/ant/history-manager.ts",
    envelope: "packages/core/src/ant/history-manager.ts",
    envelopesOf: "packages/core/src/ant/history-manager.ts",
    estimateHistoryTokens: "packages/core/src/ant/history-manager.ts",
    estimateTokens: "packages/core/src/ant/context.ts",
    executeScoutTool: "packages/core/src/ant/tools.ts",
    ExecutionLease: "packages/core/src/ant/execution-lease.ts",
    filesIntersect: "packages/core/src/ant/scheduler.ts",
    filterReviewForWorker: "packages/core/src/ant/soldier.ts",
    findProjectRoot: "packages/core/src/ant/context.ts",
    glob: "packages/core/src/ant/tools.ts",
    grep: "packages/core/src/ant/tools.ts",
    isDroppableEvent: "packages/core/src/ant/events.ts",
    list_dir: "packages/core/src/ant/tools.ts",
    loadFromFile: "packages/core/src/ant/history-manager.ts",
    mergeBack: "packages/core/src/ant/worktree.ts",
    normalizeClaimPath: "packages/core/src/ant/write-scope.ts",
    prepareWorktree: "packages/core/src/ant/worktree.ts",
    projectAuditMessage: "packages/core/src/ant/mcp-audit.ts",
    read_file: "packages/core/src/ant/tools.ts",
    ReadFileState: "packages/core/src/ant/scout.ts",
    readHistoryCatalog: "packages/core/src/ant/history-catalog.ts",
    recordOf: "packages/core/src/ant/history-record.ts",
    refreshWriteDomain: "packages/core/src/ant/write-domain.ts",
    reviewDiff: "packages/core/src/ant/soldier.ts",
    schedule: "packages/core/src/ant/scheduler.ts",
    schedulerStatePath: "packages/core/src/ant/scheduler.ts",
    SCOUT_PROMPT: "packages/core/src/ant/scout.ts",
    SCOUT_TOOLS: "packages/core/src/ant/tools.ts",
    ScoutAnt: "packages/core/src/ant/scout.ts",
    scoutToolSpecs: "packages/core/src/ant/tools.ts",
    SessionHistoryPersistence: "packages/core/src/ant/session-history-persistence.ts",
    SessionHistoryWriter: "packages/core/src/ant/session-history-writer.ts",
    SessionManager: "packages/core/src/ant/session.ts",
    stageMailboxDelivery: "packages/core/src/ant/worker-message.ts",
    stimulusOf: "packages/core/src/ant/scheduler.ts",
    THRESHOLD_MAX: "packages/core/src/ant/scheduler.ts",
    ThresholdTable: "packages/core/src/ant/scheduler.ts",
    toModelMessages: "packages/core/src/ant/history-manager.ts",
    ToolReadOwner: "packages/core/src/ant/tool-read.ts",
    trimHistory: "packages/core/src/ant/context.ts",
    TurnEmitter: "packages/core/src/ant/events.ts",
    WorkerAnt: "packages/core/src/ant/worker.ts",
    workerRequestMinimum: "packages/core/src/ant/worker-task.ts",
    worktreeRoot: "packages/core/src/ant/worktree.ts",
    WriteScopeRegistry: "packages/core/src/ant/write-scope.ts",
  }),
  "@codant/core/bus": Object.freeze({
    abandonChildInputSchema: "packages/core/src/bus/delegation-facts.ts",
    ARBITRATION_WEIGHT: "packages/core/src/bus/signals.ts",
    BusError: "packages/core/src/bus/signals.ts",
    BusStorageError: "packages/core/src/bus/command-draft.ts",
    childDecisionFingerprint: "packages/core/src/bus/delegation-facts.ts",
    childDecisionSchema: "packages/core/src/bus/delegation-facts.ts",
    DEFAULT_BUS_LIMITS: "packages/core/src/bus/signals.ts",
    DEFAULT_TTL_SECONDS: "packages/core/src/bus/signals.ts",
    originalDelegationSchema: "packages/core/src/bus/delegation-facts.ts",
    PHEROMONE_TYPES: "packages/core/src/bus/signals.ts",
    retryAttemptSchema: "packages/core/src/bus/delegation-facts.ts",
    retryChildInputSchema: "packages/core/src/bus/delegation-facts.ts",
    retryDescription: "packages/core/src/bus/delegation-facts.ts",
    retryFingerprint: "packages/core/src/bus/delegation-facts.ts",
    TASK_STATUSES: "packages/core/src/bus/task.ts",
    TERMINAL_STATUSES: "packages/core/src/bus/task.ts",
  }),
  "@codant/core/memory": Object.freeze({
    contentHash: "packages/core/src/memory/workspace.ts",
    generateDiffReport: "packages/core/src/memory/workspace.ts",
    listDiffReports: "packages/core/src/memory/workspace.ts",
    logChange: "packages/core/src/memory/workspace.ts",
    MEMORY_JOB_KIND: "packages/core/src/memory/scheduler.ts",
    MEMORY_TYPES: "packages/core/src/memory/store.ts",
    MemoryAntibodyBindingError: "packages/core/src/memory/antibody-source.ts",
    memoryAntibodyWatermark: "packages/core/src/memory/antibody-source.ts",
    MemoryPipeline: "packages/core/src/memory/pipeline.ts",
    MemoryScheduler: "packages/core/src/memory/scheduler.ts",
    MemoryStore: "packages/core/src/memory/store.ts",
    projectScope: "packages/core/src/memory/store.ts",
    readChanges: "packages/core/src/memory/workspace.ts",
    redactSecrets: "packages/core/src/memory/store.ts",
    rollbackMemory: "packages/core/src/memory/workspace.ts",
  }),
  "@codant/core/model": Object.freeze({
    BUILTIN_PROVIDERS: "packages/core/src/model/config.ts",
    CAPABILITY_VALUES: "packages/core/src/model/config.ts",
    codantHome: "packages/core/src/model/config.ts",
    ConfigError: "packages/core/src/model/types.ts",
    configFilePath: "packages/core/src/model/config.ts",
    DEFAULT_SHARED_TOKEN_BUDGET: "packages/core/src/model/token-budget.ts",
    loadProjectConfig: "packages/core/src/model/config.ts",
    loadUserConfig: "packages/core/src/model/config.ts",
    ModelBudgetError: "packages/core/src/model/token-budget.ts",
    ModelBudgetOwner: "packages/core/src/model/token-budget.ts",
    ModelFailure: "packages/core/src/model/types.ts",
    modelTableSchema: "packages/core/src/model/config.ts",
    projectConfigSchema: "packages/core/src/model/config.ts",
    providerTableSchema: "packages/core/src/model/config.ts",
    runSmoke: "packages/core/src/model/smoke.ts",
    userConfigSchema: "packages/core/src/model/config.ts",
    WIRES: "packages/core/src/model/types.ts",
  }),
  "@codant/core/skills": Object.freeze({
    builtinBody: "packages/core/src/skills/builtin.ts",
    builtinSkills: "packages/core/src/skills/builtin.ts",
    discoverSkills: "packages/core/src/skills/discovery.ts",
    invalidateSkillCache: "packages/core/src/skills/discovery.ts",
  }),
  "@codant/core/mcp": Object.freeze({
    McpInspectionError: "packages/core/src/mcp/manager-inspection.ts",
    McpManagementError: "packages/core/src/mcp/manager-management.ts",
  }),
});
export const integrationDirectAliases = Object.freeze({
  "@codant/core/platform": "packages/core/src/platform.ts",
  "@codant/core/hooks": "packages/core/src/hooks.ts",
  "@codant/api/exec": "packages/api/src/exec.ts",
  "@codant/api/exec-protocol": "packages/api/src/exec-protocol.ts",
});
