/**
 * AlbumContentPanel Component
 * Modal container for managing photos and videos in a selected album
 * Orchestrates header controls and photo/video grid/list view
 */

import React, { useState, useEffect } from 'react';
import type { DragStartEvent, DragEndEvent } from '@dnd-kit/core';
import { useTranslation } from 'react-i18next';
import AlbumContentPanelHeader from './AlbumContentPanelHeader';
import AlbumContentPanelGrid from './AlbumContentPanelGrid';
import { Album, Photo, UploadingImage } from '../types';
import { ModalDialog } from '../../ModalDialog';
import { ShuffleIcon } from '../../../icons';
import '../../PhotosModal.css';

type ViewMode = 'grid' | 'list';

interface AlbumContentPanelProps {
  selectedAlbum: string;
  albumPhotos: Photo[];
  uploadingImages: UploadingImage[];
  loadingPhotos: boolean;
  hasEverDragged: boolean;
  savingOrder: boolean;
  isDragging: boolean;
  isShuffling: boolean;
  localAlbums: Album[];
  deletingPhotoId: string | null;
  onClose: () => void;
  setCloseHandler: (handler: () => void) => void;
  onUploadPhotos: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onDeleteAlbum: (albumName: string) => void;
  onRenameAlbum: (oldName: string, newName: string) => Promise<void>;
  onShareAlbum: (albumName: string) => void;
  onUpdateVisibility: (albumName: string, visibility: {
    published: boolean;
    show_on_homepage: boolean;
    downloads_enabled: boolean;
  }) => Promise<boolean>;
  onPreviewAlbum: (albumName: string) => void;
  onSavePhotoOrder: () => void;
  onCancelPhotoOrder: () => void;
  onShufflePhotos: () => void;
  onShuffleStart: () => void;
  onShuffleEnd: () => void;
  onPhotoDragStart: (event: DragStartEvent, setActiveId?: (id: string | null) => void) => void;
  onPhotoDragEnd: (event: DragEndEvent, setActiveId?: (id: string | null) => void) => void;
  onOpenEditModal: (photo: Photo) => void;
  onDeletePhoto: (album: string, filename: string, photoTitle?: string, thumbnail?: string, mediaType?: 'photo' | 'video') => void;
  onMovePhoto?: (album: string, filename: string, photoTitle?: string, thumbnail?: string, mediaType?: 'photo' | 'video') => void;
  onRetryOptimization?: (album: string, filename: string) => void;
  onRetryAI?: (album: string, filename: string) => void;
  onRetryUpload?: (filename: string, albumName: string, uploadIndex?: number) => void;
  onDragOver: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragLeave: (e: React.DragEvent<HTMLDivElement>) => void;
  onDrop: (e: React.DragEvent<HTMLDivElement>) => void;
  shuffleButtonRef: React.RefObject<HTMLButtonElement | null>;
  canEdit: boolean;
  uploadBlocked?: boolean;
}

const AlbumContentPanel: React.FC<AlbumContentPanelProps> = ({
  selectedAlbum,
  albumPhotos,
  uploadingImages,
  loadingPhotos,
  deletingPhotoId,
  hasEverDragged,
  savingOrder,
  isDragging,
  isShuffling,
  localAlbums,
  onClose,
  setCloseHandler,
  onUploadPhotos,
  onDeleteAlbum,
  onRenameAlbum,
  onShareAlbum,
  onUpdateVisibility,
  onPreviewAlbum,
  onSavePhotoOrder,
  onCancelPhotoOrder,
  onShufflePhotos,
  onShuffleStart,
  onShuffleEnd,
  onPhotoDragStart,
  onPhotoDragEnd,
  onOpenEditModal,
  onDeletePhoto,
  onMovePhoto,
  onRetryOptimization,
  onRetryAI,
  onRetryUpload,
  onDragOver,
  onDragLeave,
  onDrop,
  shuffleButtonRef,
  canEdit,
  uploadBlocked = false,
}) => {
  const { t } = useTranslation();
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      return localStorage.getItem('photosViewMode') === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [photoActiveId, setPhotoActiveId] = useState<string | null>(null);
  const [activeOverlayId, setActiveOverlayId] = useState<string | null>(null);
  const [isClosing, setIsClosing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [headerHeight, setHeaderHeight] = useState(54);
  const panelRef = React.useRef<HTMLDivElement>(null);
  const uploadInputRef = React.useRef<HTMLInputElement>(null);
  const canUpload = canEdit && !uploadingImages.some(img => img.state !== 'complete' && img.state !== 'error');

  useEffect(() => {
    const header = document.querySelector<HTMLElement>('.header');
    if (!header) return;
    const measure = () => setHeaderHeight(header.offsetHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const changeView = (mode: ViewMode) => {
    setActiveOverlayId(null);
    setViewMode(mode);
    try {
      localStorage.setItem('photosViewMode', mode);
    } catch {
      // The view still works when storage is blocked.
    }
  };

  const shuffle = () => {
    setActiveOverlayId(null);
    onShufflePhotos();
  };

  const handleClose = () => {
    if (savingOrder || isClosing) return;
    if (hasEverDragged && canEdit) setConfirmDiscard(true);
    else setIsClosing(true);
  };

  useEffect(() => {
    if (!isClosing) return;
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300;
    const timer = window.setTimeout(onClose, duration);
    return () => window.clearTimeout(timer);
  }, [isClosing, onClose]);

  const handlePanelKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (photoActiveId || (event.target as Element).closest('dialog') || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      handleClose();
    }
    if (event.key !== 'Tab') return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
      'button:enabled, input:enabled, [tabindex="0"]'
    )).filter(control => control.getClientRects().length > 0);
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (first && last && (event.shiftKey ? event.target === first : event.target === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  useEffect(() => {
    const previousFocus = document.activeElement;
    panelRef.current?.querySelector<HTMLElement>('[data-close-panel]')?.focus({ preventScroll: true });
    // Save current overflow states
    const originalBodyOverflow = document.body.style.overflow;
    const originalBodyPosition = document.body.style.position;
    const originalBodyTop = document.body.style.top;
    const originalBodyWidth = document.body.style.width;
    const scrollY = window.scrollY;
    
    // Lock scrolling on body
    document.body.style.overflow = 'hidden';
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.width = '100%';
    
    // Also lock scrolling on admin-container if it exists
    const adminContainer = document.querySelector('.admin-container') as HTMLElement;
    const originalContainerOverflow = adminContainer?.style.overflow;
    if (adminContainer) {
      adminContainer.style.overflow = 'hidden';
    }
    
    // Register close handler so album deletion can trigger animation
    setCloseHandler(() => () => setIsClosing(true));
    
    // Restore on unmount
    return () => {
      document.body.style.overflow = originalBodyOverflow;
      document.body.style.position = originalBodyPosition;
      document.body.style.top = originalBodyTop;
      document.body.style.width = originalBodyWidth;
      window.scrollTo(0, scrollY);
      if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
      
      if (adminContainer && originalContainerOverflow !== undefined) {
        adminContainer.style.overflow = originalContainerOverflow;
      }
    };
  }, [setCloseHandler]);

  return (
    <>
      <div className={`photos-modal-backdrop ${isClosing ? 'closing' : ''}`} onClick={handleClose} />
      <div
        className={`photos-modal ${isDragging ? 'drag-over' : ''} ${isClosing ? 'closing' : ''} ${hasEverDragged ? 'has-reorder-bar' : ''}`}
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={selectedAlbum}
        style={{ '--album-header-height': `${headerHeight}px` } as React.CSSProperties}
        onKeyDown={handlePanelKey}
        onDragOver={canUpload ? onDragOver : event => event.preventDefault()}
        onDragLeave={canUpload ? onDragLeave : undefined}
        onDrop={canUpload ? onDrop : event => event.preventDefault()}
      >
        <AlbumContentPanelHeader
          selectedAlbum={selectedAlbum}
          localAlbums={localAlbums}
          albumPhotos={albumPhotos}
          uploadingImages={uploadingImages}
          viewMode={viewMode}
          onClose={handleClose}
          onUploadPhotos={onUploadPhotos}
          uploadInputRef={uploadInputRef}
          onDeleteAlbum={onDeleteAlbum}
          onRenameAlbum={onRenameAlbum}
          onShareAlbum={onShareAlbum}
          onUpdateVisibility={onUpdateVisibility}
          onPreviewAlbum={onPreviewAlbum}
          onShuffle={hasEverDragged || savingOrder ? undefined : shuffle}
          onViewModeChange={changeView}
          uploadBlocked={uploadBlocked}
          canEdit={canEdit}
        />

        <AlbumContentPanelGrid
          key={viewMode}
          onSelectFiles={() => uploadInputRef.current?.click()}
          uploadBlocked={uploadBlocked}
          albumPhotos={albumPhotos}
          uploadingImages={uploadingImages}
          loadingPhotos={loadingPhotos}
          activeId={photoActiveId}
          activeOverlayId={activeOverlayId}
          setActiveOverlayId={setActiveOverlayId}
          viewMode={viewMode}
          deletingPhotoId={deletingPhotoId}
          selectedAlbum={selectedAlbum}
          onPhotoDragStart={onPhotoDragStart}
          onPhotoDragEnd={onPhotoDragEnd}
          onOpenEditModal={onOpenEditModal}
          onDeletePhoto={onDeletePhoto}
          onMovePhoto={onMovePhoto}
          onRetryOptimization={onRetryOptimization}
          onRetryAI={onRetryAI}
          onRetryUpload={onRetryUpload}
          setActiveId={setPhotoActiveId}
          canEdit={canEdit}
        />

        {/* Reorder Controls (shown when dragging) - Now part of modal layout */}
        {hasEverDragged && canEdit && (
          <div className="photos-reorder-bar">
            <div className="photos-reorder-left">
              <button
                ref={shuffleButtonRef}
                onClick={shuffle}
                onPointerDown={event => {
                  if (event.button !== 0) return;
                  setActiveOverlayId(null);
                  onShuffleStart();
                }}
                onPointerUp={onShuffleEnd}
                onPointerLeave={onShuffleEnd}
                onPointerCancel={onShuffleEnd}
                className={`photos-btn btn-shuffle-order ${isShuffling ? 'shuffling-active' : ''}`}
                disabled={savingOrder}
                title={t('albumsManager.shufflePhotosTooltip')}
              >
                <ShuffleIcon width="16" height="16" />
                <span>{t('albumsManager.shuffle')}</span>
              </button>
              <span className="reorder-hint reorder-hint-desktop">{t('albumsManager.dragToReorder')}</span>
            </div>
            <div className="photos-reorder-right">
              <button 
                onClick={onCancelPhotoOrder} 
                className="photos-btn photos-btn-ghost" 
                disabled={savingOrder}
              >
                {t('common.cancel')}
              </button>
              <button 
                onClick={onSavePhotoOrder} 
                className="photos-btn photos-btn-success" 
                disabled={savingOrder}
              >
                {savingOrder ? t('albumsManager.savingOrder') : t('albumsManager.saveOrder')}
              </button>
            </div>
            <span className="reorder-hint reorder-hint-mobile">{t('albumsManager.dragToReorder')}</span>
          </div>
        )}
      </div>
      {confirmDiscard && (
        <ModalDialog title={t('common.confirmAction')} onClose={() => setConfirmDiscard(false)} className="edit-modal">
          <div className="edit-modal-body">{t('albumsManager.discardOrderPrompt', 'Discard your unsaved changes to the order of this album?')}</div>
          <div className="edit-modal-footer">
            <button className="btn-secondary" onClick={() => setConfirmDiscard(false)}>{t('common.cancel')}</button>
            <button className="btn-danger" onClick={() => {
              setConfirmDiscard(false);
              setIsClosing(true);
            }}>{t('notifications.settings.discard')}</button>
          </div>
        </ModalDialog>
      )}
    </>
  );
};

export default AlbumContentPanel;
