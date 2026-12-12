import type { Album } from '../types';

export const isDraggingFolder = (id: string) => /^folder-\d+$/.test(id);
export const extractFolderId = (id: string) => isDraggingFolder(id) ? Number(id.slice(7)) : null;
export const albumNameFromId = (id: string) => id.startsWith('album:') ? id.slice(6) : null;

/** Reorder only the visible siblings, preserving all other folders' positions. */
export function reorderAlbums(albums: Album[], name: string, target: string | -1 | 1): Album[] {
  const album = albums.find(a => a.name === name);
  if (!album) return albums;
  const folderId = album.folder_id ?? null;
  const inFolder = (a: Album) => (a.folder_id ?? null) === folderId;
  const siblings = albums.filter(inFolder);
  const from = siblings.indexOf(album);
  const to = typeof target === 'number' ? from + target : siblings.findIndex(a => a.name === target);
  if (to < 0 || to >= siblings.length || from === to) return albums;

  siblings.splice(from, 1);
  siblings.splice(to, 0, album);
  let index = 0;
  return albums.map(a => inFolder(a) ? siblings[index++] : a);
}
