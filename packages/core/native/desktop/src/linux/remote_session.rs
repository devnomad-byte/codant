//! Original RemoteDesktop setup shared by independently selected input and clipboard owners.
use super::*;
impl RemoteDesktop {
    pub fn select(
        &mut self,
        portal: &mut Portal,
        clipboard: bool,
        ctx: &CallContext,
    ) -> Result<Target> {
        if self.original.is_some() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        portal.connect(ctx)?;
        let connection = portal.connection.as_ref().ok_or_else(invalid)?.clone();
        let owner = portal.service_owner.as_ref().ok_or_else(invalid)?.clone();
        if clipboard {
            portal.runtime.block_on(async {
                tokio::time::timeout(
                    ctx.remaining(),
                    clipboard::require_portals(&connection, &owner),
                )
                .await
                .map_err(unavailable)?
            })?;
            ctx.check()?;
        }
        let result = portal.runtime.block_on(async {
            tokio::time::timeout(ctx.remaining(), async {
                if !clipboard {
                    let proxy = Proxy::new(&connection, owner.as_str(), PATH, REMOTE)
                        .await
                        .map_err(unavailable)?;
                    let available: u32 = proxy
                        .get_property("AvailableDeviceTypes")
                        .await
                        .map_err(unavailable)?;
                    if available & 3 != 3 {
                        return Err(Failure::Rejected(RejectReason::Unsupported));
                    }
                }
                let session_token = token();
                let path = portal_request::object_path(&connection, "session", &session_token)?;
                let session =
                    Proxy::new_owned(connection.clone(), owner.clone(), path.clone(), SESSION)
                        .await
                        .map_err(unavailable)?;
                let closed_signal = session
                    .receive_signal("Closed")
                    .await
                    .map_err(unavailable)?;
                let target = Target {
                    id: new_id(),
                    revision: 1,
                    kind: if clipboard {
                        TargetKind::Clipboard
                    } else {
                        TargetKind::Desktop
                    },
                    label: if clipboard {
                        "System clipboard; independently permitted read/write"
                    } else {
                        "Interactive desktop input; monitor coordinates selected in portal"
                    }
                    .to_owned(),
                };
                let creation = SessionCreation::default();
                self.original = Some(Original {
                    target: target.clone(),
                    path: path.clone(),
                    creation: creation.clone(),
                    closed: false,
                    closed_signal,
                    stream: None,
                    size: None,
                    keys: Vec::new(),
                    buttons: Vec::new(),
                    pending: None,
                    uncertain: false,
                    clipboard: None,
                });
                let request_token = token();
                let options = HashMap::from([
                    ("handle_token", Value::from(request_token.as_str())),
                    ("session_handle_token", Value::from(session_token.as_str())),
                ]);
                portal_request::request(
                    &connection,
                    &owner,
                    &mut portal.requests,
                    REMOTE,
                    "CreateSession",
                    &request_token,
                    &(options,),
                    ctx,
                    Some((&path, &creation)),
                )
                .await?;
                if clipboard {
                    self.prepare_clipboard(&connection, &owner, &path).await?;
                }
                let request_token = token();
                let options = HashMap::from([
                    ("handle_token", Value::from(request_token.as_str())),
                    ("types", Value::from(if clipboard { 0u32 } else { 3u32 })),
                    ("persist_mode", Value::from(0u32)),
                ]);
                portal_request::request(
                    &connection,
                    &owner,
                    &mut portal.requests,
                    REMOTE,
                    "SelectDevices",
                    &request_token,
                    &(path.clone(), options),
                    ctx,
                    None,
                )
                .await?;
                if !clipboard {
                    let request_token = token();
                    let options = HashMap::from([
                        ("handle_token", Value::from(request_token.as_str())),
                        ("types", Value::from(1u32)),
                        ("multiple", Value::from(false)),
                    ]);
                    // RemoteDesktop owns persistence; ScreenCast persist_mode is deliberately absent.
                    portal_request::request(
                        &connection,
                        &owner,
                        &mut portal.requests,
                        SCREENCAST,
                        "SelectSources",
                        &request_token,
                        &(path.clone(), options),
                        ctx,
                        None,
                    )
                    .await?;
                }
                let request_token = token();
                let options =
                    HashMap::from([("handle_token", Value::from(request_token.as_str()))]);
                let started = portal_request::request(
                    &connection,
                    &owner,
                    &mut portal.requests,
                    REMOTE,
                    "Start",
                    &request_token,
                    &(path.clone(), "", options),
                    ctx,
                    None,
                )
                .await?;
                if clipboard {
                    let enabled: bool = started
                        .get("clipboard_enabled")
                        .ok_or_else(invalid)?
                        .try_into()
                        .map_err(unknown)?;
                    let devices: u32 = started
                        .get("devices")
                        .ok_or_else(invalid)?
                        .try_into()
                        .map_err(unknown)?;
                    if !enabled || devices != 0 {
                        return Err(Failure::Rejected(RejectReason::Denied));
                    }
                    self.start_clipboard(&portal.runtime, connection.clone(), owner.clone())?;
                    ctx.check()?;
                    return Ok(target);
                }
                let devices: u32 = started
                    .get("devices")
                    .ok_or_else(invalid)?
                    .try_into()
                    .map_err(unknown)?;
                let streams: Vec<(u32, HashMap<String, OwnedValue>)> = started
                    .get("streams")
                    .ok_or_else(invalid)?
                    .try_clone()
                    .map_err(unknown)?
                    .try_into()
                    .map_err(unknown)?;
                if devices & 3 != 3 || streams.len() != 1 {
                    return Err(Failure::Rejected(RejectReason::Denied));
                }
                let dimensions = streams[0]
                    .1
                    .get("logical_size")
                    .or_else(|| streams[0].1.get("size"))
                    .ok_or_else(invalid)?;
                let size: (i32, i32) = dimensions
                    .try_clone()
                    .map_err(unknown)?
                    .try_into()
                    .map_err(unknown)?;
                if size.0 <= 0 || size.1 <= 0 {
                    return Err(invalid());
                }
                let original = self.original.as_mut().ok_or_else(invalid)?;
                original.stream = Some(streams[0].0);
                original.size = Some(size);
                original.target.label = format!(
                    "Interactive desktop input; selected monitor {}×{} logical coordinates",
                    size.0, size.1
                );
                ctx.check()?;
                Ok(original.target.clone())
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        });
        if result.is_err() {
            portal.close_requests(None);
            self.close(portal, ctx);
        }
        result
    }
}
