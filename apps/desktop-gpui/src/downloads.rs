use crate::ui::ScrollAxisExt as _;
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context as _, Result, anyhow, bail, ensure};
use gpui::{
    Context, Div, ElementId, EventEmitter, FocusHandle, FontWeight, KeyDownEvent, Render,
    SharedString, Stateful, Window, div, prelude::*, px, relative,
};
use reqwest::{
    StatusCode,
    header::{ACCEPT_ENCODING, AUTHORIZATION, CONTENT_RANGE, HeaderValue, RANGE},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::{settings, theme};

const BLOCK: u64 = 4 * 1024 * 1024;
const MAX_ACTIVE: usize = 3;
static REQUEST: AtomicU64 = AtomicU64::new(1);

pub enum DownloadsAction {
    Back,
    Open { path: PathBuf, lease_id: String },
    Request { request: u64, media_id: String },
    Refresh,
    Revoke { lease_id: String },
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemoteLease {
    id: String,
    media_id: String,
    size_bytes: u64,
    expires_at: u64,
    revoked_at: Option<u64>,
}

#[derive(Deserialize)]
struct Credential {
    id: String,
    secret: String,
    scheme: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadLease {
    #[serde(flatten)]
    detail: RemoteLease,
    content_url: String,
    allow_ranges: bool,
    credential: Credential,
}

#[derive(Deserialize, Serialize)]
struct CopyEntry {
    title: String,
    detail: RemoteLease,
    #[serde(default)]
    media_id: String,
}

struct Job {
    title: String,
    media_id: String,
    lease_id: Option<String>,
    bytes: u64,
    total: u64,
    cancel: Arc<AtomicBool>,
}

pub struct Downloads {
    server: Url,
    directory: Option<PathBuf>,
    copies: Vec<CopyEntry>,
    remote: Vec<RemoteLease>,
    jobs: BTreeMap<u64, Job>,
    copy_index: HashMap<String, usize>,
    lease_index: HashMap<String, usize>,
    loading_copies: bool,
    verified_list: bool,
    labels: HashMap<String, String>,
    focus: FocusHandle,
    status: String,
    confirm_remove: Option<String>,
    loaded: bool,
}

impl EventEmitter<DownloadsAction> for Downloads {}

impl Downloads {
    pub fn new(scope: String, origin: Url, cx: &mut Context<Self>) -> Self {
        let directory = (!scope.is_empty())
            .then(|| scoped_directory(&scope))
            .flatten();
        Self {
            server: origin,
            directory,
            copies: Vec::new(),
            remote: Vec::new(),
            jobs: BTreeMap::new(),
            copy_index: HashMap::new(),
            lease_index: HashMap::new(),
            loading_copies: false,
            verified_list: false,
            labels: HashMap::new(),
            focus: cx.focus_handle(),
            status: String::new(),
            confirm_remove: None,
            loaded: false,
        }
    }

    pub fn focus(&self, window: &mut Window) {
        self.focus.focus(window);
    }

    pub fn set_catalog(&mut self, items: Vec<(String, String)>, cx: &mut Context<Self>) {
        self.labels = items.into_iter().collect();
        for job in self.jobs.values() {
            if !self.labels.contains_key(&job.media_id) {
                job.cancel.store(true, Ordering::Release);
            }
        }
        cx.notify();
    }

    pub fn activate(&mut self, cx: &mut Context<Self>) {
        if !self.loaded {
            self.loaded = true;
            if let Some(path) = &self.directory {
                self.loading_copies = true;
                let path = path.clone();
                let job = cx.background_executor().spawn(async move { copies(&path) });
                cx.spawn(async move |this, cx| {
                    let result = job.await;
                    let _ = this.update(cx, |this, cx| {
                        this.loading_copies = false;
                        match result {
                            Ok(entries) => {
                                for entry in entries {
                                    this.insert_copy(entry);
                                }
                                this.apply_revocations();
                            }
                            Err(_) => this.status = "Saved copies could not be loaded.".into(),
                        }
                        cx.notify();
                    });
                })
                .detach();
            }
        }
        cx.emit(DownloadsAction::Refresh);
        cx.notify();
    }

    pub fn begin(&mut self, media_id: String, title: String, cx: &mut Context<Self>) {
        if !self.labels.contains_key(&media_id) {
            self.status = "This title is unavailable for the active profile.".into();
        } else if self.directory.is_none() {
            self.status = "Private download storage is unavailable.".into();
        } else if self.jobs.values().any(|job| job.media_id == media_id) {
            self.status = "This title already has a download in progress.".into();
        } else if self
            .copies
            .iter()
            .any(|copy| copy.detail.media_id == media_id && self.can_open(copy))
        {
            self.status = "This title already has an offline copy.".into();
        } else if self.jobs.len() >= MAX_ACTIVE {
            self.status =
                "Wait for a download to finish or cancel one before starting another.".into();
        } else {
            let request = REQUEST.fetch_add(1, Ordering::Relaxed);
            self.jobs.insert(
                request,
                Job {
                    title,
                    media_id: media_id.clone(),
                    lease_id: None,
                    bytes: 0,
                    total: 0,
                    cancel: Arc::new(AtomicBool::new(false)),
                },
            );
            self.status.clear();
            cx.emit(DownloadsAction::Request { request, media_id });
        }
        cx.notify();
    }

    pub fn request_failed(&mut self, request: u64, error: String, cx: &mut Context<Self>) {
        if self.jobs.remove(&request).is_some() {
            self.status = error;
            cx.notify();
        }
    }

    pub fn accept_lease(&mut self, request: u64, lease: DownloadLease, cx: &mut Context<Self>) {
        let id = lease.detail.id.clone();
        let Some(job) = self.jobs.get_mut(&request) else {
            if valid_id(&id) {
                cx.emit(DownloadsAction::Revoke { lease_id: id });
            }
            return;
        };
        if job.lease_id.is_some() {
            return;
        }
        // The server can return the canonical source ID in place of a catalog
        // alias. The bridge binds this request to the original media selection.
        let prepared = self.directory.clone().and_then(|path| {
            content_request(&self.server, &lease)
                .ok()
                .map(|(url, header)| (path, url, header))
        });
        let Some((directory, url, header)) = prepared else {
            self.request_failed(
                request,
                "The server returned an invalid download lease.".into(),
                cx,
            );
            if valid_id(&id) {
                cx.emit(DownloadsAction::Revoke { lease_id: id });
            }
            return;
        };
        job.total = lease.detail.size_bytes;
        job.lease_id = Some(id);
        let cancel = job.cancel.clone();
        let title = job.title.clone();
        let media_id = job.media_id.clone();
        let active_lease = lease.detail.clone();
        let (progress, updates) = async_channel::bounded(4);
        let work = cx.background_executor().spawn(async move {
            transfer(
                directory,
                CopyEntry {
                    title,
                    detail: lease.detail,
                    media_id,
                },
                url,
                header,
                cancel,
                &progress,
            )
        });
        cx.spawn(async move |this, cx| {
            while let Ok(bytes) = updates.recv().await {
                if this
                    .update(cx, |this, cx| {
                        if let Some(job) = this.jobs.get_mut(&request) {
                            job.bytes = bytes;
                            cx.notify();
                        }
                    })
                    .is_err()
                {
                    return;
                }
            }
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                if let Some(job) = this.jobs.remove(&request) {
                    if let Ok(entry) = result {
                        this.status = "Offline copy saved.".into();
                        this.insert_copy(entry);
                        if !this.lease_index.contains_key(&active_lease.id) {
                            this.lease_index
                                .insert(active_lease.id.clone(), this.remote.len());
                            this.remote.push(active_lease);
                        }
                        this.apply_revocations();
                    } else {
                        this.status = if job.cancel.load(Ordering::Acquire) {
                            "Download cancelled."
                        } else {
                            "Could not finish the download."
                        }
                        .into();
                        if let Some(lease_id) = job.lease_id {
                            cx.emit(DownloadsAction::Revoke { lease_id });
                        }
                    }
                    cx.emit(DownloadsAction::Refresh);
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn insert_copy(&mut self, entry: CopyEntry) {
        if let std::collections::hash_map::Entry::Vacant(slot) =
            self.copy_index.entry(entry.detail.id.clone())
        {
            slot.insert(self.copies.len());
            self.copies.push(entry);
        }
    }
    pub fn receive_list(&mut self, leases: Vec<RemoteLease>, cx: &mut Context<Self>) {
        self.remote = leases
            .into_iter()
            .filter(|lease| valid_id(&lease.id))
            .collect();
        self.verified_list = true;
        self.lease_index = self
            .remote
            .iter()
            .enumerate()
            .map(|(i, r)| (r.id.clone(), i))
            .collect();
        self.apply_revocations();
        cx.notify();
    }

    pub fn revoke_result(
        &mut self,
        lease_id: String,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if let Some(error) = error {
            self.status = error;
        } else {
            if let Some(lease) = self.remote.iter_mut().find(|lease| lease.id == lease_id) {
                lease.revoked_at = Some(now());
            }
            self.revoke_copy(&lease_id);
            for job in self.jobs.values() {
                if job.lease_id.as_deref() == Some(lease_id.as_str()) {
                    job.cancel.store(true, Ordering::Release);
                }
            }
            cx.emit(DownloadsAction::Refresh);
        }
        cx.notify();
    }

    fn apply_revocations(&mut self) {
        let revoked: Vec<_> = self
            .remote
            .iter()
            .filter(|lease| lease.revoked_at.is_some())
            .map(|lease| lease.id.clone())
            .collect();
        for id in revoked {
            self.revoke_copy(&id);
        }
    }

    fn revoke_copy(&mut self, id: &str) {
        if let Some(copy) = self
            .copies
            .iter_mut()
            .find(|entry| entry.detail.id == id && entry.detail.revoked_at.is_none())
        {
            copy.detail.revoked_at = Some(now());
            if let Some(directory) = &self.directory {
                let path = directory.join(id);
                if fs::symlink_metadata(&path).is_ok_and(|stat| stat.is_dir()) {
                    let marker = path.join("revoked");
                    let _ = OpenOptions::new().write(true).create_new(true).open(marker);
                }
            }
        }
    }

    pub fn remaining_time(&self, id: &str) -> Option<Duration> {
        let entry = self.copies.get(*self.copy_index.get(id)?)?;
        if entry.detail.revoked_at.is_some() || !self.labels.contains_key(&entry.media_id) {
            return None;
        }
        let remote = self.remote.get(*self.lease_index.get(id)?)?;
        if remote.media_id != entry.detail.media_id || remote.revoked_at.is_some() {
            return None;
        }
        let millis = entry
            .detail
            .expires_at
            .min(remote.expires_at)
            .saturating_sub(now());
        (millis > 0).then(|| Duration::from_millis(millis))
    }

    fn can_open(&self, entry: &CopyEntry) -> bool {
        self.remaining_time(&entry.detail.id).is_some()
    }

    fn open(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(entry) = self.copies.iter().find(|entry| entry.detail.id == id) else {
            return;
        };
        let Some(path) = self
            .directory
            .as_ref()
            .map(|directory| directory.join(id).join("media"))
        else {
            return;
        };
        if self.can_open(entry) && file_is_valid(&path, entry.detail.size_bytes) {
            cx.emit(DownloadsAction::Open {
                path,
                lease_id: id.to_owned(),
            });
        } else {
            self.status = "This offline copy is no longer available.".into();
            cx.notify();
        }
    }

    fn cancel(&mut self, request: u64, cx: &mut Context<Self>) {
        if let Some(job) = self.jobs.get(&request) {
            job.cancel.store(true, Ordering::Release);
            if job.lease_id.is_none() {
                self.jobs.remove(&request);
                self.status = "Download cancelled.".into();
            } else {
                self.status = "Cancelling download…".into();
            }
            cx.notify();
        }
    }

    fn remove(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.confirm_remove.as_deref() != Some(id) {
            self.confirm_remove = Some(id.into());
        } else if let Some(directory) = &self.directory {
            let path = directory.join(id);
            match remove_copy(&path) {
                Ok(()) => {
                    self.copies.retain(|entry| entry.detail.id != id);
                    self.copy_index = self
                        .copies
                        .iter()
                        .enumerate()
                        .map(|(i, r)| (r.detail.id.clone(), i))
                        .collect();
                    self.confirm_remove = None;
                    self.status = "Offline copy removed.".into();
                }
                Err(_) => self.status = "The offline copy could not be removed.".into(),
            }
        }
        cx.notify();
    }

    fn active_job(&self, request: u64, job: &Job, index: usize, cx: &mut Context<Self>) -> Div {
        let caption = if job.total == 0 {
            "Requesting a download lease…".into()
        } else {
            format!("{} of {}", byte_label(job.bytes), byte_label(job.total))
        };
        panel()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(
                                div()
                                    .truncate()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(job.title.clone()),
                            )
                            .child(muted(caption)),
                    )
                    .child(
                        control(("cancel-download", index), "Cancel")
                            .on_click(cx.listener(move |this, _, _, cx| this.cancel(request, cx))),
                    ),
            )
            .when(job.total > 0, |this| {
                this.child(
                    div()
                        .h(px(3.))
                        .w_full()
                        .rounded_full()
                        .overflow_hidden()
                        .bg(theme::surface_3())
                        .child(
                            div()
                                .h_full()
                                .w(relative(
                                    (job.bytes as f32 / job.total as f32).clamp(0., 1.),
                                ))
                                .bg(theme::accent()),
                        ),
                )
            })
    }

    fn offline_copy(&self, entry: &CopyEntry, index: usize, cx: &mut Context<Self>) -> Div {
        let open = entry.detail.id.clone();
        let remove = open.clone();
        let revoke = open.clone();
        let confirming = self.confirm_remove.as_ref() == Some(&remove);
        let can_open = self.can_open(entry);
        panel().child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(
                            div()
                                .truncate()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(entry.title.clone()),
                        )
                        .child(muted(if can_open {
                            format!(
                                "{} saved on this device",
                                byte_label(entry.detail.size_bytes)
                            )
                        } else if entry.detail.revoked_at.is_some() {
                            "Lease revoked".into()
                        } else if entry.detail.expires_at <= now() {
                            "Lease expired".into()
                        } else if !self.labels.contains_key(&entry.media_id) {
                            "Title unavailable for this profile".into()
                        } else {
                            "Waiting for lease verification".into()
                        })),
                )
                .when(can_open, |this| {
                    this.child(
                        control(("open-copy", index), "Play offline copy")
                            .on_click(cx.listener(move |this, _, _, cx| this.open(&open, cx))),
                    )
                    .child(
                        control(("revoke-copy", index), "Revoke lease").on_click(cx.listener(
                            move |_, _, _, cx| {
                                cx.emit(DownloadsAction::Revoke {
                                    lease_id: revoke.clone(),
                                })
                            },
                        )),
                    )
                })
                .child(
                    control(
                        ("remove-copy", index),
                        if confirming {
                            "Confirm removal"
                        } else {
                            "Remove copy"
                        },
                    )
                    .on_click(cx.listener(move |this, _, _, cx| this.remove(&remove, cx))),
                )
                .when(confirming, |this| {
                    this.child(
                        control(("keep-copy", index), "Cancel").on_click(cx.listener(
                            |this, _, _, cx| {
                                this.confirm_remove = None;
                                cx.notify();
                            },
                        )),
                    )
                }),
        )
    }

    fn server_lease(&self, lease: &RemoteLease, index: usize, cx: &mut Context<Self>) -> Div {
        let id = lease.id.clone();
        let title = self
            .labels
            .get(&lease.media_id)
            .map(String::as_str)
            .unwrap_or("Download lease");
        panel().child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(
                            div()
                                .truncate()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(title.to_owned()),
                        )
                        .child(muted(format!("{} reserved", byte_label(lease.size_bytes)))),
                )
                .child(
                    control(("revoke-server", index), "Revoke lease").on_click(cx.listener(
                        move |_, _, _, cx| {
                            cx.emit(DownloadsAction::Revoke {
                                lease_id: id.clone(),
                            })
                        },
                    )),
                ),
        )
    }
}

impl Drop for Downloads {
    fn drop(&mut self) {
        for job in self.jobs.values() {
            job.cancel.store(true, Ordering::Release);
        }
    }
}

impl Render for Downloads {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let clock = now();
        let leases = self.remote.iter().enumerate().filter(|(_, lease)| {
            lease.revoked_at.is_none()
                && lease.expires_at > clock
                && !self.copy_index.contains_key(&lease.id)
                && !self
                    .jobs
                    .values()
                    .any(|job| job.lease_id.as_deref() == Some(&lease.id))
        });
        let mut leases = leases.peekable();
        let has_leases = leases.peek().is_some();
        let mut body=settings::stack().child(div().flex().flex_wrap().items_center().gap_3()
            .child(settings::labels("Downloads","Offline copies are available until their lease expires, while this profile stays unlocked."))
            .child(control("downloads-back","Back to library").on_click(cx.listener(|_,_,_,cx|cx.emit(DownloadsAction::Back))))
            .child(control("refresh-downloads","Refresh leases").on_click(cx.listener(|_,_,_,cx|cx.emit(DownloadsAction::Refresh)))));
        if !self.status.is_empty() {
            body = body.child(settings::card().child(settings::row().child(self.status.clone())));
        }
        if !self.jobs.is_empty() {
            body = body.child(settings::group(
                "DOWNLOADING",
                settings::card().children(
                    self.jobs
                        .iter()
                        .enumerate()
                        .map(|(index, (request, job))| self.active_job(*request, job, index, cx)),
                ),
            ));
        }
        if !self.copies.is_empty() {
            body = body.child(settings::group(
                "ON THIS DEVICE",
                settings::card().children(
                    self.copies
                        .iter()
                        .enumerate()
                        .map(|(index, entry)| self.offline_copy(entry, index, cx)),
                ),
            ));
        }
        if has_leases {
            body = body.child(settings::group(
                "SERVER LEASES",
                settings::card()
                    .children(leases.map(|(index, lease)| self.server_lease(lease, index, cx))),
            ));
        }
        if self.jobs.is_empty() && self.copies.is_empty() && !has_leases {
            let label = if self.loading_copies {
                "Loading saved copies…"
            } else if !self.verified_list {
                "Checking server leases…"
            } else {
                "No downloads yet."
            };
            body = body.child(
                settings::card().child(settings::row().justify_center().child(muted(label))),
            );
        }
        let inset = (window.viewport_size().width * 0.026).clamp(px(32.), px(56.));
        div()
            .id("offline-downloads")
            .track_focus(&self.focus)
            .tab_group()
            .size_full()
            .min_h_0()
            .overflow_y_scroll().restrict_scroll_axis()
            .on_key_down(cx.listener(|_, e: &KeyDownEvent, w, cx| {
                match e.keystroke.key.as_str() {
                    "tab" if e.keystroke.modifiers.shift => w.focus_prev(),
                    "tab" => w.focus_next(),
                    "escape" => cx.emit(DownloadsAction::Back),
                    _ => return,
                }
                cx.stop_propagation()
            }))
            .child(
                div()
                    .w_full()
                    .max_w(px(1440.))
                    .mx_auto()
                    .px(inset * 2.)
                    .pt(px(88.))
                    .pb(px(64.))
                    .child(body),
            )
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

fn scoped_directory(scope: &str) -> Option<PathBuf> {
    let scope = format!("{:x}", Sha256::digest(scope));
    Some(
        dirs::config_dir()?
            .join("LoomTV GPUI Client")
            .join("downloads")
            .join(scope),
    )
}

fn content_request(origin: &Url, lease: &DownloadLease) -> Result<(Url, HeaderValue)> {
    let id = &lease.detail.id;
    ensure!(
        valid_id(id) && lease.credential.id == *id,
        "Invalid lease ID"
    );
    ensure!(
        lease.detail.revoked_at.is_none()
            && lease.detail.expires_at > now()
            && lease.detail.size_bytes > 0,
        "Lease expired or revoked"
    );
    ensure!(
        lease.allow_ranges && lease.credential.scheme == "LoomDownload",
        "Invalid download capability"
    );
    let secret = &lease.credential.secret;
    ensure!(
        (32..=256).contains(&secret.len())
            && secret
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || b"_-".contains(&ch)),
        "Invalid lease credential"
    );
    let path = format!("/api/v1/downloads/{id}/content");
    ensure!(lease.content_url == path, "Invalid download route");
    let url = origin.join(&path)?;
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))),
        "Invalid download origin"
    );
    let mut header = HeaderValue::from_str(&format!("LoomDownload {id}.{secret}"))?;
    header.set_sensitive(true);
    Ok((url, header))
}

fn mkdir(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    ensure!(
        fs::symlink_metadata(path)?.is_dir(),
        "Unsafe download directory"
    );
    Ok(())
}

fn file_is_valid(file: &Path, length: u64) -> bool {
    fs::symlink_metadata(file).is_ok_and(|stat| stat.is_file() && stat.len() == length)
}

fn copies(path: &Path) -> Result<Vec<CopyEntry>> {
    mkdir(path)?;
    let mut entries = Vec::new();
    for record in fs::read_dir(path)?.filter_map(|entry| entry.ok()) {
        if !record.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let id = record.file_name().to_string_lossy().into_owned();
        if !valid_id(&id) {
            continue;
        }
        let folder = record.path();
        let manifest = folder.join("entry.json");
        if !fs::symlink_metadata(&manifest)
            .is_ok_and(|stat| stat.is_file() && stat.len() <= 16 * 1024)
        {
            continue;
        }
        let Some(mut entry) = fs::read(&manifest)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<CopyEntry>(&bytes).ok())
        else {
            continue;
        };
        if entry.detail.id == id && file_is_valid(&folder.join("media"), entry.detail.size_bytes) {
            if entry.media_id.is_empty() {
                entry.media_id = entry.detail.media_id.clone();
            }
            if fs::symlink_metadata(folder.join("revoked")).is_ok() {
                entry.detail.revoked_at = Some(now());
            }
            entries.push(entry);
        }
    }
    entries.sort_by(|left, right| left.title.cmp(&right.title));
    Ok(entries)
}

fn remove_copy(path: &Path) -> Result<()> {
    if path.exists() {
        ensure!(fs::symlink_metadata(path)?.is_dir(), "Unsafe download path");
        for name in ["media", "entry.json", "revoked"] {
            if let Err(error) = fs::remove_file(path.join(name))
                && error.kind() != std::io::ErrorKind::NotFound
            {
                return Err(error.into());
            }
        }
        fs::remove_dir(path)?;
    }
    Ok(())
}

struct Temporary(Option<PathBuf>);

impl Drop for Temporary {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = remove_copy(&path);
        }
    }
}

fn transfer(
    directory: PathBuf,
    entry: CopyEntry,
    url: Url,
    authorization: HeaderValue,
    cancel: Arc<AtomicBool>,
    progress: &async_channel::Sender<u64>,
) -> Result<CopyEntry> {
    let current = || !cancel.load(Ordering::Acquire) && now() < entry.detail.expires_at;
    ensure!(current(), "Download cancelled");
    mkdir(&directory)?;
    let temp = directory.join(format!(".{}", entry.detail.id));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&temp)?;
    let mut cleanup = Temporary(Some(temp.clone()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(temp.join("media"))?;
    let client = crate::live_tls::client_builder(&url)?
        .no_proxy()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|_| anyhow!("Could not initialize the download"))?;
    let length = entry.detail.size_bytes;
    let mut offset = 0;
    let mut buffer = [0; 64 * 1024];
    let mut last = std::time::Instant::now();
    while offset < length {
        ensure!(current(), "Download cancelled");
        let end = (length - offset).min(BLOCK) + offset - 1;
        let mut response = client
            .get(url.clone())
            .header(AUTHORIZATION, authorization.clone())
            .header(RANGE, format!("bytes={offset}-{end}"))
            .header(ACCEPT_ENCODING, "identity")
            .send()
            .map_err(|_| anyhow!("Download connection failed"))?;
        let range = format!("bytes {offset}-{end}/{length}");
        let expected = end - offset + 1;
        if response.status() != StatusCode::PARTIAL_CONTENT
            || response.content_length() != Some(expected)
            || response
                .headers()
                .get(CONTENT_RANGE)
                .map(HeaderValue::as_bytes)
                != Some(range.as_bytes())
        {
            bail!("The server declined the download range");
        }
        while offset <= end {
            ensure!(current(), "Download cancelled");
            let count = ((end - offset + 1) as usize).min(buffer.len());
            response.read_exact(&mut buffer[..count])?;
            file.write_all(&buffer[..count])?;
            offset += count as u64;
            if last.elapsed() >= Duration::from_millis(200) {
                let _ = progress.try_send(offset);
                last = std::time::Instant::now();
            }
        }
    }
    ensure!(current(), "Download cancelled");
    file.sync_all()?;
    let manifest = options.open(temp.join("entry.json"))?;
    serde_json::to_writer(&manifest, &entry)?;
    manifest.sync_all()?;
    ensure!(current(), "Download cancelled");
    fs::rename(&temp, directory.join(&entry.detail.id)).context("Commit the offline copy")?;
    cleanup.0 = None;
    Ok(entry)
}

fn byte_label(bytes: u64) -> String {
    const MIB: u64 = 1024 * 1024;
    if bytes >= 1024 * MIB {
        format!("{:.1} GiB", bytes as f64 / (1024 * MIB) as f64)
    } else if bytes >= MIB {
        format!("{:.1} MiB", bytes as f64 / MIB as f64)
    } else if bytes >= 1024 {
        format!("{} KiB", bytes / 1024)
    } else {
        format!("{bytes} B")
    }
}

fn muted(label: impl Into<SharedString>) -> Div {
    div()
        .text_xs()
        .line_height(px(20.))
        .text_color(settings::muted_ink())
        .child(label.into())
}
fn panel() -> Div {
    div()
        .min_h(px(60.))
        .px_4()
        .py(px(14.))
        .flex()
        .flex_col()
        .gap_2()
        .border_b_1()
        .border_color(settings::edge())
}
fn control(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Stateful<Div> {
    settings::control(id, label, false)
}
