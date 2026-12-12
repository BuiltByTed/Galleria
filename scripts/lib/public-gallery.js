// The standalone cache generators also run on upgrades before the API starts.
// Only publish albums that are public in the same SQLite snapshot as their media.
export function publicGallery(db) {
  const has = (table, column) => db.pragma('table_info(' + table + ')').some(c => c.name === column);
  const hasParent = has('albums', 'folder_id');
  const hasFolders = has('album_folders', 'published');
  const sort = table => has(table, 'sort_order') ? 'sort_order IS NULL, sort_order, name' : 'name';
  const folders = hasFolders ? db.prepare(`
    SELECT id, name FROM album_folders WHERE published = 1 ORDER BY ${sort('album_folders')}
  `).all().map(folder => ({ ...folder, published: true })) : [];
  const publicIds = new Set(folders.map(folder => folder.id));

  const albums = db.prepare(`
    SELECT name,
      ${hasParent ? 'folder_id' : 'NULL AS folder_id'},
      ${has('albums', 'downloads_enabled') ? 'downloads_enabled' : '1 AS downloads_enabled'},
      ${has('albums', 'show_on_homepage') ? 'show_on_homepage' : '0 AS show_on_homepage'}
    FROM albums WHERE published = 1
    ORDER BY ${sort('albums')}
  `).all().filter(album =>
    /^[a-zA-Z0-9 _-]+$/.test(album.name) &&
    !/^(homepage|albums-list|_metadata)$/i.test(album.name) &&
    (album.folder_id === null || publicIds.has(album.folder_id))
  );
  return { albums, folders };
}

export function albumReader(db) {
  const query = db.prepare(`
    SELECT filename, title, description, media_type FROM image_metadata
    WHERE album = ? ORDER BY sort_order IS NULL, sort_order, filename
  `);
  return album => query.all(album.name).map(image => [
    image.filename,
    image.title || image.filename.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' '),
    image.media_type === 'video' ? 1 : 0,
    image.description || null,
    album.downloads_enabled === 1 ? 1 : 0
  ]);
}

export function homepagePhotos(album, images) {
  return images.map(([filename, title, ...rest]) => [filename, title, album.name, ...rest]);
}
