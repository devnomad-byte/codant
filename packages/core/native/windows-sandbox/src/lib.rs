#![cfg(windows)]
#![allow(unsafe_op_in_unsafe_fn)]

pub mod account_group;
pub mod acl;
mod acl_inherit;
pub mod acl_lock;
mod acl_sd;
pub mod acl_transition;
mod acl_write;
pub mod broker;
pub mod broker_retirement;
mod checker_code;
mod checker_code_access;
mod checker_code_input;
mod checker_code_lock;
mod checker_code_node;
mod checker_code_operation;
mod checker_code_proof;
pub mod checker_code_protocol;
mod checker_code_registry;
mod checker_code_runner;
mod checker_code_tree;
mod checker_config_protection;
mod checker_install_metadata;
mod checker_input;
mod checker_input_admission;
pub mod checker_input_domain;
mod checker_input_operation;
pub mod desktop;
pub mod desktop_bootstrap;
mod directory_version;
pub mod dpapi;
pub mod framed_io;
mod fresh_private_directory;
pub mod identity;
pub mod job;
pub mod native_control;
pub mod network;
pub mod no_reparse_dir;
mod original_child;
mod original_tree;
mod read_link;
pub mod path_normalization;
pub mod policy;
mod policy_admission;
mod policy_code;
mod policy_read_tree;
mod policy_scope;
mod policy_targets;
mod policy_tree_acl;
pub mod private_desktop;
pub mod proc_thread_attr;
pub mod protocol;
mod read_directory;
pub mod read_only_file;
pub mod runner;
pub mod security;
pub mod setup;
mod setup_root;
pub mod station_lease;
pub mod token;
pub mod token_user;
pub mod winutil;

pub use winutil::to_wide;

#[cfg(test)]
#[path = "../tests/checker_code_components.rs"]
mod checker_code_components;
pub mod pipe;
#[cfg(test)]
#[path = "../tests/policy_targets_components.rs"]
mod policy_targets_components;
pub mod process;
pub mod tcp_attribution;
pub mod wfp;

#[cfg(test)]
#[path = "../tests/business_active_components.rs"]
mod business_active_components;

#[cfg(test)]
#[path = "../tests/read_directory_components.rs"]
mod read_directory_components;

#[cfg(test)]
#[path = "../tests/directory_version_components.rs"]
mod directory_version_components;

#[cfg(test)]
#[path = "../tests/original_tree_components.rs"]
mod original_tree_components;

#[cfg(test)]
#[path = "../tests/checker_input_admission_components.rs"]
mod checker_input_admission_components;
