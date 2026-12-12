/**
 * Mobile Reorder Handlers
 * Handlers for moving albums and folders up/down using arrow buttons on mobile
 */

import { Album, Folder } from '../types';
import { reorderAlbums } from '../utils/dragDropHelpers';

interface MobileReorderHandlersParams {
  localAlbums: Album[];
  setLocalAlbums: React.Dispatch<React.SetStateAction<Album[]>>;
  localFolders: Folder[];
  setLocalFolders: React.Dispatch<React.SetStateAction<Folder[]>>;
  saveAlbumOrder: (albumsToSave: Album[]) => Promise<void>;
  saveFolderOrder: (foldersToSave: Folder[]) => Promise<void>;
}

export const createMobileReorderHandlers = ({
  localAlbums,
  setLocalAlbums,
  localFolders,
  setLocalFolders,
  saveAlbumOrder,
  saveFolderOrder,
}: MobileReorderHandlersParams) => {
  const moveAlbum = async (name: string, direction: -1 | 1) => {
    const reordered = reorderAlbums(localAlbums, name, direction);
    if (reordered === localAlbums) return;
    setLocalAlbums(reordered);
    await saveAlbumOrder(reordered);
  };
  const handleAlbumMoveUp = (name: string) => moveAlbum(name, -1);
  const handleAlbumMoveDown = (name: string) => moveAlbum(name, 1);

  /**
   * Move a folder up in the folder list
   */
  const handleFolderMoveUp = async (folderId: number) => {
    const folderIndex = localFolders.findIndex(f => f.id === folderId);
    if (folderIndex <= 0) return; // Already at the top
    
    // Swap positions
    const newFolders = [...localFolders];
    [newFolders[folderIndex - 1], newFolders[folderIndex]] = [newFolders[folderIndex], newFolders[folderIndex - 1]];
    
    setLocalFolders(newFolders);
    
    // Save immediately
    await saveFolderOrder(newFolders);
  };

  /**
   * Move a folder down in the folder list
   */
  const handleFolderMoveDown = async (folderId: number) => {
    const folderIndex = localFolders.findIndex(f => f.id === folderId);
    if (folderIndex < 0 || folderIndex >= localFolders.length - 1) return; // Already at the bottom or not found
    
    // Swap positions
    const newFolders = [...localFolders];
    [newFolders[folderIndex], newFolders[folderIndex + 1]] = [newFolders[folderIndex + 1], newFolders[folderIndex]];
    
    setLocalFolders(newFolders);
    
    // Save immediately
    await saveFolderOrder(newFolders);
  };

  return {
    handleAlbumMoveUp,
    handleAlbumMoveDown,
    handleFolderMoveUp,
    handleFolderMoveDown,
  };
};

