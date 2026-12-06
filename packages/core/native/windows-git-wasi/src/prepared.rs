//! Turn host-issued projections into original Windows directory capabilities.
use crate::budget::Budget;
use crate::fixed_failure::mark;
use crate::identity::Identity;
use crate::issuer::CapturedDirectory;
use crate::namespace::Namespace;
use crate::protocol::Request;
use crate::repository::{PreparedRepository, RepositoryCatalog};
use crate::runtime::Runtime;
use anyhow::{Result, ensure};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Read;
use std::os::windows::fs::OpenOptionsExt;
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ};

// Qualified source-built Git artifact, never a project-supplied module.
const MODULE_BYTES: u64 = 3_716_273;
const MODULE_SHA256: &str = "71f1fb28af21ec24e046d7833244d2fd9d67a876dc96d7fc6b132f6bca9d5439";

fn host_error(error: wasmtime::Error) -> anyhow::Error {
    anyhow::Error::from_boxed(error.into_boxed_dyn_error())
}

pub struct Prepared {
    pub runtime: Arc<Runtime>,
    pub budget: Arc<Budget>,
    // Keep the exact module file protected from replacement through execution.
    _module: std::fs::File,
    _home: CapturedDirectory,
}

impl Prepared {
    pub fn capture(request: &Request) -> Result<Self> {
        mark(request.validate(), "request", "native_contract_failed")?;
        let remaining = mark(
            (|| {
                Ok(request
                    .deadline_unix_ms
                    .checked_sub(crate::protocol::now_ms()?)
                    .ok_or_else(|| anyhow::anyhow!("Git original deadline expired"))?)
            })(),
            "request",
            "native_contract_failed",
        )?;
        let budget = Budget::new(
            Instant::now() + Duration::from_millis(remaining),
            request.output_limit,
            request.memory_limit,
        );
        let home = mark(
            CapturedDirectory::capture(&request.home).map_err(Into::into),
            "home-capture",
            "native_io_failed",
        )?;
        let identity = Arc::new(mark(
            (|| {
                Identity::capture(
                    home.directory().try_clone_file()?,
                    home.logical().to_owned(),
                    1,
                )
            })(),
            "home-identity",
            "native_io_failed",
        )?);
        let mut repositories = Vec::with_capacity(request.repositories.len());
        for current in &request.repositories {
            mark(
                budget.check().map_err(Into::into),
                "mount-capture",
                "native_contract_failed",
            )?;
            let mut projections = BTreeMap::new();
            for repository in &request.repositories {
                for path in &repository.read_roots {
                    projections
                        .entry(path.clone())
                        .or_insert_with(|| path.clone());
                }
            }
            // All child metadata exists before the parent checks .git. Shared
            // linked-worktree common dirs use this instance's own frozen config.
            for repository in &request.repositories {
                for alias in &repository.aliases {
                    if !projections.contains_key(&alias.logical)
                        || projections[&alias.logical] == alias.logical
                    {
                        projections.insert(alias.logical.clone(), alias.physical.clone());
                    }
                }
            }
            for alias in &current.aliases {
                projections.insert(alias.logical.clone(), alias.physical.clone());
            }
            mark(
                (|| {
                    ensure!(
                        projections.len() <= 512,
                        "Git read mount allowance exceeded"
                    );
                    Ok(())
                })(),
                "mount-capture",
                "native_contract_failed",
            )?;
            let mut mounts = Vec::with_capacity(projections.len());
            for (logical, physical) in projections {
                mark(
                    budget.check().map_err(Into::into),
                    "mount-capture",
                    "native_contract_failed",
                )?;
                mounts.push(mark(
                    (|| {
                        let source = CapturedDirectory::capture(&physical)?;
                        Ok(if logical == physical {
                            source.into_mount()?
                        } else {
                            source.project(CapturedDirectory::capture(&logical)?)?
                        })
                    })(),
                    "mount-capture",
                    "native_io_failed",
                )?);
            }
            let namespace = Arc::new(mark(
                Namespace::new(mounts, budget.clone()).map_err(Into::into),
                "namespace",
                "native_contract_failed",
            )?);
            let environment = current
                .environment
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            repositories.push(mark(
                if current.frozen {
                    PreparedRepository::new(namespace, current.cwd.clone(), environment)
                        .map_err(host_error)
                } else {
                    PreparedRepository::bootstrap(namespace, current.cwd.clone(), environment)
                        .map_err(host_error)
                },
                "repository",
                "native_runtime_failed",
            )?);
        }
        let catalog = mark(
            RepositoryCatalog::new(repositories).map_err(host_error),
            "repository",
            "native_runtime_failed",
        )?;
        let executable = mark(
            std::env::current_exe().map_err(Into::into),
            "module-open",
            "native_io_failed",
        )?;
        let directory = executable
            .parent()
            .ok_or_else(|| anyhow::anyhow!("Git helper has no install directory"));
        let directory = mark(directory, "module-open", "native_contract_failed")?;
        let mut module = mark(
            OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(directory.join("git.wasm"))
                .map_err(Into::into),
            "module-open",
            "native_io_failed",
        )?;
        mark(
            (|| {
                let metadata = module.metadata()?;
                use std::os::windows::fs::MetadataExt;
                ensure!(
                    metadata.is_file()
                        && metadata.file_attributes() & 0x400 == 0
                        && metadata.len() == MODULE_BYTES,
                    "Invalid fixed Git module entity"
                );
                let mut bytes = Vec::with_capacity(MODULE_BYTES as usize);
                module
                    .by_ref()
                    .take(MODULE_BYTES + 1)
                    .read_to_end(&mut bytes)?;
                ensure!(
                    bytes.len() as u64 == MODULE_BYTES
                        && format!("{:x}", Sha256::digest(&bytes)) == MODULE_SHA256,
                    "Fixed Git module checksum mismatch"
                );
                Ok(())
            })(),
            "module-validate",
            "native_contract_failed",
        )?;
        mark(
            budget.check().map_err(Into::into),
            "runtime-load",
            "native_runtime_failed",
        )?;
        let runtime = mark(
            Runtime::from_embedded_module(catalog, identity).map_err(host_error),
            "runtime-load",
            "native_runtime_failed",
        )?;
        Ok(Self {
            runtime,
            budget,
            _module: module,
            _home: home,
        })
    }
}
