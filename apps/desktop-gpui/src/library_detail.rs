use crate::ui::ScrollAxisExt as _;
use super::*;
use crate::shell::{hint, icon};
use crate::theme;
use gpui::{Animation, AnimationExt, ListAlignment, ListOffset, ListState, Pixels, deferred, list};
use std::time::Duration;

// Dark detail tokens in index.css that have no entry in theme.rs.
const SEASON_SURFACE: u32 = 0xffffff12;
const EPISODE_VEIL: u32 = 0x0000004d;
const MEDIA_TRACK: u32 = 0xffffff29;
const MEDIA_MUTED: u32 = 0xffffffb8;
const RATING: u32 = 0xf5c451;
const COMPLETED: u32 = 0x047857;
const CHECK: u32 = 0x10b981;
const FIELD_LABEL: u32 = 0x555555;

#[derive(Default, serde::Deserialize)]
#[serde(default,rename_all="camelCase")]
pub(crate) struct DetailFields {
    cast: Vec<Credit>,
    logo: Option<String>,
    logo_candidates: Vec<String>,
    content_rating: Option<String>,
    format: Option<String>,
    runtime: Option<String>,
    subtitle_tracks: usize,
    provider_ratings: std::collections::BTreeMap<String,Score>,
    streaming_providers: Vec<Provider>,
    origin_platform: Option<Provider>,
    // Electron shows the provider panel, trailer and logo on add-on routes.
    remote: bool,
    trailer_url: Option<String>,
}

#[derive(serde::Deserialize)]
struct Score {value:f64}

#[derive(serde::Deserialize)]
#[serde(rename_all="camelCase")]
struct Provider {
    name:String,
    logo_url:Option<String>,
    #[serde(default)] offer_types:Vec<String>,
    url:Option<String>,
}

#[derive(serde::Deserialize)]
struct Credit {name:String,character:Option<String>,image:Option<String>}

// The basic catalog is also used by standalone servers without detail metadata.
pub(super) struct DetailTitle<'a>(&'a Title,Option<Arc<DetailFields>>);

impl<'a> From<&'a Title> for DetailTitle<'a> {
    fn from(item:&'a Title)->Self { Self(item,None) }
}
impl<'a> From<(&'a Title,Option<Arc<DetailFields>>)> for DetailTitle<'a> {
    fn from((item,fields):(&'a Title,Option<Arc<DetailFields>>))->Self {Self(item,fields)}
}

#[derive(Default)]
struct DetailAssets {
    images:HashMap<String,Option<Arc<RenderImage>>>,
    providers_open:bool,
    trailer:Option<std::rc::Rc<wry::WebView>>,
    trailer_error:Option<String>,
}

impl DetailAssets {
    fn new(cx:&mut Context<Self>)->Self {
        cx.on_release(|this,cx|for image in this.images.drain().filter_map(|(_,image)|image){cx.drop_image(image,None);}).detach();
        Self::default()
    }

    fn image(&mut self, sources:impl Iterator<Item=String>, portrait:bool, scale:f32,cx:&mut Context<Self>)->Option<Arc<RenderImage>>{
        let sources:Vec<_>=sources.filter(|s|!s.is_empty()).take(4).collect();
        let key=sources.first()?.clone();
        if let Some(image)=self.images.get(&key){return image.clone();}
        self.images.insert(key.clone(),None);
        let job=cx.background_executor().spawn(async move{
            let _permit=posters::provider_download().await;
            for url in sources {
                if let Some(bytes)=rating_logo(&url) {
                    if let Some(img)=raster_logo(bytes,40.*scale,20.*scale){return Some(img);}
                } else if let Some(image)=load_detail_image(&url,portrait,scale){return Some(image);}
            }
            None
        });
        cx.spawn(async move|this,cx|{
            let image=job.await;
            let _=this.update(cx,|this,cx|{this.images.insert(key,image);cx.notify();});
        }).detach();
        None
    }
}

fn rating_logo(key:&str)->Option<&'static [u8]>{
    match key {
        "rating:imdb"=>Some(include_bytes!("../../desktop/src/assets/ratings/imdb.svg")),
        "rating:rottenTomatoes"=>Some(include_bytes!("../../desktop/src/assets/ratings/tomatometer.svg")),
        "rating:popcornmeter"=>Some(include_bytes!("../../desktop/src/assets/ratings/popcornmeter.svg")),
        "rating:metacritic"=>Some(include_bytes!("../../desktop/src/assets/ratings/metacritic.svg")),
        _=>None,
    }
}

fn raster_logo(bytes:&[u8],width:f32,height:f32)->Option<Arc<RenderImage>>{
    let tree=resvg::usvg::Tree::from_data(bytes,&resvg::usvg::Options::default()).ok()?;
    let scale=(width/tree.size().width()).min(height/tree.size().height());
    let mut pixels=resvg::tiny_skia::Pixmap::new((tree.size().width()*scale).ceil().max(1.) as u32,(tree.size().height()*scale).ceil().max(1.) as u32)?;
    resvg::render(&tree,resvg::tiny_skia::Transform::from_scale(scale,scale),&mut pixels.as_mut());
    let (w,h)=(pixels.width(),pixels.height());let mut bytes=pixels.take();
    for pixel in bytes.chunks_exact_mut(4){pixel.swap(0,2);}
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(image::RgbaImage::from_raw(w,h,bytes)?)])))
}

fn load_detail_image(source:&str,portrait:bool,scale:f32)->Option<Arc<RenderImage>> {
    use std::io::Read as _;
    let url=url::Url::parse(source).ok()?;
    // Same artwork origins as the server's providerArtworkUrl. Fetch SVG
    // through resvg; img() treats SVG raster channels incorrectly in GPUI 0.2.
    if url.path().to_ascii_lowercase().ends_with(".svg"){
        if url.scheme()!="https" || !url.username().is_empty() || url.password().is_some() || url.port().is_some() || url.query().is_some() ||
           !matches!(url.host_str()?, "image.tmdb.org"|"artworks.thetvdb.com"|"images.metahub.space"|"images2.metahub.space"|"images3.metahub.space"|"m.media-amazon.com"|"ia.media-imdb.com"|"cdn.anilist.co"|"cdn.myanimelist.net"|"assets.fanart.tv"){return None;}
        let response=reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(5)).build().ok()?.get(url).send().ok()?.error_for_status().ok()?;
        let mut bytes=Vec::new();
        response.take(512*1024+1).read_to_end(&mut bytes).ok()?;
        if bytes.len()>512*1024 {return None;}
        return raster_logo(&bytes,360.*scale,96.*scale);
    }
    if portrait {posters::provider_preview(source.to_owned(),false).ok()}else{posters::provider_image(&[source.to_owned()],true).ok()}
}

fn image_for(assets:&Entity<DetailAssets>, url:Option<&str>, small:bool,scale:f32,cx:&mut Context<Library>)->Option<Arc<RenderImage>>{
    let url=url.filter(|s|!s.is_empty())?;
    if let Some(hit)=assets.read(cx).images.get(url){return hit.clone();}
    assets.update(cx,|a,cx|a.image(std::iter::once(url.to_owned()),small,scale,cx))
}

fn youtube_id(input:&str)->Option<String>{
    let url=url::Url::parse(input).ok()?;
    if !matches!(url.scheme(),"http"|"https") {return None;}
    let mut parts=url.path_segments()?;
    let id=match url.host_str()?{
        "youtu.be"=>parts.next()?.to_owned(),
        "youtube.com"|"www.youtube.com"|"m.youtube.com"|"www.youtube-nocookie.com"=>match parts.next()?{"watch"=>url.query_pairs().find(|(k,_)|k=="v")?.1.into_owned(),"embed"|"shorts"=>parts.next()?.into(),_=>return None},
        _=>return None
    };
    (id.len()==11 && id.bytes().all(|c|c.is_ascii_alphanumeric() || c==b'_' || c==b'-')).then_some(id)
}

fn play_trailer(assets:&Entity<DetailAssets>,id:&str,window:&mut Window,cx:&mut Context<Library>){
    let url=format!("https://www.youtube-nocookie.com/embed/{id}?autoplay=1");
    let result=wry::WebViewBuilder::new().with_url(&url).with_incognito(true).with_autoplay(true)
        .with_bounds(wry::Rect{position:wry::dpi::LogicalPosition::new(0,0).into(),size:wry::dpi::LogicalSize::new(1,1).into()})
        .with_navigation_handler(move|addr|addr==url || addr=="about:blank").with_new_window_req_handler(|_,_|wry::NewWindowResponse::Deny)
        .build_as_child(window);
    assets.update(cx,|a,cx|{match result{Ok(web)=>a.trailer=Some(std::rc::Rc::new(web)),Err(_)=>a.trailer_error=Some("Could not open the trailer.".into())};cx.notify();});
}

#[derive(Default, PartialEq)]
struct DetailRows {
    seasons: Vec<i32>,
    // List indices 0 and 1 hold the hero and tabs.
    expanded: Option<(usize, usize)>,
}

impl DetailRows {
    fn count(&self) -> usize {
        2 + self.seasons.len().max(1) + self.expanded.map_or(0, |(_, len)| len) + 1
    }

    fn episode(&self, index: usize) -> Option<usize> {
        let (header, len) = self.expanded?;
        index.checked_sub(header + 1).filter(|row| *row < len)
    }

    fn season(&self, index: usize) -> Option<i32> {
        let offset = self
            .expanded
            .filter(|(header, _)| index > *header)
            .map_or(0, |(_, len)| len);
        self.seasons.get(index.checked_sub(2 + offset)?).copied()
    }
}

impl Library {
    pub(crate) fn start_cropped_artwork(
        &mut self,
        id: &str,
        backdrop: bool,
        cx: &mut Context<Self>,
    ) -> Option<u64> {
        self.begin_artwork_upload(id, backdrop, cx)
    }
    pub(crate) fn finish_cropped_artwork(
        &mut self,
        id: String,
        request: u64,
        backdrop: bool,
        result: Result<String, String>,
        cx: &mut Context<Self>,
    ) {
        self.submit_artwork(id, request, backdrop, Some(result), cx);
    }
    pub(crate) fn marker_choices(
        &self,
        id: &str,
        scope: crate::skip_markers::Scope,
    ) -> Vec<crate::skip_markers::Choice> {
        use crate::skip_markers::{Choice, Scope};
        let Some(item) = self.title(id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        match scope {
            Scope::Title => {
                for title in &self.items {
                    if title.kind == "series" {
                        if let Some(first) = self
                            .seasons
                            .get(&title.id)
                            .into_iter()
                            .flat_map(|seasons| seasons.values().flatten())
                            .map(|&i| &self.items[i])
                            .find(|ep| ep.can_edit_metadata)
                        {
                            out.push(Choice {
                                label: title.title.clone(),
                                id: first.id.clone(),
                            });
                        }
                    } else if title.can_edit_metadata && !self.grouped_episode(title) {
                        out.push(Choice {
                            label: title.title.clone(),
                            id: title.id.clone(),
                        });
                    }
                }
                out.sort_by_cached_key(|c| c.label.to_lowercase());
            }
            Scope::Season | Scope::Episode => {
                if let Some(seasons) = item
                    .series_id
                    .as_deref()
                    .and_then(|id| self.seasons.get(id))
                {
                    for (&n, episodes) in seasons {
                        let mut editable = episodes
                            .iter()
                            .map(|&i| &self.items[i])
                            .filter(|ep| ep.can_edit_metadata);
                        if scope == Scope::Season {
                            if let Some(ep) = editable.next() {
                                out.push(Choice {
                                    label: format!("Season {n}"),
                                    id: ep.id.clone(),
                                });
                            }
                        } else if n == item.season_number() {
                            out.extend(editable.map(|ep| Choice {
                                label: format!(
                                    "{} · {}",
                                    ep.episode.map_or_else(
                                        || "Episode".into(),
                                        |n| format!("Episode {n}")
                                    ),
                                    ep.title
                                ),
                                id: ep.id.clone(),
                            }));
                        }
                    }
                }
            }
        }
        out
    }

    pub(super) fn detail<'a>(
        &self,
        item: impl Into<DetailTitle<'a>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        self.detail_page(item.into(), None, window, cx)
    }

    pub(super) fn series<'a>(
        &self,
        item: impl Into<DetailTitle<'a>>,
        selection: &SeriesSelection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        self.detail_page(item.into(), Some(selection), window, cx)
    }

    fn detail_page(
        &self,
        DetailTitle(item, rich): DetailTitle<'_>,
        selection: Option<&SeriesSelection>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let width = window.viewport_size().width;
        let height = window.display(cx).map_or(px(600.), |display| {
            (display.bounds().size.height * 0.48).max(px(600.))
        });
        let classic = crate::appearance::classic();
        let rail = if classic { px(192.) } else { px(80.) };
        let gutter = (width * 0.026).clamp(px(32.), px(56.));
        let inset = if classic {
            px(16.)
        } else {
            (gutter * 2.).max((width - rail - px(1440.)) * 0.5)
        };
        let bleed = ((width - rail - inset * 2.) * 0.1).max(px(0.));
        let art_inset = (inset - bleed).max(px(0.));
        let compact = width >= px(761.) && width <= px(1100.);
        let edit = self.can_edit_metadata && item.can_edit_metadata;
        let details = selection.is_none_or(|state| state.show_details);
        let mut rows = DetailRows::default();
        if !details && let Some(seasons) = self.seasons.get(&item.id) {
            rows.seasons.extend(
                seasons
                    .keys()
                    .copied()
                    .filter(|season| *season != 0)
                    .chain(seasons.contains_key(&0).then_some(0)),
            );
            if let Some(season) = selection.and_then(|state| state.season)
                && let Some(header) = rows.seasons.iter().position(|n| *n == season)
            {
                rows.expanded = Some((header + 2, seasons[&season].len()));
            }
        }
        let id = SharedString::from(item.id.clone());
        let assets=window.use_keyed_state((ElementId::from("detail-assets"),SharedString::from(format!("{}:{}",self.poster_scope,item.id))),cx,|_,cx|DetailAssets::new(cx));
        let page_assets=assets.clone();
        let page_rich=rich.clone();
        let scale=window.scale_factor();
        let library = cx.weak_entity();
        let picker =
            window.use_keyed_state((ElementId::from("detail-crop"), id.clone()), cx, |_, cx| {
                crate::metadata_editor::ArtworkPicker::new(library, item.id.clone(), cx)
            });
        let layout = window.use_keyed_state(
            (ElementId::from("detail-layout"), id.clone()),
            cx,
            |_, _| {
                (
                    DetailRows::default(),
                    ListState::new(0, ListAlignment::Top, px(288.)),
                )
            },
        );
        let scroll = layout.update(cx, |(previous, scroll), _| {
            if *previous != rows || scroll.item_count() == 0 {
                // Preserve the visible header when a season above it collapses.
                let mut anchor = scroll.logical_scroll_top();
                let anchored_season = previous.season(anchor.item_ix);
                scroll.splice(0..scroll.item_count(), rows.count());
                if let Some(season) = anchored_season
                    && let Some(mut header) = rows
                        .seasons
                        .iter()
                        .position(|n| *n == season)
                        .map(|i| i + 2)
                {
                    if let Some((expanded, len)) = rows.expanded
                        && header > expanded
                    {
                        header += len;
                    }
                    anchor.item_ix = header;
                } else if anchor.item_ix > 1 {
                    anchor = ListOffset {
                        item_ix: 1,
                        offset_in_item: px(0.),
                    };
                }
                scroll.scroll_to(anchor);
                *previous = rows;
            }
            scroll.clone()
        });
        let selection = selection.cloned();
        let keys = scroll.clone();
        let body = list(
            scroll,
            cx.processor(move |this, index, window, cx| {
                let rows = &layout.read(cx).0;
                let Some(item) = this.title(id.as_ref()) else {
                    return div().into_any_element();
                };
                if index == 0 {
                    let play = if selection.is_some() {
                        this.seasons.get(&item.id).and_then(|seasons| {
                            this.next_episode(
                                seasons
                                    .iter()
                                    .filter(|(n, _)| **n != 0)
                                    .chain(seasons.get_key_value(&0))
                                    .flat_map(|(_, eps)| eps.iter().copied()),
                            )
                        })
                    } else {
                        item.available.then_some(item)
                    };
                    return this
                        .detail_hero(item, play, height, inset, art_inset, width, page_rich.as_deref(),&page_assets,scale,cx)
                        .into_any_element();
                }
                let frame = div().px(inset);
                if index == 1 {
                    return frame
                        .pt_8()
                        .pb_6()
                        .child(this.detail_tabs(selection.as_ref(), cx))
                        .into_any_element();
                }
                if index + 1 == rows.count() {
                    return frame.h(px(96.)).into_any_element();
                }
                if details {
                    return frame.child(this.detail_summary(item,page_rich.as_deref(),&page_assets,scale,cx)).into_any_element();
                }
                if let Some(row) = rows.episode(index) {
                    let Some(&episode_index) = this.results().get(row) else {
                        return frame.into_any_element();
                    };
                    let ep = &this.items[episode_index];
                    if !this.posters.contains_key(&ep.id) {
                        this.load_poster(ep.id.clone(), cx);
                    }
                    return frame
                        .child(this.episode_row(row, window, cx))
                        .into_any_element();
                }
                if let Some(season) = rows.season(index)
                    && let Some(episodes) =
                        this.seasons.get(&item.id).and_then(|all| all.get(&season))
                {
                    let expanded = selection.as_ref().is_some_and(|s| s.season == Some(season));
                    return frame
                        .when(index > 2, |el| el.pt_2())
                        .child(this.season_card(season, episodes, expanded, cx))
                        .into_any_element();
                }
                frame
                    .text_color(theme::muted())
                    .child("No season information available. Try scanning the library.")
                    .into_any_element()
            }),
        )
        .size_full();
        div()
            .id("detail-page")
            .relative()
            .size_full()
            .min_h_0()
            .bg(theme::bg())
            .text_color(theme::text())
            .on_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                if !this.results_focus.is_focused(window) {
                    return;
                }
                let Page::Series(state) = &this.page else {
                    return;
                };
                let Some(all) = this.seasons.get(&state.id) else {
                    return;
                };
                let Some(header) = all
                    .keys()
                    .filter(|n| **n != 0)
                    .chain(all.get_key_value(&0).map(|(n, _)| n))
                    .position(|n| Some(*n) == state.season)
                    .map(|i| i + 2)
                else {
                    return;
                };
                let len = this.results().len();
                if len == 0 {
                    return;
                }
                let row = this.cursor.min(len - 1);
                this.cursor = match event.keystroke.key.as_str() {
                    "home" => 0,
                    "end" => len - 1,
                    "up" => row.saturating_sub(1),
                    "down" => (row + 1).min(len - 1),
                    "enter" | "space" => {
                        let ep = &this.items[this.results()[row]];
                        if ep.available {
                            cx.emit(LibraryAction::Play(ep.id.clone()));
                        }
                        cx.stop_propagation();
                        return;
                    }
                    _ => return,
                };
                keys.scroll_to_reveal_item(header + 1 + this.cursor);
                cx.stop_propagation();
                cx.notify();
            }))
            .child(body)
            .child(
                div().absolute().left(inset).top(px(28.)).child(
                    title_action("detail-back", cx, |this, window, cx| this.back(window, cx))
                        .h(px(40.))
                        .rounded_full()
                        .border_1()
                        .border_color(theme::border())
                        .child(crate::ui::backdrop_blur(22., crate::ui::FULL_ROUND))
                        .bg(crate::shell::tint(theme::panel(), 0.65))
                        .shadow_lg()
                        .when(compact, |b| b.w(px(40.)))
                        .when(!compact, |b| b.px_3())
                        .tooltip(hint("Back"))
                        .child(glyph(Icon::Back, TEXT, 20.))
                        .when(!compact, |b| b.child("Back")),
                ),
            )
            .when(
                !compact || edit || self.can_choose_poster(&item.id),
                |page| {
                    page.child(
                        div()
                            .absolute()
                            .right(inset)
                            .top(px(28.))
                            .child(self.artwork_controls(item, edit, !compact, &picker, cx)),
                    )
                },
            )
            .when_some(rich.as_ref().filter(|r|r.remote),|page,r|{
                let toggle=assets.clone();
                let open=assets.read(cx).providers_open;
                page.child(div().absolute().right(inset).top(px(78.)).child(title_action("providers",cx,move|_,_,cx|toggle.update(cx,|a,cx|{a.providers_open=!a.providers_open;cx.notify();})).h(px(40.)).rounded_full().bg(theme::panel()).border_1().border_color(theme::border()).px_3().child(icon("tv",20.,TEXT)).child("Where to watch").child(glyph(if open{Icon::ChevronDown}else{Icon::ChevronRight},TEXT,16.)))
                    .when(open,|page|{let close=assets.clone();page.child(div().id("provider-panel").absolute().right(inset).top(px(124.)).w(px(248.)).max_h(px(480.)).overflow_y_scroll().restrict_scroll_axis().occlude().rounded_xl().bg(theme::surface()).border_1().border_color(theme::panel_border()).shadow_lg().p_2()
                        .on_mouse_down_out(cx.listener(move|_,_,_,cx|close.update(cx,|a,cx|{a.providers_open=false;cx.notify();})))
                        .when(r.streaming_providers.is_empty(),|el|el.child(div().p_2().text_xs().text_color(theme::muted()).child("No providers found for this title.")))
                        .children(r.streaming_providers.iter().enumerate().map(|(i,p)|{
                            let logo=image_for(&assets,p.logo_url.as_deref(),true,scale,cx);
                            let labels=[("Stream",["subscription","ads","free"].iter().any(|t|p.offer_types.iter().any(|v|v==t))),("Buy",p.offer_types.iter().any(|v|v=="buy")),("Rent",p.offer_types.iter().any(|v|v=="rent"))].into_iter().filter_map(|(s,show)|show.then_some(s)).collect::<Vec<_>>().join(" · ");
                            let content=div().flex().items_center().gap_2().when_some(logo,|el,image|el.child(img(image).size(px(28.)).rounded_md().object_fit(ObjectFit::Contain)))
                                .child(div().min_w_0().child(div().text_sm().truncate().child(p.name.clone())).when(!labels.is_empty(),|el|el.child(div().text_xs().text_color(theme::muted()).child(labels))));
                            if let Some(url)=p.url.as_deref().and_then(|u|url::Url::parse(u).ok()).filter(|u|u.scheme()=="https" && u.host_str().is_some() && u.username().is_empty() && u.password().is_none()){
                                title_action(("watch-provider",i),cx,move|_,_,cx|cx.open_url(url.as_str())).justify_start().p_2().rounded_lg().child(content).into_any_element()
                            }else{div().p_2().child(content).into_any_element()}
                        })))})
            )})
            .when(assets.read(cx).trailer.is_some() || assets.read(cx).trailer_error.is_some(),|page|{
                let close=assets.clone();
                let web=assets.read(cx).trailer.clone();
                let err=assets.read(cx).trailer_error.clone();
                // max-w-[1024px] px-4, at 16:9 (gpui 0.2.2 has no aspect-ratio style).
                let trailer_height=((width.min(px(1024.)))-px(32.))*(9./16.);
                page.child(div().absolute().inset_0().occlude().bg(gpui::black().opacity(0.85)).flex().items_center().justify_center()
                    .child(div().w_full().max_w(px(1024.)).px_4().flex().flex_col().gap_2()
                        .child(div().flex().justify_end().child(title_action("close-trailer",cx,move|_,_,cx|close.update(cx,|a,cx|{a.trailer=None;a.trailer_error=None;cx.notify();})).rounded_full().px_3().h(px(36.)).bg(theme::surface_3()).child("Close trailer")))
                        .when_some(web,|el,web|el.child(canvas(move|bounds,_,_|{let _=web.set_bounds(wry::Rect{position:wry::dpi::LogicalPosition::new(f32::from(bounds.left()),f32::from(bounds.top())).into(),size:wry::dpi::LogicalSize::new(f32::from(bounds.size.width),f32::from(bounds.size.height)).into()});},|_,_,_,_|{}).w_full().h(trailer_height)))
                        .children(err)))
            })
            .child(picker)
    }

    fn next_episode(&self, indexes: impl Iterator<Item = usize> + Clone) -> Option<&Title> {
        let available = indexes
            .map(|index| &self.items[index])
            .filter(|episode| episode.available);
        available
            .clone()
            .filter(|episode| episode.resume > 0. && !self.watch_state(episode).watched)
            .max_by(|left, right| {
                left.progress_updated_at
                    .unwrap_or_default()
                    .total_cmp(&right.progress_updated_at.unwrap_or_default())
            })
            .or_else(|| {
                available
                    .clone()
                    .find(|episode| !self.watch_state(episode).watched)
            })
            .or_else(|| available.into_iter().next())
    }

    fn season_card(
        &self,
        season: i32,
        episodes: &[usize],
        expanded: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let next = self.next_episode(episodes.iter().copied());
        let completed = next.is_some()
            && episodes
                .iter()
                .map(|&index| &self.items[index])
                .filter(|episode| episode.available)
                .all(|episode| self.watch_state(episode).watched);
        div()
            .rounded_t_lg()
            .when(!expanded, |card| card.rounded_b_lg())
            .bg(gpui::rgba(SEASON_SURFACE))
            .child(
                div()
                    .flex()
                    .items_center()
                    .pr_4()
                    .child(
                        title_action(("season", season as u32), cx, move |this, _, cx| {
                            if let Page::Series(selection) = &mut this.page {
                                selection.season = if expanded { None } else { Some(season) };
                                this.cursor = 0;
                                this.episode_scroll
                                    .scroll_to_item_strict(0, ScrollStrategy::Top);
                                cx.notify();
                            }
                        })
                        .flex_1()
                        .h(px(56.))
                        .text_size(px(16.))
                        .px_4()
                        .gap_3()
                        .justify_start()
                        .child(
                            div()
                                .child(glyph(
                                    if expanded {
                                        Icon::ChevronDown
                                    } else {
                                        Icon::ChevronRight
                                    },
                                    MUTED,
                                    16.,
                                ))
                                .with_animation(
                                    (
                                        if expanded {
                                            "season-open"
                                        } else {
                                            "season-closed"
                                        },
                                        season as u32,
                                    ),
                                    Animation::new(Duration::from_millis(150))
                                        .with_easing(gpui::ease_in_out),
                                    |el, t| el.opacity(0.4 + 0.6 * t),
                                ),
                        )
                        .child(if season == 0 {
                            "Specials".to_owned()
                        } else {
                            format!("Season {season}")
                        })
                        .child(
                            div()
                                .text_size(px(14.))
                                .text_color(theme::muted())
                                .child(count_label(episodes.len(), "episode")),
                        ),
                    )
                    .when(completed, |row| {
                        row.child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1()
                                .rounded_full()
                                .bg(gpui::rgb(COMPLETED))
                                .text_color(theme::text())
                                .h(px(28.))
                                .px_3()
                                .text_size(px(12.))
                                .child(div().child("✓"))
                                .child("Completed"),
                        )
                    })
                    .when_some(next.filter(|_| !completed), |row, next| {
                        let id = next.id.clone();
                        row.child(
                            title_action(("play-season", season as u32), cx, move |_, _, cx| {
                                cx.emit(LibraryAction::Play(id.clone()));
                            })
                            .relative()
                            .overflow_hidden()
                            .rounded_full()
                            .bg(theme::accent())
                            .text_color(theme::accent_foreground())
                            .hover(|style| style.bg(rgb(0xffbd5f)))
                            .h(px(28.))
                            .px_3()
                            .gap_1()
                            .text_size(px(12.))
                            .when(next.progress() > 0., |play| {
                                play.child(detail_progress(next.progress()))
                            })
                            .child(icon("play", 13., BACKGROUND))
                            .child(next.play_label()),
                        )
                    }),
            )
    }

    fn episode_row(&self, row: usize, window: &Window, cx: &mut Context<Self>) -> Div {
        let episode = &self.items[self.results()[row]];
        let id = episode.id.clone();
        let info_id = id.clone();
        let code = episode.episode.map_or_else(
            || format!("Season {}", episode.season_number()),
            |n| format!("S{:02}E{n:02}", episode.season_number()),
        );
        let watched = self.watch_state(episode).watched;
        let progress = episode.progress();
        let still = self.posters.get(&id).and_then(|entry| entry.image.as_ref());
        let thumb = div()
            .relative()
            .w(px(112.))
            .h(px(64.))
            .flex_shrink_0()
            .rounded_sm()
            .bg(theme::surface_3())
            .overflow_hidden()
            .flex()
            .items_center()
            .justify_center()
            .when_some(still, |el, image| {
                el.child(
                    img(image.clone())
                        .absolute()
                        .inset_0()
                        .size_full()
                        .rounded_sm()
                        .object_fit(ObjectFit::Cover),
                )
            })
            .when(still.is_none(), |el| {
                el.child(
                    div()
                        .font_family("monospace")
                        .text_xs()
                        .text_color(theme::faint())
                        .child(code.clone()),
                )
            })
            .when(episode.available, |el| {
                el.child(
                    div()
                        .absolute()
                        .inset_0()
                        .rounded_sm()
                        .flex()
                        .items_center()
                        .justify_center()
                        .bg(gpui::black().opacity(0.40))
                        .opacity(if progress > 0. && !watched { 1. } else { 0. })
                        .group_hover("episode", |s| s.opacity(1.))
                        .child(
                            div()
                                .size(px(32.))
                                .rounded_full()
                                .bg(theme::accent())
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(
                                    icon("play", 16., BACKGROUND)
                                        .text_color(theme::accent_foreground()),
                                ),
                        ),
                )
            })
            .when(watched, |el| {
                el.child(
                    div()
                        .absolute()
                        .inset_0()
                        .rounded_sm()
                        .bg(gpui::black().opacity(0.55))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(24.))
                        .font_weight(FontWeight::BOLD)
                        .text_color(gpui::rgb(CHECK))
                        .child("✓"),
                )
            })
            .when(!watched && progress > 0., |el| {
                el.child(
                    div()
                        .absolute()
                        .bottom_0()
                        .left_0()
                        .right_0()
                        .h(px(7.))
                        .bg(gpui::rgba(MEDIA_TRACK))
                        .child(
                            div()
                                .h_full()
                                .w(relative(progress.max(0.04)))
                                .bg(theme::accent()),
                        ),
                )
            });
        let selected = row == self.cursor && self.results_focus.is_focused(window);
        div()
            .h(px(97.))
            .flex()
            .items_center()
            .bg(gpui::rgba(SEASON_SURFACE))
            .when(row + 1 == self.results().len(), |el| el.rounded_b_lg())
            .child(
                div()
                    .size_full()
                    .flex()
                    .items_center()
                    .bg(gpui::rgba(EPISODE_VEIL))
                    .border_b_1()
                    .border_color(theme::panel_border())
                    .when(selected, |el| el.bg(theme::surface_3()))
                    .child(
                        title_action(("episode", row), cx, move |this, window, cx| {
                            this.cursor = row;
                            if this.title(&id).is_some_and(|ep| ep.available) {
                                cx.emit(LibraryAction::Play(id.clone()));
                            } else {
                                this.open_title(id.clone(), window, cx);
                            }
                        })
                        .group("episode")
                        .when(row == self.cursor, |b| b.track_focus(&self.results_focus))
                        .flex_1()
                        .min_w_0()
                        .h_full()
                        .justify_start()
                        .p_4()
                        .gap_4()
                        .on_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                            if matches!(
                                event.keystroke.key.as_str(),
                                "up" | "down" | "home" | "end"
                            ) {
                                this.cursor = row;
                                this.results_focus.focus(window);
                                cx.notify();
                            }
                        }))
                        .opacity(if episode.available { 1. } else { 0.55 })
                        .child(thumb)
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(
                                    div()
                                        .truncate()
                                        .text_sm()
                                        .font_weight(FontWeight::MEDIUM)
                                        .child(format!("{code} - {}", episode.title)),
                                )
                                .child(
                                    div()
                                        .mt_1()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            div()
                                                .min_w_0()
                                                .flex_1()
                                                .text_xs()
                                                .font_weight(FontWeight::NORMAL)
                                                .text_color(theme::muted())
                                                .line_height(px(19.5))
                                                .line_clamp(2)
                                                .child(episode.summary.clone().unwrap_or_default()),
                                        )
                                        .when(!episode.available, |el| {
                                            el.child(
                                                div()
                                                    .rounded_full()
                                                    .px_2()
                                                    .bg(theme::control_veil())
                                                    .text_xs()
                                                    .child("Not added yet"),
                                            )
                                        })
                                        .when_some(
                                            episode.rating.filter(|r| *r > 0. && *r <= 10.),
                                            |el, r| {
                                                el.child(
                                                    div()
                                                        .rounded_full()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .bg(theme::hsla(gpui::rgb(RATING))
                                                            .opacity(0.12))
                                                        .text_color(gpui::rgb(RATING))
                                                        .child(format!("★ {r:.1}")),
                                                )
                                            },
                                        ),
                                ),
                        ),
                    )
                    .child(
                        title_action(("episode-details", row), cx, move |this, window, cx| {
                            this.open_title(info_id.clone(), window, cx)
                        })
                        .size(px(36.))
                        .mr_3()
                        .rounded_full()
                        .tooltip(hint("Episode details"))
                        .child(icon("info", 16., TEXT)),
                    ),
            )
    }

    fn detail_hero(
        &self,
        item: &Title,
        playback: Option<&Title>,
        height: Pixels,
        inset: Pixels,
        art_inset: Pixels,
        width: Pixels,
        rich:Option<&DetailFields>,assets:&Entity<DetailAssets>,scale:f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let image = self
            .backdrop(&item.id)
            .or_else(|| self.posters.get(&item.id).and_then(|e| e.image.clone()));
        let compact = width >= px(761.) && width <= px(1100.);
        let narrow = width < px(768.);
        let info = item.local_metadata.as_ref().or_else(|| {
            self.seasons
                .get(&item.id)?
                .values()
                .flatten()
                .find_map(|i| self.items[*i].local_metadata.as_ref())
        });
        let resolution = info.and_then(|p| p.width.zip(p.height)).map(|(w, h)| {
            if w >= 3840 || h >= 2160 {
                "4K"
            } else if w >= 1280 || h >= 720 {
                "HD"
            } else {
                "SD"
            }
        });
        let audio = info
            .and_then(|p| p.audio_codec.as_deref())
            .filter(|s| !s.trim().is_empty());
        let meta = self.detail_metadata(item);
        let rating = item.rating.filter(|r| *r > 0. && *r <= 10.);
        let logo=rich.filter(|m|m.remote).and_then(|m| {
            let mut sources=m.logo.iter().chain(&m.logo_candidates).filter(|s|!s.is_empty());
            let first=sources.next()?;
            if let Some(hit)=assets.read(cx).images.get(first){return hit.clone();}
            assets.update(cx,|a,cx|a.image(std::iter::once(first).chain(sources).cloned(),false,scale,cx))
        });
        let provider=rich.and_then(|r|r.streaming_providers.first().or(r.origin_platform.as_ref()));
        let mark=provider.and_then(|p|image_for(assets,p.logo_url.as_deref(),true,scale,cx));
        let ratings=rich.map(|r|["imdb","rottenTomatoes","popcornmeter","metacritic"].into_iter().filter_map(|key|r.provider_ratings.get(key).map(|score|(key,score.value))).collect::<Vec<_>>()).unwrap_or_default();
        let has_score=!ratings.is_empty() || rating.is_some();
        let has_cc=rich.is_some_and(|r|r.subtitle_tracks>0);
        let badges=rich.into_iter().flat_map(|r|[r.format.as_deref(),r.content_rating.as_deref()]).flatten().filter(|s|!s.is_empty() && !s.eq_ignore_ascii_case(item.kind_label()));
        let metadata_row=div().mt_3().flex().items_center().flex_wrap().gap_2().text_size((width * 0.0135).clamp(px(16.),px(23.2))).font_weight(FontWeight::SEMIBOLD)
            .when_some(mark,|el,mark|el.child(img(mark).size(px(28.)).rounded_full().object_fit(ObjectFit::Contain)))
            .child(detail_type(item)).children(badges.map(|text|div().rounded_md().border_1().border_color(theme::hsla(theme::text()).opacity(0.75)).bg(theme::control_veil()).px_1().text_size(px(11.)).line_height(px(16.)).child(text.to_owned())));
        let secondary=div().mt_3().flex().flex_wrap().items_center().gap_2().font_weight(FontWeight::SEMIBOLD).text_size((width*0.012).clamp(px(15.2),px(19.2))).text_color(gpui::rgba(MEDIA_MUTED))
            .when(ratings.is_empty(),|el|el.when_some(rating,|el,r|el.child(div().text_color(gpui::rgb(RATING)).child(format!("★ {r:.1}")))))
            .children(ratings.iter().enumerate().map(|(i,(key,value))|{
                let logo=image_for(assets,Some(&format!("rating:{key}")),true,scale,cx);
                div().flex().items_center().gap(px(6.)).text_sm().text_color(theme::text())
                    .when(i>0,|el|el.child("•")).when_some(logo.clone(),|el,image|el.child(img(image).h(px(20.)).w(px(if *key=="imdb"{40.}else{20.})).object_fit(ObjectFit::Contain)))
                    .when(logo.is_none(),|el|el.child(match *key{"imdb"=>"IMDb","metacritic"=>"Metacritic","popcornmeter"=>"Popcornmeter",_=>"Tomatometer"}))
                    .child(match *key{"imdb"=>format!("{value:.1}"),"metacritic"=>format!("{value:.0}"),_=>format!("{value:.0}%")})
            }))
            .when(meta.is_some() && has_score,|el|el.child("•")).children(meta.clone())
            .when_some(rich.and_then(|r|r.runtime.as_deref()).filter(|_|item.duration.is_none() && item.kind=="movie"),|el,text|el.child(text.to_owned()))
            .when_some(resolution,|el,r|el.child(div().rounded_sm().px(px(6.)).text_size(px(11.)).line_height(px(16.)).font_weight(FontWeight::BOLD).bg(theme::hsla(theme::text()).opacity(0.9)).text_color(theme::accent_foreground()).child(r)))
            .when_some(audio,|el,a|el.child(div().text_xs().child(a.trim().replace(['.','_','-']," ").to_uppercase())))
            .when(has_cc,|el|el.child(div().rounded_md().border_1().border_color(theme::muted()).bg(theme::surface_3()).px_1().text_size(px(11.)).child("CC")));
        let info=div().min_w_0().flex_1().text_color(theme::text()).when_some(logo.clone(),|el,image|{
                let size=image.size(0);let ratio=size.width.0 as f32/size.height.0.max(1) as f32;
                el.child(img(image).w(px((96.*ratio).min(360.))).max_w_full().h(px((360./ratio).min(96.))).object_fit(ObjectFit::Contain))
            })
            .when(logo.is_none(),|el|el.child(div().max_w(px(736.)).text_size(px(36.)).line_height(px(40.)).font_weight(if item.kind=="series"{FontWeight::SEMIBOLD}else{FontWeight::BOLD}).child(item.title.clone())))
            .child(metadata_row).when(meta.is_some() || has_score || audio.is_some() || resolution.is_some() || has_cc || rich.is_some_and(|r|r.runtime.is_some()),|el|el.child(secondary));
        div()
            .relative()
            .h(height)
            .w_full()
            .bg(theme::bg())
            .when_some(image, |hero, image| {
                hero.child(
                    div()
                        .absolute()
                        .top_0()
                        .bottom_0()
                        .left(art_inset)
                        .right(art_inset)
                        .overflow_hidden()
                        .child(img(image).size_full().object_fit(ObjectFit::Cover))
                        .child(detail_fade(width)),
                )
            })
            .child(
                div()
                    .absolute()
                    .left(inset)
                    .right(inset)
                    .bottom(px(40.))
                    .flex()
                    .items_end()
                    .gap_4()
                    .when(narrow, |el| el.flex_col().items_start())
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .items_end()
                            .gap_6()
                            .when(!narrow, |el| el.child(self.detail_poster(item)))
                            .child(info),
                    )
                    .child(self.detail_controls(item, playback, compact, rich, assets, cx)),
            )
    }

    fn detail_poster(&self, item: &Title) -> Div {
        let image = self
            .posters
            .get(&item.id)
            .and_then(|entry| entry.image.clone());
        div()
            .w(px(112.))
            .h(px(168.))
            .flex_shrink_0()
            .overflow_hidden()
            .rounded_lg()
            .bg(theme::panel())
            .shadow_lg()
            .flex()
            .items_center()
            .justify_center()
            .when_some(image.clone(), |poster, image| {
                poster.child(
                    img(image)
                        .size_full()
                        .rounded_lg()
                        .object_fit(ObjectFit::Cover),
                )
            })
            .when(image.is_none(), |poster| {
                poster.child(
                    div()
                        .px_2()
                        .text_center()
                        .text_size(px(11.))
                        .line_clamp(4)
                        .text_color(theme::muted())
                        .child(item.title.clone()),
                )
            })
    }

    fn detail_metadata(&self, item: &Title) -> Option<String> {
        let mut parts = Vec::new();
        if let Some(year) = item.year {
            parts.push(year.to_string());
        }
        if let Some(seasons) = self.seasons.get(&item.id) {
            let regular = seasons.iter().filter(|(season, _)| **season != 0);
            let season_count = regular.clone().count();
            let episode_count = regular.map(|(_, episodes)| episodes.len()).sum::<usize>();
            if season_count > 0 {
                parts.push(count_label(season_count, "Season"));
                parts.push(count_label(episode_count, "Episode"));
            }
        } else if let Some(duration) = item.duration.filter(|duration| *duration > 0.) {
            parts.push(detail_duration(duration));
        }
        if !item.available && item.kind != "series" {
            parts.push("Source unavailable".into());
        }
        (!parts.is_empty()).then(|| parts.join("  •  "))
    }

    fn detail_controls(
        &self,
        item: &Title,
        playback: Option<&Title>,
        compact: bool,
        rich:Option<&DetailFields>,assets:&Entity<DetailAssets>,
        cx: &mut Context<Self>,
    ) -> Div {
        let id = &item.id;
        let saved = item.saved || item.favorite;
        let watched = self.watch_state(item).watched;
        let trailer=rich.filter(|r|r.remote).and_then(|r|r.trailer_url.as_deref()).and_then(youtube_id);
        div()
            .relative()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(6.))
            .when(!compact, |row| {
                let list_id = id.clone();
                let watch_id = id.clone();
                row.child(
                    div()
                        .flex()
                        .items_center()
                        .rounded_full()
                        .bg(theme::control_veil())
                         .when_some(trailer.clone(),|group,id|{let assets=assets.clone();group.child(title_action("play-trailer",cx,move|_,w,cx|play_trailer(&assets,&id,w,cx)).h(px(56.)).px_5().child(icon("play",20.,TEXT)).child("Trailer")).child(div().w(px(1.)).h(px(28.)).bg(theme::control_veil()))})
                       .when(item.can_save.unwrap_or(true), |group| {
                            group
                                .child(
                                    title_action("detail-list", cx, move |_, _, cx| {
                                        cx.emit(LibraryAction::SetWatchlist {
                                            id: list_id.clone(),
                                            saved: !saved,
                                        })
                                    })
                                    .size(px(56.))
                                    .rounded_l_full()
                                    .tooltip(hint(if saved {
                                        "Remove from My List"
                                    } else {
                                        "Add to My List"
                                    }))
                                    .child(icon(
                                        if saved { "list-active" } else { "list" },
                                        20.,
                                        TEXT,
                                    )),
                                )
                                .child(
                                    div()
                                        .h(px(28.))
                                        .w(px(1.))
                                        .bg(theme::hsla(theme::text()).opacity(0.2)),
                                )
                        })
                        .child(
                            title_action("detail-watched", cx, move |lib, _, cx| {
                                lib.set_title_watched(&watch_id, !watched, cx)
                            })
                            .relative()
                            .size(px(56.))
                            .rounded_r_full()
                            .tooltip(hint(if watched {
                                "Mark as unwatched"
                            } else {
                                "Mark as watched"
                            }))
                            .child(icon("watched", 20., TEXT))
                            .when(watched, |el| {
                                el.child(
                                    div()
                                        .absolute()
                                        .top(px(29.))
                                        .left(px(29.))
                                        .text_xs()
                                        .text_color(gpui::rgb(CHECK))
                                        .child("✓"),
                                )
                            }),
                        ),
                )
            })
            .when(compact, |row| {
                row.child(
                    title_action("detail-more", cx, |this, _, cx| {
                        this.toggle_detail_menu(DetailMenu::Title, cx)
                    })
                    .size(px(56.))
                    .rounded_full()
                    .bg(gpui::rgba(0xffffff20))
                    .shadow_lg()
                    .tooltip(hint("More title actions"))
                    .child(icon("more", 24., TEXT)),
                )
            })
            .when_some(playback, |row, title| {
                let id = title.id.clone();
                let progress = title.progress();
                let progress_copy =
                    title
                        .duration
                        .filter(|d| *d > 0. && title.resume > 0.)
                        .map(|d| {
                            format!(
                                "{:.0}m of {:.0}m",
                                (title.resume / 60.).round().max(1.),
                                (d / 60.).round().max(1.)
                            )
                        });
                let subtitle = if item.kind == "series" {
                    title.episode.map(|episode| {
                        let code = format!("S{:02}E{episode:02}", title.season_number());
                        progress_copy
                            .map_or_else(|| code.clone(), |copy| format!("{code} · {copy}"))
                    })
                } else {
                    progress_copy
                };
                row.child(
                    title_action("detail-play", cx, move |_, _, cx| {
                        cx.emit(LibraryAction::Play(id.clone()))
                    })
                    .relative()
                    .h(px(56.))
                    .tooltip(hint(title.play_label()))
                    .when(compact, |el| el.w(px(56.)))
                    .when(!compact, |el| el.min_w(px(144.)).px_6())
                    .gap_3()
                    .overflow_hidden()
                    .rounded_full()
                    .bg(theme::accent())
                    .text_color(theme::accent_foreground())
                    .hover(|style| style.bg(rgb(0xffbd5f)))
                    .shadow_lg()
                    .when(progress > 0., |play| play.child(detail_progress(progress)))
                    .child(icon("play", 28., BACKGROUND).text_color(theme::accent_foreground()))
                    .when(!compact, |el| {
                        el.child(
                            div()
                                .min_w(px(112.))
                                .flex()
                                .flex_col()
                                .items_start()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_size(px(16.))
                                .child(title.play_label())
                                .when_some(subtitle, |label, subtitle| {
                                    label.child(div().text_size(px(11.)).child(subtitle))
                                }),
                        )
                    }),
                )
            })
            .when(
                compact && self.detail_menu == Some(DetailMenu::Title),
                |row| {
                    row.child(deferred(
                        self.title_options(item, trailer.clone(), assets, cx)
                            .bottom(relative(1.))
                            .right_0()
                            .mb_2(),
                    ))
                },
            )
    }

    fn toggle_detail_menu(&mut self, menu: DetailMenu, cx: &mut Context<Self>) {
        self.detail_menu = (self.detail_menu != Some(menu)).then_some(menu);
        cx.notify();
    }

    fn artwork_controls(
        &self,
        item: &Title,
        edit: bool,
        full: bool,
        picker: &Entity<crate::metadata_editor::ArtworkPicker>,
        cx: &mut Context<Self>,
    ) -> Div {
        let id = item.id.clone();
        div()
            .relative()
            .flex()
            .items_center()
            .gap_2()
            .when(edit, |controls| {
                controls.child(
                    title_action("update-metadata", cx, move |this, _, cx| {
                        this.detail_menu = None;
                        cx.emit(LibraryAction::EditMetadata(id.clone()));
                    })
                    .h(px(40.))
                    .px_3()
                    .rounded_full()
                    .border_1()
                    .border_color(theme::panel_border())
                    .child(crate::ui::backdrop_blur(22., crate::ui::FULL_ROUND))
                        .bg(crate::shell::tint(theme::panel(), 0.65))
                    .shadow_lg()
                    .child(glyph(Icon::Refresh, TEXT, 16.))
                    .child("Update Metadata"),
                )
            })
            .child(
                title_action("artwork-more", cx, |this, _, cx| {
                    this.toggle_detail_menu(DetailMenu::Artwork, cx)
                })
                .size(px(40.))
                .rounded_full()
                .border_1()
                .border_color(theme::panel_border())
                .child(crate::ui::backdrop_blur(22., crate::ui::FULL_ROUND))
                        .bg(crate::shell::tint(theme::panel(), 0.65))
                .shadow_lg()
                .tooltip(hint("More artwork options"))
                .child(icon("more", 20., TEXT)),
            )
            .when(self.detail_menu == Some(DetailMenu::Artwork), |row| {
                row.child(deferred(
                    self.artwork_options(item, edit, full, picker, cx)
                        .top(relative(1.))
                        .right_0()
                        .mt_2(),
                ))
            })
    }

    fn artwork_options(
        &self,
        item: &Title,
        edit: bool,
        full: bool,
        picker: &Entity<crate::metadata_editor::ArtworkPicker>,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let id = &item.id;
        let menu = detail_menu("artwork-options", cx)
            .w(px(288.))
            .when(edit, |menu| {
                let id = id.clone();
                menu.child(detail_option(
                    "metadata-menu-item",
                    "Update Metadata",
                    cx,
                    move |_, cx| {
                        cx.emit(LibraryAction::EditMetadata(id.clone()));
                    },
                ))
            })
            .when(self.can_choose_poster(id), |menu| {
                if self.poster_pending(id) {
                    return menu.child(
                        div()
                            .px_3()
                            .py_2()
                            .text_color(theme::muted())
                            .child("Saving artwork…"),
                    );
                }
                let poster = picker.clone();
                let backdrop = picker.clone();
                menu.child(detail_option(
                    "choose-poster",
                    "Choose poster image",
                    cx,
                    move |_, cx| {
                        poster.update(cx, |p, cx| p.choose(false, cx));
                    },
                ))
                .child(detail_option(
                    "choose-backdrop",
                    "Choose background image",
                    cx,
                    move |_, cx| {
                        backdrop.update(cx, |p, cx| p.choose(true, cx));
                    },
                ))
            });
        if full {
            self.native_options(menu, item, cx)
        } else {
            menu
        }
    }

    fn title_options(&self, item: &Title, trailer:Option<String>, assets:&Entity<DetailAssets>, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = &item.id;
        let saved = item.saved || item.favorite;
        let watched = self.watch_state(item).watched;
        let watch_id = id.clone();
        let menu = detail_menu("detail-options", cx)
            .w(px(224.)).when_some(trailer,|menu,id|{let assets=assets.clone();menu.child(title_action("menu-trailer",cx,move|this,w,cx|{this.detail_menu=None;play_trailer(&assets,&id,w,cx);}).px_3().h(px(36.)).justify_start().child("Play trailer"))})
            .when(item.can_save.unwrap_or(true), |el| {
                let id = id.clone();
                el.child(detail_option(
                    "menu-list",
                    if saved {
                        "Remove from My List"
                    } else {
                        "Add to My List"
                    },
                    cx,
                    move |_, cx| {
                        cx.emit(LibraryAction::SetWatchlist {
                            id: id.clone(),
                            saved: !saved,
                        })
                    },
                ))
            })
            .child(detail_option(
                "menu-watched",
                if watched {
                    "Mark as unwatched"
                } else {
                    "Mark as watched"
                },
                cx,
                move |lib, cx| lib.set_title_watched(&watch_id, !watched, cx),
            ));
        self.native_options(menu, item, cx)
    }

    fn native_options(
        &self,
        menu: Stateful<Div>,
        item: &Title,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let id = &item.id;
        menu.when(
            self.markers_enabled
                && self.can_edit_metadata
                && item.can_edit_metadata
                && item.kind != "series",
            |menu| {
                let id = id.clone();
                menu.child(detail_option(
                    "edit-skip-markers",
                    "Skip markers",
                    cx,
                    move |_, cx| {
                        cx.emit(LibraryAction::EditMarkers(id.clone()));
                    },
                ))
            },
        )
        .when(
            self.downloads_enabled && item.available && item.kind != "series",
            |menu| {
                let id = id.clone();
                let title = item.title.clone();
                menu.child(detail_option(
                    "save-offline",
                    "Save offline copy",
                    cx,
                    move |_, cx| {
                        cx.emit(LibraryAction::Download {
                            id: id.clone(),
                            title: title.clone(),
                        });
                    },
                ))
            },
        )
        .when(item.can_save.unwrap_or(true), |menu| {
            let id = id.clone();
            let favorite = item.favorite;
            menu.child(detail_option(
                "favorite",
                if favorite {
                    "Remove favorite"
                } else {
                    "Add favorite"
                },
                cx,
                move |_, cx| {
                    cx.emit(LibraryAction::SetList {
                        id: id.clone(),
                        kind: "favorite",
                        enabled: !favorite,
                    })
                },
            ))
        })
        .child({
            let id = id.clone();
            detail_option("detail-viewer", "Open in viewer", cx, move |_, cx| {
                cx.emit(LibraryAction::Detail(id.clone()));
            })
        })
    }

    fn detail_tabs(&self, selection: Option<&SeriesSelection>, cx: &mut Context<Self>) -> Div {
        let details = selection.is_none_or(|state| state.show_details);
        div()
            .flex()
            .items_center()
            .gap_8()
            .border_b_1()
            .border_color(theme::panel_border())
            .when(selection.is_some(), |tabs| {
                tabs.child(detail_tab("episodes-tab", "Episodes", !details, false, cx))
            })
            .child(detail_tab("information-tab", "Details", details, true, cx))
    }

    fn detail_summary(&self, item: &Title,rich:Option<&DetailFields>,assets:&Entity<DetailAssets>,scale:f32,cx:&mut Context<Self>) -> Div {
        div()
            .w_full()
            .flex()
            .flex_col()
            .gap_8()
            .when_some(
                item.summary.as_ref().filter(|summary| !summary.is_empty()),
                |details, summary| {
                    details.child(
                        div().w_full().child(detail_heading("Summary")).child(
                            div()
                                .text_color(theme::muted())
                                .text_base()
                                .line_height(px(26.))
                                .child(summary.clone()),
                        ),
                    )
                },
            )
            .when_some(
                item.local_metadata
                    .as_ref()
                    .filter(|_| item.kind != "series"),
                |details, info| {
                    let fields = local_media_fields(info);
                    details.when(!fields.is_empty(), |details| {
                        details.child(
                            div().child(detail_heading("Local Media Info")).child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .gap_3()
                                    .children(fields.into_iter().map(|(label, value)| {
                                        div()
                                            .flex_1()
                                            .min_w(px(130.))
                                            .rounded_lg()
                                            .bg(theme::panel())
                                            .p_3()
                                            .child(
                                                div()
                                                    .text_size(px(12.))
                                                    .text_color(gpui::rgb(FIELD_LABEL))
                                                    .child(label.to_uppercase()),
                                            )
                                            .child(div().mt_1().child(value))
                                    })),
                            ),
                        )
                    })
                },
            ).when_some(rich.filter(|r|!r.cast.is_empty()), |body,r|body.child(div().child(detail_heading("Cast")).child(div().id("cast-rail").overflow_x_scroll().restrict_scroll_axis().flex().gap_4().pb_2().children(r.cast.iter().take(12).map(|credit|{
            let photo=image_for(assets,credit.image.as_deref(),true,scale,cx);
            div().w(px(80.)).flex_shrink_0().text_center().text_xs()
                .child(div().mx_auto().mb_2().size(px(64.)).rounded_full().bg(theme::surface_3()).flex().items_center().justify_center()
                    .when_some(photo.clone(),|p,image|p.child(img(image).size_full().rounded_full().object_fit(ObjectFit::Cover)))
                    .when(photo.is_none(),|p|p.child(credit.name.chars().next().map(|c|c.to_string()).unwrap_or_default())))
                .child(div().truncate().child(credit.name.clone())).when_some(credit.character.as_ref(),|el,c|el.child(div().truncate().text_color(theme::muted()).child(c.clone())))
        })))))
    }
}

// GPUI gradients have two stops. Paint adjacent strips of the CSS gradient
// directly on the window so there is no bitmap cache to resize or invalidate.
fn detail_fade(viewport_width: Pixels) -> impl IntoElement {
    const EDGE: &[(f32, f32)] = &[
        (0., 1.),
        (0.02, 0.74),
        (0.045, 0.52),
        (0.07, 0.36),
        (0.095, 0.25),
        (0.12, 0.17),
        (0.15, 0.11),
        (0.18, 0.065),
        (0.215, 0.034),
        (0.25, 0.012),
        (0.28, 0.),
    ];
    const BOTTOM: &[(f32, f32)] = &[
        (0., 0.04),
        (0.4, 0.),
        (0.52, 0.013),
        (0.57, 0.047),
        (0.62, 0.102),
        (0.66, 0.175),
        (0.70, 0.268),
        (0.74, 0.379),
        (0.78, 0.508),
        (0.81, 0.54),
        (0.89, 0.68),
        (1., 0.78),
    ];
    const BLEND: &[(f32, f32)] = &[
        (0., 0.),
        (0.16, 0.013),
        (0.27, 0.047),
        (0.38, 0.102),
        (0.48, 0.175),
        (0.58, 0.268),
        (0.67, 0.379),
        (0.76, 0.508),
        (0.85, 0.654),
        (0.93, 0.819),
        (1., 1.),
    ];
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let mut gradient =
                |bounds: gpui::Bounds<Pixels>, angle, color: gpui::Rgba, a: f32, b: f32| {
                    window.paint_quad(gpui::fill(
                        bounds,
                        linear_gradient(
                            angle,
                            linear_color_stop(color, 0.).opacity(a),
                            linear_color_stop(color, 1.).opacity(b),
                        ),
                    ));
                };
            for stops in EDGE.windows(2) {
                let [(a, alpha), (b, beta)] = [stops[0], stops[1]];
                let size = gpui::size(bounds.size.width * (b - a), bounds.size.height);
                gradient(
                    gpui::Bounds::new(
                        point(bounds.left() + bounds.size.width * a, bounds.top()),
                        size,
                    ),
                    90.,
                    theme::bg(),
                    alpha,
                    beta,
                );
                gradient(
                    gpui::Bounds::new(
                        point(bounds.right() - bounds.size.width * b, bounds.top()),
                        size,
                    ),
                    90.,
                    theme::bg(),
                    beta,
                    alpha,
                );
            }
            let blend = (viewport_width * 0.14).clamp(px(128.), px(208.));
            for (stops, height, tint) in [
                (BOTTOM, bounds.size.height, gpui::rgb(0)),
                (BLEND, blend, theme::bg()),
            ] {
                for pair in stops.windows(2) {
                    let [(a, alpha), (b, beta)] = [pair[0], pair[1]];
                    gradient(
                        gpui::Bounds::new(
                            point(bounds.left(), bounds.bottom() - height + height * a),
                            gpui::size(bounds.size.width, height * (b - a)),
                        ),
                        180.,
                        tint,
                        alpha,
                        beta,
                    );
                }
            }
        },
    )
    .absolute()
    .inset_0()
    .size_full()
}

fn title_action(
    id: impl Into<ElementId>,
    cx: &mut Context<Library>,
    action: impl Fn(&mut Library, &mut Window, &mut Context<Library>) + Clone + 'static,
) -> Stateful<Div> {
    let activate = action.clone();
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .gap_2()
        .focusable()
        .tab_stop(true)
        .cursor_pointer()
        .text_color(theme::text())
        .font_weight(FontWeight::MEDIUM)
        .hover(|style| style.bg(theme::control_veil()))
        .focus(|style| style.border_2().border_color(theme::accent()))
        .active(|style| style.bg(theme::active_bg()))
        .on_click(cx.listener(move |this, _, window, cx| action(this, window, cx)))
        .on_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
            if matches!(event.keystroke.key.as_str(), "enter" | "space") {
                activate(this, window, cx);
                cx.stop_propagation();
            }
        }))
}

fn detail_menu(id: &'static str, cx: &mut Context<Library>) -> Stateful<Div> {
    div()
        .id(id)
        .absolute()
        .occlude()
        .on_mouse_down_out(cx.listener(|this, _, _, cx| {
            this.detail_menu = None;
            cx.notify();
        }))
        .flex()
        .flex_col()
        .gap_1()
        .p_1()
        .rounded_xl()
        .border_1()
        .border_color(theme::panel_border())
        // SeasonActionsMenu / DetailHeroActions menus: --loom-panel + backdrop-blur-xl.
        .bg(theme::panel())
        .child(crate::ui::backdrop_blur(24., px(12.)))
        .shadow_lg()
}

fn detail_option(
    id: &'static str,
    label: &'static str,
    cx: &mut Context<Library>,
    action: impl Fn(&mut Library, &mut Context<Library>) + Clone + 'static,
) -> Stateful<Div> {
    title_action(id, cx, move |this, _, cx| {
        this.detail_menu = None;
        action(this, cx);
        cx.notify();
    })
    .h(px(36.))
    .justify_start()
    .rounded_md()
    .px_3()
    .child(label)
}

fn detail_tab(
    id: &'static str,
    label: &'static str,
    selected: bool,
    details: bool,
    cx: &mut Context<Library>,
) -> Stateful<Div> {
    title_action(id, cx, move |this, _, cx| {
        if let Page::Series(selection) = &mut this.page {
            selection.show_details = details;
            this.detail_menu = None;
            cx.notify();
        }
    })
    .pt_1()
    .pb_3()
    .border_b_2()
    .border_color(if selected { rgb(TEXT) } else { gpui::rgba(0) })
    .text_size(px(14.))
    .line_height(px(20.))
    .font_weight(FontWeight::SEMIBOLD)
    .text_color(rgb(if selected { TEXT } else { MUTED }))
    .child(label.to_uppercase())
}

fn detail_progress(progress: f32) -> Div {
    div()
        .absolute()
        .top_0()
        .bottom_0()
        .left_0()
        .w(relative(progress))
        .bg(gpui::rgba(0x00000033))
}

fn local_media_fields(info: &crate::catalog::LocalMetadata) -> Vec<(&'static str, String)> {
    let mut fields = Vec::with_capacity(4);
    if let Some((width, height)) = info
        .width
        .zip(info.height)
        .filter(|(width, height)| *width > 0 && *height > 0)
    {
        fields.push(("Resolution", format!("{width}x{height}")));
    }
    if let Some(duration) = info.duration_seconds.filter(|duration| *duration > 0.) {
        fields.push(("Duration", detail_duration(duration)));
    }
    if let Some(video) = info.video_codec.as_ref() {
        fields.push(("Video", video.clone()));
    }
    if let Some(audio) = info.audio_codec.as_ref() {
        let value = match info.audio_tracks.filter(|tracks| *tracks > 0) {
            Some(tracks) => format!("{audio} · {}", count_label(tracks, "track")),
            None => audio.clone(),
        };
        fields.push(("Audio", value));
    }
    fields
}

fn detail_heading(label: &'static str) -> Div {
    div()
        .text_size(px(18.))
        .font_weight(FontWeight::SEMIBOLD)
        .mb_3()
        .child(label)
}

fn detail_type(item: &Title) -> String {
    let kind = if item.anime {
        "Anime"
    } else if item.kind == "series" {
        "TV Show"
    } else {
        item.kind_label()
    };
    std::iter::once(kind)
        .chain(item.genres.iter().take(2).map(String::as_str))
        .collect::<Vec<_>>()
        .join(" · ")
}

fn detail_duration(seconds: f64) -> String {
    let minutes = (seconds / 60.).round().max(1.) as u64;
    if minutes >= 60 {
        format!("{}h {}m", minutes / 60, minutes % 60)
    } else {
        format!("{minutes}m")
    }
}
