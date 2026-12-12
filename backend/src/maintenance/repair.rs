use crate::{ApiError, ApiResult, App, albums, safe_path, valid_name};
use rusqlite::{Connection, TransactionBehavior, params};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

struct Media {
    id: i64,
    name: String,
    title: String,
    description: String,
}

pub(super) fn normalized(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(|c| !matches!(c, '-' | '_') && !c.is_whitespace())
        .collect()
}

pub(super) fn run(app: &App, db: &mut Connection, command: &str, apply: bool) -> ApiResult<()> {
    let mode = if apply {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let tx = db.transaction_with_behavior(mode)?;
    let mut moved = albums::Renames::default();
    let mut count = 0;
    // Only hold one album's descriptions and file names in memory.
    let albums = tx
        .prepare("SELECT DISTINCT album FROM image_metadata ORDER BY album")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for album in albums {
        let media = tx
            .prepare_cached(
                "SELECT id,filename,coalesce(title,''),coalesce(description,'')
             FROM image_metadata WHERE album=?1 ORDER BY id",
            )?
            .query_map([&album], |row| {
                Ok(Media {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    title: row.get(2)?,
                    description: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if command == "fix-duplicate-images" {
            count += duplicates(app, &tx, &album, &media, apply)?;
            continue;
        }
        let originals = safe_path(&app.data, &["photos", &album])?;
        let mut files = HashSet::new();
        let mut by_case: HashMap<String, Vec<String>> = HashMap::new();
        for entry in fs::read_dir(originals)? {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            if let Ok(name) = entry.file_name().into_string() {
                by_case
                    .entry(name.to_lowercase())
                    .or_default()
                    .push(name.clone());
                files.insert(name);
            }
        }

        // A video and a still can have distinct originals but share a poster.
        // Consider both unregistered files and rows with missing originals.
        let mut owners: HashMap<String, HashSet<String>> = HashMap::new();
        for name in files.iter().chain(media.iter().map(|m| &m.name)) {
            owners
                .entry(asset_key(name))
                .or_default()
                .insert(name.clone());
        }
        let sync = command == "sync-db-to-disk";
        for item in media {
            let old = &item.name;
            let new = match command {
                "normalize-all-filenames" => old.replace('-', " "),
                "collapse-spaces-in-db" => old
                    .split(' ')
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
                    .trim()
                    .to_owned(),
                "sync-db-to-disk" => {
                    if files.contains(old) {
                        continue;
                    }
                    let Some([exact]) = by_case.get(&old.to_lowercase()).map(Vec::as_slice) else {
                        return Err(ApiError::conflict(format!(
                            "Missing or ambiguous original for media ID {}",
                            item.id
                        )));
                    };
                    exact.clone()
                }
                _ => return Err(ApiError::bad("Unknown filename repair")),
            };
            if new == *old {
                continue;
            }
            if !valid_name(&new) || new.starts_with('.') || extension(old) != extension(&new) {
                return Err(ApiError::bad(format!(
                    "Invalid filename for media ID {}",
                    item.id
                )));
            }
            if !sync && !files.contains(old) {
                return Err(ApiError::conflict(format!(
                    "Missing original for media ID {}",
                    item.id
                )));
            }
            for key in [asset_key(old), asset_key(&new)] {
                if owners.get(&key).is_some_and(|names| {
                    names
                        .iter()
                        .any(|name| name != old && !(sync && *name == new))
                }) {
                    return Err(ApiError::conflict(format!(
                        "Filename or poster collision for media ID {}",
                        item.id
                    )));
                }
            }
            if sync && tx.query_row("SELECT EXISTS(SELECT 1 FROM image_metadata WHERE album=?1 AND filename=?2 AND id<>?3)",
                params![album, new, item.id], |r| r.get::<_,bool>(0))? {
                return Err(ApiError::conflict("Original already belongs to another record"));
            }
            owners
                .entry(asset_key(&new))
                .or_default()
                .insert(new.clone());
            let sources = albums::media_paths(app, &album, old)?;
            let targets = albums::media_paths(app, &album, &new)?;
            println!("Rename {album:?} {old:?} => {new:?}");
            for (from, to) in sources.into_iter().zip(targets).skip(usize::from(sync)) {
                if from == to {
                    continue;
                }
                let exists = from.try_exists()?;
                if to.try_exists()? && (exists || !sync) {
                    return Err(ApiError::conflict(format!(
                        "Destination exists for media ID {}",
                        item.id
                    )));
                }
                if exists && apply {
                    moved.rename(from, to)?;
                }
            }
            if apply {
                tx.execute("UPDATE image_metadata SET filename=?1,updated_at=CURRENT_TIMESTAMP WHERE id=?2",
                    params![new, item.id])?;
            }
            count += 1;
        }
    }
    tx.commit()?;
    moved.commit();
    if apply {
        println!("Applied {count} changes.");
    } else {
        println!("{count} pending changes. Run offline with --apply to commit.");
    }
    Ok(())
}

fn asset_key(name: &str) -> String {
    albums::poster_key(name).unwrap_or_else(|| name.to_lowercase())
}

fn extension(name: &str) -> Option<String> {
    Path::new(name)
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
}

fn duplicates(
    app: &App,
    db: &Connection,
    album: &str,
    media: &[Media],
    apply: bool,
) -> ApiResult<usize> {
    let mut groups: BTreeMap<String, Vec<&Media>> = BTreeMap::new();
    for item in media {
        groups.entry(normalized(&item.name)).or_default().push(item);
    }
    let mut count = 0;
    for group in groups.values().filter(|g| g.len() > 1) {
        println!(
            "Similar media IDs {:?}",
            group.iter().map(|m| m.id).collect::<Vec<_>>()
        );
        let mut files = Vec::new();
        for row in group {
            let path = safe_path(&app.data, &["photos", album, &row.name])?;
            if path.try_exists()? {
                if !path.is_file() {
                    return Err(ApiError::conflict("Unexpected media path type"));
                }
                files.push(*row);
            }
        }
        // Similar names alone never justify deleting records. Keep real files,
        // unique annotations, and videos referenced by scoped share links.
        let [keep] = files.as_slice() else { continue };
        for row in group {
            if row.id == keep.id
                || (!row.title.is_empty() && row.title != row.name && row.title != keep.title)
                || (!row.description.is_empty() && row.description != keep.description)
                || db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM share_links WHERE video_id=?1)",
                    [row.id],
                    |r| r.get::<_, bool>(0),
                )?
            {
                continue;
            }
            println!("Stale media record {}", row.id);
            if apply {
                db.execute("DELETE FROM image_metadata WHERE id=?1", [row.id])?;
            }
            count += 1;
        }
    }
    Ok(count)
}
