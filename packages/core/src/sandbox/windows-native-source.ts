/** Reviewed product source inventory; digest is SHA-256 of JSON.stringify of this ordered array. */
export const PINNED_WINDOWS_NATIVE_SOURCES = [
  {
    name: "Cargo.lock",
    sha256: "3cd72a619cd57b5dfa120a9d2a02382af73018b5a614bb376598396231d76d21",
  },
  {
    name: "Cargo.toml",
    sha256: "8989bea37f4a9439ec17019fc190f9d67ea6b98a57d76154799671fb3bdfaf7e",
  },
  {
    name: "LICENSE",
    sha256: "aa5e89edcbbd01fc3fb188a527d8bdc0da5812305cab220c84348c14ea427288",
  },
  {
    name: "NOTICE",
    sha256: "90d1ff173dca002799569e8567b0760b57dc06e06c1dba47a42216940befc5dc",
  },
  {
    name: "rust-toolchain.toml",
    sha256: "665af4518a36f5433ed82dd6557dc7870885bd5e676bd37e0eb9840c125ad513",
  },
  {
    name: "source-provenance.json",
    sha256: "6989cc7f94fbd67ba4d376a4bb8e6132fdfbb2dcc96f5f8db6e5ad4d0c25c484",
  },
  {
    name: "src/account_group.rs",
    sha256: "9b6ac3bdbb4830b2e71b535224ed408d3050333647dfeff3c9ea10858a63ad4b",
  },
  {
    name: "src/acl.rs",
    sha256: "d5c2cf2001bfec91ad5555f68d8ca8338f599deef163e96a5c04d0db9d8f9091",
  },
  {
    name: "src/acl_allow.inc.rs",
    sha256: "ea73c2ecfe5e4c8a17686e51d8791a915c642f20e8c6dd71c644ec1014e0b594",
  },
  {
    name: "src/acl_deny.inc.rs",
    sha256: "e162ceea2cc53781659fea381708639fd59b51372d26fae4c2e9493841f5100e",
  },
  {
    name: "src/acl_lock.rs",
    sha256: "c06f5d6e840e3a32ff6b5104d45880b2372d7d161b02f36031eda70b766b5519",
  },
  {
    name: "src/acl_policy.inc.rs",
    sha256: "a4a9efa383f8e5a640a4239774f0205c34a1692630b485c1fdd316d9f5adad03",
  },
  {
    name: "src/acl_read.inc.rs",
    sha256: "969bd04050c4220c1a5ed8e1da2ad67613f61bc8637fa700bf0c63ab0b16b2b8",
  },
  {
    name: "src/acl_revoke.inc.rs",
    sha256: "cface4314767a55762d8461c22f16a3b4c32ba1b35528f17ec65bcd5262b0a33",
  },
  {
    name: "src/acl_transition.rs",
    sha256: "20284d33412b126502ca610b0a8bc9a32cde650a28ef07bb41327303243cea88",
  },
  {
    name: "src/bin/broker.rs",
    sha256: "444e269e6e1d78a327df68a5c3b0b15b9a656072409bbb5d1942be3028e90aef",
  },
  {
    name: "src/bin/runner.rs",
    sha256: "53923e36d921f476bda3a7d8ddef594ae14bf27735ee3d37ab4c2a51bf303090",
  },
  {
    name: "src/bin/setup.rs",
    sha256: "9b758e9583d790ce213257a9830620e18ba1381ec2282eef670341292d96d404",
  },
  {
    name: "src/broker.rs",
    sha256: "d6e3456e72f9dd422599302d7a2bfeaa9f1cc53f68c06b116a35cce08692ba9b",
  },
  {
    name: "src/broker_retirement.rs",
    sha256: "d51e83f26ce0932dad8718e41fca14f53a768c9994963a9887b3ebb118d95a50",
  },
  {
    name: "src/checker_code.rs",
    sha256: "617549ef52824c9dbb512c30339f40bc625a4a29c5dd523fcc28b52fa8e07ac9",
  },
  {
    name: "src/checker_code_access.rs",
    sha256: "60900ad60775e13cd15ea61727de00994bbfbfbb7f91ee923b6b3ad0c41e96e4",
  },
  {
    name: "src/checker_code_input.rs",
    sha256: "cf332020102c285f509debe51586305289560e95c9fd0ea614318d61308f3dfc",
  },
  {
    name: "src/checker_code_lock.rs",
    sha256: "9fbb33eb21a89fd55919234116e47804218b5283730cd0041398c67161ec1805",
  },
  {
    name: "src/checker_code_node.rs",
    sha256: "1decbb0952ba42ce1457c6d828aef4cb98c77348c06130de661ef5aaa59d1964",
  },
  {
    name: "src/checker_code_operation.rs",
    sha256: "1e716655222f355e5a85bdc1919f2cbbc4e24e22f2870f29f588f5f1a81bbac8",
  },
  {
    name: "src/checker_code_proof.rs",
    sha256: "ea0f02382640db2c658987a8619224042e6e64d4abd26f1acf7f441c5c93b980",
  },
  {
    name: "src/checker_code_protocol.rs",
    sha256: "616e5179f36a9a9cdfc29b40837026a24c6d547b38ddf80db2758d3121f1e916",
  },
  {
    name: "src/checker_code_registry.rs",
    sha256: "58c369530c53750ae9c98085c5d0c148a8957f91a9130aaf740a9f4f539dd55a",
  },
  {
    name: "src/checker_code_runner.rs",
    sha256: "e360d4992ecc9deb2b3aef8c263021a3957bb0ecc2dd75e538f73c6ef0a9ee55",
  },
  {
    name: "src/checker_code_tree.rs",
    sha256: "ff892bd14209fb29f3ccf49c9c7a18b1d18013dec0249a99b270c472ba7e31e5",
  },
  {
    name: "src/checker_install_metadata.rs",
    sha256: "1d77079c3331a6d0a6fc17853f3788b28d9db99c1efa88e1e275f0f11ae0c116",
  },
  {
    name: "src/desktop.rs",
    sha256: "19f8b44cd418a2fc13646165eb113112bafc29cf1469d14301281e43cc5d781e",
  },
  {
    name: "src/desktop_bootstrap.rs",
    sha256: "1a07bc71972fa712bd5ff48bfce47890bb93de63da47f5fcbe49be22f1f4a149",
  },
  {
    name: "src/dpapi.rs",
    sha256: "eeb4fa783075dbff5aa71a0035e64f66ba6f265151c7857d394add552dc71ccc",
  },
  {
    name: "src/framed_io.rs",
    sha256: "edab916b57cd180f83a4d8457c546d1d6b75acbc6e186af6a883101e2a887881",
  },
  {
    name: "src/identity.rs",
    sha256: "94ef9a53ee75ba50b02ffcc0145999cc65f5d67948a1c77d981426797131c77b",
  },
  {
    name: "src/job.rs",
    sha256: "659c083d21fb6b108aaeb98a07e33bff892f64b70ac3cdb1fc103499a857a1bd",
  },
  {
    name: "src/lib.rs",
    sha256: "8aaca7b6ff43b25e0ab3ce10da48595a8881508789bb2b6e1c0c783cb9174fcd",
  },
  {
    name: "src/native_control.rs",
    sha256: "8defc0aeffb43cd62dc0152074a099968b7b8330088eb252d56260a07bbf73ac",
  },
  {
    name: "src/network.rs",
    sha256: "9fee66a85d6ded4fdf729359816cf0ef0b695f81d4176af48923504b83f40250",
  },
  {
    name: "src/no_reparse_dir.rs",
    sha256: "9d21efeb25337ff9d978b641c590c7d1ce2cc49b8f71be1fece0b683ae61d9a3",
  },
  {
    name: "src/path_normalization.rs",
    sha256: "e8609c3902c8aa278d73057f3c511be7f9c9be620b941a3b0ec3415689ec04b9",
  },
  {
    name: "src/pipe.rs",
    sha256: "8e9dc6f13457f39743fe793fe7fd6b65d066f2654e7cac7dbb5df8044806e19a",
  },
  {
    name: "src/policy.rs",
    sha256: "fdd4487a05ce81f00eebe776db7d0c28d1aa6bd6894beb9e0c0b128d4b89dbcf",
  },
  {
    name: "src/policy_code.rs",
    sha256: "88f9574ba6600655ec0b6c1687713f98d177cd66d2443a92c73b5ffa4bc08b32",
  },
  {
    name: "src/policy_targets.rs",
    sha256: "2045784b00a6dd5d01e0a64e987c56099e835bb3ed95cb0f3fdc2bd00021b16f",
  },
  {
    name: "src/private_desktop.rs",
    sha256: "e92096e32347c9092b8262402bacb7144a067a378e692f9a479ad7c47964796d",
  },
  {
    name: "src/proc_thread_attr.rs",
    sha256: "759a7e8ee2ec430c33886c46dc50657a33dd794cb7a933365747333993f54790",
  },
  {
    name: "src/process.rs",
    sha256: "f7cfa663efb0db9443d876d207988fed5c801ce285f52328cc231a3d2811fc1e",
  },
  {
    name: "src/protocol.rs",
    sha256: "20a2ba23d689891d9bfebc8d11d5c53691498f01ebf2bf71dfa92201b344d34f",
  },
  {
    name: "src/read_only_file.rs",
    sha256: "8c25e583a42cde770b259313d33c841b496c2a2c61484b444a8543324c2d9062",
  },
  {
    name: "src/runner.rs",
    sha256: "eb90801c75f23bf451930fb317f8c710c6ab755484e0cac3425c19ff41e1088d",
  },
  {
    name: "src/security.rs",
    sha256: "8c96e387ae9d8d592b31f2ea82c6e0c3bf246fe217df1dc7c4823b2734c7649a",
  },
  {
    name: "src/setup.rs",
    sha256: "6838f051643c1dff2ceb3b6535b6558b76d2da68d30c76bbbaeb0f8c24ffd036",
  },
  {
    name: "src/station_lease.rs",
    sha256: "5a0689fafe3cb55d0f0e373f3ee35d3e8a28c338c47d5eb1fb5813dc05ccfb4c",
  },
  {
    name: "src/tcp_attribution.rs",
    sha256: "88286ff95c07cbf53dbbc0943988cd9f3107e8af83ca9f72192e21e344d646c6",
  },
  {
    name: "src/token.rs",
    sha256: "600aa0fcee64c60c40d1dadc219441623fbfd4bbe5edd2e627c2d9a5d52883e7",
  },
  {
    name: "src/token_user.rs",
    sha256: "74fde244a616daa74179bf836e55af2a484d845331217963d566dc60075df5bc",
  },
  {
    name: "src/wfp.rs",
    sha256: "3c1188e63d9002e3aed80b7f744b08f6329f1fd608fa68234d7a5c65076bdce1",
  },
  {
    name: "src/winutil.rs",
    sha256: "f10c0bb0454d07ce816a2cd69a01a1054ac9b65e8040ab9bbe5b47c11451da5d",
  },
  {
    name: "src/policy_scope.rs",
    sha256: "a37f8aa534457d4782660e4ae7843730461a76b51e797fca124f2717010d76f2",
  },
  {
    name: "src/policy_admission.rs",
    sha256: "b7dd6b8e93fcccc69b211b21d2d4500dedb2fb5ea51013f2a034b34a9ab4e9fd",
  },
  {
    name: "src/read_directory.rs",
    sha256: "7e328add12c24ccdbd25808c4428dd4c2ce8b2ce9cbd16b1d933c96deb1bd443",
  },
  {
    name: "src/directory_version.rs",
    sha256: "12fe47f513795fde60963af0b6a99570dc0451cc95efac3936f6936760990236",
  },
  {
    name: "src/original_child.rs",
    sha256: "3e1845bc021fb2451facb939e0e7e95d189decff0b128d2217be9ceee9e4c614",
  },
  {
    name: "src/original_tree.rs",
    sha256: "a1a989e99f7ee0ea4773af986a6fc57b542e29846d2e1946378a4eb3f949e098",
  },
  {
    name: "src/read_link.rs",
    sha256: "1034a63d90a394a66031e97bfbb4d56354dab87b854d236163e3340527a19777",
  },
  {
    name: "src/policy_read_tree.rs",
    sha256: "1dd26c303c0069668d1bb912f1b8d00904cfafbd8f782d8d9055afc228a98faa",
  },
  {
    name: "src/acl_inherit.rs",
    sha256: "a4cca126d3f8070576d675e3e9fc5e2fe1e6bffa34186610b2dc1a0ff6d60c70",
  },
  {
    name: "src/acl_sd.rs",
    sha256: "32f7e73491353bf5f8c1c10d144c013443de1aa594822ddbca91b95ebe90f8d3",
  },
  {
    name: "src/acl_write.rs",
    sha256: "a277960fb45b64065e17eb2c1897b75263ce6bbcc7d88e63d09e9606d8e5b98b",
  },
  {
    name: "src/policy_tree_acl.rs",
    sha256: "ccaddb65e120eeb2694d8b5e590d7f174f125c81d5b0fd18b72549c2299ca4a9",
  },
  {
    name: "src/fresh_private_directory.rs",
    sha256: "d6af34a207117159f965b65ba551bcc0568b7bcb395da78025a7775b7d2f6b74",
  },
  {
    name: "src/checker_input.rs",
    sha256: "7fa0aa7c27667f43f25ee1507c41410ed1b0895ac12b72fd85ac3795f1f2afe5",
  },
  {
    name: "src/checker_input_operation.rs",
    sha256: "c7d7ea5a4a1f94e7203cc8a08ca6d960451f88e31483ad2d63081b04270fc65b",
  },
  {
    name: "src/checker_input_domain.rs",
    sha256: "55b1035622276c8d664cb1be90cad7f37b7c2f7e3ad74691a34052061554c461",
  },
  {
    name: "src/checker_input_admission.rs",
    sha256: "8f562ebe85221d1ba5646cbf53c980f7da6473caaf0c560b888e42953145a7b6",
  },
  {
    name: "src/setup_root.rs",
    sha256: "f5e08d2c251c128a39feb51561ca8b056cf031fd3f84a2f76b035b936b63fd6f",
  },
  {
    name: "src/checker_config_protection.rs",
    sha256: "88b64ab2c63b2665ea79d05a649735555fe63a17edc8f67cb367d6add57c3073",
  },
  {
    name: "src/policy_commit.rs",
    sha256: "d7fa9a8bd0dd92e8eae23f55f4a2d1565209b01d50d8a362903075c963fd4c18",
  },
] as const;
export const WINDOWS_NATIVE_SOURCE_SHA256 =
  "ec1f87e1b7cb18a37132f79b6a86b918afddc3dac2b7cfa81bc455ce0fab846b";
