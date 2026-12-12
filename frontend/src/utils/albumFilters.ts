/** Album navigation accepts both SQLite flags and JSON booleans. */
interface Album {
  name: string;
  published: boolean | number;
  folder_id?: number | null;
}

interface Folder {
  id: number;
  name: string;
  published: boolean | number;
}

const isPublished = (item: Album | Folder) =>
  item.published === true || item.published === 1;

export function filterAlbums(albums: Album[], isAuthenticated: boolean): Album[] {
  return albums.filter(album => album.name !== 'homepage' && (isAuthenticated || isPublished(album)));
}

export function filterFolders(folders: Folder[], isAuthenticated: boolean): Folder[] {
  return isAuthenticated ? folders : folders.filter(isPublished);
}

/** Legacy responses are flat arrays. Older public servers return names only. */
export function processAlbumData(
  data: unknown,
  isAuthenticated: boolean
): { albums: Album[]; folders: Folder[] } {
  const legacy = Array.isArray(data);
  const source = legacy ? data : data && typeof data === 'object' && 'albums' in data ? data.albums : [];
  const rawFolders = data && typeof data === 'object' && 'folders' in data ? data.folders : [];
  const folders = filterFolders(
    Array.isArray(rawFolders) ? rawFolders.filter(folder => folder && typeof folder.name === 'string' && Number.isInteger(folder.id)) : [],
    isAuthenticated
  );
  const albums = Array.isArray(source) ? source
    .map(album => typeof album === 'string' ? { name: album, published: true, folder_id: null } : album)
    .filter(album => album && typeof album.name === 'string' && album.name.length > 0) : [];
  const visible = filterAlbums(albums, isAuthenticated);
  if (legacy || isAuthenticated) return { albums: visible, folders };

  const folderIds = new Set(folders.map(folder => folder.id));
  return {
    albums: visible.filter(album => album.folder_id == null || folderIds.has(album.folder_id)),
    folders,
  };
}
