// The same fixed configuration builds and loads the embedded compiled module.
pub fn engine(target: &str) -> wasmtime::Result<wasmtime::Engine> {
    let mut config = wasmtime::Config::new();
    config.epoch_interruption(true);
    config.target(target)?;
    wasmtime::Engine::new(&config)
}
