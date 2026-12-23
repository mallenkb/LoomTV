use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Cursor, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::SystemTime,
};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

use anyhow::{Context as _, Result, bail, ensure};
use gpui::RenderImage;
use image::{Frame, ImageReader, Limits};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;

#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

fn redirected(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return true;
    }
    metadata.file_type().is_symlink()
}

fn no_follow(options: &mut OpenOptions) {
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
}

pub(crate) fn create_private_directory(path: &Path) -> std::io::Result<()> {
    let mut directory = fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    directory.mode(0o700);
    directory.create(path)
}

fn open_regular_file(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    no_follow(&mut options);
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || redirected(&metadata) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Choose a regular file.",
        ));
    }
    Ok(file)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    #[default]
    Photos,
    Music,
    Audiobooks,
    Books,
    Comics,
}

impl Kind {
    pub(crate) const ALL: [Self; 5] = [
        Self::Photos,
        Self::Music,
        Self::Audiobooks,
        Self::Books,
        Self::Comics,
    ];

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Photos => "Photos",
            Self::Music => "Music",
            Self::Audiobooks => "Audiobooks",
            Self::Books => "Books",
            Self::Comics => "Comics",
        }
    }

    pub(crate) fn singular(self) -> &'static str {
        match self {
            Self::Photos => "photo",
            Self::Music => "track",
            Self::Audiobooks => "audiobook",
            Self::Books => "book",
            Self::Comics => "comic",
        }
    }

    pub(crate) fn formats(self) -> &'static str {
        match self {
            Self::Photos => "JPEG, PNG, WebP",
            Self::Music => "MP3, FLAC, M4A, AAC, OGG, Opus, WAV, AIFF, ALAC, WMA",
            Self::Audiobooks => "M4B and the supported music formats",
            Self::Books => "EPUB, PDF",
            Self::Comics => "CBZ, PDF",
        }
    }

    pub(crate) fn audio(self) -> bool {
        matches!(self, Self::Music | Self::Audiobooks)
    }

    fn recognizes(self, ext: &str) -> bool {
        const AUDIO: &[&str] = &[
            "mp3", "flac", "m4a", "aac", "ogg", "opus", "wav", "aiff", "aif", "alac", "wma",
        ];
        match self {
            Self::Photos => matches!(ext, "jpg" | "jpeg" | "png" | "webp"),
            Self::Music => AUDIO.contains(&ext),
            Self::Audiobooks => ext == "m4b" || AUDIO.contains(&ext),
            Self::Books => matches!(ext, "epub" | "pdf"),
            Self::Comics => matches!(ext, "cbz" | "pdf"),
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Preferences {
    #[serde(default)]
    pub(crate) audio: BTreeMap<PathBuf, u64>,
    #[serde(default)]
    pub(crate) finished: std::collections::BTreeSet<PathBuf>,
    pub(crate) roots: BTreeMap<Kind, Vec<PathBuf>>,
    pub(crate) position: BTreeMap<PathBuf, usize>,
}

fn data_dir() -> Result<PathBuf> {
    Ok(dirs::data_local_dir()
        .context("The local media data directory is unavailable.")?
        .join("LoomTV GPUI")
        .join("media-shelves"))
}

pub(crate) fn preference_key(scope: &str) -> String {
    format!("{:x}", Sha256::digest(scope.as_bytes()))
}

pub(crate) fn read_preferences(key: &str) -> Result<Preferences> {
    let path = data_dir()?.join(format!("{key}.json"));
    let file = match open_regular_file(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Preferences::default());
        }
        Err(error) => return Err(error).context("Could not read local media folders."),
    };
    let mut data = Vec::new();
    file.take(2 * 1024 * 1024 + 1).read_to_end(&mut data)?;
    ensure!(
        data.len() <= 2 * 1024 * 1024,
        "The local media settings file is too large."
    );
    serde_json::from_slice(&data).context("The local media settings could not be read.")
}

pub(crate) fn write_preferences(
    key: &str,
    update: impl FnOnce(&mut Preferences) -> Result<()>,
) -> Result<Preferences> {
    let dir = data_dir()?;
    create_private_directory(&dir)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    options.mode(0o600);
    no_follow(&mut options);
    let lock = options.open(dir.join(format!("{key}.lock")))?;
    ensure!(
        !redirected(&lock.metadata()?),
        "The local media lock points to another file."
    );
    lock.try_lock()
        .context("Another Loom window is saving local media settings. Try again.")?;
    let mut preferences = read_preferences(key)?;
    update(&mut preferences)?;
    let bytes = serde_json::to_vec(&preferences)?;
    ensure!(
        bytes.len() <= 2 * 1024 * 1024,
        "The local media settings file is too large."
    );
    let mut pending = tempfile::NamedTempFile::new_in(&dir)?;
    pending.write_all(&bytes)?;
    pending.as_file().sync_all()?;
    pending.persist(dir.join(format!("{key}.json")))?;
    Ok(preferences)
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct MediaInfo {
    pub(crate) title: String,
    pub(crate) creator: String,
    pub(crate) collection: String,
    pub(crate) duration: f64,
    pub(crate) track: u32,
    pub(crate) disc: u32,
}

#[derive(Clone)]
pub(crate) struct Item {
    pub(crate) path: PathBuf,
    pub(crate) root: Arc<Path>,
    pub(crate) preview: Option<PathBuf>,
    pub(crate) title: String,
    pub(crate) relative_path: String,
    pub(crate) extension: String,
    pub(crate) search: String,
    pub(crate) modified: Option<SystemTime>,
    bytes: u64,
    pub(crate) info: Option<Arc<MediaInfo>>,
}

impl Item {
    pub(crate) fn creator(&self) -> &str {
        self.info.as_ref().map_or("", |t| t.creator.as_str())
    }

    pub(crate) fn collection(&self) -> &str {
        self.info
            .as_ref()
            .map(|t| t.collection.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| self.path.parent()?.file_name()?.to_str())
            .unwrap_or("")
    }

    pub(crate) fn folder(&self) -> bool {
        self.extension.is_empty()
    }

    pub(crate) fn checked_path(&self) -> Result<&Path> {
        self.checked_file(&self.path)
    }

    fn checked_file<'a>(&self, path: &'a Path) -> Result<&'a Path> {
        let metadata =
            fs::symlink_metadata(path).context("The file is unavailable. Refresh the shelf.")?;
        ensure!(
            metadata.is_file()
                && !redirected(&metadata)
                && path.starts_with(&*self.root)
                && path.canonicalize()? == path,
            "The media file moved outside the configured folder."
        );
        Ok(path)
    }
}

fn walk(
    root: &Arc<Path>,
    path: &Path,
    kind: Kind,
    depth: usize,
    directories: &mut usize,
    items: &mut Vec<Item>,
    cancelled: &AtomicBool,
) -> Result<()> {
    *directories += 1;
    ensure!(
        depth <= 64 && *directories <= 50_000,
        "This media folder exceeds the directory limits."
    );
    ensure!(
        path.canonicalize()? == path && path.starts_with(&**root),
        "A media folder changed during the scan."
    );
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let path = entry.path();
        #[cfg(windows)]
        if redirected(&fs::symlink_metadata(&path)?) {
            continue;
        }
        ensure!(!cancelled.load(Ordering::Relaxed), "Scan cancelled.");
        let mut preview = None;
        let mut modified = None;
        let extension = if file_type.is_dir() {
            let start = items.len();
            walk(root, &path, kind, depth + 1, directories, items, cancelled)?;
            if kind != Kind::Photos {
                continue;
            }
            if let Some(best) = items[start..]
                .iter()
                .filter(|i| !i.folder())
                .max_by(|a, b| {
                    a.modified
                        .cmp(&b.modified)
                        .then_with(|| b.title.cmp(&a.title))
                })
            {
                preview = Some(best.path.clone());
                modified = best.modified;
            }
            String::new()
        } else if file_type.is_file() {
            let ext = path
                .extension()
                .and_then(|part| part.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if !kind.recognizes(&ext) {
                continue;
            }
            ext
        } else {
            continue;
        };
        ensure!(
            items.len() < 100_000,
            "This media folder contains too many entries."
        );
        let name = if kind == Kind::Photos {
            path.file_name()
        } else {
            path.file_stem()
        };
        let title = name.unwrap_or_default().to_string_lossy().into_owned();
        let relative_path = path.strip_prefix(&**root)?.to_string_lossy().into_owned();
        let search = format!("{title} {relative_path}").to_lowercase();
        let metadata = if file_type.is_file() {
            entry.metadata().ok()
        } else {
            None
        };
        let bytes = metadata.as_ref().map_or(0, |m| m.len());
        if file_type.is_file() {
            modified = metadata.and_then(|m| m.modified().ok());
        }
        items.push(Item {
            modified,
            bytes,
            info: None,
            path,
            root: root.clone(),
            preview,
            title,
            relative_path,
            extension,
            search,
        });
    }
    Ok(())
}

// Keep one metadata process per scan. The publication parser is shared with the
// desktop host and each audio probe has the same time and output limits.
const READ_METADATA: &str = r#"
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const exec = promisify(execFile);
const parser = import(new URL('../../desktop/src/main/publicationMetadata.ts', pathToFileURL(process.argv[1]))).catch(() => null);
const paths = [path.dirname(process.execPath), process.env.PATH, ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])].filter(Boolean).join(path.delimiter);
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let info = {};
  try {
    const [file, extension] = JSON.parse(line);
    if (await realpath(file) !== file) throw Error();
    if (extension === 'epub' || extension === 'cbz') {
      const module = await parser;
      if (module) {
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK);
        try { if ((await handle.stat()).isFile()) info = await module.readPublicationMetadata(handle, '.' + extension); }
        finally { await handle.close(); }
      }
    } else if (extension !== 'pdf') {
      const { stdout } = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe',
        '-format_whitelist','mp3,flac,mov,ogg,wav,aac,aiff,asf','-show_entries',
        'format=duration:format_tags=title,artist,album_artist,author,album,disc,track', '-of', 'json', file],
        { timeout: 15000, maxBuffer: 262144, windowsHide: true, env: {...process.env, PATH:paths} });
      const format = JSON.parse(stdout).format || {};
      const tags = Object.fromEntries(Object.entries(format.tags || {}).map(([k,v]) => [k.toLowerCase(),String(v).slice(0,2048)]));
      info = { title:tags.title,creator:tags.album_artist || tags.artist || tags.author,collection:tags.album,
        duration:Math.max(0,Number(format.duration) || 0),disc:Math.max(0,parseInt(tags.disc) || 0),track:Math.max(0,parseInt(tags.track) || 0) };
    }
  } catch {}
  process.stdout.write(JSON.stringify(info || {}) + '\n');
}
"#;

struct MetadataReader {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
impl MetadataReader {
    fn new() -> Result<Self> {
        let helper = crate::sidecar::command("publication.mjs")?;
        let script = helper
            .get_args()
            .next()
            .context("Missing publication helper")?;
        let mut child = Command::new(helper.get_program())
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .args(["--input-type=module", "-e", READ_METADATA])
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let input = child.stdin.take().context("Missing metadata input")?;
        let output = BufReader::new(child.stdout.take().context("Missing metadata output")?);
        Ok(Self {
            child,
            input,
            output,
        })
    }
    fn read(&mut self, item: &Item) -> Result<MediaInfo> {
        serde_json::to_writer(&mut self.input, &(item.checked_path()?, &item.extension))?;
        self.input.write_all(b"\n")?;
        self.input.flush()?;
        let mut line = String::new();
        self.output.read_line(&mut line)?;
        Ok(serde_json::from_str(&line)?)
    }
}
impl Drop for MetadataReader {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub(crate) fn scan(
    roots: Vec<PathBuf>,
    kind: Kind,
    cancelled: &AtomicBool,
    previous: &[Item],
) -> (Vec<Item>, Vec<(PathBuf, String)>) {
    let mut items = Vec::new();
    let mut problems = Vec::new();
    for path in roots {
        if cancelled.load(Ordering::Relaxed) {
            break;
        }
        let mut folder_items = Vec::new();
        let root: Arc<Path> = path.into();
        if let Err(error) = walk(&root, &root, kind, 0, &mut 0, &mut folder_items, cancelled) {
            problems.push((root.to_path_buf(), format!("{}: {error}", root.display())));
            continue;
        }
        items.extend(folder_items);
        if items.len() > 100_000 {
            items.truncate(100_000);
            problems.push((
                PathBuf::new(),
                "This shelf was limited to 100,000 entries.".into(),
            ));
            break;
        }
    }
    if kind != Kind::Photos && !cancelled.load(Ordering::Relaxed) {
        let cached: HashMap<_, _> = previous.iter().map(|i| (i.path.as_path(), i)).collect();
        let mut helper = MetadataReader::new().ok();
        for item in &mut items {
            if cancelled.load(Ordering::Relaxed) {
                break;
            }
            item.info = cached
                .get(item.path.as_path())
                .filter(|old| old.modified == item.modified && old.bytes == item.bytes)
                .and_then(|old| old.info.clone())
                .or_else(|| {
                    helper
                        .as_mut()
                        .and_then(|reader| reader.read(item).ok())
                        .map(Arc::new)
                });
            if let Some(tags) = &item.info
                && !tags.title.is_empty()
            {
                item.title.clone_from(&tags.title);
            }
            item.search = format!(
                "{} {} {} {}",
                item.title,
                item.relative_path,
                item.creator(),
                item.collection()
            )
            .to_lowercase();
        }
    }
    for (root, _) in &problems {
        let remaining = 100_000usize.saturating_sub(items.len());
        items.extend(
            previous
                .iter()
                .filter(|i| i.root.as_ref() == root)
                .take(remaining)
                .cloned(),
        );
    }
    items.sort_by_cached_key(|i| {
        let tags = i.info.as_deref();
        (
            !i.folder(),
            if kind == Kind::Photos {
                String::new()
            } else {
                i.collection().to_lowercase()
            },
            tags.map_or(0, |t| t.disc),
            tags.map_or(0, |t| t.track),
            i.title.to_lowercase(),
        )
    });
    (items, problems)
}

pub(crate) enum ChapterBlock {
    Text(String),
    Heading(String),
    Illustration(Arc<RenderImage>, String),
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum EncodedBlock {
    Text { text: String },
    Heading { text: String },
    Image { data: String, alt: String },
}

pub(crate) enum Part {
    Image(Arc<RenderImage>),
    Chapter(Vec<ChapterBlock>),
}

pub(crate) fn decode_image(bytes: &[u8]) -> Result<image::DynamicImage> {
    ensure!(
        bytes.len() <= MAX_IMAGE_BYTES as usize,
        "This image exceeds the file size limit."
    );
    let format = image::guess_format(bytes)?;
    use image::ImageFormat::{Gif, Jpeg, Png, WebP};
    ensure!(
        matches!(format, Gif | Jpeg | Png | WebP),
        "This image format is unsupported."
    );
    let reader = ImageReader::with_format(Cursor::new(bytes), format);
    let (width, height) = reader.into_dimensions()?;
    ensure!(
        width <= 12_000 && height <= 12_000 && u64::from(width) * u64::from(height) <= 40_000_000,
        "This image exceeds the pixel size limit."
    );
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    limits.max_alloc = Some(192 * 1024 * 1024);
    reader.limits(limits);
    Ok(reader.decode()?)
}

pub(crate) fn render_image(
    decoded: image::DynamicImage,
    max_width: u32,
    max_height: u32,
) -> Arc<RenderImage> {
    let mut pixels = if decoded.width() > max_width || decoded.height() > max_height {
        decoded.thumbnail(max_width, max_height)
    } else {
        decoded
    }
    .into_rgba8();
    for pixel in pixels.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Arc::new(RenderImage::new(vec![Frame::new(pixels)]))
}

pub(crate) fn read_image_file(path: &Path) -> Result<Vec<u8>> {
    let file = open_regular_file(path)?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && metadata.len() <= MAX_IMAGE_BYTES,
        "This image exceeds the file size limit or is unavailable."
    );
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= MAX_IMAGE_BYTES as usize,
        "This image exceeds the file size limit."
    );
    Ok(bytes)
}

pub(crate) fn thumbnail(item: &Item) -> Result<Arc<RenderImage>> {
    let path = if item.folder() {
        item.preview.as_deref().context("Empty folder")?
    } else {
        &item.path
    };
    let bytes = read_image_file(item.checked_file(path)?)?;
    Ok(render_image(decode_image(&bytes)?, 320, 320))
}

pub(crate) fn photo(item: &Item) -> Result<Part> {
    let bytes = read_image_file(item.checked_path()?)?;
    Ok(Part::Image(render_image(decode_image(&bytes)?, 2400, 2400)))
}

fn publication(command: &str, item: &Item, index: usize) -> Result<Vec<u8>> {
    let path = item.checked_path()?;
    let output = crate::sidecar::command("publication.mjs")?
        .arg(command)
        .arg(&item.extension)
        .arg(path)
        .arg(index.to_string())
        .output()
        .context("Could not start the publication reader.")?;
    if !output.status.success() {
        bail!(
            "{}",
            String::from_utf8_lossy(&output.stderr)
                .trim()
                .chars()
                .take(500)
                .collect::<String>()
        );
    }
    Ok(output.stdout)
}

pub(crate) fn publication_parts(item: &Item) -> Result<usize> {
    #[derive(Deserialize)]
    struct Description {
        count: usize,
    }
    let description: Description = serde_json::from_slice(&publication("describe", item, 0)?)?;
    ensure!(
        (1..=50_000).contains(&description.count),
        "This publication has no readable pages."
    );
    Ok(description.count)
}

pub(crate) fn publication_part(item: &Item, index: usize) -> Result<Part> {
    let bytes = publication("part", item, index)?;
    if item.extension == "epub" {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let encoded: Vec<EncodedBlock> = serde_json::from_slice(&bytes)?;
        let mut blocks = Vec::new();
        for block in encoded {
            match block {
                EncodedBlock::Text { text } => blocks.push(ChapterBlock::Text(text)),
                EncodedBlock::Heading { text } => blocks.push(ChapterBlock::Heading(text)),
                EncodedBlock::Image { data, alt } => {
                    if let Some(image) = STANDARD
                        .decode(data)
                        .ok()
                        .and_then(|bytes| decode_image(&bytes).ok())
                    {
                        blocks.push(ChapterBlock::Illustration(
                            render_image(image, 900, 900),
                            alt,
                        ));
                    } else if !alt.is_empty() {
                        blocks.push(ChapterBlock::Text(alt));
                    }
                }
            }
        }
        ensure!(
            !blocks.is_empty(),
            "This chapter contains no readable text or images."
        );
        Ok(Part::Chapter(blocks))
    } else {
        Ok(Part::Image(render_image(decode_image(&bytes)?, 2400, 2400)))
    }
}
