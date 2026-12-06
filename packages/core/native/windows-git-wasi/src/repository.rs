//! Trusted, already-frozen repository projections for fixed Git child instances.
//! Catalog selection uses original directory identity, never an ambient path open.

use crate::budget::{Budget, Failure};
use crate::namespace::{MapOperation, Namespace};
use crate::native_path::{FileIdentity, ReadDirectory};
use crate::windows_path::{LogicalPath, MAX_PATH_BYTES};
use std::collections::HashSet;
use std::sync::Arc;
use wasmtime::{Error, Result, ensure};

const ENV_BYTES: usize = 64 * 1024;
const ENV_ENTRIES: usize = 4096;
const LOCATIONS: [&str; 5] = [
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
];
const SAFETY: [(&str, &str); 6] = [
    ("GIT_CONFIG_NOSYSTEM", "1"),
    ("GIT_ATTR_NOSYSTEM", "1"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_CONFIG_GLOBAL", ""), // The actual value is an authorized frozen file.
];

pub struct PreparedRepository {
    pub(crate) namespace: Arc<Namespace>,
    pub(crate) cwd: String,
    pub(crate) environment: Vec<(String, String)>,
    pub(crate) identity: FileIdentity,
    pub(crate) frozen: bool,
    directory: ReadDirectory,
}

impl PreparedRepository {
    /// Only the trusted producer may supply these frozen metadata/environment
    /// projections. This constructor does not discover or freeze a repository.
    pub fn new(
        namespace: Arc<Namespace>,
        cwd: String,
        environment: Vec<(String, String)>,
    ) -> Result<Self> {
        let budget = namespace.budget.clone();
        let result = (|| {
            budget.check().map_err(Error::msg)?;
            LogicalPath::absolute(&cwd)?;
            validate_environment(&environment)?;
            for key in LOCATIONS {
                LogicalPath::absolute(required(&environment, key)?)?;
            }
            for (key, expected) in SAFETY {
                let value = required(&environment, key)?;
                if key != "GIT_CONFIG_GLOBAL" {
                    ensure!(value == expected, "Invalid fixed Git safety environment");
                } else {
                    LogicalPath::absolute(value)?;
                    let projected = namespace.resolve(&cwd, "", value, MapOperation::OpenRead)?;
                    let file = projected
                        .as_file()
                        .ok_or_else(|| Error::msg("Git global config has no authorized file"))?;
                    ensure!(
                        file.metadata()?.is_file(),
                        "Git global config is not a file"
                    );
                }
            }
            let (cwd, directory) = resolve_directory(&namespace, &cwd, ".")?;
            let identity = directory.identity();
            budget.check().map_err(Error::msg)?;
            Ok(Self {
                namespace,
                cwd,
                environment,
                identity,
                directory,
                frozen: true,
            })
        })();
        boundary(&budget, result)
    }

    /// Version/configuration/private-view preparation uses actual readonly
    /// roots, without claiming that repository freezing has already completed.
    pub(crate) fn bootstrap(
        namespace: Arc<Namespace>,
        cwd: String,
        environment: Vec<(String, String)>,
    ) -> Result<Self> {
        let budget = namespace.budget.clone();
        let result = (|| {
            budget.check().map_err(Error::msg)?;
            validate_environment(&environment)?;
            for (key, value) in &environment {
                if LOCATIONS.contains(&key.as_str()) {
                    LogicalPath::absolute(value)?;
                }
            }
            for (key, expected) in SAFETY {
                let value = required(&environment, key)?;
                if key != "GIT_CONFIG_GLOBAL" {
                    ensure!(value == expected, "Invalid preparation safety environment");
                } else {
                    let file = namespace.resolve(&cwd, "", value, MapOperation::OpenRead)?;
                    ensure!(
                        file.as_file()
                            .is_some_and(|f| f.metadata().is_ok_and(|m| m.is_file())),
                        "Preparation config is not an original authorized file"
                    );
                }
            }
            let (cwd, directory) = resolve_directory(&namespace, &cwd, ".")?;
            let identity = directory.identity();
            budget.check().map_err(Error::msg)?;
            Ok(Self {
                namespace,
                cwd,
                environment,
                identity,
                directory,
                frozen: false,
            })
        })();
        boundary(&budget, result)
    }

    /// Preserve Git's complete, already-merged guest environment, including
    /// command-line config and set/unset effects. Replace only this repository's
    /// location fields and the fixed safety values; never inherit host variables.
    pub fn child_environment(&self, wire: &[u8]) -> Result<Vec<(String, String)>> {
        let result = (|| {
            self.namespace.budget.check().map_err(Error::msg)?;
            let mut environment = parse_environment(wire)?;
            environment.retain(|(key, _)| !projected_key(key));
            environment.extend(
                self.environment
                    .iter()
                    .filter(|(key, _)| projected_key(key))
                    .cloned(),
            );
            validate_environment(&environment)?;
            Ok(environment)
        })();
        boundary(&self.namespace.budget, result)
    }
}

pub struct RepositoryCatalog {
    pub(crate) budget: Arc<Budget>,
    pub(crate) repositories: Vec<Arc<PreparedRepository>>,
}

impl RepositoryCatalog {
    pub fn new(repositories: Vec<PreparedRepository>) -> Result<Self> {
        ensure!(
            !repositories.is_empty() && repositories.len() <= 128,
            "Git repository catalog count is outside its bound"
        );
        let budget = repositories[0].namespace.budget.clone();
        let result = (|| {
            budget.check().map_err(Error::msg)?;
            for (index, repository) in repositories.iter().enumerate() {
                ensure!(
                    Arc::ptr_eq(&budget, &repository.namespace.budget),
                    "Git repository catalog has a different operation budget"
                );
                // The held capability checks its original identity and tag.
                let held = repository.directory.try_clone()?;
                ensure!(
                    held.identity() == repository.identity,
                    "Git cwd identity changed"
                );
                ensure!(
                    !repositories[..index]
                        .iter()
                        .any(|previous| previous.identity == repository.identity),
                    "Git repository catalog contains a duplicate cwd identity"
                );
            }
            Ok(Self {
                budget: budget.clone(),
                repositories: repositories.into_iter().map(Arc::new).collect(),
            })
        })();
        boundary(&budget, result)
    }

    pub fn select_child(
        &self,
        parent: &PreparedRepository,
        cwd: &str,
    ) -> Result<Arc<PreparedRepository>> {
        let result = (|| {
            self.budget.check().map_err(Error::msg)?;
            ensure!(
                self.repositories
                    .iter()
                    .any(|item| std::ptr::eq(Arc::as_ptr(item), parent)),
                "Git child parent is not the original prepared repository"
            );
            ensure!(
                !cwd.is_empty() && cwd.len() <= MAX_PATH_BYTES && !cwd.contains('\0'),
                "Git child cwd is empty, oversized or contains NUL"
            );
            let parent_held = parent.directory.try_clone()?;
            ensure!(
                parent_held.identity() == parent.identity,
                "Git parent cwd identity changed"
            );
            let (_, resolved) = resolve_directory(&parent.namespace, &parent.cwd, cwd)?;
            let selected = self
                .repositories
                .iter()
                .find(|item| item.identity == resolved.identity())
                .ok_or_else(|| Error::msg("Git child cwd has no frozen repository projection"))?;
            let selected_held = selected.directory.try_clone()?;
            ensure!(
                selected_held.identity() == resolved.identity(),
                "Git child cwd identity changed"
            );
            self.budget.check().map_err(Error::msg)?;
            Ok(selected.clone())
        })();
        boundary(&self.budget, result)
    }
}

fn resolve_directory(
    namespace: &Namespace,
    initial_cwd: &str,
    path: &str,
) -> Result<(String, ReadDirectory)> {
    let resolved = namespace.resolve(initial_cwd, "", path, MapOperation::Chdir)?;
    let original = resolved
        .as_file()
        .ok_or_else(|| Error::msg("Git cwd has no original directory object"))?;
    // capture compares the original and ReOpenFile identities on the same object.
    let directory = ReadDirectory::capture(original.try_clone()?)?;
    Ok((resolved.response.logical, directory))
}

fn projected_key(key: &str) -> bool {
    LOCATIONS.contains(&key) || SAFETY.iter().any(|(name, _)| *name == key)
}

fn required<'a>(environment: &'a [(String, String)], key: &str) -> Result<&'a str> {
    let value = environment
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.as_str())
        .ok_or_else(|| Error::msg("Frozen Git environment is incomplete"))?;
    ensure!(
        !value.is_empty(),
        "Frozen Git environment has an empty required value"
    );
    Ok(value)
}

fn validate_environment(environment: &[(String, String)]) -> Result<()> {
    ensure!(
        environment.len() <= ENV_ENTRIES,
        "Too many Git environment entries"
    );
    let mut names = HashSet::with_capacity(environment.len());
    let mut bytes = 0usize;
    for (key, value) in environment {
        ensure!(
            !key.is_empty() && !key.contains(['\0', '=']) && !value.contains('\0'),
            "Invalid Git environment entry"
        );
        ensure!(names.insert(key), "Duplicate Git environment key");
        bytes = bytes
            .checked_add(key.len())
            .and_then(|size| size.checked_add(value.len()))
            .and_then(|size| size.checked_add(2)) // '=' plus NUL, as in git-child.c.
            .ok_or_else(|| Error::msg("Git environment size overflow"))?;
        ensure!(
            bytes <= ENV_BYTES,
            "Git environment exceeds its byte budget"
        );
    }
    Ok(())
}

fn parse_environment(wire: &[u8]) -> Result<Vec<(String, String)>> {
    ensure!(
        wire.len() <= ENV_BYTES,
        "Git child environment exceeds its byte budget"
    );
    if wire.is_empty() {
        return Ok(Vec::new());
    }
    let text = std::str::from_utf8(wire)?;
    let body = text
        .strip_suffix('\0')
        .ok_or_else(|| Error::msg("Git child environment has an incomplete entry"))?;
    let mut environment = Vec::new();
    for entry in body.split('\0') {
        ensure!(
            environment.len() < ENV_ENTRIES,
            "Too many Git environment entries"
        );
        let (key, value) = entry
            .split_once('=')
            .ok_or_else(|| Error::msg("Git child environment entry has no separator"))?;
        environment.push((key.to_owned(), value.to_owned()));
    }
    validate_environment(&environment)?;
    Ok(environment)
}

fn boundary<T>(budget: &Budget, result: Result<T>) -> Result<T> {
    result.inspect_err(|_| {
        budget.fail(Failure::ReadBoundary);
    })
}
