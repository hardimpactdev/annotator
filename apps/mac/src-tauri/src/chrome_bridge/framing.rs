//! Chrome native message framing: a 4-byte little-endian length, then UTF-8 JSON.
use serde_json::Value;

/// Chrome's own limit for messages to the extension is 1 MiB. Ours is smaller in both directions.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

#[derive(Debug, PartialEq)]
pub enum FrameError {
    /// A zero or oversized length prefix.
    Length(u32),
    Json,
}

pub fn encode(message: &Value) -> Result<Vec<u8>, String> {
    let payload = serde_json::to_vec(message).map_err(|e| e.to_string())?;
    if payload.is_empty() || payload.len() > MAX_MESSAGE_BYTES {
        return Err(format!(
            "Outgoing native message size out of bounds: {}",
            payload.len()
        ));
    }
    let mut frame = (payload.len() as u32).to_le_bytes().to_vec();
    frame.extend_from_slice(&payload);
    Ok(frame)
}

/// Decodes frames as bytes arrive. It checks the length before it buffers the body.
/// After an error it ignores all further input.
#[derive(Default)]
pub struct Decoder {
    buffer: Vec<u8>,
    failed: bool,
}

impl Decoder {
    /// Returns the complete messages in `chunk`, in order, and the first error, if any.
    pub fn push(&mut self, chunk: &[u8]) -> (Vec<Value>, Option<FrameError>) {
        let mut messages = Vec::new();
        if self.failed {
            return (messages, None);
        }
        self.buffer.extend_from_slice(chunk);
        let mut start = 0;
        while self.buffer.len() - start >= 4 {
            let header: [u8; 4] = self.buffer[start..start + 4].try_into().unwrap();
            let length = u32::from_le_bytes(header);
            if length == 0 || length as usize > MAX_MESSAGE_BYTES {
                self.fail();
                return (messages, Some(FrameError::Length(length)));
            }
            let end = start + 4 + length as usize;
            if self.buffer.len() < end {
                break;
            }
            match serde_json::from_slice(&self.buffer[start + 4..end]) {
                Ok(message) => messages.push(message),
                Err(_) => {
                    self.fail();
                    return (messages, Some(FrameError::Json));
                }
            }
            start = end;
        }
        self.buffer.drain(..start);
        (messages, None)
    }

    fn fail(&mut self) {
        self.failed = true;
        self.buffer = Vec::new();
    }
}
