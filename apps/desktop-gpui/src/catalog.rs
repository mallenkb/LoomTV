use serde::{Deserialize, Deserializer};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Title {
    pub id: String,
    pub title: String,
    pub kind: String,
    #[serde(default, deserialize_with = "optional_integer")]
    pub year: Option<i32>,
    pub series_id: Option<String>,
    #[serde(default, deserialize_with = "optional_integer")]
    pub season: Option<i32>,
    #[serde(default, deserialize_with = "optional_integer")]
    pub episode: Option<i32>,
    pub anime: bool,
    pub available: bool,
    #[serde(default)]
    pub matched: bool,
    pub has_artwork: Option<bool>,
    pub saved: bool,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub watched: bool,
    #[serde(default)]
    pub completed: bool,
    pub resume: f64,
    pub watch_position: Option<f64>,
    pub summary: Option<String>,
    #[serde(default)]
    pub genres: Vec<String>,
    pub duration: Option<f64>,
    pub local_metadata: Option<LocalMetadata>,
    pub rating: Option<f64>,
    pub created_at: Option<f64>,
    pub imdb_rating: Option<f64>,
    pub format: Option<String>,
    pub content_rating: Option<String>,
    pub season_count: Option<usize>,
    pub new_badge: Option<String>,
    pub badge_time: Option<f64>,
    pub list_order: Option<usize>,
    pub library_order: Option<usize>,
    #[serde(default)]
    pub logo_sources: Vec<String>,
    #[serde(default)]
    pub desktop_artwork: bool,
    #[serde(default)]
    pub poster_sources: Vec<String>,
    #[serde(default)]
    pub backdrop_sources: Vec<String>,
    pub progress_updated_at: Option<f64>,
    pub can_save: Option<bool>,
    #[serde(default)]
    pub can_edit_metadata: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalMetadata {
    #[serde(default, deserialize_with = "optional_integer")]
    pub width: Option<i32>,
    #[serde(default, deserialize_with = "optional_integer")]
    pub height: Option<i32>,
    pub duration_seconds: Option<f64>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub audio_tracks: Option<usize>,
}

fn optional_integer<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<i32>, D::Error> {
    let value = Option::<serde_json::Number>::deserialize(deserializer)?;
    Ok(value.and_then(|value| i32::try_from(value.as_i64()?).ok()))
}

impl Title {
    pub fn kind_label(&self) -> &'static str {
        match self.kind.as_str() {
            "movie" => "Movie",
            "series" => "Series",
            "episode" => "Episode",
            "audio" => "Audio",
            "photo" | "image" => "Photo",
            _ => "Video",
        }
    }

    pub fn season_number(&self) -> i32 {
        self.season.unwrap_or(1)
    }

    pub fn metadata(&self, series_title: Option<&str>) -> String {
        let mut parts = Vec::with_capacity(5);
        if self.kind == "episode" {
            if let Some(series_title) = series_title {
                parts.push(series_title.to_owned());
            }
            parts.push(match self.episode {
                Some(episode) => format!("S{} E{episode}", self.season_number()),
                None => format!("Season {}", self.season_number()),
            });
        } else {
            parts.push(self.kind_label().into());
        }
        if let Some(year) = self.year {
            parts.push(year.to_string());
        }
        if let Some(rating) = self.rating.filter(|rating| *rating > 0. && *rating <= 10.) {
            parts.push(format!("★ {rating:.1}"));
        }
        if self.anime {
            parts.push("Anime".into());
        }
        if !self.available {
            parts.push("Source unavailable".into());
        }
        parts.join("  ·  ")
    }

    pub fn play_label(&self) -> &'static str {
        if self.resume > 0.0 { "Resume" } else { "Play" }
    }

    pub fn progress(&self) -> f32 {
        self.duration
            .filter(|duration| *duration > 0.0)
            .map_or(0.0, |duration| (self.resume / duration).clamp(0.0, 1.0)) as f32
    }

    pub fn resume_time(&self) -> String {
        let seconds = self.resume as u64;
        let hours = seconds / 3600;
        let minutes = seconds / 60 % 60;
        let seconds = seconds % 60;
        if hours == 0 {
            format!("{minutes}:{seconds:02}")
        } else {
            format!("{hours}:{minutes:02}:{seconds:02}")
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Section {
    Home,
    Health,
    All,
    Continue,
    Movies,
    Series,
    Anime,
    Other,
    List,
}

impl Section {
    pub fn label(self) -> &'static str {
        match self {
            Self::Home => "Home",
            Self::Health => "Library health",
            Self::All => "Library",
            Self::Continue => "Continue watching",
            Self::Movies => "Movies",
            Self::Series => "TV Shows",
            Self::Anime => "Anime",
            Self::Other => "Other",
            Self::List => "My List",
        }
    }

    pub fn empty_message(self) -> &'static str {
        match self {
            Self::Home | Self::All => "No titles in this library yet.",
            Self::Continue => "Titles you start watching appear here.",
            Self::Movies => "No movies in this library.",
            Self::Series => "No series in this library.",
            Self::Anime => "No anime in this library.",
            Self::Other => "No other media in this library.",
            Self::Health => "No catalog issues found.",
            Self::List => "Add titles to your watchlist from their details.",
        }
    }

    pub fn includes(self, title: &Title, grouped_episode: bool, searching: bool) -> bool {
        match self {
            Self::Health => true,
            Self::Home | Self::All => !grouped_episode || searching,
            Self::Movies => title.kind == "movie" && !title.anime,
            Self::Series => !title.anime && (title.kind == "series" || (searching && grouped_episode)),
            Self::Anime => title.anime && (matches!(title.kind.as_str(), "series" | "movie") || searching),
            Self::Other => !matches!(title.kind.as_str(), "movie" | "series") && !grouped_episode,
            Self::Continue => !title.watched && title.resume > 0.0,
            Self::List => title.saved || title.favorite,
        }
    }
}
