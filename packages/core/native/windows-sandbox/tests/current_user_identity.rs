#![cfg(windows)]

// One read-only identity query; no setup, account/ACL mutation or child execution.
#[test]
fn current_user_sid_is_available_with_query_only() {
    let sid = codant_windows_sandbox::security::current_user().expect("query current user SID");
    assert!(sid.starts_with("S-1-"));
    assert!(sid.split('-').skip(1).all(|part| part.parse::<u64>().is_ok()));
}
