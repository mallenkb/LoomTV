//! Trust the public certificate installed by the local desktop host only for
//! its advertised HTTPS origin. Other servers use normal system TLS trust.
use anyhow::{Context as _, Result, ensure};
use reqwest::blocking::{Client, ClientBuilder};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{ring, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
};
use std::sync::{Arc, RwLock};
use url::Url;
use x509_cert::{Certificate, der::Decode};

static DESKTOP: RwLock<Vec<(url::Origin, Arc<DesktopCertificate>)>> = RwLock::new(Vec::new());

#[derive(Debug)]
struct DesktopCertificate {
    leaf: CertificateDer<'static>,
    name: ServerName<'static>,
    valid_from: u64,
    valid_to: u64,
}

pub(crate) fn discover<T>(
    origin: &Url,
    certificate_pem: &str,
    probe: impl FnOnce(ClientBuilder) -> Result<T>,
) -> Result<T> {
    ensure!(
        origin.scheme() == "https"
            && origin.username().is_empty()
            && origin.password().is_none()
            && matches!(origin.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
            && origin.port_or_known_default().is_some(),
        "The desktop certificate requires an HTTPS loopback address."
    );
    let leaf = CertificateDer::from_pem_slice(certificate_pem.as_bytes())
        .context("Invalid desktop certificate PEM.")?;
    let certificate = Certificate::from_der(leaf.as_ref())
        .map_err(|_| anyhow::anyhow!("Invalid desktop certificate."))?;
    ensure!(
        certificate.tbs_certificate.issuer == certificate.tbs_certificate.subject,
        "Expected the local desktop server's self-signed certificate."
    );
    let validity = certificate.tbs_certificate.validity;
    let pinned = DesktopCertificate {
        leaf,
        name: ServerName::try_from(
            origin
                .host_str()
                .context("Missing desktop host.")?
                .to_owned(),
        )?,
        valid_from: validity.not_before.to_unix_duration().as_secs(),
        valid_to: validity.not_after.to_unix_duration().as_secs(),
    };
    pinned.check_time(UnixTime::now())?;
    let pinned = Arc::new(pinned);
    let result = probe(builder(Some(pinned.clone()))?)?;
    let mut known = DESKTOP.write().unwrap_or_else(|err| err.into_inner());
    known.retain(|(existing, _)| existing != &origin.origin());
    if known.len() >= 16 {
        known.remove(0);
    }
    known.push((origin.origin(), pinned));
    Ok(result)
}

fn certificate_for(url: &Url) -> Option<Arc<DesktopCertificate>> {
    DESKTOP
        .read()
        .unwrap_or_else(|err| err.into_inner())
        .iter()
        .find(|(origin, _)| origin == &url.origin())
        .map(|(_, cert)| cert.clone())
}

impl DesktopCertificate {
    fn check_time(&self, now: UnixTime) -> Result<(), Error> {
        if now.as_secs() < self.valid_from {
            return Err(CertificateError::NotValidYet.into());
        }
        if now.as_secs() > self.valid_to {
            return Err(CertificateError::Expired.into());
        }
        Ok(())
    }
}

impl ServerCertVerifier for DesktopCertificate {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        _: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if name != &self.name || leaf.as_ref() != self.leaf.as_ref() {
            return Err(CertificateError::UnknownIssuer.into());
        }
        self.check_time(now)?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &ring::default_provider().signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &ring::default_provider().signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub(crate) fn client_builder(url: &Url) -> Result<ClientBuilder> {
    builder(certificate_for(url))
}

fn builder(pin: Option<Arc<DesktopCertificate>>) -> Result<ClientBuilder> {
    let mut builder = Client::builder()
        .use_native_tls()
        .redirect(reqwest::redirect::Policy::none());
    if let Some(cert) = pin {
        let config = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .dangerous()
            .with_custom_certificate_verifier(cert)
            .with_no_client_auth();
        builder = builder.use_preconfigured_tls(config).no_proxy();
    }
    Ok(builder)
}

pub(crate) fn load(view: &wry::WebView, url: &Url) -> Result<()> {
    if let Some(cert) = certificate_for(url) {
        cert.check_time(UnixTime::now())?;
        trust_webview(view, url, &cert)?;
    }
    view.load_url(url.as_str())?;
    Ok(())
}

/// Like [`load`], sending `headers` with this one navigation.
pub(crate) fn load_with_headers(
    view: &wry::WebView,
    url: &Url,
    headers: reqwest::header::HeaderMap,
) -> Result<()> {
    if let Some(cert) = certificate_for(url) {
        cert.check_time(UnixTime::now())?;
        trust_webview(view, url, &cert)?;
    }
    view.load_url_with_headers(url.as_str(), headers)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn trust_webview(view: &wry::WebView, url: &Url, certificate: &DesktopCertificate) -> Result<()> {
    use objc2::rc::Retained;
    use std::ffi::{CString, c_char, c_void};
    use wry::WebViewExtMacOS;
    unsafe extern "C" {
        fn loom_trust_desktop_server(
            view: *mut c_void,
            host: *const c_char,
            port: u16,
            leaf: *const u8,
            size: usize,
            valid_from: u64,
            valid_to: u64,
        ) -> bool;
    }
    let host = CString::new(url.host_str().context("Missing desktop host.")?)?;
    let port = url
        .port_or_known_default()
        .context("Missing desktop port.")?;
    let native = view.webview();
    // The bridge retains its own copy of all arguments on this WebView.
    ensure!(
        unsafe {
            loom_trust_desktop_server(
                Retained::as_ptr(&native).cast_mut().cast(),
                host.as_ptr(),
                port,
                certificate.leaf.as_ref().as_ptr(),
                certificate.leaf.as_ref().len(),
                certificate.valid_from,
                certificate.valid_to,
            )
        },
        "Could not configure trusted access to the desktop viewer."
    );
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn trust_webview(_: &wry::WebView, _: &Url, _: &DesktopCertificate) -> Result<()> {
    // Platforms without an application-scoped WebView handler use the system
    // trust store. Do not disable transport verification.
    Ok(())
}
