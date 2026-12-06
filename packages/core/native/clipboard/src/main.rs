//! Host-owned write-only clipboard. EOF releases the same native clipboard owner.
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};

const MAX_TEXT: usize = 16 * 1024 * 1024;
// A JSON control character can use six ASCII bytes; reject before parsing/allocating more.
const MAX_FRAME: usize = MAX_TEXT * 6 + 256;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: u32,
    text: String,
}

#[derive(Serialize)]
struct Reply {
    id: u32,
    status: &'static str,
}

fn read_frame(input: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    let mut frame = Vec::new();
    loop {
        let bytes = input.fill_buf()?;
        if bytes.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err(io::ErrorKind::UnexpectedEof.into())
            };
        }
        let end = bytes.iter().position(|b| *b == b'\n');
        let used = end.map_or(bytes.len(), |index| index + 1);
        if frame.len() + used > MAX_FRAME {
            return Err(io::ErrorKind::InvalidData.into());
        }
        frame.extend_from_slice(&bytes[..used]);
        input.consume(used);
        if end.is_some() {
            return Ok(Some(frame));
        }
    }
}

fn parse_request(frame: &[u8], previous_id: u32) -> Result<Request, &'static str> {
    let request: Request = serde_json::from_slice(frame).map_err(|_| "invalid_request")?;
    if request.id <= previous_id
        || request.text.is_empty()
        || request.text.len() > MAX_TEXT
        || request.text.contains('\0')
    {
        return Err("invalid_request");
    }
    Ok(request)
}

fn reply(output: &mut impl Write, id: u32, status: &'static str) -> io::Result<()> {
    serde_json::to_writer(&mut *output, &Reply { id, status })?;
    output.write_all(b"\n")?;
    output.flush()
}

fn run() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut clipboard: Option<arboard::Clipboard> = None;
    let mut previous_id = 0;
    loop {
        let frame = match read_frame(&mut input) {
            Ok(Some(frame)) => frame,
            Ok(None) => return Ok(()),
            Err(_) => {
                reply(&mut output, 0, "invalid_frame")?;
                return Ok(());
            }
        };
        let request = match parse_request(&frame, previous_id) {
            Ok(request) => request,
            Err(status) => {
                reply(&mut output, 0, status)?;
                return Ok(());
            }
        };
        previous_id = request.id;
        if clipboard.is_none() {
            clipboard = arboard::Clipboard::new().ok();
        }
        let status = match clipboard.as_mut() {
            None => "unavailable",
            Some(owner) => match owner.set_text(request.text) {
                Ok(()) => "accepted",
                Err(arboard::Error::ClipboardOccupied) => "occupied",
                Err(_) => "write_failed",
            },
        };
        reply(&mut output, request.id, status)?;
    }
}

fn main() {
    if run().is_err() {
        // Neither source text nor platform errors belong in a log or crash message.
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read};

    #[test]
    fn exact_unicode_whitespace_and_separate_frames() {
        let source = "  中文🧭\r\n\t尾行\n";
        let encoded = serde_json::json!({ "id": 1, "text": source }).to_string() + "\n";
        let mut input = Cursor::new(encoded.repeat(2));
        for _ in 0..2 {
            let frame = read_frame(&mut input).unwrap().unwrap();
            assert_eq!(parse_request(&frame, 0).unwrap().text, source);
        }
        assert!(read_frame(&mut input).unwrap().is_none());
    }

    #[test]
    fn malformed_or_unsupported_input_is_rejected_before_native_creation() {
        for bytes in [
            br#"{"id":1,"text":""}"#.as_slice(),
            br#"{"id":1,"text":"\u0000"}"#,
            br#"{"id":1,"text":"\ud800"}"#,
            br#"{"id":0,"text":"safe"}"#,
            br#"{"id":1,"text":"safe","read":true}"#,
            b"not json",
        ] {
            assert!(parse_request(bytes, 0).is_err());
        }
        assert!(parse_request(br#"{"id":1,"text":"safe"}"#, 1).is_err());
        assert!(read_frame(&mut Cursor::new(b"{\"id\":1}")).is_err());
    }

    #[test]
    fn source_limit_and_fixed_ack() {
        let oversized = serde_json::json!({ "id": 1, "text": "x".repeat(MAX_TEXT + 1) });
        assert!(parse_request(oversized.to_string().as_bytes(), 0).is_err());
        let mut output = Vec::new();
        reply(&mut output, 7, "accepted").unwrap();
        assert_eq!(output, b"{\"id\":7,\"status\":\"accepted\"}\n");
        let mut oversized_frame = io::repeat(b'x').take((MAX_FRAME + 1) as u64);
        assert!(read_frame(&mut io::BufReader::new(&mut oversized_frame)).is_err());
    }
}
