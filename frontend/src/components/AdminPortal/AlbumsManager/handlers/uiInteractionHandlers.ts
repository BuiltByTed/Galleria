import type React from 'react';
import { validateImageFiles, sanitizeAndTitleCase } from '../utils/albumHelpers';
import { readDroppedFiles } from '../utils/droppedFiles';

interface UIInteractionHandlersProps {
  setShowNewAlbumModal: (show: boolean) => void;
  setNewAlbumFiles: (files: File[]) => void;
  setNewAlbumModalName: (name: string) => void;
  setIsGhostAlbumDragOver: (value: boolean) => void;
  setDragOverFolderGhostTile: (folderId: number | null) => void;
  setTargetFolderId: (id: number | null) => void;
  ghostTileFileInputRef: React.RefObject<HTMLInputElement | null>;
  folderGhostTileRefs: React.MutableRefObject<Map<number, React.RefObject<HTMLInputElement>>>;
  setMessage: (message: { type: 'success' | 'error'; text: string }) => void;
  disabled: boolean;
  t: (key: string) => string;
}

export const createUIInteractionHandlers = ({
  setShowNewAlbumModal, setNewAlbumFiles, setNewAlbumModalName, setIsGhostAlbumDragOver,
  setDragOverFolderGhostTile, setTargetFolderId, ghostTileFileInputRef,
  folderGhostTileRefs, setMessage, disabled, t,
}: UIInteractionHandlersProps) => {
  const openAlbumDialog = (folderId: number | null, files: File[], directory = '') => {
    const { valid, invalid } = validateImageFiles(files);
    if (!valid.length) {
      setMessage({ type: 'error', text: t('albumsManager.noValidImageFiles') });
      return;
    }
    if (invalid.length) {
      setMessage({ type: 'error', text: `${t('albumsManager.uploadFailed')}: ${invalid.map(file => file.name).join(', ')}` });
    }
    const folderName = directory || valid[0].webkitRelativePath?.split('/')[0] || '';
    setTargetFolderId(folderId);
    setNewAlbumModalName(sanitizeAndTitleCase(folderName));
    setNewAlbumFiles(valid);
    setShowNewAlbumModal(true);
  };

  const handleDrop = async (event: React.DragEvent, folderId: number | null = null) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOverFolderGhostTile(null);
    setIsGhostAlbumDragOver(false);
    if (disabled) return;
    try {
      const { files, folderName } = await readDroppedFiles(event.dataTransfer);
      openAlbumDialog(folderId, files, folderName);
    } catch {
      setMessage({ type: 'error', text: t('albumsManager.uploadFailed') });
    }
  };

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>, folderId: number | null = null) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!disabled && files.length) openAlbumDialog(folderId, files);
  };

  const handleDragOver = (event: React.DragEvent, folderId: number | null = null) => {
    event.preventDefault();
    event.stopPropagation();
    if (disabled) return;
    setIsGhostAlbumDragOver(folderId === null);
    setDragOverFolderGhostTile(folderId);
  };

  const handleDragLeave = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setIsGhostAlbumDragOver(false);
    setDragOverFolderGhostTile(null);
  };

  return {
    handleGhostTileClick: () => { if (!disabled) ghostTileFileInputRef.current?.click(); },
    handleGhostTileDragOver: handleDragOver,
    handleGhostTileDragLeave: handleDragLeave,
    handleGhostTileDrop: handleDrop,
    handleGhostTileFileSelect: handleFileSelect,
    handleCreateAlbumInFolder: (folderId: number) => {
      if (disabled) return;
      setTargetFolderId(folderId);
      setShowNewAlbumModal(true);
    },
    handleFolderGhostTileClick: (folderId: number) => {
      if (!disabled) folderGhostTileRefs.current.get(folderId)?.current?.click();
    },
    handleFolderGhostTileDragOver: handleDragOver,
    handleFolderGhostTileDragLeave: handleDragLeave,
    handleFolderGhostTileDrop: handleDrop,
    handleFolderGhostTileFileSelect: handleFileSelect,
  };
};
