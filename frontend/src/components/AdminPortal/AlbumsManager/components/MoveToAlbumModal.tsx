import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ImageIcon, LockIcon } from '../../../icons';
import { ModalDialog } from '../../ModalDialog';
import type { Album } from '../types';

interface MoveToAlbumModalProps {
  photoTitle: string;
  filename: string;
  currentAlbum: string;
  albums: Album[];
  onClose: () => void;
  onMoveToAlbum: (destinationAlbum: string) => Promise<boolean>;
  isMoving?: boolean;
}

export default function MoveToAlbumModal({
  photoTitle, filename, currentAlbum, albums, onClose, onMoveToAlbum, isMoving = false,
}: MoveToAlbumModalProps) {
  const { t } = useTranslation();
  const [selection, setSelection] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const destinations = albums
    .filter(album => album.name !== currentAlbum)
    .sort((a, b) => a.name.localeCompare(b.name));
  const selected = destinations.find(album => album.name === selection);
  const makesPublic = selected && selected.published !== false &&
    !albums.find(album => album.name === currentAlbum)?.published;

  const move = async () => {
    if (isMoving || !selected) return;
    setFailed(false);
    try {
      if (!await onMoveToAlbum(selected.name)) setFailed(true);
    } catch {
      setFailed(true);
    }
  };

  return (
    <ModalDialog
      title={t('albumsManager.moveToAlbumTitle')}
      busy={isMoving}
      onClose={onClose}
      className="move-folder-modal"
      maxWidth={540}
    >
      <div className="move-folder-modal-body">
        <p className="move-folder-hint">
          {t('albumsManager.moveToAlbumHint', { name: photoTitle || filename })}
        </p>
        <p className="move-folder-hint">{t('albumsManager.moveToAlbumFrom', { album: currentAlbum })}</p>
        {destinations.length === 0 ? (
          <p className="move-folder-hint">{t('albumsManager.moveToAlbumNoDestinations')}</p>
        ) : (
          <div className="folder-list">
            {destinations.map(album => (
              <label key={album.name} className={`folder-option ${album === selected ? 'current' : ''}`}>
                <input
                  type="radio"
                  name="move-destination"
                  checked={album === selected}
                  onChange={() => { setSelection(album.name); setFailed(false); }}
                  disabled={isMoving}
                />
                <span className="folder-option-icon">
                  {album.published === false ? <LockIcon /> : <ImageIcon />}
                </span>
                <span className="folder-option-name">
                  {album.name}
                  <small>{album.published === false ? t('albumsManager.unpublished') : t('albumsManager.published')}</small>
                </span>
              </label>
            ))}
          </div>
        )}
      </div>
      {destinations.length > 0 && (
        <div className="edit-modal-footer">
          {makesPublic && <p role="alert">{selected.name} · {t('albumsManager.publishedAlbumsVisible')}</p>}
          {failed && <p role="alert">{t('albumsManager.failedToMovePhoto')}</p>}
          <button type="button" className="btn-secondary" disabled={isMoving} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn-primary" disabled={isMoving || !selected} onClick={move}>
            {isMoving ? t('common.saving') : t('albumsManager.moveToAlbum')}
          </button>
        </div>
      )}
    </ModalDialog>
  );
}
