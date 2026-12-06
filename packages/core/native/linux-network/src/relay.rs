// Bounded same-process relay derived from Codex proxy_routing.rs; no detached bridge workers.
use crate::{control, exec};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, FromRawFd};
use std::time::{Duration, Instant};

const CAPACITY: usize = 128;
const CHUNK: usize = 16 * 1024;
const BYTES_PER_DIRECTION: u64 = 256 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(120);

struct Buffer { bytes: Box<[u8; CHUNK]>, start: usize, end: usize }
impl Buffer {
    fn new() -> Self { Self { bytes: Box::new([0; CHUNK]), start: 0, end: 0 } }
    fn empty(&self) -> bool { self.start == self.end }
    fn space(&mut self) -> &mut [u8] {
        if self.end == CHUNK && self.start > 0 {
            self.bytes.copy_within(self.start..self.end, 0);
            self.end -= self.start;
            self.start = 0;
        }
        &mut self.bytes[self.end..]
    }
    fn write(&mut self, stream: &mut TcpStream) -> io::Result<usize> {
        if self.empty() { return Ok(0); }
        match stream.write(&self.bytes[self.start..self.end]) {
            Ok(0) => Err(io::Error::new(io::ErrorKind::WriteZero, "relay write made no progress")),
            Ok(bytes) => {
                self.start += bytes;
                if self.empty() { self.start = 0; self.end = 0; }
                Ok(bytes)
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock
                || error.kind() == io::ErrorKind::Interrupted => Ok(0),
            Err(error) => Err(error),
        }
    }
    fn read(&mut self, stream: &mut TcpStream) -> io::Result<Option<usize>> {
        if self.space().is_empty() { return Ok(None); }
        match stream.read(self.space()) {
            Ok(bytes) => { self.end += bytes; Ok(Some(bytes)) }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock
                || error.kind() == io::ErrorKind::Interrupted => Ok(None),
            Err(error) => Err(error),
        }
    }
}

struct Connection {
    client: TcpStream, host: TcpStream, to_host: Buffer, to_client: Buffer,
    client_eof: bool, host_eof: bool, host_write_closed: bool, client_write_closed: bool,
    connecting: bool, created: Instant, activity: Instant, sent: u64, received: u64,
}
impl Connection {
    fn open(client: TcpStream, port: u16) -> io::Result<Self> {
        client.set_nonblocking(true)?;
        let raw = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC, 0) };
        if raw < 0 { return Err(io::Error::last_os_error()); }
        let host = unsafe { TcpStream::from_raw_fd(raw) };
        let address = libc::sockaddr_in {
            sin_family: libc::AF_INET as libc::sa_family_t, sin_port: port.to_be(),
            sin_addr: libc::in_addr { s_addr: libc::htonl(libc::INADDR_LOOPBACK) }, sin_zero: [0; 8],
        };
        let result = unsafe { libc::connect(raw, (&address as *const libc::sockaddr_in).cast(),
            std::mem::size_of_val(&address) as libc::socklen_t) };
        if result != 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EINPROGRESS) {
            return Err(io::Error::last_os_error());
        }
        let now = Instant::now();
        Ok(Self { client, host, to_host: Buffer::new(), to_client: Buffer::new(),
            client_eof: false, host_eof: false, host_write_closed: false, client_write_closed: false,
            connecting: result != 0, created: now, activity: now, sent: 0, received: 0 })
    }
    fn events(&mut self) -> [libc::pollfd; 2] {
        let mut client_events = 0;
        let mut host_events = 0;
        if !self.client_eof && !self.to_host.space().is_empty() { client_events |= libc::POLLIN; }
        if !self.to_client.empty() { client_events |= libc::POLLOUT; }
        if self.connecting { host_events |= libc::POLLOUT; }
        else {
            if !self.host_eof && !self.to_client.space().is_empty() { host_events |= libc::POLLIN; }
            if !self.to_host.empty() { host_events |= libc::POLLOUT; }
        }
        [
            libc::pollfd { fd: if client_events == 0 { -1 } else { self.client.as_raw_fd() }, events: client_events, revents: 0 },
            libc::pollfd { fd: if host_events == 0 { -1 } else { self.host.as_raw_fd() }, events: host_events, revents: 0 },
        ]
    }
    fn service(&mut self, events: &[libc::pollfd]) -> io::Result<bool> {
        if events.iter().any(|event| event.revents & (libc::POLLERR | libc::POLLNVAL) != 0) {
            return Err(io::Error::other("relay socket failed"));
        }
        if self.connecting {
            if self.created.elapsed() >= control::BOOTSTRAP_TIMEOUT {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "relay connect deadline exceeded"));
            }
            if events[1].revents & libc::POLLOUT == 0 { return Ok(false); }
            if let Some(error) = self.host.take_error()? { return Err(error); }
            self.connecting = false;
            self.activity = Instant::now();
        }
        if self.activity.elapsed() >= IDLE {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "relay idle deadline exceeded"));
        }
        let mut progress = self.to_host.write(&mut self.host)? + self.to_client.write(&mut self.client)?;
        if !self.client_eof {
            if let Some(bytes) = self.to_host.read(&mut self.client)? {
                self.client_eof = bytes == 0;
                self.sent += bytes as u64;
                progress += bytes;
            }
        }
        if !self.host_eof {
            if let Some(bytes) = self.to_client.read(&mut self.host)? {
                self.host_eof = bytes == 0;
                self.received += bytes as u64;
                progress += bytes;
            }
        }
        if self.sent > BYTES_PER_DIRECTION || self.received > BYTES_PER_DIRECTION {
            return Err(io::Error::other("relay direction exceeded its byte budget"));
        }
        if progress > 0 { self.activity = Instant::now(); }
        // EOF closes only the destination's writable half after its queued bytes drain.
        if self.client_eof && self.to_host.empty() && !self.host_write_closed {
            self.host.shutdown(Shutdown::Write)?;
            self.host_write_closed = true;
        }
        if self.host_eof && self.to_client.empty() && !self.client_write_closed {
            self.client.shutdown(Shutdown::Write)?;
            self.client_write_closed = true;
        }
        Ok(self.client_eof && self.host_eof && self.to_host.empty() && self.to_client.empty())
    }
}

// Each descriptor/connection remains in this owner until real kernel close.
// The returned status is from waitpid on the exact original bwrap child.
pub fn run(listener: Option<TcpListener>, port: u16, child: &mut exec::Child, signals: &exec::Signals, service_control: &mut dyn FnMut() -> io::Result<()>) -> io::Result<i32> {
    if let Some(listener) = &listener { listener.set_nonblocking(true)?; }
    let endpoint = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    if listener.is_some() && endpoint.port() == 0 { return Err(control::invalid("trusted host proxy port is zero")); }
    let mut connections: Vec<Connection> = Vec::with_capacity(CAPACITY);
    let mut stopping: Option<Instant> = None;
    let mut first_failure: Option<io::Error> = None;
    loop {
        service_control()?;
        if let Some(status) = child.poll()? {
            service_control()?;
            drop(connections);
            drop(listener);
            if let Some(error) = first_failure {
                let message: String = error.to_string().chars().take(512).collect();
                eprintln!("CODANT_NETWORK_RELAY: {message}");
            }
            return Ok(status);
        }
        let mut events = Vec::with_capacity(2 + connections.len() * 2);
        events.push(libc::pollfd { fd: signals.fd(), events: libc::POLLIN, revents: 0 });
        events.push(libc::pollfd { fd: listener.as_ref().map_or(-1, AsRawFd::as_raw_fd),
            events: if stopping.is_none() && connections.len() < CAPACITY { libc::POLLIN } else { 0 }, revents: 0 });
        for connection in &mut connections { events.extend(connection.events()); }
        let polled = unsafe { libc::poll(events.as_mut_ptr(), events.len() as libc::nfds_t, 100) };
        if polled < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted { continue; }
            return Err(error);
        }
        while let Some(signal) = signals.take()? {
            stopping.get_or_insert_with(Instant::now);
            child.signal(signal)?;
        }
        if stopping.is_some() {
            // Stop all accepted relay IO, retain the original child until actual reap.
            connections.clear();
            if stopping.as_ref().is_some_and(|at| at.elapsed() >= Duration::from_secs(2)) {
                child.signal(libc::SIGKILL)?;
            }
            continue;
        }
        for index in (0..connections.len()).rev() {
            let offset = 2 + index * 2;
            match connections[index].service(&events[offset..offset + 2]) {
                Ok(false) => {}
                Ok(true) => { connections.swap_remove(index); }
                Err(error) => {
                    // Ordinary connection refusal closes this exact pair; no replay or new route.
                    first_failure.get_or_insert(error);
                    connections.swap_remove(index);
                }
            }
        }
        if events[1].revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
            return Err(io::Error::other("original relay listener failed"));
        }
        if events[1].revents & libc::POLLIN != 0 {
            while connections.len() < CAPACITY {
                match listener.as_ref().ok_or_else(|| control::invalid("missing original listener"))?.accept() {
                    Ok((stream, _)) => match Connection::open(stream, port) {
                        Ok(connection) => connections.push(connection),
                        Err(error) => { first_failure.get_or_insert(error); }
                    },
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error),
                }
            }
        }
    }
}
