import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ModalDialog } from '../../ModalDialog';

interface DeleteFolderDialogProps {
  folder: { name: string; albumCount: number };
  onClose: () => void;
  onConfirm: (folderName: string, deleteAlbums: boolean) => void;
}

export default function DeleteFolderDialog({ folder, onClose, onConfirm }: DeleteFolderDialogProps) {
  const { t } = useTranslation();
  const [deleteAlbums, setDeleteAlbums] = useState(false);
  const count = folder.albumCount;
  const heading = t('albumsManager.deleteFolderQuestion');
  return (
    <ModalDialog title={heading} onClose={onClose} className="edit-modal" maxWidth={540}>
      <div className="edit-modal-body folder-delete-body">
        <p>{t('albumsManager.deleteFolderConfirm', { folderName: folder.name })}</p>
        {count > 0 && (
          <>
            <label className="folder-delete-option">
              <input type="radio" name="delete-folder" checked={!deleteAlbums} onChange={() => setDeleteAlbums(false)} />
              <span>
                <strong>{t('albumsManager.releaseAlbums', {
                  count, album: count === 1 ? t('common.album') : t('common.albums'),
                })}</strong>
                {t('albumsManager.releaseAlbumsDescription')}
              </span>
            </label>
            <label className="folder-delete-option destructive">
              <input type="radio" name="delete-folder" checked={deleteAlbums} onChange={() => setDeleteAlbums(true)} />
              <span>
                <strong>{t('albumsManager.deleteEverything')}</strong>
                {t('albumsManager.deleteEverythingDescription')}
              </span>
            </label>
          </>
        )}
        <p>{t('common.actionCannotBeUndone')}</p>
      </div>
      <div className="edit-modal-footer">
        <button type="button" onClick={onClose} className="btn-secondary">{t('common.cancel')}</button>
        <button
          type="button"
          className="btn-danger"
          onClick={() => {
            onConfirm(folder.name, count > 0 && deleteAlbums);
            onClose();
          }}
        >
          {deleteAlbums && count > 0 ? t('albumsManager.deleteEverything') : t('albumsManager.deleteFolder')}
        </button>
      </div>
    </ModalDialog>
  );
}
