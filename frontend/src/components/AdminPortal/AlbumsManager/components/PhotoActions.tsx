import { useTranslation } from 'react-i18next';
import { EditDocumentIcon, FolderArrowIcon, MagicWandIcon, TrashIcon } from '../../../icons';
import type { Photo, UploadingImage } from '../types';

export interface PhotoActionProps {
  onEdit?: (photo: Photo) => void;
  onDelete?: (album: string, filename: string, title: string, thumbnail: string, mediaType?: 'photo' | 'video') => void;
  onMove?: (album: string, filename: string, title: string, thumbnail: string, mediaType?: 'photo' | 'video') => void;
  onRetryOptimization?: (album: string, filename: string) => void;
  onRetryAI?: (album: string, filename: string) => void;
  onRetryUpload?: (filename: string, albumName: string, uploadIndex?: number) => void;
  selectedAlbum?: string;
}

interface ActionsProps extends PhotoActionProps {
  photo: Photo;
  view: 'grid' | 'list';
}

export function PhotoActions({ photo, view, onEdit, onDelete, onMove, onRetryOptimization, onRetryAI }: ActionsProps) {
  const { t } = useTranslation();
  // The API sends raw identifiers, not URLs. Encoding belongs in the HTTP handlers.
  const filename = photo.id.split('/').pop() || photo.id;
  const list = view === 'list';
  const label = (action: string) => `${action} — ${photo.title || filename}`;
  const deleteLabel = photo.media_type === 'video' ? t('albumsManager.deleteVideo') : t('albumsManager.deletePhoto');
  const retry = (operation: string) => `${t('common.retry')} — ${operation}`;

  return (
    <div className={list ? 'list-item-actions' : 'photo-actions'}>
      {onEdit && (
        <button
          type="button"
          className={list ? 'list-action-btn' : 'btn-edit-photo'}
          title={t('albumsManager.editMetadata')}
          aria-label={label(t('albumsManager.editMetadata'))}
          onClick={() => onEdit(photo)}
        >
          <EditDocumentIcon width="16" height="16" />
        </button>
      )}
      {onMove && (
        <button
          type="button"
          className={list ? 'list-action-btn' : 'btn-move-photo'}
          title={t('albumsManager.moveToAlbum')}
          aria-label={label(t('albumsManager.moveToAlbum'))}
          onClick={() => onMove(photo.album, filename, photo.title, photo.thumbnail, photo.media_type)}
        >
          <FolderArrowIcon width="16" height="16" />
        </button>
      )}
      {photo.optimizationError && onRetryOptimization && (
        <button
          type="button"
          className="btn-retry-photo"
          title={retry(t('sse.imageOptimization'))}
          aria-label={label(retry(t('sse.imageOptimization')))}
          onClick={() => onRetryOptimization(photo.album, filename)}
        >
          <span aria-hidden="true">↻</span>
        </button>
      )}
      {photo.aiError && onRetryAI && (
        <button
          type="button"
          className="btn-retry-photo"
          title={retry(t('sse.titleGeneration'))}
          aria-label={label(retry(t('sse.titleGeneration')))}
          onClick={() => onRetryAI(photo.album, filename)}
        >
          <MagicWandIcon width="16" height="16" />
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          className={list ? 'list-action-btn delete' : 'btn-delete-photo'}
          title={deleteLabel}
          aria-label={label(deleteLabel)}
          onClick={() => onDelete(photo.album, filename, photo.title, photo.thumbnail, photo.media_type)}
        >
          <TrashIcon width="16" height="16" />
        </button>
      )}
    </div>
  );
}

interface UploadErrorProps extends Pick<PhotoActionProps, 'selectedAlbum' | 'onRetryUpload'> {
  upload: UploadingImage;
  canEdit: boolean;
}

export function UploadError({ upload, selectedAlbum, canEdit, onRetryUpload }: UploadErrorProps) {
  const { t } = useTranslation();
  const message = upload.error || t('albumsManager.uploadFailed');
  return (
    <>
      <span className="error-filename" title={upload.filename}>{upload.filename}</span>
      <span className="error-reason" role="alert" title={message}>{message}</span>
      {canEdit && upload.isRetryable !== false && selectedAlbum && onRetryUpload && (
        <button
          type="button"
          className="retry-upload-btn"
          onClick={() => onRetryUpload(upload.filename, selectedAlbum, upload.uploadIndex)}
        >
          {t('common.retry')}
        </button>
      )}
    </>
  );
}
