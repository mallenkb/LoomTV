use std::{
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, OnceLock, atomic::{AtomicBool, Ordering}},
    time::Duration,
};

use anyhow::{Context as _, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use gpui::RenderImage;
use image::{DynamicImage, ImageFormat, codecs::jpeg::JpegEncoder};

use crate::media_shelf::content::{decode_image, preference_key, read_image_file, render_image};

type Poster = Arc<RenderImage>;
const JPEG_PREFIX: &str = "data:image/jpeg;base64,";
const MAX_UPLOAD_LENGTH: usize = 125 * 1024;

pub(crate) struct ProviderDownload(&'static async_channel::Sender<()>);

impl Drop for ProviderDownload {
    fn drop(&mut self) {
        let _ = self.0.try_send(());
    }
}

pub(crate) async fn provider_download() -> ProviderDownload {
    static SLOTS: OnceLock<(async_channel::Sender<()>, async_channel::Receiver<()>)> =
        OnceLock::new();
    let (sender, receiver) = SLOTS.get_or_init(|| {
        let (sender, receiver) = async_channel::bounded(4);
        for _ in 0..4 {
            let _ = sender.try_send(());
        }
        (sender, receiver)
    });
    let _ = receiver.recv().await;
    ProviderDownload(sender)
}

fn poster_path(scope: &str, id: &str) -> Result<PathBuf> {
    Ok(dirs::data_local_dir()
        .context("The poster folder is unavailable.")?
        .join("LoomTV GPUI")
        .join("posters")
        .join(preference_key(scope))
        .join(format!("{}.png", preference_key(id))))
}

fn decode_artwork(bytes: &[u8]) -> Result<DynamicImage> {
    ensure!(
        matches!(
            image::guess_format(bytes)?,
            ImageFormat::Jpeg | ImageFormat::Png
        ),
        "Choose a JPEG or PNG image."
    );
    decode_image(bytes)
}

pub(crate) fn read_local(scope: &str, id: &str) -> Result<Option<Poster>> {
    let path = poster_path(scope, id)?;
    match read_image_file(&path) {
        Ok(bytes) => Ok(Some(display_image(&bytes, Art::Poster)?)),
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

pub(crate) fn prepare_upload(source: &Path, backdrop: bool) -> Result<String> {
    let bytes = read_image_file(source)?;
    encode_upload(decode_artwork(&bytes)?, backdrop)
}

pub(crate) fn prepare_provider_upload(source: &str, backdrop: bool) -> Result<String> {
    let image = read_provider_image(&[source.to_owned()])?;
    encode_upload(image, backdrop)
}

fn encode_upload(image: DynamicImage, backdrop: bool) -> Result<String> {
    let dimensions = if backdrop {
        [(1440, 810), (960, 540)]
    } else {
        [(540, 810), (380, 570)]
    };
    let mut jpeg = Vec::new();
    for (width, height) in dimensions {
        let sized = if image.width() > width || image.height() > height {
            image.thumbnail(width, height).into_rgba8()
        } else {
            image.to_rgba8()
        };
        let mut background = image::RgbaImage::from_pixel(
            sized.width(),
            sized.height(),
            image::Rgba([25, 25, 25, 255]),
        );
        image::imageops::overlay(&mut background, &sized, 0, 0);
        let rgb = DynamicImage::ImageRgba8(background).into_rgb8();
        for quality in [88, 75, 60, 45, 30] {
            jpeg.clear();
            JpegEncoder::new_with_quality(&mut jpeg, quality).encode_image(&rgb)?;
            if JPEG_PREFIX.len() + jpeg.len().div_ceil(3) * 4 <= MAX_UPLOAD_LENGTH {
                return Ok(format!("{JPEG_PREFIX}{}", STANDARD.encode(&jpeg)));
            }
        }
    }
    anyhow::bail!("The image could not fit the server's upload limit.")
}

pub(crate) fn server_image(value: &str, backdrop: bool) -> Result<Poster> {
    Ok(render_artwork(decode_data_url(value)?, backdrop))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Art {
    Poster,
    Landscape,
    Still,
    Backdrop,
    Logo,
}

impl Art {
    pub fn dimensions(self) -> (u32, u32) {
        match self {
            Self::Poster => (400, 600),
            Self::Landscape => (560, 315),
            Self::Still => (330,186),
            Self::Backdrop => (1600, 900),
            Self::Logo => (672, 246),
        }
    }
}

fn provider_url(source: &str) -> Option<url::Url> {
    let url = url::Url::parse(source).ok()?;
    (source.len() <= 2048 && url.scheme() == "https" && url.username().is_empty()
        && url.password().is_none() && url.port().is_none() && url.fragment().is_none()
        && matches!(url.host_str()?, "image.tmdb.org" | "artworks.thetvdb.com" |
        "images.metahub.space" | "images2.metahub.space" | "images3.metahub.space" |
        "m.media-amazon.com" | "ia.media-imdb.com" | "cdn.anilist.co" | "cdn.myanimelist.net" |
        "assets.fanart.tv" | "static.tvmaze.com")).then_some(url)
}

fn fetch_artwork(source: &str, art: Art, cancelled: &AtomicBool) -> Result<Poster> {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    let mut url = provider_url(source).context("Unsupported artwork provider.")?;
    if url.host_str() == Some("image.tmdb.org") && url.query().is_none() {
        let parts: Vec<_> = url.path().split('/').collect();
        if let ["", "t", "p", size, file] = parts.as_slice()
            && (*size == "original" || size.strip_prefix('w').is_some_and(|n| n.parse::<u32>().is_ok())) {
            let variant = match art { Art::Poster => "w342", Art::Landscape | Art::Still => "w780",
                Art::Backdrop => "w1280", Art::Logo => "w500" };
            url.set_path(&format!("/t/p/{variant}/{file}"));
        }
    }
    if CLIENT.get().is_none() {
        let client = reqwest::blocking::Client::builder().https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4)).timeout(Duration::from_secs(12))
            .user_agent("LoomTV artwork").build()?;
        let _ = CLIENT.set(client);
    }
    let client = CLIENT.get().context("Artwork client unavailable.")?;
    const LIMIT: usize = 8 * 1024 * 1024;
    for _ in 0..4 {
        ensure!(!cancelled.load(Ordering::Relaxed), "Artwork left the viewport.");
        let mut response = client.get(url.clone())
            .header(reqwest::header::ACCEPT, "image/webp,image/png,image/jpeg,image/gif").send()?;
        if response.status().is_redirection() {
            let next = response.headers().get(reqwest::header::LOCATION).context("Missing redirect.")?.to_str()?;
            url = provider_url(url.join(next)?.as_str()).context("Unsupported artwork redirect.")?;
            continue;
        }
        response.error_for_status_ref()?;
        ensure!(response.content_length().unwrap_or(0) <= LIMIT as u64, "Artwork exceeds the byte limit.");
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 16384];
        loop {
            ensure!(!cancelled.load(Ordering::Relaxed), "Artwork left the viewport.");
            let read = response.read(&mut chunk)?;
            if read == 0 { break; }
            ensure!(bytes.len() + read <= LIMIT, "Artwork exceeds the byte limit.");
            bytes.extend_from_slice(&chunk[..read]);
        }
        return display_image(&bytes, art);
    }
    anyhow::bail!("Too many artwork redirects.")
}

pub(super) fn display_artwork(image: Option<&str>, sources: &[String], art: Art,
    cancelled: &AtomicBool) -> Option<Poster> {
    if cancelled.load(Ordering::Relaxed) { return None; }
    image.and_then(|value| data_bytes(value).ok())
        .and_then(|bytes| display_image(&bytes,art).ok())
        .or_else(|| sources.iter().take(8).find_map(|source| fetch_artwork(source, art, cancelled).ok()))
}

pub(super) fn imdb_mark() -> Option<Poster> {
    static MARK: OnceLock<Option<Poster>> = OnceLock::new();
    MARK.get_or_init(|| {
        let tree = resvg::usvg::Tree::from_data(include_bytes!("../../desktop/src/assets/ratings/imdb.svg"), &Default::default()).ok()?;
        let mut pixmap = resvg::tiny_skia::Pixmap::new(80,40)?;
        resvg::render(&tree, resvg::tiny_skia::Transform::from_scale(80. / tree.size().width(), 40. / tree.size().height()), &mut pixmap.as_mut());
        let mut pixels = pixmap.take();
        for pixel in pixels.chunks_exact_mut(4) { pixel.swap(0,2); }
        Some(Arc::new(RenderImage::new(vec![image::Frame::new(image::RgbaImage::from_raw(80,40,pixels)?)])))
    }).clone()
}

pub(crate) fn provider_image(sources: &[String], backdrop: bool) -> Result<Poster> {
    Ok(render_artwork(read_provider_image(sources)?, backdrop))
}

pub(crate) fn provider_preview(source: String, backdrop: bool) -> Result<Poster> {
    let image = read_provider_image(&[source])?;
    let (width, height) = if backdrop { (224, 126) } else { (96, 144) };
    Ok(render_image(image, width, height))
}

fn read_provider_image(sources: &[String]) -> Result<DynamicImage> {
    #[derive(serde::Deserialize)]
    struct Artwork {
        index: usize,
        image: String,
    }

    ensure!(
        !sources.is_empty() && sources.len() <= 4,
        "No provider artwork is available."
    );
    let mut child = crate::sidecar::command("discover-artwork.mjs")?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdin = child
        .stdin
        .take()
        .context("Could not start the artwork downloader.")?;
    let request = serde_json::json!({"sources": sources});
    if let Err(error) = serde_json::to_writer(stdin, &request) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error.into());
    }
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success() && output.stdout.len() <= 2 * 1024 * 1024,
        "Could not load provider artwork."
    );
    let response = std::str::from_utf8(&output.stdout)?;
    let mut artwork = response
        .lines()
        .filter_map(|line| serde_json::from_str::<Artwork>(line).ok())
        .filter(|art| art.index < sources.len())
        .collect::<Vec<_>>();
    artwork.sort_by_key(|art| art.index);
    artwork
        .into_iter()
        .find_map(|art| decode_data_url(&art.image).ok())
        .context("Could not load provider artwork.")
}

fn render_artwork(image: DynamicImage, backdrop: bool) -> Poster {
    let (width, height) = if backdrop { (1440, 810) } else { (540, 810) };
    render_image(image, width, height)
}

fn decode_data_url(value: &str) -> Result<DynamicImage> {
    decode_artwork(&data_bytes(value)?)
}

fn data_bytes(value:&str)->Result<Vec<u8>> {
    ensure!(
        value.len() <= 700_000,
        "The server image exceeds the size limit."
    );
    let bytes = value
        .strip_prefix(JPEG_PREFIX)
        .or_else(|| value.strip_prefix("data:image/png;base64,"))
        .context("The server image must be JPEG or PNG.")?;
    Ok(STANDARD.decode(bytes)?)
}


#[cfg(not(target_os = "macos"))]
fn display_image(bytes: &[u8], art: Art) -> Result<Poster> {
    let (width,height) = art.dimensions();
    Ok(render_image(decode_image(bytes)?,width,height))
}

#[cfg(target_os = "macos")]
fn display_image(bytes: &[u8], art: Art) -> Result<Poster> {
    use image::{ImageReader, ImageFormat};
    use std::io::Cursor;
    let format = image::guess_format(bytes)?;
    ensure!(matches!(format, ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP | ImageFormat::Gif), "Unsupported artwork.");
    let (w,h) = ImageReader::with_format(Cursor::new(bytes),format).into_dimensions()?;
    ensure!(w > 0 && h > 0 && w <= 12000 && h <= 12000 && u64::from(w)*u64::from(h) <= 40_000_000, "Unsupported artwork dimensions.");
    let (max_w,max_h) = art.dimensions();
    let factor = (max_w as f64 / w as f64).min(max_h as f64 / h as f64).min(1.);
    image_io::thumbnail(bytes, (f64::from(w.max(h))*factor).ceil() as i32)
}

// Image I/O can subsample while decoding. The only Rust pixel buffer is the
// final BGRA sprite. All Core Foundation objects below stay on the decode worker.
#[cfg(target_os = "macos")]
mod image_io {
    use super::*;
    use std::{ffi::c_void,ptr};

    type Ref = *const c_void;
    struct Owned(Ref);
    impl Owned {
        fn new(object:Ref)->Result<Self> {
            ensure!(!object.is_null(),"Image I/O could not create the thumbnail.");
            Ok(Self(object))
        }
    }
    impl Drop for Owned {
        fn drop(&mut self) { unsafe { CFRelease(self.0); } }
    }
    #[link(name="CoreFoundation",kind="framework")]
    unsafe extern "C" {
        fn CFRelease(object:Ref);
        fn CFDataCreateWithBytesNoCopy(allocator:Ref,bytes:*const u8,len:isize,deallocator:Ref)->Ref;
        fn CFNumberCreate(allocator:Ref,kind:isize,value:Ref)->Ref;
        fn CFDictionaryCreate(allocator:Ref,keys:*const Ref,values:*const Ref,len:isize,key_callbacks:Ref,value_callbacks:Ref)->Ref;
        static kCFAllocatorNull:Ref;
        static kCFBooleanTrue:Ref;
    }
    #[link(name="ImageIO",kind="framework")]
    unsafe extern "C" {
        fn CGImageSourceCreateWithData(data:Ref,options:Ref)->Ref;
        fn CGImageSourceCreateThumbnailAtIndex(source:Ref,index:usize,options:Ref)->Ref;
        static kCGImageSourceThumbnailMaxPixelSize:Ref;
        static kCGImageSourceCreateThumbnailFromImageAlways:Ref;
        static kCGImageSourceCreateThumbnailWithTransform:Ref;
    }
    #[repr(C)]
    struct Rect {x:f64,y:f64,w:f64,h:f64}
    #[link(name="CoreGraphics",kind="framework")]
    unsafe extern "C" {
        fn CGImageGetWidth(image:Ref)->usize;
        fn CGImageGetHeight(image:Ref)->usize;
        fn CGColorSpaceCreateDeviceRGB()->Ref;
        fn CGBitmapContextCreate(data:*mut c_void,width:usize,height:usize,bits:usize,stride:usize,space:Ref,flags:u32)->Ref;
        fn CGContextDrawImage(context:Ref,rect:Rect,image:Ref);
    }

    pub(super) fn thumbnail(bytes:&[u8],extent:i32)->Result<Poster> {
        // The input bytes and dictionary entries outlive the image source and
        // options. Every Create result has a +1 retain released in reverse order.
        unsafe {
            let data = Owned::new(CFDataCreateWithBytesNoCopy(ptr::null(),bytes.as_ptr(),bytes.len() as isize,kCFAllocatorNull))?;
            let source = Owned::new(CGImageSourceCreateWithData(data.0,ptr::null()))?;
            let size = Owned::new(CFNumberCreate(ptr::null(),3,ptr::from_ref(&extent).cast()))?; // kCFNumberSInt32Type
            let keys=[kCGImageSourceThumbnailMaxPixelSize,kCGImageSourceCreateThumbnailFromImageAlways,kCGImageSourceCreateThumbnailWithTransform];
            let values=[size.0,kCFBooleanTrue,kCFBooleanTrue];
            let options = Owned::new(CFDictionaryCreate(ptr::null(),keys.as_ptr(),values.as_ptr(),3,ptr::null(),ptr::null()))?;
            let image = Owned::new(CGImageSourceCreateThumbnailAtIndex(source.0,0,options.0))?;
            let (width,height)=(CGImageGetWidth(image.0),CGImageGetHeight(image.0));
            ensure!(width>0 && height>0 && width.max(height)<=extent as usize,"Invalid thumbnail dimensions.");
            let space=Owned::new(CGColorSpaceCreateDeviceRGB())?;
            let mut pixels=image::RgbaImage::new(width as u32,height as u32);
            // kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst.
            let context=Owned::new(CGBitmapContextCreate(pixels.as_mut_ptr().cast(),width,height,8,width*4,space.0,0x2002))?;
            CGContextDrawImage(context.0,Rect{x:0.,y:0.,w:width as f64,h:height as f64},image.0);
            drop(context);
            Ok(Arc::new(RenderImage::new(vec![image::Frame::new(pixels)])))
        }
    }
}
