use super::*;
use std::time::Duration;
use windows_sys::Win32::Security::Authorization::SE_FILE_OBJECT;

#[test]
#[ignore = "requires a new dedicated acceptance fixture"]
fn refresh_only_fixed_helper_objects() -> Result<()> {
    let root = PathBuf::from(std::env::var_os("CODANT_HELPER_RX_FIXTURE")
        .ok_or_else(|| anyhow::anyhow!("missing fresh fixture path"))?);
    let fixture_root = PathBuf::from(std::env::var_os("CODANT_TEST_FIXTURE_ROOT")
        .ok_or_else(|| anyhow::anyhow!("missing dedicated fixture root"))?);
    let parent = root.parent().ok_or_else(|| anyhow::anyhow!("fixture needs a parent"))?;
    ensure!(fixture_root.is_absolute() && fixture_root.parent().is_some()
        && root.is_absolute() && parent.starts_with(&fixture_root) && !root.exists(),
        "fixture must be new and inside the dedicated fixture root");
    ensure!(dunce::canonicalize(&fixture_root)? == fixture_root, "fixture root is not canonical");
    ensure!(dunce::canonicalize(parent)? == parent, "fixture parent is not canonical");
    let _parent = security::pin(parent, false)?;
    std::fs::create_dir(&root)?;
    let directory = root.join("fixed-helpers");
    let host = security::current_user()?;
    let pin = security::pin(&root, true)?;
    security::protect(pin.as_raw_handle() as _, SE_FILE_OBJECT, &host, "", true)?;
    crate::broker_retirement::close_handle(pin)?;
    std::fs::create_dir(&directory)?;
    for name in ["codant-windows-sandbox.exe", "codant-windows-sandbox-setup.exe", "codant-command-runner.exe"] {
        std::fs::OpenOptions::new().create_new(true).write(true)
            .open(directory.join(name))?.write_all(b"inert fixture")?;
    }
    let sentinel_path = directory.join("untouched");
    std::fs::create_dir(&sentinel_path)?;
    let sentinel = security::pin(&sentinel_path, false)?;
    let current = || Ok(());
    let before_sentinel = crate::acl_sd::AclSd::read(sentinel.as_handle(), &current)?;
    let accounts = [11, 12, 13].map(|id| crate::token::LocalSid::from_string(&format!("S-1-5-21-1500-1501-1502-{id}")));
    let [offline, proxy, online] = accounts;
    let accounts = [offline?, proxy?, online?];
    let mut original = pin_setup_runner(&directory, &host)?;
    let snapshot = |original: &SetupRunner| {
        original.objects.iter().map(|(_, held)| crate::acl_sd::AclSd::read(held.as_handle(), &current))
            .collect::<Result<Vec<_>>>()
    };
    let before = snapshot(&original)?;
    for (_, held) in &original.objects {
        assert!(!security::helper_access(held.as_raw_handle() as _, &host, &accounts)?.ready);
    }
    let result = (|| {
        let end = Instant::now() + Duration::from_secs(5);
        original.refresh(&accounts, end, &current)?;
        let after = snapshot(&original)?;
        for ((prior, next), (_, held)) in before.iter().zip(&after).zip(&original.objects) {
            assert_eq!(next.owner, prior.owner);
            let reported_inheritance = windows_sys::Win32::Security::SE_DACL_AUTO_INHERITED;
            assert_eq!(next.control & !reported_inheritance, prior.control & !reported_inheritance);
            let existing = next.aces.iter().filter(|ace| prior.aces.contains(ace)).cloned().collect::<Vec<_>>();
            assert_eq!(existing, prior.aces);
            let added = next.aces.iter().filter(|ace| !prior.aces.contains(ace)).collect::<Vec<_>>();
            assert_eq!(added.len(), 3);
            assert!(added.iter().all(|ace| ace[0] == 0 && ace[1] == 0));
            assert!(security::helper_access(held.as_raw_handle() as _, &host, &accounts)?.ready);
        }
        assert_eq!(crate::acl_sd::AclSd::read(sentinel.as_handle(), &current)?, before_sentinel);
        original.refresh(&accounts, end, &current)?;
        assert_eq!(snapshot(&original)?, after);
        Ok(())
    })();
    crate::broker_retirement::combined([result, original.close(), crate::broker_retirement::close_handle(sentinel)])
}
