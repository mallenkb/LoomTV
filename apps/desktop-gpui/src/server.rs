use anyhow::{Context as _, Result, bail, ensure};
use std::io::Read;
use url::Url;

pub fn configured_server() -> Result<Option<Url>> {
    let bundled = std::env::current_exe().ok().and_then(|exe| {
        let directory = exe.parent()?;
        if !directory.ends_with("Contents/MacOS") {
            return None;
        }
        Some(directory.parent()?.join("Resources/server-origin.txt"))
    });
    if let Some(path) = bundled.filter(|path| path.is_file()) {
        let setting =
            std::fs::read_to_string(path).context("Could not read the bundled server address.")?;
        if setting.trim() != "auto" {
            return Ok(Some(parse_origin(setting.trim())?));
        }
    }
    Ok(None)
}

fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(name)) => name == "localhost",
        None => false,
    }
}

pub(crate) fn parse_origin(server: &str) -> Result<Url> {
    let server = server.trim();
    ensure!(
        server.len() <= 2048 && !server.contains(|c: char| c.is_ascii_control() || c == '\\'),
        "Enter a server address, such as https://loom.example.com."
    );
    let url =
        Url::parse(server).context("Enter a server address, such as https://loom.example.com.")?;
    if url.host().is_none()
        || !(url.scheme() == "https" || (url.scheme() == "http" && loopback(&url)))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || url.port() == Some(0)
    {
        bail!(
            "Enter an HTTPS address without a path, sign-in details, or query. Localhost also supports HTTP."
        );
    }
    Ok(url)
}

pub fn discover(origin: Url) -> Result<()> {
    discovery_info(origin).map(|_| ())
}

/// Read Electron's published endpoint. Older builds publish only a TLS identity
/// and choose one of ten adjacent loopback ports, starting at 3948.
fn desktop_candidates() -> Result<(String, Vec<Url>)> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Endpoint {
        version: u8,
        origin: String,
        certificate_pem: String,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PublicIdentity {
        certificate_pem: String,
    }

    let directory = desktop_data_directory()?;
    let published = directory.join("live-desktop-server.json");
    let (certificate, mut candidates) = if published.is_file() {
        let endpoint: Endpoint =
            read_descriptor(&published).context("Could not read Electron’s server address.")?;
        let url = parse_origin(&endpoint.origin)?;
        ensure!(
            endpoint.version == 1 && url.scheme() == "https" && url.host_str() == Some("127.0.0.1"),
            "Electron’s local server descriptor is invalid."
        );
        (endpoint.certificate_pem, vec![url])
    } else {
        let identity: PublicIdentity = read_descriptor(&directory.join("lan-tls-identity.json"))
            .context("Open LoomTV Electron to make its existing library available.")?;
        (identity.certificate_pem, Vec::new())
    };
    let configured = std::env::var("LOOMTV_CANONICAL_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|p| *p > 0);
    let ports = if let Some(p) = configured {
        vec![p]
    } else {
        (3948..3958).collect()
    };
    for port in ports {
        let url = Url::parse(&format!("https://127.0.0.1:{port}"))?;
        if !candidates.contains(&url) {
            candidates.push(url);
        }
    }
    Ok((certificate, candidates))
}

fn read_descriptor<T: serde::de::DeserializeOwned>(path: &std::path::Path) -> Result<T> {
    let file = std::fs::File::open(path)?;
    ensure!(
        file.metadata()?.len() <= 256 * 1024,
        "The desktop server descriptor is too large."
    );
    Ok(serde_json::from_reader(
        std::io::BufReader::new(file).take(256 * 1024),
    )?)
}

fn desktop_data_directory() -> Result<std::path::PathBuf> {
    std::env::var_os("LOOMTV_DATA_DIR")
        .filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::config_dir().map(|p| p.join("LoomTV")))
        .context("Could not locate LoomTV’s desktop settings.")
}

/// The handoff token Electron publishes for its live library, if `origin` is it.
///
/// Electron writes a new token on each run into its 0600 endpoint descriptor.
/// The viewer's first navigation sends it in a request header to
/// `/api/v1/auth/desktop-handoff`, which only accepts it from loopback and
/// answers with an expiring owner session cookie and a redirect to `/app/`.
/// Returns `None` for any other server or an older Electron build, so the
/// viewer opens normally and shows sign-in.
pub(crate) fn desktop_handoff_token(origin: &Url) -> Option<String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Endpoint {
        version: u8,
        origin: String,
        #[serde(default)]
        handoff_token: Option<String>,
    }
    if origin.scheme() != "https" || origin.host_str() != Some("127.0.0.1") {
        return None;
    }
    let path = desktop_data_directory().ok()?.join("live-desktop-server.json");
    let endpoint: Endpoint = read_descriptor(&path).ok()?;
    if endpoint.version != 1 || parse_origin(&endpoint.origin).ok().as_ref() != Some(origin) {
        return None;
    }
    endpoint
        .handoff_token
        .filter(|t| !t.is_empty() && t.len() <= 512 && t.chars().all(|c| c.is_ascii_graphic()))
}

pub(crate) fn find_existing() -> Result<Url> {
    let (certificate, candidates) = desktop_candidates()?;
    for origin in candidates {
        if crate::live_tls::discover(&origin, &certificate, |client| {
            read_discovery(&origin, client).map(|_| ())
        })
        .is_ok()
        {
            return Ok(origin);
        }
    }
    bail!(
        "Electron’s library server is offline. Open LoomTV Electron, then choose Connect to Electron."
    )
}

pub(crate) struct ServerInfo {
    pub(crate) version: Option<String>,
    pub(crate) status: &'static str,
}

pub(crate) fn discovery_info(origin: Url) -> Result<ServerInfo> {
    // A saved address and the manual connection form use this path directly.
    // Authenticate an exact local desktop candidate just as automatic discovery does.
    if origin.scheme() == "https"
        && origin.host_str() == Some("127.0.0.1")
        && let Ok((certificate, candidates)) = desktop_candidates()
        && candidates.contains(&origin)
    {
        return crate::live_tls::discover(&origin, &certificate, |client| {
            read_discovery(&origin, client)
        });
    }
    let builder = crate::live_tls::client_builder(&origin)?;
    read_discovery(&origin, builder)
}

fn read_discovery(origin: &Url, builder: reqwest::blocking::ClientBuilder) -> Result<ServerInfo> {
    let client = builder.timeout(std::time::Duration::from_secs(5)).build()?;
    let response = client
        .get(origin.join("api/v1/discovery")?)
        .send()
        .context("Could not reach the server.")?;
    ensure!(
        response.status().is_success(),
        "The server returned HTTP {} during discovery.",
        response.status()
    );
    if response
        .headers()
        .get("X-LoomTV-API-Version")
        .and_then(|v| v.to_str().ok())
        != Some("1")
    {
        bail!("The server did not identify itself as Loom API v1.");
    }
    let mut body = Vec::new();
    response.take(1024 * 1024 + 1).read_to_end(&mut body)?;
    ensure!(
        body.len() <= 1024 * 1024,
        "The discovery response was too large."
    );
    let discovery: serde_json::Value =
        serde_json::from_slice(&body).context("The server sent an invalid discovery response.")?;
    if discovery["apiVersion"] != "1" && discovery["apiVersion"] != 1
        || discovery["client"]["app"] != "/app/"
    {
        bail!("This server does not advertise a compatible Loom viewer.");
    }
    let version = discovery["serverVersion"]
        .as_str()
        .map(str::trim)
        .filter(|value| {
            !value.is_empty() && value.len() <= 100 && !value.chars().any(char::is_control)
        })
        .map(str::to_owned);
    let status = match discovery["health"]["status"].as_str() {
        Some("ready") => "Online",
        Some("draining") => "Shutting down",
        _ => "Connected",
    };
    Ok(ServerInfo { version, status })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the user's running Electron library"]
    fn connect_to_existing_electron_library() -> Result<()> {
        let origin = find_existing()?;
        let info = discovery_info(origin.clone())?;
        ensure!(info.status == "Online", "The desktop host is not ready.");
        let client = crate::live_tls::client_builder(&origin)?
            .timeout(std::time::Duration::from_secs(5))
            .build()?;
        let viewer = client.get(origin.join("app/")?).send()?;
        ensure!(viewer.status().is_success(), "The viewer did not load.");
        let catalog = client.get(origin.join("api/v1/library/catalog")?).send()?;
        ensure!(
            catalog.status() == reqwest::StatusCode::UNAUTHORIZED,
            "The library must require sign-in."
        );
        Ok(())
    }
}
