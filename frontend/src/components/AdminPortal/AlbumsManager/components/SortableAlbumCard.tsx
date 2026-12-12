/**
 * Sortable Album Card Component
 * Drag-and-drop enabled album card with drop zone for file uploads
 */

import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Album } from '../types';
import { DragHandleIcon, LockIcon, ImageIcon, FolderMinusIcon, UploadIcon, ChevronUpIcon, ChevronDownIcon, FolderArrowIcon } from '../../../icons';

interface SortableAlbumCardProps {
  album: Album;
  isSelected: boolean;
  isAnimating: boolean;
  isDragOver: boolean;
  uploadProgress?: { completed: number; total: number } | null;
  onClick: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onRemoveFromFolder?: (albumName: string) => void;
  onMoveUp?: (albumName: string) => void;
  onMoveDown?: (albumName: string) => void;
  onMoveToFolder?: (albumName: string) => void;
  isFirst?: boolean;
  isLast?: boolean;
  hasFolders?: boolean;
  canEdit: boolean;
}

const SortableAlbumCard: React.FC<SortableAlbumCardProps> = ({
  album,
  isSelected,
  isAnimating,
  isDragOver,
  uploadProgress,
  onClick,
  onDragOver,
  onDragLeave,
  onDrop,
  onRemoveFromFolder,
  onMoveUp,
  onMoveDown,
  onMoveToFolder,
  isFirst,
  isLast,
  hasFolders = false,
  canEdit,
}) => {
  const { t } = useTranslation();
  // Detect if we're on mobile
  const [isMobile, setIsMobile] = useState(false);
  
  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth <= 768);
    };
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ 
    id: `album:${album.name}`,
    disabled: !canEdit || isMobile,
    animateLayoutChanges: () => true, // Always animate layout changes
  });
  

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`album-card ${isSelected ? 'selected' : ''} ${album.published === false ? 'unpublished' : ''} ${isAnimating ? 'animating' : ''} ${isDragging ? 'dragging' : ''} ${isDragOver ? 'drag-over-album' : ''}`}
      data-album-name={album.name}
      onPointerDown={canEdit && !isMobile ? event => {
        const control = (event.target as Element).closest('button');
        if (!control || control.matches('.album-open, .album-drag-handle')) listeners?.onPointerDown?.(event);
      } : undefined}
      onDragOver={canEdit && !isMobile ? onDragOver : undefined}
      onDragLeave={canEdit && !isMobile ? onDragLeave : undefined}
      onDrop={canEdit && !isMobile ? onDrop : undefined}
    >
      <div className="album-card-header">
        <h4>
          <button type="button" className="album-open" title={album.name} onClick={onClick}>
            {album.published === false
              ? <span className="album-private" role="img" aria-label={t('albumsManager.unpublished')}><LockIcon width="18" height="18" /></span>
              : <ImageIcon width="18" height="18" />}
            <span className="album-name">{album.name}</span>
          </button>
        </h4>
        {canEdit && !isMobile && (
          <button
            ref={setActivatorNodeRef}
            type="button"
            className="album-drag-handle"
            {...attributes}
            onKeyDown={event => listeners?.onKeyDown?.(event)}
            aria-label={album.name}
          >
            <DragHandleIcon width="18" height="18" />
          </button>
        )}
      </div>
      {uploadProgress && uploadProgress.total > 0 ? (
        <div className="album-upload-progress">
          <div className="upload-progress-text">
            {t('sse.uploadingLabel')}: {uploadProgress.completed}/{uploadProgress.total}
          </div>
          <div className="upload-progress-bar-container">
            <div
              className="upload-progress-bar"
              style={{ width: `${(uploadProgress.completed / uploadProgress.total) * 100}%` }}
            />
          </div>
        </div>
      ) : album.photoCount !== undefined ? (
        <div className="album-badge">
          {album.photoCount} · {album.published === false ? t('albumsManager.unpublished') : t('albumsManager.published')}
        </div>
      ) : null}
      {canEdit && onRemoveFromFolder && album.folder_id && (
        <button
          className="album-remove-folder-btn"
          onClick={(e) => {
            e.stopPropagation();
            onRemoveFromFolder(album.name);
          }}
          title={t('albumsManager.removeFromFolder', 'Remove from folder')}
        >
          <FolderMinusIcon width="16" height="16" />
        </button>
      )}
      
      {/* Desktop: Move to folder button */}
      {canEdit && !isMobile && onMoveToFolder && hasFolders && (
        <button
          className="album-move-folder-btn"
          onClick={(e) => {
            e.stopPropagation();
            onMoveToFolder(album.name);
          }}
          title={t('albumsManager.moveToFolder')}
        >
          <FolderArrowIcon width="16" height="16" />
        </button>
      )}
      
      {/* Mobile: Arrow buttons for reordering and move to folder */}
      {canEdit && isMobile && (onMoveUp || onMoveDown || onMoveToFolder) && (
        <div className="album-mobile-arrows">
          {!isFirst && onMoveUp && (
            <button
              className="arrow-btn arrow-up"
              onClick={(e) => {
                e.stopPropagation();
                onMoveUp(album.name);
              }}
              title={t('albumsManager.moveUp')}
            >
              <ChevronUpIcon width="16" height="16" />
            </button>
          )}
          {!isLast && onMoveDown && (
            <button
              className="arrow-btn arrow-down"
              onClick={(e) => {
                e.stopPropagation();
                onMoveDown(album.name);
              }}
              title={t('albumsManager.moveDown')}
            >
              <ChevronDownIcon width="16" height="16" />
            </button>
          )}
          {onMoveToFolder && hasFolders && (
            <button
              className="arrow-btn move-to-folder-btn"
              onClick={(e) => {
                e.stopPropagation();
                onMoveToFolder(album.name);
              }}
              title={t('albumsManager.moveToFolder')}
            >
              <FolderArrowIcon width="16" height="16" />
            </button>
          )}
        </div>
      )}
      {isDragOver && (
        <div className="album-drop-overlay">
          <UploadIcon width="32" height="32" />
          <span>{t('albumsManager.upload')}</span>
        </div>
      )}
    </div>
  );
};

export default SortableAlbumCard;
