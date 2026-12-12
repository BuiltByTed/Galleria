import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import type { Album, AlbumFolder } from '../types';
import { fetchWithRateLimitCheck } from '../../../../utils/fetchWrapper';

interface UseAlbumManagementProps {
  albums: Album[];
  folders: AlbumFolder[];
  setMessage: (message: { type: 'success' | 'error'; text: string }) => void;
  loadAlbums: () => Promise<void>;
}

export const useAlbumManagement = ({
  albums, folders, setMessage, loadAlbums,
}: UseAlbumManagementProps) => {
  const { t } = useTranslation();
  const [localAlbums, setLocalAlbums] = useState(albums);
  const [localFolders, setLocalFolders] = useState(folders);
  const [animatingAlbum, setAnimatingAlbum] = useState<string | null>(null);
  const pending = useRef(0);
  const previousSave = useRef(Promise.resolve());

  useEffect(() => {
    if (!pending.current) setLocalAlbums(albums);
  }, [albums]);
  useEffect(() => {
    if (!pending.current) setLocalFolders(folders);
  }, [folders]);

  // A second arrow click may arrive before the first save finishes. Serialize
  // the writes and only refresh the optimistic lists after the last one.
  const saveOrder = useCallback((collection: 'albums' | 'folders', items: { name: string }[]) => {
    const orders = items.map(({ name }, sort_order) => ({ name, sort_order }));
    pending.current++;
    const save = previousSave.current.then(async () => {
      try {
        const response = await fetchWithRateLimitCheck(`${API_URL}/api/${collection}/sort-order`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(collection === 'albums' ? { albumOrders: orders } : { folderOrders: orders }),
        });
        if (!response.ok) throw new Error();
      } catch {
        setMessage({ type: 'error', text: t('albumsManager.failedToSaveOrder') });
        if (pending.current === 1) {
          if (collection === 'albums') setLocalAlbums(albums);
          else setLocalFolders(folders);
        }
      } finally {
        if (--pending.current === 0) {
          await loadAlbums();
          window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
        }
      }
    });
    previousSave.current = save.catch(() => undefined);
    return save;
  }, [albums, folders, loadAlbums, setMessage, t]);

  return {
    localAlbums, setLocalAlbums, localFolders, setLocalFolders, animatingAlbum, setAnimatingAlbum,
    saveAlbumOrder: (items: Album[]) => saveOrder('albums', items),
    saveFolderOrder: (items: AlbumFolder[]) => saveOrder('folders', items),
  };
};
