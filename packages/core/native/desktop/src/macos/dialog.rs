use crate::backend::CallContext;
use crate::protocol::{Failure, GrantRequest, RejectReason, Result, Target};
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSApplication, NSModalResponseContinue, NSPopUpButton,
};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};

pub fn confirm(
    request: &GrantRequest,
    targets: &[Target],
    ctx: &CallContext,
    mtm: MainThreadMarker,
) -> Result<bool> {
    ctx.check()?;
    let text = request
        .permissions()
        .iter()
        .map(|permission| {
            let label = targets
                .iter()
                .find(|target| target.id == permission.target_id)
                .map(|target| target.label.as_str())
                .unwrap_or("无效目标");
            format!("{:?}：{}", permission.capability, label)
        })
        .collect::<Vec<_>>()
        .join("\n");
    ask(
        "允许 Codant 使用这些宿主能力？",
        &format!(
            "{text}\n\n有效期最多 {} 秒；撤销、断线或任务结束时停止。桌面输入能够操作整个桌面，剪贴板权限独立。",
            request.duration_seconds(),
        ),
        ctx,
        mtm,
    )
}

pub fn region_preview(ctx: &CallContext, mtm: MainThreadMarker) -> Result<bool> {
    ask(
        "允许采集所选显示器的本地预览以选择区域？",
        "为选择区域，先在本机采集系统选择器中所选整个显示器的缩略预览。预览不发送模型、不保存历史；只有您最终拖选的区域进入附件或获准的工具结果。取消不会采集预览。",
        ctx,
        mtm,
    )
}

pub fn ask(title: &str, text: &str, ctx: &CallContext, mtm: MainThreadMarker) -> Result<bool> {
    ctx.check()?;
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(text));
    alert.addButtonWithTitle(&NSString::from_str("允许"));
    alert.addButtonWithTitle(&NSString::from_str("拒绝"));
    modal(&alert, ctx, mtm)
}

pub fn choose(targets: &[Target], ctx: &CallContext, mtm: MainThreadMarker) -> Result<usize> {
    if targets.is_empty() {
        return Err(Failure::Rejected(RejectReason::Unavailable));
    }
    ctx.check()?;
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str("选择独立的应用操作目标"));
    alert.setInformativeText(&NSString::from_str(
        "这是可访问性对象，不自动关联截图来源。选择本身不授予模型执行权限；稍后会逐项确认。",
    ));
    alert.addButtonWithTitle(&NSString::from_str("选择"));
    alert.addButtonWithTitle(&NSString::from_str("取消"));
    let menu = NSPopUpButton::initWithFrame_pullsDown(
        NSPopUpButton::alloc(mtm),
        NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(480.0, 28.0)),
        false,
    );
    for (index, target) in targets.iter().enumerate() {
        menu.addItemWithTitle(&NSString::from_str(&format!(
            "{}. {}",
            index + 1,
            target.label
        )));
    }
    alert.setAccessoryView(Some(&menu));
    if !modal(&alert, ctx, mtm)? {
        return Err(Failure::Rejected(RejectReason::Cancelled));
    }
    let index = usize::try_from(menu.indexOfSelectedItem())
        .map_err(|_| Failure::Rejected(RejectReason::Cancelled))?;
    if index >= targets.len() {
        return Err(Failure::Rejected(RejectReason::InvalidTarget));
    }
    Ok(index)
}

fn modal(alert: &NSAlert, ctx: &CallContext, mtm: MainThreadMarker) -> Result<bool> {
    alert.layout();
    let app = NSApplication::sharedApplication(mtm);
    let window = alert.window();
    let session = app.beginModalSessionForWindow(&window);
    let result = loop {
        if let Err(error) = ctx.check() {
            break Err(error);
        }
        let response = unsafe { app.runModalSession(session) };
        if response != NSModalResponseContinue {
            break Ok(response == NSAlertFirstButtonReturn);
        }
        super::pump::once(mtm);
    };
    unsafe {
        app.endModalSession(session);
    }
    window.orderOut(None);
    window.close();
    result
}
