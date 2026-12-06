//! Original portal requests stay owned until Response or an acknowledged Close.
//! Never fall back after cancellation and never remove a portal-owned screenshot.
use std::{
    collections::HashMap, fs::OpenOptions, io::Read, os::unix::fs::OpenOptionsExt, time::Duration,
};

use super::portal_request::{self, PATH, Pending, SessionCreation};
use tokio::runtime::Runtime;
use zbus::{Connection, Proxy, zvariant::Value};

use crate::{
    backend::{CallContext, new_id, pixel_bytes, png_payload},
    protocol::*,
};

const SERVICE: &str = "org.freedesktop.portal.Desktop";
const SCREENSHOT: &str = "org.freedesktop.portal.Screenshot";

pub struct Portal {
    pub(super) runtime: Runtime,
    pub(super) connection: Option<Connection>,
    pub(super) service_owner: Option<String>,
    pub(super) requests: Vec<Pending>,
}

fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}

fn communication(_: impl std::fmt::Display) -> Failure {
    Failure::Unknown(UnknownReason::Communication)
}

impl Portal {
    pub fn new() -> Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .map_err(unavailable)?;
        Ok(Self {
            runtime,
            connection: None,
            service_owner: None,
            requests: Vec::new(),
        })
    }

    pub(super) fn connect(&mut self, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        if self.connection.is_some() {
            return Ok(());
        }
        let (connection, owner) = self.runtime.block_on(async {
            tokio::time::timeout(ctx.remaining().min(Duration::from_secs(3)), async {
                let connection = zbus::connection::Builder::session()?
                    .max_queued(16)
                    .build()
                    .await?;
                let dbus = zbus::fdo::DBusProxy::new(&connection).await?;
                dbus.start_service_by_name(SERVICE.try_into()?, 0).await?;
                // Bind all subsequent calls/signals to this unique owner, not a replacement service.
                let owner = dbus.get_name_owner(SERVICE.try_into()?).await?.to_string();
                Ok::<_, zbus::Error>((connection, owner))
            })
            .await
            .map_err(unavailable)?
            .map_err(unavailable)
        })?;
        self.connection = Some(connection);
        self.service_owner = Some(owner);
        ctx.check()
    }

    pub fn screenshot(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<Payload> {
        if !self.requests.is_empty() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let target: u32 = match kind {
            TargetKind::Display => 1,
            TargetKind::Window => 2,
            TargetKind::Region => 4,
            _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
        };
        self.connect(ctx)?;
        let connection = self
            .connection
            .as_ref()
            .ok_or_else(|| unavailable("connection"))?;
        let owner = self
            .service_owner
            .as_deref()
            .ok_or_else(|| unavailable("owner"))?;
        let uri = self.runtime.block_on(async {
            tokio::time::timeout(
                ctx.remaining(),
                screenshot_request(connection, owner, &mut self.requests, target, ctx),
            )
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        });
        let uri = match uri {
            Ok(uri) => uri,
            Err(error) => {
                // Close is still attempted after the user's deadline/cancel, with its own bound.
                self.close_requests(None);
                return Err(error);
            }
        };
        ctx.check()?;
        read_screenshot(&uri, ctx)
    }

    pub fn settled(&self) -> bool {
        self.requests.is_empty()
    }

    pub(super) fn close_requests(&mut self, response_wait: Option<Duration>) {
        let (Some(connection), Some(owner)) = (&self.connection, &self.service_owner) else {
            return;
        };
        self.runtime.block_on(async {
            let wait_until = response_wait.map(|wait| tokio::time::Instant::now() + wait);
            let mut index = 0;
            while index < self.requests.len() {
                if self.requests[index]
                    .close(connection, owner, wait_until)
                    .await
                {
                    self.requests.remove(index);
                } else {
                    index += 1;
                }
            }
        });
    }

    pub(super) fn await_pending_creation(
        &mut self,
        original: &SessionCreation,
        ctx: &CallContext,
    ) -> bool {
        let [pending] = self.requests.as_mut_slice() else {
            return false;
        };
        if !pending.awaits_creation(original) || ctx.check().is_err() {
            return false;
        }
        let wait = ctx.remaining().saturating_sub(Duration::from_secs(2));
        let ended = self.runtime.block_on(async {
            tokio::time::timeout(wait, async {
                loop {
                    tokio::select! {
                        response = pending.response() => {
                            return response.is_ok() && ctx.check().is_ok();
                        }
                        _ = tokio::time::sleep(Duration::from_millis(25)) => {
                            if ctx.check().is_err() {
                                return false;
                            }
                        }
                    }
                }
            })
            .await
            .unwrap_or(false)
        });
        if ended {
            let _runtime = self.runtime.enter();
            self.requests.clear();
        }
        ended
    }

    pub fn close(&mut self) -> bool {
        if !self.requests.is_empty() {
            return false;
        }
        let Some(connection) = self.connection.as_ref() else {
            return true;
        };
        let closed = self.runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(1), connection.clone().close())
                .await
                .is_ok_and(|result| result.is_ok())
        });
        if closed {
            self.connection = None;
            self.service_owner = None;
        }
        closed
    }
}

async fn screenshot_request(
    connection: &Connection,
    owner: &str,
    pending: &mut Vec<Pending>,
    target: u32,
    ctx: &CallContext,
) -> Result<String> {
    let proxy = Proxy::new(connection, owner, PATH, SCREENSHOT)
        .await
        .map_err(unavailable)?;
    let version: u32 = proxy.get_property("version").await.map_err(unavailable)?;
    if version < 3 {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    let available: u32 = proxy
        .get_property("AvailableTargets")
        .await
        .map_err(unavailable)?;
    if available & target == 0 {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    ctx.check()?;
    let token = format!("codant_{}", new_id().replace('-', ""));
    let mut options: HashMap<&str, Value<'_>> = HashMap::new();
    options.insert("handle_token", Value::from(token.as_str()));
    options.insert("interactive", Value::from(true));
    options.insert("modal", Value::from(true));
    options.insert("target", Value::from(target));
    let result = portal_request::request(
        connection,
        owner,
        pending,
        SCREENSHOT,
        "Screenshot",
        &token,
        &("", options),
        ctx,
        None,
    )
    .await?;
    let uri = result
        .get("uri")
        .ok_or_else(|| communication("missing URI"))?;
    let uri: &str = uri.try_into().map_err(communication)?;
    if uri.len() > 4096 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok(uri.to_owned())
}
fn read_screenshot(uri: &str, ctx: &CallContext) -> Result<Payload> {
    let url = url::Url::parse(uri).map_err(unavailable)?;
    if url.scheme() != "file"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_some_and(|host| host != "localhost")
    {
        return Err(Failure::Rejected(RejectReason::Unavailable));
    }
    let path = url
        .to_file_path()
        .map_err(|_| unavailable("local file URI"))?;
    // Do not block opening a FIFO or follow a replacement symlink before checking its type.
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)
        .map_err(unavailable)?;
    let metadata = file.metadata().map_err(unavailable)?;
    if !metadata.is_file() || metadata.len() > MAX_IMAGE as u64 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut bytes = Vec::new();
    file.take((MAX_IMAGE + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(unavailable)?;
    if bytes.len() > MAX_IMAGE {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut decoder = png::Decoder::new(std::io::Cursor::new(&bytes));
    decoder.set_limits(png::Limits {
        bytes: MAX_PIXELS as usize * 4,
    });
    let mut reader = decoder.read_info().map_err(unavailable)?;
    let (width, height) = (reader.info().width, reader.info().height);
    pixel_bytes(width, height)?;
    let size = reader
        .output_buffer_size()
        .ok_or(Failure::Rejected(RejectReason::TooLarge))?;
    if size > MAX_PIXELS as usize * 4 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut pixels = vec![0; size];
    reader.next_frame(&mut pixels).map_err(unavailable)?;
    ctx.check()?;
    png_payload(&bytes, width, height)
}
