//! One fixed module, per-instance Stores, and original descendant ownership.
//! The trusted launcher supplies the verified module and frozen repository set.

use crate::budget::{Budget, Failure};
use crate::children::Children;
use crate::identity::Identity;
use crate::imports::{self, Instance};
use crate::memory::StoreData;
use crate::native_path::FileIdentity;
use crate::output::{OutputOwner, OutputReader, OutputWriter, bounded_output};
use crate::repository::{PreparedRepository, RepositoryCatalog};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;
use wasmtime::{Config, Engine, Error, Linker, Module, Result};
use wasmtime_wasi::WasiCtxBuilder;

#[path = "../engine-config.rs"]
mod configuration;

pub type Completion = Pin<Box<dyn Future<Output = std::result::Result<i32, Failure>> + Send>>;

/// The execution owner polls completion and both readers concurrently. On cancel
/// it marks the shared Budget failed and keeps polling completion, never drops it.
pub struct RootRun {
    pub stdout: OutputReader,
    pub stderr: OutputReader,
    pub completion: Completion,
}

struct EpochTicker {
    stop: Option<mpsc::Sender<()>>,
    thread: Option<thread::JoinHandle<()>>,
    budget: Arc<Budget>,
}

impl EpochTicker {
    fn new(engine: Engine, budget: Arc<Budget>) -> Result<Self> {
        let (stop, receiver) = mpsc::channel();
        let thread = thread::Builder::new()
            .name("codant-git-epoch".into())
            .spawn(move || {
                loop {
                    match receiver.recv_timeout(Duration::from_millis(10)) {
                        Err(mpsc::RecvTimeoutError::Timeout) => engine.increment_epoch(),
                        _ => break,
                    }
                }
            })?;
        Ok(Self {
            stop: Some(stop),
            thread: Some(thread),
            budget,
        })
    }
}

impl Drop for EpochTicker {
    fn drop(&mut self) {
        self.stop.take();
        if let Some(thread) = self.thread.take() {
            if thread.join().is_err() {
                self.budget.fail(Failure::Unconfirmed);
            }
        }
    }
}

pub struct Runtime {
    engine: Engine,
    module: Module,
    linker: Linker<StoreData<Instance>>,
    catalog: RepositoryCatalog,
    identity: Arc<Identity>,
    original_error: Mutex<Option<Error>>,
    // Lives through every Store and recursive join; never a detached timer.
    _ticker: EpochTicker,
}

#[derive(Clone)]
pub(crate) struct ChildContext {
    pub(crate) runtime: Arc<Runtime>,
    pub(crate) repository: Arc<PreparedRepository>,
    pub(crate) ancestors: Vec<FileIdentity>,
    pub(crate) children: Arc<Children>,
    pub(crate) stderr: OutputWriter,
}

struct Invocation {
    repository: Arc<PreparedRepository>,
    environment: Vec<(String, String)>,
    arguments: Vec<String>,
    ancestors: Vec<FileIdentity>,
    input: bytes::Bytes,
}

impl Runtime {
    pub(crate) fn from_embedded_module(
        catalog: RepositoryCatalog,
        identity: Arc<Identity>,
    ) -> Result<Arc<Self>> {
        catalog.budget.check().map_err(Error::msg)?;
        let engine = configuration::engine(env!("CODANT_GIT_TARGET"))?;
        // SAFETY: only our same-version build.rs output is accepted, embedded
        // into this verified native binary. No file/JSON/cache supplies code.
        let module = unsafe {
            Module::deserialize(
                &engine,
                include_bytes!(concat!(env!("OUT_DIR"), "/fixed_git.cwasm")),
            )
        }?;
        Self::assemble(engine, module, catalog, identity)
    }

    /// `module_bytes` must be the launcher's verified fixed Git artifact, not a
    /// project path or caller-selected module. This function does not grant roots.
    pub fn from_verified_module(
        module_bytes: &[u8],
        catalog: RepositoryCatalog,
        identity: Arc<Identity>,
    ) -> Result<Arc<Self>> {
        catalog.budget.check().map_err(Error::msg)?;
        let mut config = Config::new();
        config.epoch_interruption(true);
        let engine = Engine::new(&config)?;
        let module = Module::new(&engine, module_bytes)?;
        Self::assemble(engine, module, catalog, identity)
    }

    fn assemble(
        engine: Engine,
        module: Module,
        catalog: RepositoryCatalog,
        identity: Arc<Identity>,
    ) -> Result<Arc<Self>> {
        let mut linker = Linker::new(&engine);
        imports::add_to_linker(&mut linker)?;
        crate::child_imports::add_to_linker(&mut linker)?;
        // Resolve the full import/type set now, before any guest execution.
        linker.instantiate_pre(&module)?;
        catalog.budget.check().map_err(Error::msg)?;
        let ticker = EpochTicker::new(engine.clone(), catalog.budget.clone())?;
        Ok(Arc::new(Self {
            engine,
            module,
            linker,
            catalog,
            identity,
            original_error: Mutex::new(None),
            _ticker: ticker,
        }))
    }

    pub fn budget(&self) -> &Arc<Budget> {
        &self.catalog.budget
    }

    /// Only after the original completion/descendants/output joins have returned.
    pub(crate) fn take_original_error(&self) -> Option<Error> {
        self.original_error
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    /// Arguments are constructed by the trusted typed Git request dispatcher.
    /// This library is not the public command or arbitrary-argv admission point.
    pub fn start_root(
        self: &Arc<Self>,
        repository: usize,
        arguments: Vec<String>,
    ) -> Result<RootRun> {
        self.start_root_with_input(repository, arguments, bytes::Bytes::new())
    }

    pub(crate) fn start_root_with_input(
        self: &Arc<Self>,
        repository: usize,
        arguments: Vec<String>,
        input: bytes::Bytes,
    ) -> Result<RootRun> {
        self.budget().check().map_err(Error::msg)?;
        let repository = self
            .catalog
            .repositories
            .get(repository)
            .ok_or_else(|| Error::msg("Unknown prepared root repository"))?
            .clone();
        let bytes = arguments.iter().try_fold(0usize, |sum, value| {
            if value.contains('\0') {
                return None;
            }
            sum.checked_add(value.len() + 1)
        });
        if arguments.is_empty() || arguments.len() > 4096 || bytes.is_none_or(|n| n > 65536) {
            return Err(Error::msg("Git argument vector exceeds its bounds"));
        }
        let invocation = Invocation {
            environment: repository.environment.clone(),
            ancestors: vec![repository.identity],
            repository,
            arguments,
            input,
        };
        let (mut stderr_owner, stderr, stderr_writer) =
            bounded_output(self.budget().clone(), 65536)?;
        let (stdout_owner, stdout, stdout_writer) =
            match bounded_output(self.budget().clone(), 65536) {
                Ok(pipe) => pipe,
                Err(error) => {
                    stderr_owner.finish(); // No Store or writer task was created.
                    return Err(Error::msg(error));
                }
            };
        let runtime = self.clone();
        let completion = Box::pin(async move {
            let result = runtime
                .clone()
                .run_instance(invocation, stdout_owner, stdout_writer, stderr_writer)
                .await;
            // The root's descendants are all joined before diagnostic EOF.
            stderr_owner.finish();
            runtime.budget().check()?;
            result
        });
        Ok(RootRun {
            stdout,
            stderr,
            completion,
        })
    }

    pub(crate) fn start_child(
        context: &ChildContext,
        cwd: &str,
        environment_wire: &[u8],
        ignore_untracked: bool,
    ) -> Result<i32> {
        let runtime = &context.runtime;
        runtime.budget().check().map_err(Error::msg)?;
        if !context.repository.frozen {
            return Err(Error::msg(runtime.budget().fail(Failure::ReadBoundary)));
        }
        let repository = runtime.catalog.select_child(&context.repository, cwd)?;
        if context.ancestors.contains(&repository.identity) {
            return Err(Error::msg(runtime.budget().fail(Failure::ReadBoundary)));
        }
        let environment = repository
            .child_environment(environment_wire)
            .map_err(|_| Error::msg(runtime.budget().fail(Failure::ReadBoundary)))?;
        let mut ancestors = context.ancestors.clone();
        ancestors.push(repository.identity);
        let mut arguments = vec!["git".into(), "status".into(), "--porcelain=2".into()];
        if ignore_untracked {
            arguments.push("-uno".into());
        }
        let invocation = Invocation {
            repository,
            environment,
            arguments,
            ancestors,
            input: bytes::Bytes::new(),
        };
        let runtime = runtime.clone();
        let stderr = context.stderr.clone();
        context
            .children
            .start(move |owner, output| runtime.run_instance(invocation, owner, output, stderr))
            .map_err(Error::msg)
    }

    fn run_instance(
        self: Arc<Self>,
        invocation: Invocation,
        mut output_owner: OutputOwner,
        stdout: OutputWriter,
        stderr: OutputWriter,
    ) -> Completion {
        Box::pin(async move {
            let children = Arc::new(Children::new(self.budget().clone()));
            // This owner outlives StoreData, even if the guest exits with children.
            let context = ChildContext {
                runtime: self.clone(),
                repository: invocation.repository.clone(),
                ancestors: invocation.ancestors,
                children: children.clone(),
                stderr: stderr.clone(),
            };
            let outcome = async {
                self.budget().check().map_err(Error::msg)?;
                let mut builder = WasiCtxBuilder::new();
                builder
                    .args(&invocation.arguments)
                    .envs(&invocation.environment)
                    .stdin(wasmtime_wasi::p2::pipe::MemoryInputPipe::new(
                        invocation.input,
                    ))
                    .stdout(stdout)
                    .stderr(stderr)
                    .allow_ip_name_lookup(false)
                    .allow_tcp(false)
                    .allow_udp(false);
                // Default stdin is closed, with no inherited env or host stdio.
                invocation.repository.namespace.register(&mut builder)?;
                let mut store = imports::create_store(
                    &self.engine,
                    builder.build_p1(),
                    invocation.repository.namespace.clone(),
                    self.identity.clone(),
                    &invocation.repository.cwd,
                    context,
                )?;
                store.configure_epoch();
                let result = async {
                    let instance = self
                        .linker
                        .instantiate_async(&mut store, &self.module)
                        .await?;
                    instance
                        .get_typed_func::<(), ()>(&mut store, "_start")?
                        .call_async(&mut store, ())
                        .await
                }
                .await;
                // Do not select/drop an in-flight call on cancellation: WASI
                // filesystem hostcalls must finish their original blocking IO.
                drop(store);
                result
            }
            .await;
            let outcome = match outcome {
                Ok(()) => Ok(0),
                Err(error) => match error.downcast_ref::<wasmtime_wasi::I32Exit>() {
                    Some(code) if (0..=255).contains(&code.0) => Ok(code.0),
                    Some(_) => Err(Failure::Unconfirmed),
                    None => {
                        let mut original = self
                            .original_error
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if original.is_none() {
                            *original = Some(error);
                        }
                        Err(Failure::Unconfirmed)
                    }
                },
            };
            let exit = match self.budget().check() {
                Err(reason) => Err(reason),
                Ok(()) => outcome.map_err(|reason| self.budget().fail(reason)),
            };
            let closed = children.drain().await;
            // A failure result can still have confirmed termination. Output
            // readers retain the sticky error; finish never turns it into EOF.
            output_owner.finish();
            closed?;
            self.budget().check()?;
            exit
        })
    }
}
