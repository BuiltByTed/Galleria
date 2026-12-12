/**
 * Folder Management Handlers
 * Handles folder deletion, toggling published status, and folder operations
 */

import { TFunction } from 'i18next';
import { Album, AlbumFolder } from '../types';
import { API_URL } from '../../../../config';
import { fetchWithRateLimitCheck } from '../../../../utils/fetchWrapper';
import { 
  trackFolderDeleted, 
  trackFolderPublishToggle 
} from '../../../../utils/analytics';
import { info } from '../../../../utils/logger';


interface FolderHandlersProps {
  localAlbums: Album[];
  localFolders: AlbumFolder[];
  setMessage: (message: { type: 'success' | 'error'; text: string }) => void;
  loadAlbums: () => Promise<void>;
  setShowFolderDeleteModal: (show: boolean) => void;
  setFolderToDelete: (folder: { name: string; albumCount: number } | null) => void;
  t: TFunction;
}

export const createFolderHandlers = (props: FolderHandlersProps) => {
  const { localAlbums, localFolders, setMessage, loadAlbums, setShowFolderDeleteModal, setFolderToDelete, t } = props;

  const handleDeleteFolder = async (folderName: string): Promise<void> => {
    const folder = localFolders.find(f => f.name === folderName);
    if (!folder) return;

    const albumsInFolder = localAlbums.filter(a => a.folder_id === folder.id);

    setFolderToDelete({ name: folderName, albumCount: albumsInFolder.length });
    setShowFolderDeleteModal(true);
  };

  const handleDeleteFolderWithAlbums = async (folderName: string, deleteAlbums: boolean): Promise<void> => {
    try {
      const url = `${API_URL}/api/folders/${encodeURIComponent(folderName)}${deleteAlbums ? '?deleteAlbums=true' : ''}`;
      const res = await fetchWithRateLimitCheck(url, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (res.ok) {
        const albumsInFolder = localAlbums.filter(a => {
          const folder = localFolders.find(f => f.name === folderName);
          return folder && a.folder_id === folder.id;
        }).length;
        trackFolderDeleted(folderName, deleteAlbums, albumsInFolder);
        setMessage({ type: 'success', text: t('albumsManager.folderDeleted', { folderName }) });
        await loadAlbums();
        
        // Notify other components
        window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
      } else {
        const error = await res.json();
        setMessage({ type: 'error', text: error.error || t('albumsManager.failedToDeleteFolder') });
      }
    } catch {
      setMessage({ type: 'error', text: t('albumsManager.networkErrorOccurred') });
    }
  };

  const handleToggleFolderPublished = async (
    folderName: string,
    currentPublished: boolean
  ): Promise<void> => {
    try {
      const res = await fetchWithRateLimitCheck(
        `${API_URL}/api/folders/${encodeURIComponent(folderName)}/publish`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ published: !currentPublished }),
        }
      );

      if (res.ok) {
        const data = await res.json();
        const albumsUpdated = data.albumsUpdated || 0;
        trackFolderPublishToggle(folderName, !currentPublished, albumsUpdated);
        setMessage({
          type: 'success',
          text: `${folderName} · ${t(currentPublished ? 'albumsManager.unpublished' : 'albumsManager.published')}`,
        });
        await loadAlbums();
        
        // Notify other components (like AdminPortal header dropdown)
        window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
        
        info(`✓ Folder "${folderName}" published=${!currentPublished}, ${albumsUpdated} albums updated`);
      } else {
        const error = await res.json();
        setMessage({ type: 'error', text: error.error || t('albumsManager.failedToUpdateFolder') });
      }
    } catch {
      setMessage({ type: 'error', text: t('albumsManager.networkErrorOccurred') });
    }
  };

  return {
    handleDeleteFolder,
    handleDeleteFolderWithAlbums,
    handleToggleFolderPublished,
  };
};

