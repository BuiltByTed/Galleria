import { useTranslation } from 'react-i18next';
import { FolderPlusIcon, PlusCircleIcon } from '../../../icons';

interface AlbumToolbarProps {
  localFoldersCount: number;
  onCreateFolder: () => void;
  onCreateAlbum: () => void;
  uploadBlocked?: boolean;
  canEdit: boolean;
}

export default function AlbumToolbar({
  localFoldersCount, onCreateFolder, onCreateAlbum, uploadBlocked, canEdit,
}: AlbumToolbarProps) {
  const { t } = useTranslation();
  if (!canEdit) return null;

  return (
    <div className="album-toolbar">
      <div className="album-toolbar-top">
        <button
          type="button"
          className="photos-btn photos-btn-primary album-toolbar-create"
          onClick={onCreateAlbum}
          disabled={uploadBlocked}
          title={uploadBlocked ? t('albumsManager.uploadInProgress') : undefined}
        >
          <PlusCircleIcon width="18" height="18" />
          {t('albumsManager.createAlbum')}
        </button>
        <button type="button" className="photos-btn photos-btn-secondary" onClick={onCreateFolder}>
          <FolderPlusIcon width="18" height="18" />
          {localFoldersCount === 0 ? t('albumsManager.createFirstFolder') : t('albumsManager.newFolder')}
        </button>
      </div>
    </div>
  );
}
