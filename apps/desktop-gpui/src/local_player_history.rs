use super::vlc::{Phase, State};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, UNIX_EPOCH},
};
use tempfile::NamedTempFile;

fn data_dir() -> Option<PathBuf> {
    dirs::config_dir().map(|base| base.join("LoomTV GPUI").join("player"))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let mut staged = NamedTempFile::new_in(parent)?;
    staged.write_all(bytes)?;
    staged.persist(path)?;
    Ok(())
}

// Records identify the file version without writing media paths or names.
pub(super) struct Resume {
    record: PathBuf,
    pub position: i64,
    saved: Option<i64>,
    last_write: Instant,
}

impl Resume {
    pub fn for_file(path: &Path) -> Option<Self> {
        let path = fs::canonicalize(path).ok()?;
        let metadata = fs::metadata(&path).ok()?;
        let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        let mut hash = Sha256::new();
        hash.update(path.as_os_str().as_encoded_bytes());
        hash.update(metadata.len().to_le_bytes());
        hash.update(modified.as_nanos().to_le_bytes());
        let record = data_dir()?
            .join("resume")
            .join(format!("{:x}", hash.finalize()));
        let position = fs::File::open(&record)
            .ok()
            .and_then(|f| {
                let mut value = String::new();
                f.take(32).read_to_string(&mut value).ok()?;
                value.parse::<i64>().ok()
            })
            .unwrap_or(0)
            .max(0);
        Some(Self {
            record,
            position,
            saved: Some(position),
            last_write: Instant::now(),
        })
    }

    pub fn update(&mut self, state: &State) {
        if state.phase == Phase::Ended {
            self.position = 0;
        } else if state.duration > 0 && matches!(state.phase, Phase::Playing | Phase::Paused) {
            self.position = if state.time < 5_000 || state.time >= state.duration - 5_000 {
                0
            } else {
                state.time
            };
        } else {
            return;
        }
        if state.phase != Phase::Playing || self.last_write.elapsed() >= Duration::from_secs(10) {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.saved == Some(self.position) {
            return;
        }
        let result = if self.position == 0 {
            match fs::remove_file(&self.record) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                result => result,
            }
        } else {
            atomic_write(&self.record, self.position.to_string().as_bytes())
        };
        if result.is_ok() {
            self.saved = Some(self.position);
        }
        self.last_write = Instant::now();
    }
}
impl Drop for Resume {
    fn drop(&mut self) {
        self.flush();
    }
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub(super) enum Captions {
    #[default]
    Standard,
    Large,
    HighContrast,
}

impl Captions {
    pub fn load() -> Self {
        data_dir()
            .and_then(|dir| fs::File::open(dir.join("captions.json")).ok())
            .and_then(|f| serde_json::from_reader(f.take(1024)).ok())
            .unwrap_or_default()
    }
    pub fn next(self) -> Self {
        match self {
            Self::Standard => Self::Large,
            Self::Large => Self::HighContrast,
            Self::HighContrast => Self::Standard,
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Standard => "Standard",
            Self::Large => "Large",
            Self::HighContrast => "High contrast",
        }
    }
    pub fn save(self) -> anyhow::Result<()> {
        let dir =
            data_dir().ok_or_else(|| anyhow::anyhow!("Could not locate player preferences."))?;
        Ok(atomic_write(
            &dir.join("captions.json"),
            &serde_json::to_vec(&self)?,
        )?)
    }
}
