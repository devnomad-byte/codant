// Derived from Codex proxy_lifecycle.rs; exact source hashes are in source-provenance.json.
use rustix::io::retry_on_intr;
use rustix::net::{
    RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, ReturnFlags,
    SendAncillaryBuffer, SendAncillaryMessage, SendFlags, SocketType, ipproto, sockopt,
};
use std::io::{self, IoSlice, IoSliceMut, Read, Write};
use std::mem::MaybeUninit;
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

pub const VERSION: &str = "2.0.0";
pub const BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(5);
pub const INNER_READY: u8 = 2;
pub const EXEC_GO: u8 = 3;
const LISTENER_MESSAGE: u8 = 1;

pub fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub fn cloexec(fd: libc::c_int, enabled: bool) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 { return Err(io::Error::last_os_error()); }
    let next = if enabled { flags | libc::FD_CLOEXEC } else { flags & !libc::FD_CLOEXEC };
    if unsafe { libc::fcntl(fd, libc::F_SETFD, next) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn relocate(fd: OwnedFd) -> io::Result<OwnedFd> {
    if fd.as_raw_fd() >= 5 { cloexec(fd.as_raw_fd(), true)?; return Ok(fd); }
    let moved = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 5) };
    if moved < 0 { return Err(io::Error::last_os_error()); }
    Ok(unsafe { OwnedFd::from_raw_fd(moved) })
}

// The caller claims each anonymous descriptor once. No path or named UDS is opened.
pub fn claim_channel(fd: libc::c_int, minimum: libc::c_int) -> io::Result<UnixStream> {
    if fd < minimum { return Err(invalid("bootstrap descriptor is reserved")); }
    cloexec(fd, true)?;
    let channel = unsafe { UnixStream::from_raw_fd(fd) };
    let mut address = unsafe { std::mem::zeroed::<libc::sockaddr_storage>() };
    let mut length = std::mem::size_of_val(&address) as libc::socklen_t;
    if unsafe { libc::getpeername(fd, (&mut address as *mut libc::sockaddr_storage).cast(), &mut length) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if address.ss_family != libc::AF_UNIX as libc::sa_family_t
        || sockopt::socket_type(&channel)? != SocketType::STREAM
        || length > std::mem::size_of::<libc::sa_family_t>() as libc::socklen_t {
        return Err(invalid("bootstrap requires an anonymous Unix stream pair"));
    }
    channel.set_read_timeout(Some(BOOTSTRAP_TIMEOUT))?;
    channel.set_write_timeout(Some(BOOTSTRAP_TIMEOUT))?;
    Ok(channel)
}

pub fn set_deadline(channel: &UnixStream, deadline: Instant) -> io::Result<()> {
    let remaining = deadline.checked_duration_since(Instant::now())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "native bootstrap deadline exceeded"))?;
    channel.set_read_timeout(Some(remaining))?;
    channel.set_write_timeout(Some(remaining))?;
    Ok(())
}

pub fn send_listener(channel: &UnixStream, listener: &TcpListener) -> io::Result<()> {
    let descriptors = [listener.as_fd()];
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut control = SendAncillaryBuffer::new(&mut space);
    if !control.push(SendAncillaryMessage::ScmRights(&descriptors)) {
        return Err(invalid("missing listener control header"));
    }
    let sent = retry_on_intr(|| rustix::net::sendmsg(
        channel, &[IoSlice::new(&[LISTENER_MESSAGE])], &mut control, SendFlags::NOSIGNAL,
    ))?;
    if sent != 1 { return Err(invalid("listener transfer was incomplete")); }
    Ok(())
}

pub fn receive_listener(channel: &UnixStream) -> io::Result<TcpListener> {
    let mut byte = [0_u8];
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut control = RecvAncillaryBuffer::new(&mut space);
    let message = retry_on_intr(|| rustix::net::recvmsg(
        channel, &mut [IoSliceMut::new(&mut byte)], &mut control, RecvFlags::CMSG_CLOEXEC,
    ))?;
    // Own every received FD before rejecting count/truncation/type, including extra rights.
    let mut descriptors = Vec::new();
    let mut unexpected = false;
    for item in control.drain() {
        match item {
            RecvAncillaryMessage::ScmRights(received) => descriptors.extend(received),
            _ => unexpected = true,
        }
    }
    if message.bytes != 1 || byte != [LISTENER_MESSAGE]
        || message.flags.intersects(ReturnFlags::CTRUNC | ReturnFlags::TRUNC)
        || unexpected || descriptors.len() != 1 {
        return Err(invalid("invalid listener handoff"));
    }
    let listener = TcpListener::from(descriptors.remove(0));
    if sockopt::socket_type(&listener)? != SocketType::STREAM
        || sockopt::socket_protocol(&listener)? != Some(ipproto::TCP)
        || !sockopt::socket_acceptconn(&listener)? {
        return Err(invalid("handoff is not a TCP listener"));
    }
    if !matches!(listener.local_addr()?, SocketAddr::V4(address)
        if *address.ip() == Ipv4Addr::LOCALHOST && address.port() != 0) {
        return Err(invalid("listener must use an assigned IPv4 loopback port"));
    }
    Ok(listener)
}

pub fn send_tag(channel: &mut UnixStream, tag: u8) -> io::Result<()> {
    channel.write_all(&[tag])
}

pub fn expect_tag(channel: &mut UnixStream, tag: u8) -> io::Result<()> {
    let mut byte = [0_u8];
    channel.read_exact(&mut byte)?;
    if byte != [tag] { return Err(invalid("unexpected bootstrap acknowledgement")); }
    Ok(())
}

// One absolute 5s budget, not five seconds per incoming byte.
pub fn node_gate(channel: &mut UnixStream, execution_id: &str, deadline: Instant) -> io::Result<()> {
    let ready = format!("READY codant-linux-network {VERSION} {execution_id}\n");
    set_deadline(channel, deadline)?;
    channel.write_all(ready.as_bytes())?;
    let mut frame = Vec::with_capacity(64);
    loop {
        set_deadline(channel, deadline)?;
        let mut byte = [0_u8];
        channel.read_exact(&mut byte)?;
        frame.push(byte[0]);
        if frame.len() > 128 { return Err(invalid("Node GO frame exceeds its fixed limit")); }
        if byte[0] == b'\n' { break; }
    }
    if frame != format!("GO codant-linux-network {VERSION} {execution_id}\n").as_bytes() {
        return Err(invalid("Node GO did not match this native protocol version"));
    }
    Ok(())
}
