/**
 * useFolderManagement Hook
 * Manages folder creation, deletion, and organization
 */

import { useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import { fetchWithRateLimitCheck } from '../../../../utils/fetchWrapper';
import { trackFolderCreated } from '../../../../utils/analytics';


interface UseFolderManagementProps {
  setMessage: (message: { type: 'success' | 'error'; text: string }) => void;
  loadAlbums: () => Promise<void>;
}

export const useFolderManagement = ({
  setMessage,
  loadAlbums,
}: UseFolderManagementProps) => {
  const { t } = useTranslation();
  const [newFolderName, setNewFolderName] = useState('');
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);

  const createFolder = useCallback(async (folderName: string): Promise<boolean> => {
    const sanitizedName = folderName.trim();
    
    if (!sanitizedName) {
      setMessage({ type: 'error', text: 'Folder name cannot be empty' });
      return false;
    }

    setIsCreatingFolder(true);
    try {
      const res = await fetchWithRateLimitCheck(`${API_URL}/api/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name: sanitizedName }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to create folder');
      }

      trackFolderCreated(sanitizedName);
      await loadAlbums();
      setMessage({ type: 'success', text: t('albumsManager.folderCreated', { folderName: sanitizedName }) });
      setNewFolderName('');
      return true;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to create folder';
      setMessage({ type: 'error', text: errorMessage });
      return false;
    } finally {
      setIsCreatingFolder(false);
    }
  }, [loadAlbums, setMessage, t]);

  return { newFolderName, setNewFolderName, isCreatingFolder, createFolder };
};
