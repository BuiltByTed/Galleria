import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import type { DragEndEvent, DragStartEvent } from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import type { Photo } from '../types';
import { fetchWithRateLimitCheck } from '../../../../utils/fetchWrapper';
import { trackPhotoOrderSaved, trackPhotoShuffle, trackPhotoTitleEdited } from '../../../../utils/analytics';

interface UsePhotoManagementProps {
  setMessage: (message: { type: 'success' | 'error'; text: string }) => void;
}

export const usePhotoManagement = ({ setMessage }: UsePhotoManagementProps) => {
  const { t } = useTranslation();
  const [selectedAlbum, setSelectedAlbum] = useState<string | null>(null);
  const [albumPhotos, setAlbumPhotos] = useState<Photo[]>([]);
  const [loadingPhotos, setLoadingPhotos] = useState(false);
  const [originalPhotoOrder, setOriginalPhotoOrder] = useState<Photo[]>([]);
  const [savingOrder, setSavingOrder] = useState(false);
  const activeRequest = useRef<AbortController | null>(null);
  const previousSave = useRef(Promise.resolve(true));
  const hasEverDragged = albumPhotos.some((p, i) => p.id !== originalPhotoOrder[i]?.id);

  const [editingPhoto, setEditingPhoto] = useState<Photo | null>(null);
  const [editTitleValue, setEditTitleValue] = useState('');
  const [editDescriptionValue, setEditDescriptionValue] = useState('');

  const openEditModal = useCallback((photo: Photo) => {
    setEditingPhoto(photo);
    setEditTitleValue(photo.title || '');
    setEditDescriptionValue(photo.description || '');
  }, []);

  const closeEditModal = useCallback(() => {
    setEditingPhoto(null);
    setEditTitleValue('');
    setEditDescriptionValue('');
  }, []);

  useEffect(() => () => activeRequest.current?.abort(), []);

  const deselectAlbum = useCallback(() => {
    activeRequest.current?.abort();
    closeEditModal();
    setSelectedAlbum(null);
    setAlbumPhotos([]);
    setOriginalPhotoOrder([]);
    setLoadingPhotos(false);
    setSavingOrder(false);
  }, [closeEditModal]);

  const selectAlbum = useCallback(async (albumName: string) => {
    deselectAlbum();
    const request = new AbortController();
    activeRequest.current = request;
    setSelectedAlbum(albumName);
    setLoadingPhotos(true);
    try {
      const res = await fetchWithRateLimitCheck(
        `${API_URL}/api/albums/${encodeURIComponent(albumName)}/photos`,
        { signal: request.signal }
      );
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (request.signal.aborted) return;
      const photos = Array.isArray(data) ? data : data.photos;
      if (!Array.isArray(photos)) throw new Error();
      setAlbumPhotos(photos);
      setOriginalPhotoOrder(photos);
    } catch {
      if (!request.signal.aborted) setMessage({ type: 'error', text: t('albumsManager.networkErrorOccurred') });
    } finally {
      if (!request.signal.aborted) setLoadingPhotos(false);
    }
  }, [deselectAlbum, setMessage, t]);

  const persistOrder = useCallback((album: string, photos: Photo[], prepend = false) => {
    // Batch completion and manual sorts can overlap. Submit them in UI order.
    const save = previousSave.current.then(async () => {
      try {
        const res = await fetchWithRateLimitCheck(
          `${API_URL}/api/albums/${encodeURIComponent(album)}/photo-order`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prepend,
              photoOrder: photos.map(p => ({ filename: p.id.split('/').pop() })),
            }),
          }
        );
        if (!res.ok) throw new Error();
        return true;
      } catch {
        setMessage({ type: 'error', text: t('albumsManager.failedToSaveOrder') });
        return false;
      }
    });
    previousSave.current = save;
    return save;
  }, [setMessage, t]);

  const savePhotoOrder = useCallback(async () => {
    if (!selectedAlbum || savingOrder) return;
    const request = activeRequest.current;
    setSavingOrder(true);
    const ok = await persistOrder(selectedAlbum, albumPhotos);
    if (request?.signal.aborted) return;
    setSavingOrder(false);
    if (!ok) return;
    trackPhotoOrderSaved(selectedAlbum, albumPhotos.length);
    // Preserve updated metadata, deletions and new uploads that arrived in flight.
    const positions = new Map(albumPhotos.map((photo, i) => [photo.id, i]));
    setOriginalPhotoOrder(prev => [...prev].sort((a, b) =>
      (positions.get(a.id) ?? -1) - (positions.get(b.id) ?? -1)));
    setMessage({ type: 'success', text: t('albumsManager.orderSaved') });
  }, [selectedAlbum, albumPhotos, persistOrder, savingOrder, setMessage, t]);

  const cancelPhotoReorder = useCallback(() => {
    setAlbumPhotos(originalPhotoOrder);
    setMessage({ type: 'success', text: t('albumsManager.changesDiscarded') });
  }, [originalPhotoOrder, setMessage, t]);

  const shufflePhotos = useCallback(() => {
    if (!selectedAlbum) return;
    trackPhotoShuffle(selectedAlbum);
    setAlbumPhotos(prev => {
      const shuffled = [...prev];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      return shuffled;
    });
  }, [selectedAlbum]);

  const handleEditSave = useCallback(async () => {
    if (!editingPhoto || editingPhoto.album !== selectedAlbum) return false;
    const request = activeRequest.current;
    const filename = editingPhoto.id.split('/').pop() || '';
    const metadata = { title: editTitleValue, description: editDescriptionValue };
    try {
      const res = await fetchWithRateLimitCheck(
        `${API_URL}/api/image-metadata/${encodeURIComponent(selectedAlbum)}/${encodeURIComponent(filename)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(metadata),
        }
      );
      if (!res.ok) throw new Error();
      if (request?.signal.aborted) return false;
      trackPhotoTitleEdited(selectedAlbum, editingPhoto.id, editingPhoto.title, editTitleValue);
      const apply = (photos: Photo[]) => photos.map(p => p.id === editingPhoto.id ? { ...p, ...metadata } : p);
      setAlbumPhotos(apply);
      setOriginalPhotoOrder(apply);
      setEditingPhoto(current => current === editingPhoto ? null : current);
      setMessage({ type: 'success', text: 'Metadata updated!' });
      return true;
    } catch {
      setMessage({ type: 'error', text: 'Failed to update metadata' });
      return false;
    }
  }, [editingPhoto, selectedAlbum, editTitleValue, editDescriptionValue, setMessage]);

  const handlePhotoDragStart = useCallback((event: DragStartEvent, setActiveId?: (id: string | null) => void) => {
    setActiveId?.(String(event.active.id));
  }, []);

  const handlePhotoDragEnd = useCallback(({ active, over }: DragEndEvent, setActiveId?: (id: string | null) => void) => {
    setActiveId?.(null);
    if (!over || active.id === over.id) return;
    setAlbumPhotos(photos => {
      const from = photos.findIndex(p => p.id === active.id);
      const to = photos.findIndex(p => p.id === over.id);
      return from >= 0 && to >= 0 ? arrayMove(photos, from, to) : photos;
    });
  }, []);

  return {
    selectedAlbum, albumPhotos, setAlbumPhotos, setOriginalPhotoOrder,
    loadingPhotos, hasEverDragged, savingOrder, selectAlbum, deselectAlbum,
    savePhotoOrder, persistOrder, cancelPhotoReorder, shufflePhotos,
    handlePhotoDragStart, handlePhotoDragEnd, editingPhoto,
    editTitleValue, setEditTitleValue, editDescriptionValue, setEditDescriptionValue,
    showEditModal: editingPhoto !== null, openEditModal, closeEditModal, handleEditSave,
  };
};
