use crate::{backend::Backend, protocol::*, session::Session, validation};
use std::io::{self, BufRead, Read, Write};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread;
use std::time::{Duration, Instant};

/// Include the newline in the request budget. Never allocate an unbounded read_line buffer.
pub fn read_request(reader: &mut impl BufRead) -> io::Result<Option<Request>> {
    let mut bytes = Vec::new();
    let length = reader
        .take((MAX_REQUEST + 1) as u64)
        .read_until(b'\n', &mut bytes)?;
    if length == 0 {
        return Ok(None);
    }
    if length > MAX_REQUEST || bytes.last() != Some(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid desktop frame length",
        ));
    }
    let request: Request = serde_json::from_slice(&bytes)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid desktop request"))?;
    if !validation::request(&request) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid desktop request bounds",
        ));
    }
    Ok(Some(request))
}

/// Call on the original OS thread. Only byte IO moves to worker threads; backends never do.
pub fn run(backend: impl Backend) -> std::result::Result<(), &'static str> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let peer_gone = Arc::new(AtomicBool::new(false));
    let read_failed = Arc::new(AtomicBool::new(false));
    let write_failed = Arc::new(AtomicBool::new(false));
    let (send_request, receive_request) = mpsc::sync_channel(4);
    let read_cancel = cancelled.clone();
    let read_peer = peer_gone.clone();
    let failure = read_failed.clone();
    thread::spawn(move || {
        let input = io::stdin();
        let mut input = input.lock();
        loop {
            match read_request(&mut input) {
                Ok(Some(request)) => {
                    if matches!(request, Request::Control(Control::Stop { .. })) {
                        read_cancel.store(true, Ordering::Release);
                    }
                    if send_request.try_send(request).is_err() {
                        failure.store(true, Ordering::Release);
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    failure.store(true, Ordering::Release);
                    break;
                }
            }
        }
        read_peer.store(true, Ordering::Release);
        read_cancel.store(true, Ordering::Release);
    });
    let (send_reply, receive_reply) = mpsc::sync_channel::<Vec<u8>>(4);
    let write_cancel = cancelled.clone();
    let write_peer = peer_gone.clone();
    let failure = write_failed.clone();
    let writer = thread::spawn(move || {
        let output = io::stdout();
        let mut output = output.lock();
        for bytes in receive_reply {
            if output
                .write_all(&bytes)
                .and_then(|()| output.flush())
                .is_err()
            {
                failure.store(true, Ordering::Release);
                write_peer.store(true, Ordering::Release);
                write_cancel.store(true, Ordering::Release);
                break;
            }
        }
    });
    let mut owner = Session::with_peer(backend, peer_gone);
    let mut close_attempted = false;
    let mut failure = None;
    'requests: loop {
        if read_failed.load(Ordering::Acquire) || write_failed.load(Ordering::Acquire) {
            failure = Some("desktop communication failed");
            break;
        }
        let request = match receive_request.recv_timeout(Duration::from_millis(25)) {
            Ok(request) => request,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let replies = owner.handle(request, cancelled.clone());
        for reply in replies {
            close_attempted |= reply.get("kind").and_then(|kind| kind.as_str()) == Some("stopped");
            let Ok(mut bytes) = serde_json::to_vec(&reply) else {
                failure = Some("desktop reply encoding failed");
                break 'requests;
            };
            if bytes.len() > MAX_IMAGE.div_ceil(3) * 4 + 65_536 {
                failure = Some("desktop reply budget exceeded");
                break 'requests;
            }
            bytes.push(b'\n');
            if send_reply.try_send(bytes).is_err() {
                failure = Some("desktop reply backpressure exceeded");
                break 'requests;
            }
        }
        if owner.stopped() {
            break;
        }
    }
    cancelled.store(true, Ordering::Release);
    if !close_attempted {
        owner.close();
    }
    drop(send_reply);
    // Parent receives stopped before ending stdin. This preserves the original EOF handshake.
    let deadline = Instant::now() + Duration::from_secs(1);
    while !writer.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
    if writer.is_finished() {
        if writer.join().is_err() || write_failed.load(Ordering::Acquire) {
            failure = Some("desktop output close failed");
        }
    } else {
        failure = Some("desktop output close timed out");
    }
    if close_attempted {
        match receive_request.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Err(mpsc::RecvTimeoutError::Disconnected) => {}
            _ => failure = Some("desktop input close unconfirmed"),
        }
    }
    failure.map_or(Ok(()), Err)
}
