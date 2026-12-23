use super::{BTreeMap, HashMap, Title};

// Diagnose only the profile-visible catalog. A gap between indexed episodes
// is distinct from proving that another episode has aired.
pub(super) fn check(
    items: &[Title],
    ids: &HashMap<String, usize>,
    seasons: &HashMap<String, BTreeMap<i32, Vec<usize>>>,
) -> HashMap<usize, String> {
    let mut issues = HashMap::<usize, Vec<String>>::new();
    let mut movies = HashMap::new();
    for (index, item) in items.iter().enumerate() {
        if !item.available {
            issues
                .entry(index)
                .or_default()
                .push("Source unavailable".into());
        }
        if matches!(item.kind.as_str(), "series" | "movie") && !item.matched {
            issues
                .entry(index)
                .or_default()
                .push("No provider match".into());
        }
        if item.kind == "movie"
            && let Some(year) = item.year
        {
            movies
                .entry((item.title.trim().to_lowercase(), year))
                .or_insert_with(Vec::new)
                .push(index);
        }
    }
    for indices in movies.into_values().filter(|indexes| indexes.len() > 1) {
        for index in indices {
            issues
                .entry(index)
                .or_default()
                .push("Another catalog entry has this title and year".into());
        }
    }
    for (series_id, seasons) in seasons {
        let Some(&series) = ids.get(series_id) else {
            continue;
        };
        for (number, episodes) in seasons {
            if *number <= 0 {
                continue;
            }
            let mut previous = 0i32;
            let mut gaps = 0i64;
            for index in episodes {
                if let Some(episode) = items[*index].episode
                    && episode > 0
                {
                    if episode == previous {
                        issues
                            .entry(*index)
                            .or_default()
                            .push(format!("Repeated episode number S{number} E{episode}"));
                    } else {
                        gaps += i64::from(episode.saturating_sub(previous).saturating_sub(1));
                    }
                    previous = episode;
                }
            }
            if gaps > 0 {
                issues.entry(series).or_default().push(format!(
                    "Season {number}: {gaps} missing episode number{}",
                    if gaps == 1 { "" } else { "s" }
                ));
            }
        }
    }
    issues
        .into_iter()
        .map(|(index, reasons)| (index, reasons.join(" · ")))
        .collect()
}
