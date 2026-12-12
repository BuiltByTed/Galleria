/**
 * Move to Folder Modal
 * Modal for selecting a folder to move an album into
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { AlbumFolder } from '../types';
import { FolderArrowIcon, ImageIcon, LockIcon } from '../../../icons';
import { ModalDialog } from '../../ModalDialog';

interface MoveToFolderModalProps {
  albumName: string;
  folders: AlbumFolder[];
  currentFolderId?: number | null;
  onClose: () => void;
  onMoveToFolder: (albumName: string, folderId: number | null) => void;
}

const MoveToFolderModal: React.FC<MoveToFolderModalProps> = ({
  albumName,
  folders,
  currentFolderId,
  onClose,
  onMoveToFolder,
}) => {
  const { t } = useTranslation();
  const handleMove = (folderId: number | null) => {
    onMoveToFolder(albumName, folderId);
    onClose();
  };

  return (
    <ModalDialog title={t('albumsManager.moveToFolderTitle', { albumName })} onClose={onClose} className="move-folder-modal" maxWidth={540}>
      <div className="move-folder-modal-body">
        <p className="move-folder-hint">
          {t('albumsManager.moveToFolderHint')}
        </p>

        <div className="folder-list">
          {/* Uncategorized option */}
          <button
            className={`folder-option ${currentFolderId == null ? 'current' : ''}`}
            onClick={() => handleMove(null)}
            disabled={currentFolderId == null}
          >
            <span className="folder-option-icon"><ImageIcon /></span>
            <span className="folder-option-name">{t('albumsManager.uncategorized')}</span>
            {currentFolderId == null && (
              <span className="current-badge">{t('albumsManager.currentFolder')}</span>
            )}
          </button>
          
          {/* Folder options */}
          {folders.map((folder) => (
            <button
              key={folder.id}
              className={`folder-option ${currentFolderId === folder.id ? 'current' : ''}`}
              onClick={() => handleMove(folder.id)}
              disabled={currentFolderId === folder.id}
            >
              <span className="folder-option-icon">
                {folder.published ? <FolderArrowIcon /> : <LockIcon />}
              </span>
              <span className="folder-option-name">{folder.name}</span>
              {currentFolderId === folder.id && (
                <span className="current-badge">{t('albumsManager.currentFolder')}</span>
              )}
            </button>
          ))}
        </div>
      </div>
    </ModalDialog>
  );
};

export default MoveToFolderModal;

