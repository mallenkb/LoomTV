//! Seekable, same-origin HTTP input for LibVLC. The decoder receives bytes,
//! never the user's account credentials or the rotating stream capability.
use anyhow::{Result, anyhow, ensure};
use reqwest::{
    StatusCode,
    blocking::Client,
    header::{ACCEPT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, RANGE},
};
use serde::Deserialize;
use std::{
    ffi::{c_int, c_void},
    io::Read,
    ptr, slice,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use url::Url;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSource {
    pub request: u64,
    pub id: String,
    pub(super) title: String,
    #[serde(default)]
    pub(super) subtitle_key: Option<String>,
    token: String,
    expires_at: u64,
    #[serde(default)]
    pub(super) hls_session: Option<String>,
    #[serde(default)]
    pub(super) offset: f64,
    #[serde(default)]
    pub(super) duration: f64,
    #[serde(default)]
    pub(super) replan: bool,
    pub(super) resume: f64,
    #[serde(default)]
    pub(super) revision: u64,
    #[serde(default)]
    pub(super) previous: Option<String>,
    #[serde(default)]
    pub(super) next: Option<String>,
    #[serde(default)]
    pub(super) autoplay: bool,
    #[serde(default)]
    pub(super) chapters: Option<Vec<super::vlc::Chapter>>,
}

impl ServerSource {
    pub(super) fn capability(&self, origin: &Url) -> Result<Capability> {
        ensure!(
            matches!(origin.scheme(), "http" | "https") && origin.host().is_some(),
            "Invalid server origin."
        );
        ensure!(
            !self.id.is_empty() && self.id.len() <= 512 && self.id != "." && self.id != "..",
            "Invalid media ID."
        );
        ensure!(
            (16..=512).contains(&self.token.len())
                && self
                    .token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')),
            "Invalid playback capability."
        );
        let now = now_ms();
        ensure!(
            self.expires_at > now && self.expires_at <= now + 10 * 60_000,
            "The playback capability has expired or exceeds its time limit."
        );
        let mut url = if let Some(id) = &self.hls_session {
            ensure!(
                id.len() == 36
                    && id
                        .bytes()
                        .enumerate()
                        .all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) {
                            b == b'-'
                        } else {
                            b.is_ascii_hexdigit()
                        }),
                "Invalid HLS session."
            );
            ensure!(
                self.duration.is_finite()
                    && self.duration > 0.
                    && self.duration <= 86_400.
                    && self.offset.is_finite()
                    && (0.0..self.duration).contains(&self.offset),
                "Unsupported HLS timeline."
            );
            origin.join(&format!("/api/media/transcode/{id}/index.m3u8"))?
        } else {
            let mut url = origin.join("/api/v1/media/")?;
            url.path_segments_mut()
                .map_err(|_| anyhow!("Invalid server origin."))?
                .pop_if_empty()
                .push(&self.id)
                .push("direct");
            url
        };
        url.query_pairs_mut().append_pair("token", &self.token);
        Ok(Capability {
            url,
            expires_at: self.expires_at,
        })
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) struct Capability {
    url: Url,
    expires_at: u64,
}

pub(super) struct Stream {
    capability: Mutex<Capability>,
    closed: AtomicBool,
    failed: AtomicBool,
    pub(super) end_list: AtomicBool,
}

impl Stream {
    pub fn new(capability: Capability) -> Arc<Self> {
        Arc::new(Self {
            capability: Mutex::new(capability),
            closed: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            end_list: AtomicBool::new(false),
        })
    }

    pub fn rotate(&self, capability: Capability) -> Result<()> {
        let mut previous = self.capability.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(
            previous.url.origin() == capability.url.origin()
                && previous.url.path() == capability.url.path(),
            "The playback session changed."
        );
        *previous = capability;
        Ok(())
    }

    pub(super) fn closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
    pub(super) fn fail(&self) {
        self.failed.store(true, Ordering::Release);
    }

    pub(super) fn http_client(&self, timeout: Duration) -> Result<Client> {
        let address = self
            .url()
            .ok_or_else(|| anyhow!("The playback capability expired."))?;
        let mut builder = crate::live_tls::client_builder(&address)?
            .connect_timeout(Duration::from_secs(5))
            .timeout(timeout);
        if matches!(address.host(),Some(url::Host::Ipv4(ip)) if ip.is_loopback())
            || matches!(address.host(),Some(url::Host::Ipv6(ip)) if ip.is_loopback())
            || address.host_str() == Some("localhost")
        {
            builder = builder.no_proxy();
        }
        builder
            .build()
            .map_err(|_| anyhow!("Could not initialize the media connection."))
    }

    pub fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
    }

    pub(super) fn url(&self) -> Option<Url> {
        let capability = self.capability.lock().ok()?;
        (!self.closed.load(Ordering::Acquire) && capability.expires_at > now_ms())
            .then(|| capability.url.clone())
    }
}

pub(super) struct Input {
    stream: Arc<Stream>,
    client: Client,
}

impl Input {
    pub fn new(stream: Arc<Stream>) -> Result<Box<Self>> {
        let client = stream.http_client(Duration::from_secs(15))?;
        Ok(Box::new(Self { stream, client }))
    }
}

struct Reader {
    client: Client,
    stream: Arc<Stream>,
    size: u64,
    offset: u64,
    buffer: Vec<u8>,
    buffer_start: u64,
}

impl Reader {
    fn read(&mut self, output: &mut [u8]) -> Option<usize> {
        if self.stream.closed.load(Ordering::Acquire) {
            return None;
        }
        if output.is_empty() || self.offset == self.size {
            return Some(0);
        }
        let buffered = self.buffer_start..self.buffer_start + self.buffer.len() as u64;
        if !buffered.contains(&self.offset) {
            let url = self.stream.url()?;
            // Read a bounded block with the current capability. Keeping bytes
            // in memory lets the decoder pause without holding an HTTP request.
            let length = (self.size - self.offset).min(2 * 1024 * 1024);
            let end = self.offset + length - 1;
            let range = format!("bytes={}-{}", self.offset, end);
            let mut response = self
                .client
                .get(url)
                .header(RANGE, range)
                .header(ACCEPT_ENCODING, "identity")
                .send()
                .ok()?;
            let content_range = format!("bytes {}-{}/{}", self.offset, end, self.size);
            if response.status() != StatusCode::PARTIAL_CONTENT
                || response.headers().get(CONTENT_RANGE)?.as_bytes() != content_range.as_bytes()
                || response.content_length() != Some(length)
            {
                return None;
            }
            self.buffer.resize(length as usize, 0);
            response.read_exact(&mut self.buffer).ok()?;
            self.buffer_start = self.offset;
        }
        let start = (self.offset - self.buffer_start) as usize;
        let len = output.len().min(self.buffer.len() - start);
        output[..len].copy_from_slice(&self.buffer[start..start + len]);
        self.offset += len as u64;
        Some(len)
    }
}

// The media owns a stable Box<Input> through player_stop and player_release.
// VLC serializes calls for each open handle; each open gets its own Reader.
pub(super) unsafe extern "C" fn open(
    opaque: *mut c_void,
    data: *mut *mut c_void,
    size: *mut u64,
) -> c_int {
    let input = unsafe { &*opaque.cast::<Input>() };
    let length = (|| {
        let response = input
            .client
            .head(input.stream.url()?)
            .header(ACCEPT_ENCODING, "identity")
            .send()
            .ok()?;
        if response.status() != StatusCode::OK {
            return None;
        }
        response
            .headers()
            .get(CONTENT_LENGTH)?
            .to_str()
            .ok()?
            .parse::<u64>()
            .ok()
            .filter(|&s| s > 0)
    })();
    let Some(length) = length else {
        input.stream.failed.store(true, Ordering::Release);
        return -1;
    };
    let reader = Box::new(Reader {
        client: input.client.clone(),
        stream: input.stream.clone(),
        size: length,
        offset: 0,
        buffer: Vec::new(),
        buffer_start: 0,
    });
    unsafe {
        ptr::write(size, length);
        ptr::write(data, Box::into_raw(reader).cast());
    }
    0
}

pub(super) unsafe extern "C" fn read(opaque: *mut c_void, buffer: *mut u8, len: usize) -> isize {
    if len == 0 {
        return 0;
    }
    if buffer.is_null() || len > isize::MAX as usize {
        return -1;
    }
    let reader = unsafe { &mut *opaque.cast::<Reader>() };
    match reader.read(unsafe { slice::from_raw_parts_mut(buffer, len) }) {
        Some(n) => n as isize,
        None => {
            reader.stream.failed.store(true, Ordering::Release);
            -1
        }
    }
}

pub(super) unsafe extern "C" fn seek(opaque: *mut c_void, offset: u64) -> c_int {
    let reader = unsafe { &mut *opaque.cast::<Reader>() };
    if offset > reader.size {
        return -1;
    }
    reader.offset = offset;
    0
}

pub(super) unsafe extern "C" fn close(opaque: *mut c_void) {
    drop(unsafe { Box::from_raw(opaque.cast::<Reader>()) });
}
