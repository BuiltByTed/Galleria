import type { DragEndEvent, DragOverEvent, DragStartEvent } from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import type { Album, AlbumFolder } from '../types';
import { albumNameFromId, extractFolderId, reorderAlbums } from '../utils/dragDropHelpers';

interface DragDropHandlersProps {
  localAlbums: Album[];
  setLocalAlbums: (albums: Album[]) => void;
  localFolders: AlbumFolder[];
  setLocalFolders: (folders: AlbumFolder[]) => void;
  saveAlbumOrder: (albumsToSave: Album[]) => Promise<void>;
  saveFolderOrder: (foldersToSave: AlbumFolder[]) => Promise<void>;
  moveAlbumToFolder: (albumName: string, folderId: number | null) => Promise<void>;
  setActiveAlbumId: (value: string | null) => void;
  setActiveFolderId: (value: number | null) => void;
  setDragOverFolderId: (value: number | null) => void;
  setDragOverUncategorized: (value: boolean) => void;
  setIsDragging: (value: boolean) => void;
}

export const createDragDropHandlers = ({
  localAlbums, setLocalAlbums, localFolders, setLocalFolders,
  saveAlbumOrder, saveFolderOrder, moveAlbumToFolder, setActiveAlbumId,
  setActiveFolderId, setDragOverFolderId, setDragOverUncategorized, setIsDragging,
}: DragDropHandlersProps) => {
  const handleAlbumDragStart = ({ active }: DragStartEvent) => {
    const id = String(active.id);
    setIsDragging(true);
    setActiveAlbumId(albumNameFromId(id));
    setActiveFolderId(extractFolderId(id));
  };

  const handleAlbumDragOver = ({ active, over }: DragOverEvent) => {
    const name = albumNameFromId(String(active.id));
    const album = localAlbums.find(a => a.name === name);
    const target = String(over?.id);
    const folderId = target.startsWith('ghost-') ? extractFolderId(target.slice(6)) : null;
    setDragOverFolderId(album && album.folder_id !== folderId ? folderId : null);
    setDragOverUncategorized(target === 'ghost-uncategorized' && album?.folder_id != null);
  };

  const handleAlbumDragCancel = () => {
    setIsDragging(false);
    setActiveAlbumId(null);
    setActiveFolderId(null);
    setDragOverFolderId(null);
    setDragOverUncategorized(false);
  };

  const handleAlbumDragEnd = async ({ active, over }: DragEndEvent) => {
    handleAlbumDragCancel();
    if (!over || active.id === over.id) return;

    const activeId = String(active.id);
    const target = String(over.id);
    const folderId = extractFolderId(activeId);
    if (folderId !== null) {
      const from = localFolders.findIndex(f => f.id === folderId);
      const to = localFolders.findIndex(f => f.id === extractFolderId(target));
      if (from < 0 || to < 0) return;
      const reordered = arrayMove(localFolders, from, to);
      setLocalFolders(reordered);
      await saveFolderOrder(reordered);
      return;
    }

    const album = localAlbums.find(a => a.name === albumNameFromId(activeId));
    if (!album) return;
    const targetName = albumNameFromId(target);
    if (targetName !== null) {
      const reordered = reorderAlbums(localAlbums, album.name, targetName);
      if (reordered === localAlbums) return;
      setLocalAlbums(reordered);
      await saveAlbumOrder(reordered);
      return;
    }

    // Only explicit plus tiles can change a folder (and thus visibility).
    if (!target.startsWith('ghost-')) return;
    const destination = localFolders.find(f => f.id === extractFolderId(target.slice(6)));
    if (!destination && target !== 'ghost-uncategorized') return;
    const nextId = destination?.id ?? null;
    if ((album.folder_id ?? null) === nextId) return;

    await moveAlbumToFolder(album.name, nextId);
  };

  return { handleAlbumDragStart, handleAlbumDragOver, handleAlbumDragEnd, handleAlbumDragCancel };
};
