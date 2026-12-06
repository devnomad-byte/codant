// Network-only subset of Codex landlock.rs, ProxyRouted branch; no filesystem fallback.
use std::collections::BTreeMap;
use std::io;
use seccompiler::{
    BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp,
    SeccompCondition, SeccompFilter, SeccompRule, TargetArch, apply_filter,
};

pub fn apply(proxy: bool) -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut rules: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
    for syscall in [
        libc::SYS_ptrace, libc::SYS_process_vm_readv, libc::SYS_process_vm_writev,
        libc::SYS_io_uring_setup, libc::SYS_io_uring_enter, libc::SYS_io_uring_register,
        libc::SYS_unshare, libc::SYS_setns,
    ] {
        rules.insert(syscall, vec![]);
    }
    // New AF_UNIX, VSOCK and all other non-IP sockets cannot reach a host service.
    let socket = SeccompRule::new(vec![
        SeccompCondition::new(0, SeccompCmpArgLen::Dword, SeccompCmpOp::Ne, libc::AF_INET as u64)
            .map_err(|error| io::Error::other(error.to_string()))?,
        SeccompCondition::new(0, SeccompCmpArgLen::Dword, SeccompCmpOp::Ne, libc::AF_INET6 as u64)
            .map_err(|error| io::Error::other(error.to_string()))?,
    ]).map_err(|error| io::Error::other(error.to_string()))?;
    let socketpair = SeccompRule::new(vec![
        SeccompCondition::new(0, SeccompCmpArgLen::Dword, SeccompCmpOp::Ne, libc::AF_UNIX as u64)
            .map_err(|error| io::Error::other(error.to_string()))?,
    ]).map_err(|error| io::Error::other(error.to_string()))?;
    if proxy { rules.insert(libc::SYS_socket, vec![socket]); }
    // Existing anonymous subprocess socketpairs remain supported.
    rules.insert(libc::SYS_socketpair, vec![socketpair]);
    let arch = if cfg!(target_arch = "x86_64") { TargetArch::x86_64 }
        else if cfg!(target_arch = "aarch64") { TargetArch::aarch64 }
        else { return Err(io::Error::other("unsupported seccomp target architecture")); };
    let filter = SeccompFilter::new(
        rules, SeccompAction::Allow, SeccompAction::Errno(libc::EPERM as u32), arch,
    ).map_err(|error| io::Error::other(error.to_string()))?;
    let program = <BpfProgram as TryFrom<SeccompFilter>>::try_from(filter)
        .map_err(|error| io::Error::other(error.to_string()))?;
    #[cfg(target_arch = "x86_64")]
    let program = {
        let mut program = program;
        if program.len() < 3 { return Err(io::Error::other("missing locked seccompiler architecture prologue")); }
        let deny = u32::from(SeccompAction::Errno(libc::EPERM as u32));
        // Keep seccompiler 0.5.0's three architecture checks first. The inserted
        // nr-only guard rejects x32/high numbers and pre-5.4 confused 512..547.
        // BPF opcodes/offsets are from its locked backend/bpf.rs, not libc macros.
        program.splice(3..3, [
            seccompiler::sock_filter { code: 0x20, jt: 0, jf: 0, k: 0 },
            seccompiler::sock_filter { code: 0x35, jt: 0, jf: 1, k: 0x4000_0000 },
            seccompiler::sock_filter { code: 0x06, jt: 0, jf: 0, k: deny },
            seccompiler::sock_filter { code: 0x35, jt: 0, jf: 2, k: 512 },
            seccompiler::sock_filter { code: 0x25, jt: 1, jf: 0, k: 547 },
            seccompiler::sock_filter { code: 0x06, jt: 0, jf: 0, k: deny },
        ]);
        program
    };
    apply_filter(&program).map_err(|error| io::Error::other(error.to_string()))?;
    Ok(())
}
