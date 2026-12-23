use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
};

use anyhow::{Context as _, Result, ensure};
use serde::{Deserialize, Serialize};
use url::Url;

pub fn command(name: &str) -> Result<Command> {
    ensure!(
        name.ends_with(".mjs")
            && name
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || b".-".contains(&ch)),
        "Invalid Loom helper name."
    );
    let executable = std::env::current_exe()?;
    let binaries = executable.parent().context("Could not locate Loom.")?;
    let bundled = binaries.join("loom-node");
    let (node, scripts) = if bundled.is_file() {
        (
            bundled,
            binaries.join("../Resources/sidecar/apps/desktop-gpui/sidecars"),
        )
    } else {
        (
            std::env::var_os("LOOM_GPUI_NODE")
                .map_or_else(|| "node".into(), std::path::PathBuf::from),
            Path::new(env!("CARGO_MANIFEST_DIR")).join("sidecars"),
        )
    };
    let script = scripts.join(name);
    ensure!(script.is_file(), "Loom could not find its {name} helper.");
    let mut command = Command::new(node);
    command
        .arg(script)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH");
    Ok(command)
}

pub struct PlaybackRelay {
    child: Child,
    address: Url,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct RelaySource {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    headers: Option<HashMap<String, String>>,
}

impl From<Url> for RelaySource {
    fn from(url: Url) -> Self {
        Self {
            url: url.into(),
            headers: None,
        }
    }
}

impl PlaybackRelay {
    pub fn start(source: &RelaySource) -> Result<Self> {
        ensure!(
            Url::parse(&source.url).is_ok_and(|url| url.scheme() == "https"),
            "The stream must use HTTPS."
        );
        let mut child = command("relay.mjs")?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("Could not start the Loom playback helper.")?;
        let handshake = (|| -> Result<Url> {
            let mut input = child
                .stdin
                .as_mut()
                .context("Could not connect to the Loom playback helper.")?;
            serde_json::to_writer(&mut input, source)?;
            input.write_all(b"\n")?;
            let output = child
                .stdout
                .take()
                .context("Could not connect to the Loom playback helper.")?;
            let mut address = String::new();
            BufReader::new(output).read_line(&mut address)?;
            let address =
                Url::parse(address.trim()).context("The Loom playback helper did not start.")?;
            ensure!(
                address.scheme() == "http"
                    && address.host_str() == Some("127.0.0.1")
                    && address.port().is_some(),
                "The Loom playback helper returned an invalid address."
            );
            Ok(address)
        })();
        match handshake {
            Ok(address) => Ok(Self { child, address }),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(error)
            }
        }
    }

    pub fn address(&self) -> &Url {
        &self.address
    }
}

impl Drop for PlaybackRelay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
