//! Direct WASI handles: no background writer or per-handle queue.

use super::{OutputWriter, Shared};
use crate::budget::Failure;
use bytes::Bytes;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use tokio::io::AsyncWrite;
use wasmtime_wasi::cli::{IsTerminal, StdoutStream};
use wasmtime_wasi::p2::{OutputStream, Pollable, StreamError, StreamResult};

type Wait = Pin<Box<dyn Future<Output = ()> + Send>>;

struct Handle {
    shared: Arc<Shared>,
    permit: usize,
    // Mutex keeps the required AsyncWrite facade Sync without requiring its
    // single polled future to be Sync. No bytes are retained in this future.
    waiting: Mutex<Option<Wait>>,
}

impl Handle {
    fn new(shared: Arc<Shared>) -> Self {
        Self {
            shared,
            permit: 0,
            waiting: Mutex::new(None),
        }
    }
}

fn stream_error(error: io::Error) -> StreamError {
    if let Some(reason) = error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<Failure>())
    {
        StreamError::Trap((*reason).into())
    } else {
        StreamError::LastOperationFailed(error.into())
    }
}

impl IsTerminal for OutputWriter {
    fn is_terminal(&self) -> bool {
        false
    }
}

impl StdoutStream for OutputWriter {
    fn p2_stream(&self) -> Box<dyn OutputStream> {
        Box::new(Handle::new(self.shared.clone()))
    }

    fn async_stream(&self) -> Box<dyn AsyncWrite + Send + Sync> {
        Box::new(Handle::new(self.shared.clone()))
    }
}

#[wasmtime_wasi::async_trait]
impl Pollable for Handle {
    async fn ready(&mut self) {
        self.shared.writable().await;
    }
}

#[wasmtime_wasi::async_trait]
impl OutputStream for Handle {
    fn check_write(&mut self) -> StreamResult<usize> {
        self.permit = self.shared.capacity().map_err(stream_error)?;
        Ok(self.permit)
    }

    fn write(&mut self, bytes: Bytes) -> StreamResult<()> {
        // A permit is a snapshot, not reserved space taken from other handles.
        self.shared
            .budget
            .check()
            .map_err(|e| StreamError::Trap(e.into()))?;
        let permit = std::mem::take(&mut self.permit);
        if bytes.len() > permit {
            return Err(StreamError::trap("write exceeds the last output permit"));
        }
        // A different handle may have consumed capacity. Reject that entire
        // write with WouldBlock, not a trap blaming a legal prior permit.
        self.shared.write(&bytes, false).map_err(stream_error)?;
        Ok(())
    }

    fn flush(&mut self) -> StreamResult<()> {
        self.shared.flush().map_err(stream_error)
    }

    async fn blocking_write_and_flush(&mut self, mut bytes: Bytes) -> StreamResult<()> {
        // P1 already limits each call to 4096 bytes. Preserve its original
        // bytes across capacity waits; no EAGAIN retry is delegated to Git.
        if bytes.len() > 4096 {
            return Err(StreamError::trap(
                "blocking output chunk exceeds 4096 bytes",
            ));
        }
        while !bytes.is_empty() {
            self.shared.writable().await;
            match self.shared.write(&bytes, true) {
                Ok(length) => {
                    let _ = bytes.split_to(length);
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                Err(error) => return Err(stream_error(error)),
            }
        }
        // The ring itself is the destination. The upstream default waits for
        // free space after flush, wrongly waiting for a reader when it is full.
        self.shared.flush().map_err(stream_error)
    }
}

impl AsyncWrite for Handle {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        loop {
            match this.shared.write(bytes, true) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                result => {
                    *this.waiting.get_mut().unwrap() = None;
                    return Poll::Ready(result);
                }
            }
            let waiting = this.waiting.get_mut().unwrap();
            if waiting.is_none() {
                let shared = this.shared.clone();
                *waiting = Some(Box::pin(async move { shared.writable().await }));
            }
            match waiting.as_mut().unwrap().as_mut().poll(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(()) => *waiting = None,
            }
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(self.shared.flush())
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        // Closing an individual facade is not proof that execution ended.
        Poll::Ready(self.shared.flush())
    }
}
