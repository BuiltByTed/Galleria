/**
 * Album Management Handlers
 * Handles album deletion, renaming, publishing, and moving between folders
 */

import { TFunction } from 'i18next';
import { Album, AlbumFolder, ConfirmModalConfig } from '../types';
import { API_URL } from '../../../../config';
import { fetchWithRateLimitCheck } from '../../../../utils/fetchWrapper';
import { 
  trackAlbumDeleted, 
  trackAlbumRenamed, 
  trackAlbumPublishToggle, 
  trackAlbumHomepageToggle,
  trackAlbumMovedToFolder 
} from '../../../../utils/analytics';
import { isValidAlbumName } from '../utils/albumHelpers';


interface AlbumHandlersProps {
  localAlbums: Album[];
  setLocalAlbums: (albums: Album[]) => void;
  localFolders: AlbumFolder[];
  selectedAlbum: string | null;
  deselectAlbum: () => void;
  selectAlbum: (albumName: string) => void;
  setMessage: (message: { type: 'success' | 'error'; text: string }) => void;
  loadAlbums: () => Promise<void>;
  showConfirmation: (config: ConfirmModalConfig) => void;
  closePhotosPanel?: () => void; // Optional handler to trigger closing animation
  t: TFunction;
}

interface AlbumVisibilitySettings {
  published: boolean;
  show_on_homepage: boolean;
  downloads_enabled: boolean;
}

export const createAlbumHandlers = (props: AlbumHandlersProps) => {
  const {
    localAlbums,
    setLocalAlbums,
    localFolders,
    selectedAlbum,
    deselectAlbum,
    selectAlbum,
    setMessage,
    loadAlbums,
    showConfirmation,
    closePhotosPanel,
    t,
  } = props;

  const handleDeleteAlbum = async (albumName: string): Promise<void> => {
    showConfirmation({
      message: t('albumsManager.deleteAlbumConfirm', { albumName }),
      confirmText: t('albumsManager.deleteAlbum'),
      isDanger: true,
      onConfirm: async () => {
        try {
          const res = await fetchWithRateLimitCheck(
            `${API_URL}/api/albums/${encodeURIComponent(albumName)}`,
            {
              method: 'DELETE',
              credentials: 'include',
            }
          );

          if (res.ok) {
            setMessage({ type: 'success', text: t('albumsManager.albumDeleted', { albumName }) });
            trackAlbumDeleted(albumName);
            // If deleting the currently open album, trigger closing animation
            if (selectedAlbum === albumName) {
              if (closePhotosPanel) {
                closePhotosPanel(); // Triggers animation, then calls deselectAlbum
              } else {
                deselectAlbum(); // Fallback if animation handler not available
              }
            }
            await loadAlbums();
            window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
          } else {
            const error = await res.json();
            setMessage({ type: 'error', text: error.error || t('albumsManager.failedToDeleteAlbum') });
          }
        } catch {
          setMessage({ type: 'error', text: t('albumsManager.networkErrorOccurred') });
        }
      },
    });
  };

  const handleUpdateVisibility = async (
    albumName: string,
    visibility: AlbumVisibilitySettings
  ): Promise<boolean> => {
    const currentAlbum = localAlbums.find(a => a.name === albumName);
    const normalizedVisibility = {
      ...visibility,
      show_on_homepage: visibility.published ? visibility.show_on_homepage : false,
    };

    try {
      const res = await fetchWithRateLimitCheck(
        `${API_URL}/api/albums/${encodeURIComponent(albumName)}/visibility`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            published: normalizedVisibility.published,
            showOnHomepage: normalizedVisibility.show_on_homepage,
            downloadsEnabled: normalizedVisibility.downloads_enabled,
          }),
        }
      );

      if (!res.ok) {
        const error = await res.json();
        setMessage({ type: 'error', text: error.error || t('albumsManager.failedToUpdateAlbum') });
        return false;
      }

      if (currentAlbum?.published !== normalizedVisibility.published) {
        trackAlbumPublishToggle(albumName, normalizedVisibility.published);
      }

      if (currentAlbum?.show_on_homepage !== normalizedVisibility.show_on_homepage) {
        trackAlbumHomepageToggle(albumName, normalizedVisibility.show_on_homepage);
      }

      setLocalAlbums(localAlbums.map(album =>
        album.name === albumName
          ? {
              ...album,
              published: normalizedVisibility.published,
              show_on_homepage: normalizedVisibility.show_on_homepage,
              downloads_enabled: normalizedVisibility.downloads_enabled,
            }
          : album
      ));

      setMessage({
        type: 'success',
        text: t('albumsManager.visibilityUpdated', { albumName }),
      });
      await loadAlbums();
      window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
      return true;
    } catch {
      setMessage({ type: 'error', text: t('albumsManager.networkErrorOccurred') });
      return false;
    }
  };

  // Inline rename handler for PhotosPanel title editing
  const handleInlineRenameAlbum = async (oldName: string, newName: string): Promise<void> => {
    const sanitized = newName.trim();

    if (!isValidAlbumName(sanitized)) {
      throw new Error(t('albumsManager.albumNameInvalid'));
    }

    if (sanitized === oldName) {
      return; // No change
    }

    if (localAlbums.some(a => a.name !== oldName && a.name.toLowerCase() === sanitized.toLowerCase())) {
      throw new Error(t('albumsManager.albumAlreadyExists', { albumName: sanitized }));
    }

    const res = await fetchWithRateLimitCheck(
      `${API_URL}/api/albums/${encodeURIComponent(oldName)}/rename`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ newName: sanitized }),
      }
    );

    if (!res.ok) {
      const errorData = await res.json();
      
      // Map error codes to translated messages
      const errorCode = errorData.errorCode;
      let errorMessage: string;
      
      switch (errorCode) {
        case 'INVALID_ALBUM_NAME':
        case 'INVALID_NEW_NAME':
          errorMessage = t('albumsManager.invalidAlbumName');
          break;
        case 'NAME_REQUIRED':
          errorMessage = t('albumsManager.albumNamePlaceholder');
          break;
        case 'NAME_UNCHANGED':
          errorMessage = t('albumsManager.nameUnchanged');
          break;
        case 'ALBUM_NOT_FOUND':
          errorMessage = t('albumsManager.albumNotFound');
          break;
        case 'ALBUM_EXISTS':
          errorMessage = t('albumsManager.albumAlreadyExists', { albumName: sanitized });
          break;
        case 'DATABASE_UPDATE_FAILED':
          errorMessage = t('albumsManager.databaseUpdateFailed');
          break;
        case 'RENAME_FAILED':
          errorMessage = t('albumsManager.renameAlbumFailed');
          break;
        default:
          errorMessage = errorData.error || t('albumsManager.renameAlbumFailed');
      }
      
      throw new Error(errorMessage);
    }

    trackAlbumRenamed(oldName, sanitized);
    setMessage({ type: 'success', text: t('albumsManager.albumRenamed', { albumName: sanitized }) });

    // If the renamed album was selected, update the selection
    if (selectedAlbum === oldName) {
      selectAlbum(sanitized);
    }

    await loadAlbums();
    window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
  };

  const handleMoveAlbumToFolder = async (
    albumName: string,
    folderId: number | null
  ): Promise<void> => {
    const currentAlbum = localAlbums.find(a => a.name === albumName);
    if (!currentAlbum || (currentAlbum.folder_id ?? null) === folderId) return;
    const destination = localFolders.find(folder => folder.id === folderId);
    if (folderId !== null && !destination) return;
    const folderName = destination?.name ?? null;

    const move = async () => {
      try {
        const response = await fetchWithRateLimitCheck(
          `${API_URL}/api/albums/${encodeURIComponent(albumName)}/move`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ folderName, expectedPublished: destination?.published }),
          }
        );
        if (!response.ok) throw new Error();
        trackAlbumMovedToFolder(albumName, folderName, folderId);
        setMessage({ type: 'success', text: t('albumsManager.albumMovedTo', { location: folderName || t('albumsManager.uncategorized') }) });
      } catch {
        setMessage({ type: 'error', text: t('albumsManager.failedToMoveAlbum') });
      } finally {
        await loadAlbums();
        window.dispatchEvent(new CustomEvent('albums-updated', { detail: { skipReload: true } }));
      }
    };

    if (destination?.published && !currentAlbum.published) {
      showConfirmation({
        message: `${albumName} → ${folderName}\n\n${t('albumsManager.albumsInPublishedFolders')}. ${t('albumsManager.publishedAlbumsVisible')}.`,
        confirmText: t('albumsManager.publish'),
        onConfirm: move,
      });
    } else {
      await move();
    }
  };

  return {
    handleDeleteAlbum,
    handleUpdateVisibility,
    handleInlineRenameAlbum,
    handleMoveAlbumToFolder,
  };
};
