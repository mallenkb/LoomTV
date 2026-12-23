//! A session's decoder sees only local HLS URLs. The authenticated server issues
//! an EVENT playlist with relative MPEG-TS segments; no other URI is forwarded.
use super::server::Stream;
use anyhow::{Result, anyhow, bail, ensure};
use reqwest::{blocking::Client, header::ACCEPT_ENCODING};
use std::{
    collections::HashSet,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use url::Url;

const PLAYLIST_LIMIT: u64 = 2 * 1024 * 1024;
const SEGMENT_LIMIT: u64 = 96 * 1024 * 1024;

pub struct Relay {
    pub address: Url,
}
struct Session {
    stream: Arc<Stream>,
    host: String,
    prefix: String,
    segments: Mutex<HashSet<String>>,
    client: Client,
}

impl Relay {
    pub fn new(stream: Arc<Stream>) -> Result<Self> {
        let mut random = [0u8; 32];
        getrandom::fill(&mut random)
            .map_err(|_| anyhow!("Could not initialize the local playback address."))?;
        let secret = random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let host = listener.local_addr()?.to_string();
        let prefix = format!("/{secret}/");
        let address = Url::parse(&format!("http://{host}{prefix}index.m3u8"))?;
        let client = stream.http_client(Duration::from_secs(20))?;
        let session = Arc::new(Session {
            stream,
            host,
            prefix,
            client,
            segments: Mutex::default(),
        });
        std::thread::Builder::new()
            .name("loom-hls".into())
            .spawn(move || {
                let active = Arc::new(AtomicUsize::new(0));
                while !session.stream.closed() {
                    match listener.accept() {
                        Ok((connection, _)) if active.load(Ordering::Acquire) < 6 => {
                            let session = session.clone();
                            let count = active.clone();
                            count.fetch_add(1, Ordering::AcqRel);
                            let result = std::thread::Builder::new()
                                .name("loom-hls-request".into())
                                .spawn(move || {
                                    let _ = session.serve(connection);
                                    count.fetch_sub(1, Ordering::AcqRel);
                                });
                            if result.is_err() {
                                active.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        Ok(_) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(25))
                        }
                        Err(_) => break,
                    }
                }
            })?;
        Ok(Self { address })
    }
}

fn segment(name: &str) -> bool {
    name.strip_prefix("segment-")
        .and_then(|s| s.strip_suffix(".ts"))
        .is_some_and(|s| (5..=12).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
}

fn manifest(input: &str) -> Result<(String, HashSet<String>)> {
    ensure!(
        input.lines().next() == Some("#EXTM3U"),
        "Unsupported HLS playlist."
    );
    let mut result = String::from("#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n");
    let mut listed = HashSet::new();
    for line in input.lines().skip(1) {
        if line.is_empty() {
            continue;
        }
        if line.starts_with('#') {
            let valid = matches!(
                line,
                "#EXT-X-PLAYLIST-TYPE:EVENT"
                    | "#EXT-X-PLAYLIST-TYPE:VOD"
                    | "#EXT-X-INDEPENDENT-SEGMENTS"
                    | "#EXT-X-ENDLIST"
                    | "#EXT-X-DISCONTINUITY"
                    | "#EXT-X-ALLOW-CACHE:YES"
                    | "#EXT-X-ALLOW-CACHE:NO"
            ) || [
                "#EXT-X-VERSION:",
                "#EXT-X-TARGETDURATION:",
                "#EXT-X-MEDIA-SEQUENCE:",
            ]
            .iter()
            .any(|prefix| {
                line.strip_prefix(prefix)
                    .is_some_and(|v| v.parse::<u32>().is_ok())
            }) || line
                .strip_prefix("#EXTINF:")
                .and_then(|v| v.strip_suffix(','))
                .and_then(|v| v.parse::<f64>().ok())
                .is_some_and(|v| v.is_finite() && v >= 0.);
            ensure!(valid, "Unsupported HLS playlist tag.");
            result.push_str(line);
        } else {
            let (name, token) = line
                .split_once("?token=")
                .ok_or_else(|| anyhow!("Unsupported HLS segment."))?;
            ensure!(
                segment(name)
                    && (16..=512).contains(&token.len())
                    && token
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
                "Invalid HLS segment."
            );
            listed.insert(name.to_owned());
            result.push_str(name);
        }
        result.push('\n');
    }
    ensure!(!listed.is_empty(), "Empty HLS playlist.");
    Ok((result, listed))
}

fn byte_range(value: Option<&str>, size: u64) -> Option<(u64, u64)> {
    if size == 0 {
        return None;
    }
    let Some(value) = value else {
        return Some((0, size - 1));
    };
    let (from, to) = value.strip_prefix("bytes=")?.split_once('-')?;
    let digits = |text: &str| {
        if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) {
            text.parse::<u64>().ok()
        } else {
            None
        }
    };
    if from.is_empty() {
        let suffix = digits(to)?;
        return (suffix > 0).then_some((size.saturating_sub(suffix), size - 1));
    }
    let start = digits(from)?;
    let end = if to.is_empty() {
        size - 1
    } else {
        digits(to)?.min(size - 1)
    };
    (start <= end).then_some((start, end))
}

impl Session {
    fn upstream(&self, name: &str, head: bool) -> Result<reqwest::blocking::Response> {
        for attempt in 0..2 {
            let mut url = self.stream.url().ok_or_else(|| anyhow!("Stream closed."))?;
            if name != "index.m3u8" {
                url.path_segments_mut()
                    .map_err(|_| anyhow!("Invalid media origin."))?
                    .pop()
                    .push(name);
            }
            let next = if head {
                self.client.head(url)
            } else {
                self.client.get(url)
            };
            let response = next
                .header(ACCEPT_ENCODING, "identity")
                .send()
                .map_err(|_| anyhow!("Media server unavailable."))?;
            if response.status().as_u16() == 200 {
                return Ok(response);
            }
            if attempt == 0 && response.status().as_u16() == 401 {
                continue;
            }
            break;
        }
        bail!("Could not read the HLS stream.")
    }

    fn serve(&self, mut conn: TcpStream) -> Result<()> {
        conn.set_read_timeout(Some(Duration::from_secs(2)))?;
        conn.set_write_timeout(Some(Duration::from_secs(4)))?;
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut bytes = Vec::new();
        let mut buffer = [0; 1024];
        while !bytes.ends_with(b"\r\n\r\n") {
            ensure!(
                bytes.len() < 8192 && Instant::now() < deadline,
                "Invalid request."
            );
            let count = conn.read(&mut buffer)?;
            ensure!(count > 0, "Closed request.");
            bytes.extend_from_slice(&buffer[..count]);
        }
        let mut lines = std::str::from_utf8(&bytes)?.split("\r\n");
        let parts: Vec<_> = lines.next().unwrap_or("").split(' ').collect();
        ensure!(
            parts.len() == 3
                && matches!(parts[0], "GET" | "HEAD")
                && matches!(parts[2], "HTTP/1.1" | "HTTP/1.0"),
            "Invalid request."
        );
        let head = parts[0] == "HEAD";
        let mut host = None;
        let mut range = None;
        for line in lines.take_while(|s| !s.is_empty()) {
            let (key, value) = line
                .split_once(':')
                .ok_or_else(|| anyhow!("Invalid header."))?;
            if key.eq_ignore_ascii_case("host") {
                ensure!(host.replace(value.trim()).is_none(), "Invalid host.");
            }
            if key.eq_ignore_ascii_case("range") {
                ensure!(range.replace(value.trim()).is_none(), "Invalid range.");
            }
            if key.eq_ignore_ascii_case("origin") {
                bail!("Browser requests are unavailable.");
            }
        }
        let Some(name) = parts[1]
            .strip_prefix(&self.prefix)
            .filter(|_| host == Some(self.host.as_str()))
        else {
            return Ok(());
        };
        if self.stream.closed() {
            return Ok(());
        }
        if name == "index.m3u8" {
            let output = (|| -> Result<String> {
                let mut text = String::new();
                self.upstream(name, false)?
                    .take(PLAYLIST_LIMIT + 1)
                    .read_to_string(&mut text)?;
                ensure!(text.len() <= PLAYLIST_LIMIT as usize, "Playlist too large.");
                let (playlist, allowed) = manifest(&text)?;
                if playlist.lines().any(|line| line == "#EXT-X-ENDLIST") {
                    self.stream.end_list.store(true, Ordering::Release);
                }
                let mut known = self
                    .segments
                    .lock()
                    .map_err(|_| anyhow!("Stream closed."))?;
                if allowed.len() >= known.len() {
                    ensure!(known.is_subset(&allowed), "The HLS segment list changed.");
                    *known = allowed;
                } else {
                    ensure!(allowed.is_subset(&known), "The HLS segment list changed.");
                }
                Ok(playlist)
            })();
            let Ok(playlist) = output else {
                self.stream.fail();
                conn.write_all(
                    b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )?;
                return Ok(());
            };
            write!(
                conn,
                "HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\n\r\n",
                playlist.len()
            )?;
            if !head {
                conn.write_all(playlist.as_bytes())?;
            }
            return Ok(());
        }
        ensure!(
            segment(name) && self.segments.lock().is_ok_and(|all| all.contains(name)),
            "Unknown segment."
        );
        let mut response = match self.upstream(name, head) {
            Ok(response) => response,
            Err(error) => {
                self.stream.fail();
                return Err(error);
            }
        };
        let size = response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|s| *s >= 3 * 188 && *s <= SEGMENT_LIMIT && *s % 188 == 0);
        let Some(size) = size else {
            self.stream.fail();
            bail!("Invalid MPEG-TS segment size.");
        };
        let format = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|s| s.to_str().ok())
            .and_then(|s| s.split(';').next())
            .unwrap_or("")
            .trim();
        if !format.eq_ignore_ascii_case("video/mp2t") {
            self.stream.fail();
            bail!("Unsupported HLS segment format.");
        }
        let Some((start, end)) = byte_range(range, size) else {
            write!(
                conn,
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{size}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )?;
            return Ok(());
        };
        let mut prefix = [0u8; 3 * 188];
        if !head
            && (response.read_exact(&mut prefix).is_err()
                || [0, 188, 376]
                    .into_iter()
                    .any(|offset| prefix[offset] != 0x47))
        {
            self.stream.fail();
            bail!("Invalid MPEG-TS stream.");
        }
        if range.is_some() {
            write!(
                conn,
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{size}\r\n"
            )?;
        } else {
            conn.write_all(b"HTTP/1.1 200 OK\r\n")?;
        }
        let mut remaining = end - start + 1;
        write!(
            conn,
            "Connection: close\r\nCache-Control: no-store\r\nAccept-Ranges: bytes\r\nContent-Type: video/mp2t\r\nContent-Length: {remaining}\r\n\r\n"
        )?;
        if head {
            return Ok(());
        }
        // The canonical HLS segment endpoint always serves the entire segment.
        let mut body = prefix.as_slice().chain(response);
        let mut skip = start;
        let mut block = [0; 32768];
        while remaining > 0 && !self.stream.closed() {
            let count = match body.read(&mut block) {
                Ok(n) if n > 0 => n,
                _ => {
                    self.stream.fail();
                    bail!("Truncated segment.");
                }
            };
            let offset = skip.min(count as u64) as usize;
            skip -= offset as u64;
            let len = remaining.min((count - offset) as u64) as usize;
            conn.write_all(&block[offset..offset + len])?;
            remaining -= len as u64;
        }
        Ok(())
    }
}
