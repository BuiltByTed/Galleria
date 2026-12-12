/**
 * Albums Manager - Main Orchestrator
 * Manages albums, photos, uploads, and image optimization
 * 
 * Refactored to use extracted components:
 * - SortableAlbumCard: Drag-and-drop album cards
 * - SortablePhotoItem: Drag-and-drop photo thumbnails
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../config';
import { useSearchParams } from 'react-router-dom';
import { UploadingImage, AlbumsManagerProps, ConfirmModalConfig, Photo } from './types';
import { trackAlbumCreated } from '../../../utils/analytics';
import { useSSEToaster } from '../../../contexts/SSEToasterContext';
import AlbumContentPanel from './components/AlbumContentPanel';
import AlbumToolbar from './components/AlbumToolbar';
import FoldersSection from './components/FoldersSection';
import UncategorizedSection from './components/UncategorizedSection';
import ModalsCollection from './components/ModalsCollection';
import { useAlbumManagement } from './hooks/useAlbumManagement';
import { usePhotoManagement } from './hooks/usePhotoManagement';
import { useFolderManagement } from './hooks/useFolderManagement';
import { isValidAlbumName } from './utils/albumHelpers';
import { customCollisionDetection } from './utils/collisionDetection';
import { createDragDropHandlers } from './handlers/dragDropHandlers';
import { createFolderHandlers } from './handlers/folderHandlers';
import { createUploadHandlers } from './handlers/uploadHandlers';
import { createAlbumHandlers } from './handlers/albumHandlers';
import { createUIInteractionHandlers } from './handlers/uiInteractionHandlers';
import { createPhotoHandlers } from './handlers/photoHandlers';
import { createMobileReorderHandlers } from './handlers/mobileReorderHandlers';
import { createOptimizationStreamHandlers } from './handlers/optimizationStreamHandlers';
import { mergeCompletedPhotos } from './handlers/optimizationStreamState';
import '../AlbumsManager.css';
import '../PhotoOrderControls.css';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragOverlay,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  rectSortingStrategy,
} from '@dnd-kit/sortable';


const AlbumsManager: React.FC<AlbumsManagerProps> = ({
  albums,
  folders,
  loadAlbums,
  setMessage,
  userRole,
}) => {
  const { t, i18n } = useTranslation();
  // Check if user can edit (admin or manager)
  const canEdit = userRole === 'admin' || userRole === 'manager';
  const [searchParams, setSearchParams] = useSearchParams();
  
  // Confirmation modal state (needed early for hooks)
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [confirmConfig, setConfirmConfig] = useState<ConfirmModalConfig | null>(null);
  
  // Track which photo is being deleted for animation
  const [deletingPhotoId, setDeletingPhotoId] = useState<string | null>(null);
  
  // Store reference to AlbumContentPanel close handler for album deletion
  const [albumContentPanelCloseHandler, setAlbumContentPanelCloseHandler] = useState<(() => void) | null>(null);
  
  // Helper function to show confirmation dialog
  const showConfirmation = useCallback((config: ConfirmModalConfig) => {
    setConfirmConfig(config);
    setShowConfirmModal(true);
  }, []);
  
  // Use custom hooks for album, photo, and folder management
  const albumManagement = useAlbumManagement({ albums, folders, setMessage, loadAlbums });
  const photoManagement = usePhotoManagement({ setMessage });
  const folderManagement = useFolderManagement({ setMessage, loadAlbums });
  
  // Get SSE toaster context for real-time title updates
  const sseToaster = useSSEToaster();
  
  // Extract commonly used values from hooks
  const {
    localAlbums,
    setLocalAlbums,
    localFolders,
    setLocalFolders,
    animatingAlbum,
  } = albumManagement;
  
  const {
    selectedAlbum,
    albumPhotos,
    setAlbumPhotos,
    setOriginalPhotoOrder,
    persistOrder,
    loadingPhotos,
    hasEverDragged,
    savingOrder,
    selectAlbum: selectAlbumInternal,
    deselectAlbum: deselectAlbumInternal,
    editingPhoto,
    editTitleValue,
    setEditTitleValue,
    editDescriptionValue,
    setEditDescriptionValue,
    showEditModal,
    openEditModal,
    closeEditModal,
    handleEditSave,
  } = photoManagement;
  
  // Upload state (declare before useEffect that uses it)
  const [uploadingImages, setUploadingImages] = useState<UploadingImage[]>([]);
  const mounted = useRef(true);
  const [stream] = useState(createOptimizationStreamHandlers);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stream.close();
    };
  }, [stream]);
  const uploadBatchSizeRef = useRef(0); // Track original batch size
  const [uploadingAlbum, setUploadingAlbum] = useState<string>(''); // Track which album is uploading
  
  useEffect(() => {
    const albumParam = searchParams.get('album');
    if (albumParam && albumParam !== selectedAlbum && albums.some(a => a.name === albumParam)) {
      selectAlbumInternal(albumParam);
    } else if (selectedAlbum && (!albumParam || (albumParam !== selectedAlbum && !albums.some(a => a.name === albumParam)))) {
      deselectAlbumInternal();
    }
  }, [albums, searchParams, selectedAlbum, selectAlbumInternal, deselectAlbumInternal]);

  const selectAlbum = useCallback((albumName: string) => {
    const params = new URLSearchParams(searchParams);
    params.set('album', albumName);
    setSearchParams(params);
  }, [searchParams, setSearchParams]);

  const deselectAlbum = useCallback(() => {
    const params = new URLSearchParams(searchParams);
    params.delete('album');
    setSearchParams(params);
  }, [searchParams, setSearchParams]);

  const activeUploads = uploadingImages.some(img => img.state !== 'complete' && img.state !== 'error');
  useEffect(() => {
    if (!activeUploads && !hasEverDragged) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warnBeforeLeaving);
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving);
  }, [activeUploads, hasEverDragged]);

  const uploadProgress = activeUploads ? {
    album: uploadingAlbum,
    completed: uploadingImages.filter(img => img.state === 'complete').length,
    total: uploadingImages.length,
  } : null;
  const panelUploads = React.useMemo(
    () => uploadingAlbum === selectedAlbum ? uploadingImages : [],
    [uploadingAlbum, selectedAlbum, uploadingImages]
  );
  const visiblePhotos = React.useMemo(() => {
    if (!panelUploads.length) return albumPhotos;
    const ids = new Set(panelUploads.filter(img => img.state === 'optimizing' ||
      img.state === 'generating-title' || img.state === 'complete').map(img => `${selectedAlbum}/${img.filename}`));
    return albumPhotos.filter(photo => !ids.has(photo.id));
  }, [albumPhotos, panelUploads, selectedAlbum]);

  // A failed file must not leave the rest of the batch locked. Retain failed
  // tiles for manual retry while the album is open, and release them on close.
  useEffect(() => {
    if (activeUploads || !uploadingAlbum || !uploadingImages.length) return;
    const inPanel = selectedAlbum === uploadingAlbum;
    if (!uploadBatchSizeRef.current) {
      if (!inPanel) {
        setUploadingImages([]);
        setUploadingAlbum('');
      }
      return;
    }
    if (inPanel && loadingPhotos) return;

    uploadBatchSizeRef.current = 0;
    const completed = uploadingImages.flatMap(img => img.state === 'complete' && img.photo ? [img.photo] : []);
    const failed = uploadingImages.filter(img => img.state === 'error');
    if (completed.length) {
      void persistOrder(uploadingAlbum, completed, true);
      if (inPanel) {
        setAlbumPhotos(prev => mergeCompletedPhotos(completed, prev));
        setOriginalPhotoOrder(prev => mergeCompletedPhotos(completed, prev));
      } else {
        setMessage({
          type: 'success',
          text: t('albumsManager.uploadComplete', {
            count: completed.length,
            photo: t(completed.length === 1 ? 'albumsManager.photo' : 'albumsManager.photos'),
            album: uploadingAlbum,
          }),
        });
      }
      void loadAlbums();
      window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
    }
    if (failed.length) {
      setMessage({ type: 'error', text: `${t('albumsManager.uploadFailed')} (${failed.length}): ${failed[0].filename} — ${failed[0].error}` });
    }
    setUploadingImages(inPanel ? failed : []);
    if (!inPanel || !failed.length) setUploadingAlbum('');
  }, [activeUploads, uploadingAlbum, uploadingImages, selectedAlbum, loadingPhotos, loadAlbums, persistOrder, setAlbumPhotos, setOriginalPhotoOrder, setMessage, t]);

  // Ref to track current selected album (avoids closure issues in SSE handler)
  const selectedAlbumRef = useRef<string | null>(selectedAlbum);
  useEffect(() => {
    selectedAlbumRef.current = selectedAlbum;
  }, [selectedAlbum]);

  // Register title update callback for real-time updates during AI title generation
  useEffect(() => {
    const handleTitleUpdate = (album: string, filename: string, title: string) => {
      // Only update if it's for the currently selected album
      if (album === selectedAlbumRef.current) {
        setAlbumPhotos((prev: Photo[]) =>
          prev.map((p) =>
            (p.id.split('/').pop() || p.id) === filename ? { ...p, title } : p
          )
        );
        setOriginalPhotoOrder((prev: Photo[]) =>
          prev.map((p) =>
            (p.id.split('/').pop() || p.id) === filename ? { ...p, title } : p
          )
        );
      }
    };
    
    sseToaster.setOnTitleUpdate(handleTitleUpdate);
    
    return () => {
      sseToaster.setOnTitleUpdate(null);
    };
  }, [setAlbumPhotos, setOriginalPhotoOrder, sseToaster]);
  
  // Apply buffered title updates when album changes
  useEffect(() => {
    if (selectedAlbum && albumPhotos.length > 0) {
      const bufferedUpdates = sseToaster.getBufferedUpdates(selectedAlbum);
      const updateCount = Object.keys(bufferedUpdates).length;
      
      if (updateCount > 0) {
        setAlbumPhotos((prev: Photo[]) =>
          prev.map((p) => {
            const filename = p.id.split('/').pop() || p.id;
            return bufferedUpdates[filename] ? { ...p, title: bufferedUpdates[filename] } : p;
          })
        );
        setOriginalPhotoOrder((prev: Photo[]) =>
          prev.map((p) => {
            const filename = p.id.split('/').pop() || p.id;
            return bufferedUpdates[filename] ? { ...p, title: bufferedUpdates[filename] } : p;
          })
        );
      }
    }
  }, [selectedAlbum, albumPhotos.length, setAlbumPhotos, setOriginalPhotoOrder, sseToaster]);

  // Drag-and-drop state (keeping this in component for now)
  const [isDragging, setIsDragging] = useState(false);
  const [isShuffling, setIsShuffling] = useState(false);
  const shuffleIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const speedupTimeoutsRef = useRef<NodeJS.Timeout[]>([]);
  
  // Folder management is handled via folderManagement object
  
  // State for drag-and-drop on album tiles
  const [dragOverAlbum, setDragOverAlbum] = useState<string | null>(null);
  const [isGhostAlbumDragOver, setIsGhostAlbumDragOver] = useState(false);
  const [dragOverFolderGhostTile, setDragOverFolderGhostTile] = useState<number | null>(null);
  const [showNewAlbumModal, setShowNewAlbumModal] = useState(false);
  const [newAlbumFiles, setNewAlbumFiles] = useState<File[]>([]);
  const [newAlbumModalName, setNewAlbumModalName] = useState('');
  const [newAlbumPublished, setNewAlbumPublished] = useState(false);
  const [newAlbumModalError, setNewAlbumModalError] = useState('');
  
  // Folder modal state
  const [showFolderModal, setShowFolderModal] = useState(false);
  const [folderModalError, setFolderModalError] = useState('');
  const [targetFolderId, setTargetFolderId] = useState<number | null>(null);
  
  // Folder delete modal state
  const [showFolderDeleteModal, setShowFolderDeleteModal] = useState(false);
  const [folderToDelete, setFolderToDelete] = useState<{ name: string; albumCount: number } | null>(null);
  
  // Folder drag-over state (when an album is dragged over a folder)
  const [dragOverFolderId, setDragOverFolderId] = useState<number | null>(null);
  const [dragOverUncategorized, setDragOverUncategorized] = useState(false);
  
  // Ref for ghost tile file input
  const ghostTileFileInputRef = useRef<HTMLInputElement>(null);
  
  // Refs for folder ghost tile file inputs (Map of folderId -> ref)
  const folderGhostTileRefs = useRef<Map<number, React.RefObject<HTMLInputElement>>>(new Map());

  // Ref for uncategorized section (for manual bounding box checks)
  const uncategorizedSectionRef = useRef<HTMLDivElement>(null);

  // Detect if device supports touch
  const isTouchDevice = window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  
  // Prevent touch scrolling while dragging on mobile
  useEffect(() => {
    if (isDragging && isTouchDevice) {
      // Store current scroll position
      const scrollY = window.scrollY;
      
      // Store original styles
      const originalOverflow = document.body.style.overflow;
      const originalTouchAction = document.body.style.touchAction;
      const originalPosition = document.body.style.position;
      const originalTop = document.body.style.top;
      const originalWidth = document.body.style.width;
      
      // Disable scrolling and preserve position
      document.body.style.overflow = 'hidden';
      document.body.style.touchAction = 'none';
      document.body.style.position = 'fixed';
      document.body.style.top = `-${scrollY}px`;
      document.body.style.width = '100%';
      
      return () => {
        // Restore original styles
        document.body.style.overflow = originalOverflow;
        document.body.style.touchAction = originalTouchAction;
        document.body.style.position = originalPosition;
        document.body.style.top = originalTop;
        document.body.style.width = originalWidth;
        
        // Restore scroll position
        window.scrollTo(0, scrollY);
      };
    }
  }, [isDragging, isTouchDevice]);
  
  // Configure dnd-kit sensors for albums
  const albumSensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: isTouchDevice ? {
        delay: 300, // Mobile: require 300ms hold before drag starts
        tolerance: 8, // Mobile: allow 8px movement during the delay
      } : {
        distance: 5, // Desktop: require 5px movement to start drag (prevents accidental drags on click)
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  // State for album drag-and-drop
  const [activeAlbumId, setActiveAlbumId] = useState<string | null>(null);
  const [activeFolderId, setActiveFolderId] = useState<number | null>(null);
  const [showShareModal, setShowShareModal] = useState(false);
  const [shareAlbumName, setShareAlbumName] = useState<string | null>(null);
  
  // Move to Folder modal state
  const [showMoveToFolderModal, setShowMoveToFolderModal] = useState(false);
  const [moveToFolderAlbumName, setMoveToFolderAlbumName] = useState<string | null>(null);

  // Move photo to album modal state
  const [showMoveToAlbumModal, setShowMoveToAlbumModal] = useState(false);
  const [movePhotoAlbum, setMovePhotoAlbum] = useState<string | null>(null);
  const [movePhotoFilename, setMovePhotoFilename] = useState<string | null>(null);
  const [movePhotoTitle, setMovePhotoTitle] = useState('');
  const [isMovingPhoto, setIsMovingPhoto] = useState(false);
  
  const folderHandlers = createFolderHandlers({
    localAlbums,
    localFolders,
    setMessage,
    loadAlbums,
    setShowFolderDeleteModal,
    setFolderToDelete,
    t,
  });

  const uploadHandlers = createUploadHandlers({
    uploadingImages,
    setUploadingImages,
    uploadBatchSizeRef,
    setUploadingAlbum,
    selectedAlbum,
    setDragOverAlbum,
    canEdit,
    mounted,
    watchJob: stream.watchJob,
    setMessage,
    language: i18n.language,
    t,
  });

  const albumHandlers = createAlbumHandlers({
    localAlbums,
    setLocalAlbums,
    localFolders,
    selectedAlbum,
    deselectAlbum,
    selectAlbum,
    setMessage,
    loadAlbums,
    showConfirmation,
    closePhotosPanel: albumContentPanelCloseHandler || undefined,
    t,
  });

  const uiHandlers = createUIInteractionHandlers({
    setShowNewAlbumModal,
    setNewAlbumFiles,
    setNewAlbumModalName,
    setIsGhostAlbumDragOver,
    setDragOverFolderGhostTile,
    setTargetFolderId,
    ghostTileFileInputRef,
    folderGhostTileRefs,
    t,
    setMessage,
    disabled: activeUploads || !canEdit,
  });

  const reorderProps = {
    localAlbums,
    setLocalAlbums,
    localFolders,
    setLocalFolders,
    saveAlbumOrder: albumManagement.saveAlbumOrder,
    saveFolderOrder: albumManagement.saveFolderOrder,
  };
  const mobileReorderHandlers = createMobileReorderHandlers(reorderProps);
  const dragDropHandlers = createDragDropHandlers({
    ...reorderProps,
    setActiveAlbumId,
    setActiveFolderId,
    setDragOverFolderId,
    setDragOverUncategorized,
    setIsDragging,
    moveAlbumToFolder: albumHandlers.handleMoveAlbumToFolder,
  });

  const photoHandlers = createPhotoHandlers({
    watchJob: stream.watchJob,
    shufflePhotos: photoManagement.shufflePhotos,
    setMessage,
    showConfirmation,
    setAlbumPhotos: photoManagement.setAlbumPhotos,
    setOriginalPhotoOrder: photoManagement.setOriginalPhotoOrder,
    setDeletingPhotoId,
    shuffleIntervalRef,
    speedupTimeoutsRef,
    setIsShuffling,
    loadAlbums,
    t,
  });

  const handleOpenMovePhotoModal = (
    album: string,
    filename: string,
    photoTitle: string = ''
  ) => {
    setMovePhotoAlbum(album);
    setMovePhotoFilename(filename);
    setMovePhotoTitle(photoTitle || '');
    setShowMoveToAlbumModal(true);
  };

  const handleOpenMoveFromEdit = () => {
    if (!editingPhoto) return;
    const parts = editingPhoto.id.split('/');
    const filename = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    handleOpenMovePhotoModal(
      editingPhoto.album || parts[0],
      filename,
      editingPhoto.title || ''
    );
  };

  const handleMovePhotoToAlbum = async (destinationAlbum: string) => {
    const destination = localAlbums.find(album => album.name === destinationAlbum);
    if (!movePhotoAlbum || !movePhotoFilename || !destination || isMovingPhoto) return false;
    setIsMovingPhoto(true);
    try {
      const ok = await photoHandlers.handleMovePhoto(
        movePhotoAlbum,
        movePhotoFilename,
        destinationAlbum,
        movePhotoTitle,
        destination.published === true
      );
      if (ok) {
        setShowMoveToAlbumModal(false);
        setMovePhotoAlbum(null);
        setMovePhotoFilename(null);
        setMovePhotoTitle('');
        // Close edit modal if open (photo left this album)
        if (showEditModal) {
          closeEditModal();
        }
      }
      return ok;
    } finally {
      setIsMovingPhoto(false);
    }
  };

  const handleCloseNewAlbumModal = () => {
    setShowNewAlbumModal(false);
    setNewAlbumModalName('');
    setNewAlbumFiles([]);
    setNewAlbumModalError('');
    setTargetFolderId(null);
    setNewAlbumPublished(false);
  };

  const handleOpenMoveToFolderModal = (albumName: string) => {
    setMoveToFolderAlbumName(albumName);
    setShowMoveToFolderModal(true);
  };

  const creatingAlbum = useRef(false);
  const handleCreateAlbumFromModal = async () => {
    if (!canEdit || creatingAlbum.current) return;
    if (uploadBatchSizeRef.current) {
      setNewAlbumModalError(t('albumsManager.uploadInProgress'));
      return;
    }
    const albumName = newAlbumModalName.trim();
    if (albumName.toLowerCase() === 'homepage') {
      setNewAlbumModalError('HOMEPAGE_RESERVED');
      return;
    }
    if (!isValidAlbumName(albumName)) {
      setNewAlbumModalError(t('albumsManager.albumNameInvalid'));
      return;
    }
    if (localAlbums.some(a => a.name.toLowerCase() === albumName.toLowerCase())) {
      setNewAlbumModalError(t('albumsManager.albumNameExists'));
      return;
    }

    creatingAlbum.current = true;
    try {
      const res = await fetch(`${API_URL}/api/albums`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: albumName, folder_id: targetFolderId }),
      });
      if (!res.ok) {
        const failure = await res.json();
        setNewAlbumModalError(failure.message || failure.error || t('albumsManager.failedToCreateAlbum'));
        return;
      }

      const { album } = await res.json();
      const shouldPublish = targetFolderId === null
        ? newAlbumPublished
        : localFolders.find(f => f.id === targetFolderId)?.published;
      if (shouldPublish) {
        const publish = await fetch(`${API_URL}/api/albums/${encodeURIComponent(album)}/publish`, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ published: true }),
        }).catch(() => null);
        if (!publish?.ok) setMessage({ type: 'error', text: t('albumsManager.failedToUpdateAlbum') });
      }

      trackAlbumCreated(album);
      await loadAlbums();
      window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
      handleCloseNewAlbumModal();
      selectAlbum(album);
      if (newAlbumFiles.length) await uploadHandlers.handleUploadToAlbum(album, newAlbumFiles);
    } catch {
      setNewAlbumModalError(t('albumsManager.networkErrorOccurred'));
    } finally {
      creatingAlbum.current = false;
    }
  };

  // Ref for shuffle button (for long-press shuffle)
  const shuffleButtonRef = useRef<HTMLButtonElement>(null);
  
  // Stop a held shuffle before displaying another album.
  useEffect(() => {
    setIsShuffling(false);
    return () => {
      if (shuffleIntervalRef.current) {
        clearInterval(shuffleIntervalRef.current);
        shuffleIntervalRef.current = null;
      }
      speedupTimeoutsRef.current.forEach(timeout => clearTimeout(timeout));
      speedupTimeoutsRef.current = [];
    };
  }, [selectedAlbum]);


  return (
    <>
      <section className="admin-section">
        <div>
          <h2>{t('albumsManager.title')}</h2>
          <p className="section-description">{t('albumsManager.description')}</p>
        </div>
        
        {/* Unified Drag-and-Drop Context for Folders and Albums */}
        <DndContext
          sensors={albumSensors}
          collisionDetection={customCollisionDetection}
          onDragStart={dragDropHandlers.handleAlbumDragStart}
          onDragOver={dragDropHandlers.handleAlbumDragOver}
          onDragEnd={dragDropHandlers.handleAlbumDragEnd}
          onDragCancel={dragDropHandlers.handleAlbumDragCancel}
        >
          {/* Single SortableContext for ALL albums (enables dragging between folders and uncategorized) */}
          <SortableContext
            items={localAlbums.map((album) => `album:${album.name}`)}
            strategy={rectSortingStrategy}
          >
          
          
          <AlbumToolbar
            localFoldersCount={localFolders.length}
            onCreateAlbum={() => {
              setTargetFolderId(null);
              setShowNewAlbumModal(true);
            }}
            uploadBlocked={activeUploads}
            onCreateFolder={() => setShowFolderModal(true)}
            canEdit={canEdit}
          />
          
          <FoldersSection
            localFolders={localFolders}
            localAlbums={localAlbums}
            selectedAlbum={selectedAlbum}
            animatingAlbum={animatingAlbum}
            dragOverAlbum={dragOverAlbum}
            dragOverFolderId={dragOverFolderId}
            dragOverFolderGhostTile={dragOverFolderGhostTile}
            uploadingImages={activeUploads ? uploadingImages : []}
            uploadProgress={uploadProgress}
            folderGhostTileRefs={folderGhostTileRefs}
            onDeleteFolder={folderHandlers.handleDeleteFolder}
            onToggleFolderPublished={folderHandlers.handleToggleFolderPublished}
            onAlbumClick={(albumName) => selectedAlbum === albumName ? deselectAlbum() : selectAlbum(albumName)}
            onAlbumDragOver={uploadHandlers.handleDragOver}
            onAlbumDragLeave={(e) => uploadHandlers.handleDragLeave(e)}
            onAlbumDrop={uploadHandlers.handleDrop}
            onCreateAlbumInFolder={uiHandlers.handleCreateAlbumInFolder}
            onFolderGhostTileClick={uiHandlers.handleFolderGhostTileClick}
            onFolderGhostTileDragOver={uiHandlers.handleFolderGhostTileDragOver}
            onFolderGhostTileDragLeave={uiHandlers.handleFolderGhostTileDragLeave}
            onFolderGhostTileDrop={uiHandlers.handleFolderGhostTileDrop}
            onFolderGhostTileFileSelect={uiHandlers.handleFolderGhostTileFileSelect}
            onFolderMoveUp={mobileReorderHandlers.handleFolderMoveUp}
            onFolderMoveDown={mobileReorderHandlers.handleFolderMoveDown}
            onAlbumMoveUp={mobileReorderHandlers.handleAlbumMoveUp}
            onAlbumMoveDown={mobileReorderHandlers.handleAlbumMoveDown}
            onAlbumMoveToFolder={handleOpenMoveToFolderModal}
            hasFolders={localFolders.length > 0}
            canEdit={canEdit}
          />
          
          <UncategorizedSection
            localAlbums={localAlbums}
            selectedAlbum={selectedAlbum}
            animatingAlbum={animatingAlbum}
            dragOverAlbum={dragOverAlbum}
            dragOverUncategorized={dragOverUncategorized}
            uploadingImages={activeUploads ? uploadingImages : []}
            uploadProgress={uploadProgress}
            isGhostAlbumDragOver={isGhostAlbumDragOver}
            uncategorizedSectionRef={uncategorizedSectionRef}
            ghostTileFileInputRef={ghostTileFileInputRef}
            onAlbumClick={(albumName) => selectedAlbum === albumName ? deselectAlbum() : selectAlbum(albumName)}
            onAlbumDragOver={uploadHandlers.handleDragOver}
            onAlbumDragLeave={uploadHandlers.handleDragLeave}
            onAlbumDrop={uploadHandlers.handleDrop}
            onGhostTileClick={uiHandlers.handleGhostTileClick}
            onGhostTileDragOver={uiHandlers.handleGhostTileDragOver}
            onGhostTileDragLeave={uiHandlers.handleGhostTileDragLeave}
            onGhostTileDrop={uiHandlers.handleGhostTileDrop}
            onGhostTileFileSelect={uiHandlers.handleGhostTileFileSelect}
            onAlbumMoveUp={mobileReorderHandlers.handleAlbumMoveUp}
            onAlbumMoveDown={mobileReorderHandlers.handleAlbumMoveDown}
            onAlbumMoveToFolder={handleOpenMoveToFolderModal}
            hasFolders={localFolders.length > 0}
            canEdit={canEdit}
          />
          
          
          {/* Unified Drag Overlay for both albums and folders */}
          <DragOverlay>
            {activeAlbumId ? (
              <div className="album-card dragging" style={{ cursor: 'grabbing', opacity: 0.8 }}>
                <div className="album-card-header">
                  <h4>
                    <span className="album-name">{activeAlbumId}</span>
                  </h4>
                  {localAlbums.find(a => a.name === activeAlbumId)?.photoCount !== undefined && (
                    <div className="album-badge">
                      {localAlbums.find(a => a.name === activeAlbumId)?.photoCount}
                    </div>
                  )}
                </div>
              </div>
            ) : activeFolderId ? (
              (() => {
                const folder = localFolders.find(f => f.id === activeFolderId);
                const folderAlbums = localAlbums.filter(a => a.folder_id === activeFolderId);
                if (!folder) return null;
                return (
                  <div className={`folder-card dragging ${!folder.published ? 'unpublished' : ''}`} style={{ cursor: 'grabbing', opacity: 0.8 }}>
                    <div className="folder-card-header">
                      <div className="folder-drag-handle">
                        <h4 className="folder-card-title">{folder.name}</h4>
                        <div className="folder-count">{folderAlbums.length} {t(folderAlbums.length === 1 ? 'common.album' : 'common.albums')}</div>
                      </div>
                    </div>
                    <div className="folder-albums-grid">
                      {folderAlbums.map((album) => (
                        <div key={album.name} className="album-card">
                          <h4>{album.name}</h4>
                          <span className="photo-count">{album.photoCount}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()
            ) : null}
          </DragOverlay>
          </SortableContext>
        </DndContext>

          {selectedAlbum && (
            <AlbumContentPanel
              selectedAlbum={selectedAlbum}
              key={selectedAlbum}
              albumPhotos={visiblePhotos}
              uploadingImages={panelUploads}
              uploadBlocked={activeUploads}
              loadingPhotos={loadingPhotos}
              hasEverDragged={hasEverDragged || isShuffling}
              savingOrder={savingOrder}
              isDragging={isDragging}
              isShuffling={isShuffling}
              localAlbums={localAlbums}
              deletingPhotoId={deletingPhotoId}
              onClose={deselectAlbum}
              setCloseHandler={setAlbumContentPanelCloseHandler}
              onUploadPhotos={uploadHandlers.handleUploadPhotos}
              onDeleteAlbum={albumHandlers.handleDeleteAlbum}
              onRenameAlbum={albumHandlers.handleInlineRenameAlbum}
              onShareAlbum={(albumName) => {
                setShareAlbumName(albumName);
                setShowShareModal(true);
              }}
              onUpdateVisibility={albumHandlers.handleUpdateVisibility}
              onPreviewAlbum={(albumName) => {
                window.open(`/album/${encodeURIComponent(albumName)}`, '_blank', 'noopener,noreferrer');
              }}
              onSavePhotoOrder={() => photoManagement.savePhotoOrder()}
              onCancelPhotoOrder={photoManagement.cancelPhotoReorder}
              onShufflePhotos={photoHandlers.handleShuffleClick}
              onShuffleStart={photoHandlers.handleShuffleStart}
              onShuffleEnd={photoHandlers.handleShuffleEnd}
              onPhotoDragStart={(event, setActiveId) => photoManagement.handlePhotoDragStart(event, setActiveId)}
              onPhotoDragEnd={(event, setActiveId) => photoManagement.handlePhotoDragEnd(event, setActiveId)}
              onOpenEditModal={openEditModal}
              onDeletePhoto={photoHandlers.handleDeletePhoto}
              onMovePhoto={handleOpenMovePhotoModal}
              onRetryOptimization={photoHandlers.handleRetryOptimization}
              onRetryAI={photoHandlers.handleRetryAI}
              onRetryUpload={uploadHandlers.handleRetryUpload}
              onDragOver={uploadHandlers.handleDragOver}
              onDragLeave={uploadHandlers.handleDragLeave}
              onDrop={uploadHandlers.handleDrop}
              shuffleButtonRef={shuffleButtonRef}
              canEdit={canEdit}
            />
          )}
      </section>

      <ModalsCollection
        showEditModal={showEditModal}
        editingPhoto={editingPhoto}
        editTitleValue={editTitleValue}
        setEditTitleValue={setEditTitleValue}
        editDescriptionValue={editDescriptionValue}
        setEditDescriptionValue={setEditDescriptionValue}
        handleCloseEditModal={closeEditModal}
        handleSaveTitle={handleEditSave}
        onOpenMoveFromEdit={handleOpenMoveFromEdit}
        showMoveToAlbumModal={showMoveToAlbumModal}
        movePhotoAlbum={movePhotoAlbum}
        movePhotoFilename={movePhotoFilename}
        movePhotoTitle={movePhotoTitle}
        setShowMoveToAlbumModal={setShowMoveToAlbumModal}
        handleMovePhotoToAlbum={handleMovePhotoToAlbum}
        isMovingPhoto={isMovingPhoto}
        showFolderModal={showFolderModal}
        setShowFolderModal={setShowFolderModal}
        folderModalError={folderModalError}
        setFolderModalError={setFolderModalError}
        folderManagement={{
          newFolderName: folderManagement.newFolderName,
          setNewFolderName: folderManagement.setNewFolderName,
          isCreatingFolder: folderManagement.isCreatingFolder,
          handleCreateFolder: async () => {
            const success = await folderManagement.createFolder(folderManagement.newFolderName);
            if (success) {
              setShowFolderModal(false);
              setFolderModalError('');
            } else {
              setFolderModalError(t('albumsManager.failedToCreateFolder'));
            }
          },
        }}
        showFolderDeleteModal={showFolderDeleteModal}
        setShowFolderDeleteModal={setShowFolderDeleteModal}
        folderToDelete={folderToDelete}
        handleDeleteFolderWithAlbums={folderHandlers.handleDeleteFolderWithAlbums}
        localFolders={localFolders}
        localAlbums={localAlbums}
        showNewAlbumModal={showNewAlbumModal}
        setShowNewAlbumModal={handleCloseNewAlbumModal}
        newAlbumFileCount={newAlbumFiles.length}
        newAlbumNameInput={newAlbumModalName}
        setNewAlbumNameInput={setNewAlbumModalName}
        newAlbumPublished={newAlbumPublished}
        setNewAlbumPublished={setNewAlbumPublished}
        newAlbumModalError={newAlbumModalError}
        handleCreateAlbumSubmit={handleCreateAlbumFromModal}
        targetFolderId={targetFolderId}
        showShareModal={showShareModal}
        shareAlbumName={shareAlbumName}
        setShowShareModal={setShowShareModal}
        showMoveToFolderModal={showMoveToFolderModal}
        moveToFolderAlbumName={moveToFolderAlbumName}
        setShowMoveToFolderModal={setShowMoveToFolderModal}
        handleMoveToFolder={albumHandlers.handleMoveAlbumToFolder}
        showConfirmModal={showConfirmModal}
        confirmConfig={confirmConfig}
        setShowConfirmModal={setShowConfirmModal}
      />
    </>
  );
};

export default AlbumsManager;
