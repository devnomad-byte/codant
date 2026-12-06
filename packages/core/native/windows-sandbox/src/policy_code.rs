//! Concrete admission and fixed-code owners live through the original Policy first close.
use crate::{
    checker_code::{CodeOwner, CodePreparation},
    checker_code_node::CodeNode,
    checker_code_protocol::CodeDomain,
    checker_code_registry::CodeRegistry, protocol::Launch,
};
use anyhow::{Context, Result, ensure};
use std::{
    fs::File,
    os::windows::io::OwnedHandle,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};
pub(crate) struct CodeAdmission {
    code: Option<CodeOwner>,
    inputs: Option<crate::checker_input_admission::InputAdmission>,
    registry: Option<CodeRegistry>,
    data: Option<CodeNode>,
    data_roots: Vec<PathBuf>,
    verified: bool,
    checker_confirmed: bool,
    failed: bool,
}
impl CodeAdmission {
    pub fn new() -> Self {
        Self {
            code: None,
            inputs: None,
            registry: None,
            data: None,
            data_roots: Vec::new(),
            verified: false,
            checker_confirmed: false,
            failed: false,
        }
    }
    pub fn attach(
        &mut self,
        installation: &crate::identity::Installation,
        domain: &CodeDomain,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.code.is_none() && self.registry.is_none(),
            "original code admission already registered"
        );
        self.code = Some(CodeOwner::new());
        let code = self.code.as_mut().expect("registered execution code owner");
        code.acquire(
            &domain.host_executable,
            &domain.manifest_sha256,
            installation,
            CodePreparation::AlreadyRegistered,
            end,
            guard,
        )?;
        code.verify_domain(domain)?;
        self.checker_confirmed = true;
        Ok(())
    }
    pub fn attach_inputs(
        &mut self,
        installation: &crate::identity::Installation,
        request: &Launch,
        domains: &[crate::checker_input_domain::InputDomain],
    ) -> Result<()> {
        ensure!(
            self.inputs.is_none() && self.registry.is_none(),
            "input admission already registered"
        );
        self.inputs = Some(crate::checker_input_admission::InputAdmission::new(
            installation,
            request,
            domains,
        )?);
        Ok(())
    }
    pub fn bind_inputs(
        &mut self,
        request: &Launch,
        targets: &crate::policy_targets::PolicyTargets,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        if let Some(inputs) = &mut self.inputs {
            inputs.bind(
                request,
                targets,
                self.registry.as_ref().context("original registry absent")?,
                guard,
            )?;
        }
        Ok(())
    }
    pub fn prepare_inputs(
        &mut self,
        targets: &crate::policy_targets::PolicyTargets,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        if let Some(inputs) = &mut self.inputs {
            inputs.prepare(
                targets,
                self.registry.as_ref().context("original registry absent")?,
                end,
                guard,
            )?;
        }
        Ok(())
    }
    pub fn input_budget(&self) -> (usize, usize) {
        self.inputs
            .as_ref()
            .map_or((0, 0), |inputs| inputs.budget_usage())
    }
    pub fn has_inputs(&self) -> bool {
        self.inputs.is_some()
    }
    pub fn stable_input(&self, index: usize) -> bool {
        self.inputs
            .as_ref()
            .is_some_and(|inputs| inputs.contains(index))
    }
    pub fn prepare(
        &mut self,
        request: &Launch,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.registry.is_none(),
            "ordinary code admission already prepared"
        );
        let host = crate::security::current_user()?;
        let mut roots = vec![request.workspace_root.clone(), request.temp_dir.clone()];
        roots.extend(request.read_only_roots.clone());
        if request.mode == "workspace-write" {
            roots.extend(request.writable_roots.clone());
        }
        ensure!(
            roots
                .iter()
                .all(|path| crate::checker_code_registry::is_supported_path(path)),
            "launch roots contain an unsupported path spelling"
        );
        roots.sort_by_key(|path| crate::checker_code_registry::path_spelling(path));
        roots.dedup_by(|left, right| {
            crate::checker_code_registry::exact_path_spelling(left, right)
        });
        self.registry = Some(CodeRegistry::new());
        let registry = self
            .registry
            .as_mut()
            .expect("registered ordinary admission");
        registry.open(&host, None, end, guard)?;
        let data = request.data_directory.clone();
        self.data = Some(CodeNode::new(data.clone()));
        let node = self
            .data
            .as_mut()
            .expect("registered data directory search");
        node.handle = Some(crate::no_reparse_dir::open_list_directory_no_reparse(&data, 0)?.into());
        let resolved_data = crate::checker_code_registry::final_path_by_handle(node.handle()?)?;
        ensure!(
            crate::checker_code_registry::canonical_spellings_equal(&resolved_data, &data),
            "original data directory is not the canonical local spelling"
        );
        let current = || -> Result<()> {
            guard()?;
            ensure!(Instant::now() < end, "original data preparation expired");
            Ok(())
        };
        node.snapshot(&current)?;
        node.read_names(&current)?;
        node.check(&current)?;
        for name in &node.names {
            if name != "sandbox" {
                self.data_roots.push(data.join(name));
            }
        }
        let sandbox = data.join("sandbox");
        self.data_roots
            .extend([sandbox.join("secrets"), sandbox.join("state")]);
        roots.extend(self.data_roots.clone());
        ensure!(
            roots
                .iter()
                .all(|path| crate::checker_code_registry::is_supported_path(path)),
            "original data roots contain an unsupported path spelling"
        );
        let writes: Vec<_> = std::iter::once(&request.temp_dir)
            .chain(
                request
                    .writable_roots
                    .iter()
                    .filter(|_| request.mode == "workspace-write"),
            )
            .cloned()
            .collect();
        registry.reject_control_writes(&writes, &host)?;
        if let Some(code) = &self.code {
            for path in &writes {
                ensure!(
                    !code.intersects(path),
                    "write root intersects original fixed code"
                );
            }
        }
        roots.sort_by_key(|path| crate::checker_code_registry::path_spelling(path));
        roots.dedup_by(|left, right| {
            crate::checker_code_registry::exact_path_spelling(left, right)
        });
        registry.admit(
            &roots,
            self.code.as_ref().and_then(|code| code.domain.as_ref()),
            &host,
            end,
            guard,
        )
    }
    pub fn checker_confirmed(&self) -> bool {
        self.checker_confirmed && !self.failed && self.code.is_some()
    }
    pub fn route_ancestors(
        &self,
        path: &Path,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Vec<crate::original_tree::RouteAncestor>> {
        self.registry
            .as_ref()
            .context("original code admission missing")?
            .route_ancestors(path, guard)
    }
    pub fn business_scope(
        &self,
        path: &Path,
        handle: &OwnedHandle,
    ) -> Result<crate::policy_scope::PhysicalScope> {
        self.registry
            .as_ref()
            .context("original code admission missing")?
            .business_scope(path, handle)
    }
    pub fn data_roots(&self) -> &[PathBuf] {
        &self.data_roots
    }
    pub fn data_path(&self) -> Result<PathBuf> {
        let node = self.data.as_ref().context("original data directory missing")?;
        crate::checker_code_registry::final_path_by_handle(node.handle()?)
    }
    pub fn resolved_path(&self, path: &Path) -> Result<PathBuf> {
        self.registry
            .as_ref()
            .context("original code admission missing")?
            .resolved_path(path)
            .map(PathBuf::from)
            .context("path was not resolved from its original admitted handle")
    }
    pub fn business_control(&self) -> Result<(&Path, &OwnedHandle)> {
        self.registry
            .as_ref()
            .context("original code admission missing")?
            .business_control()
    }
    pub fn assert_target(&self, path: &Path, handle: &OwnedHandle) -> Result<()> {
        self.registry
            .as_ref()
            .context("original code admission missing")?
            .assert_admitted(path, handle)
    }
    pub fn owns(&self, path: &Path) -> bool {
        let root = self
            .code
            .as_ref()
            .and_then(|code| code.domain.as_ref())
            .map(|domain| domain.root.as_path());
        let Some(root) = root else { return false };
        self.registry
            .as_ref()
            .and_then(|registry| registry.resolved_path(path))
            .is_some_and(|actual| crate::checker_code_registry::contains_path(root, actual))
    }
    pub fn assert_current(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        use crate::{
            checker_code_proof::ProofFailure,
            policy::commit::CommitPolicyStage,
        };
        ensure!(
            !self.failed && self.registry.is_some(),
            "original ordinary admission is not prepared"
        );
        let registry = self.registry.as_ref().expect("original code admission");
        let data_roots = &self.data_roots;
        check_data_scope(
            self.data
                .as_mut()
                .context("original data directory missing")?,
            || {
                for root in data_roots {
                    registry.assert_input_route(root, guard)?;
                }
                Ok(())
            },
            guard,
        )?;
        if let Some(inputs) = &mut self.inputs {
            inputs.assert_verified().context(CommitPolicyStage::Inputs)?;
            inputs
                .assert_tree(
                    self.registry
                        .as_ref()
                        .context("original input registry absent")?,
                    guard,
                )
                .map_err(|cause| {
                    let stage = match cause.downcast_ref::<ProofFailure>() {
                        Some(ProofFailure::InputRouteCapture | ProofFailure::InputRouteChanged) => {
                            CommitPolicyStage::InputRoute
                        }
                        _ => CommitPolicyStage::Inputs,
                    };
                    cause.context(stage)
                })?;
        }
        if let Some(code) = &mut self.code {
            ensure!(
                self.verified,
                "actual restricted token has not proved original code"
            );
            code.check(guard).context(CommitPolicyStage::FixedCode)?;
        }
        Ok(())
    }
    pub fn prove(
        &mut self,
        request: &Launch,
        input: &mut File,
        output: &Arc<Mutex<File>>,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        if let Some(code) = &mut self.code {
            let domain = code
                .domain
                .clone()
                .context("original code domain missing")?;
            crate::checker_code_proof::broker(
                code.tree.as_mut().context("original code tree missing")?,
                &domain,
                &request.owner_id,
                &request.execution_id,
                input,
                output,
                end,
                guard,
            )?;
            self.verified = true;
        }
        Ok(())
    }
    pub fn prove_inputs(
        &mut self,
        request: &Launch,
        input: &mut File,
        output: &Arc<Mutex<File>>,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        if let Some(inputs) = &mut self.inputs {
            inputs.prove(
                self.registry
                    .as_ref()
                    .context("original input registry absent")?,
                request,
                input,
                output,
                end,
                guard,
            )?;
        }
        Ok(())
    }
    pub fn close(&mut self, end: Instant) -> Result<()> {
        ensure!(!self.failed, "original code admission first close failed");
        let result = (|| -> Result<()> {
            if let Some(inputs) = &mut self.inputs {
                inputs.close(&|| {
                    ensure!(Instant::now() < end, "input forest retirement expired");
                    Ok(())
                })?;
            }
            self.inputs = None;
            if let Some(data) = &mut self.data {
                data.close()?;
            }
            self.data = None;
            if let Some(registry) = &mut self.registry {
                registry.close(&|| {
                    ensure!(Instant::now() < end, "code admission retirement expired");
                    Ok(())
                })?;
            }
            self.registry = None;
            if let Some(code) = &mut self.code {
                code.close_until(end)?;
            }
            self.code = None;
            Ok(())
        })();
        if result.is_err() {
            self.failed = true;
        }
        result
    }
}

fn check_data_scope(
    data: &mut crate::checker_code_node::CodeNode,
    prove_original_roots: impl FnOnce() -> Result<()>,
    guard: &impl Fn() -> Result<()>,
) -> Result<()> {
    use crate::{
        checker_code_node::NodeCheckFailure,
        policy::commit::CommitPolicyStage,
        policy_scope::{Key, assert_path_identity},
    };
    let current = data
        .current_facts(guard)
        .context(CommitPolicyStage::DataCapture)?;
    let Err(cause) = data.check_facts(&current) else {
        return Ok(());
    };
    let stage = match cause.downcast_ref::<NodeCheckFailure>() {
        Some(NodeCheckFailure::TaskJournal) => CommitPolicyStage::DataJournal,
        Some(NodeCheckFailure::Members) => CommitPolicyStage::DataMembers,
        Some(NodeCheckFailure::Security) => CommitPolicyStage::DataSecurity,
        Some(NodeCheckFailure::DirectoryMetadata) => CommitPolicyStage::DataMetadata,
        Some(NodeCheckFailure::ObjectFacts) => CommitPolicyStage::DataIdentity,
        None => CommitPolicyStage::DataCapture,
    };
    if matches!(stage, CommitPolicyStage::DataMetadata) {
        let original = data.prepared_facts(guard).context(stage)?;
        if original.only_data_directory_times_changed(&current) {
            let verified = (|| {
                assert_path_identity(&data.path, &Key::read(data.handle()?)?, true, guard)?;
                prove_original_roots()?;
                ensure!(
                    data.current_facts(guard)? == current,
                    "original data directory changed during path verification"
                );
                Ok(())
            })();
            return verified.context(stage);
        }
    }
    Err(cause.context(stage))
}

#[cfg(test)]
mod commit_data_tests {
    use super::*;
    use crate::{
        broker_retirement::{close_file, close_handle},
        no_reparse_dir,
        policy::commit::CommitPolicyStage,
        policy_scope::ScopePins,
    };
    use std::{
        fs::{FileTimes, OpenOptions},
        os::windows::fs::OpenOptionsExt,
        time::{Duration, SystemTime},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES, READ_CONTROL,
    };

    #[test]
    fn data_root_time_drift_requires_original_children_and_preserves_baseline() -> Result<()> {
        let root = PathBuf::from(
            std::env::var_os("CODANT_DATA_COMMIT_FIXTURE")
                .context("fresh D: data fixture required")?,
        );
        no_reparse_dir::validate_local_directory_path(&root)?;
        ensure!(
            root.starts_with(Path::new("D:/")) && dunce::canonicalize(&root)? == root,
            "expected a canonical D: fixture directory"
        );
        let child = root.join("owned-data.txt");
        close_file(OpenOptions::new().create_new(true).write(true).open(&child)?)?;
        let held =
            no_reparse_dir::open_node_no_reparse(&child, FILE_READ_ATTRIBUTES | READ_CONTROL)?;
        let mut scope = ScopePins::new();
        let guard = || Ok(());
        scope.capture(&child, &held, &guard)?;
        let mut data = CodeNode::new(root.clone());
        data.handle = Some(no_reparse_dir::open_list_directory_no_reparse(&root, 0)?.into());
        data.snapshot(&guard)?;
        data.read_names(&guard)?;
        data.check(&guard)?;
        let original = data.prepared_facts(&guard)?;

        let time_writer = OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&root)?;
        time_writer.set_times(
            FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(120)),
        )?;
        close_file(time_writer)?;
        assert!(original.only_data_directory_times_changed(&data.current_facts(&guard)?));
        check_data_scope(&mut data, || scope.assert_input_route(&child, &guard), &guard)?;
        assert_eq!(data.prepared_facts(&guard)?, original);

        close_file(
            OpenOptions::new().create_new(true).write(true).open(root.join("new-data.txt"))?,
        )?;
        let cause = check_data_scope(
            &mut data,
            || panic!("unexpected member must fail before witnessing"),
            &guard,
        )
        .expect_err("a new host data member is forbidden");
        assert!(matches!(
            cause.downcast_ref::<CommitPolicyStage>(),
            Some(CommitPolicyStage::DataMembers)
        ));
        data.close()?;
        scope.close(&guard)?;
        close_handle(held)
    }
}
