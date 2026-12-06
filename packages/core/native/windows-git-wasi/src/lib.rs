//! Host components for the fixed Git WASI module. Production dispatch is not wired yet.

#[cfg(windows)]
pub mod broker;
#[cfg(windows)]
mod broker_process;
pub mod budget;
#[cfg(windows)]
mod child_imports;
#[cfg(windows)]
mod children;
#[cfg(windows)]
mod fixed_failure;
#[cfg(windows)]
pub mod guest;
#[cfg(windows)]
pub mod identity;
#[cfg(windows)]
pub mod imports;
#[cfg(windows)]
mod issuer;
#[cfg(windows)]
#[path = "../../windows-sandbox/src/job.rs"]
pub mod job;
pub mod memory;
#[cfg(windows)]
pub mod namespace;
#[cfg(windows)]
pub mod native_path;
pub mod output;
#[cfg(windows)]
mod prepared;
#[cfg(windows)]
#[path = "../../windows-sandbox/src/proc_thread_attr.rs"]
pub mod proc_thread_attr;
#[cfg(windows)]
pub mod protocol;
#[cfg(windows)]
pub mod repository;
#[cfg(windows)]
pub mod runtime;
#[cfg(windows)]
mod windows_path;
