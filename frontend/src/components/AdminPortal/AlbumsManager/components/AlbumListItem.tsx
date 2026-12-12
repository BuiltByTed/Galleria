import React from 'react';
import { useTranslation } from 'react-i18next';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Photo, UploadingImage } from '../types';
import { API_URL, cacheBustValue } from '../../../../config';
import { VideoIcon } from '../../../icons';
import { PhotoActions, UploadError, type PhotoActionProps } from './PhotoActions';

interface AlbumListItemProps extends PhotoActionProps {
  // Either an existing photo or an uploading image
  photo?: Photo;
  uploadingImage?: UploadingImage;
  uploadingIndex?: number;
  
  // State
  deletingPhotoId: string | null;
  canEdit: boolean;
}

export const AlbumListItem: React.FC<AlbumListItemProps> = ({
  photo,
  uploadingImage,
  uploadingIndex,
  selectedAlbum,
  onRetryUpload,
  deletingPhotoId,
  canEdit,
  ...actions
}) => {
  const { t } = useTranslation();
  // Determine the data source
  const photoData = uploadingImage?.photo || photo;
  const isComplete = uploadingImage ? uploadingImage.state === 'complete' : true;
  const isUploading = uploadingImage && uploadingImage.state !== 'complete';
  
  // Extract info
  const photoId = photoData?.id || `uploading-${uploadingIndex}`;
  const filename = photoData?.id.split('/').pop() || uploadingImage?.filename || t('albumsManager.uploadingEllipsis');
  const title = photoData?.title || filename;
  const thumbnailUrl = photoData?.thumbnail || '';
  
  const isDeleting = deletingPhotoId === photoId;
  const draggable = canEdit && isComplete && !isDeleting;
  
  // Drag and drop
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: photoId,
    disabled: !draggable,
  });
  
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  // Show status for uploading items
  const getStatusText = () => {
    if (!uploadingImage) return null;
    
    switch (uploadingImage.state) {
      case 'queued':
        return t('sse.queuedWithEllipsis');
      case 'uploading':
        return t('sse.uploadingWithProgress', { progress: uploadingImage.progress });
      case 'optimizing':
        // Show video stage if available
        if (uploadingImage.videoStage) {
          // For resolutions (240p, 720p, etc), show resolution + stage progress
          // For other stages (rotation, thumbnail), just show stage name
          if (uploadingImage.videoStage.match(/^\d+p$/)) {
            return `${uploadingImage.videoStage} (${Math.round(uploadingImage.videoStageProgress || 0)}%)`;
          }
          return uploadingImage.videoStage;
        }
        return t('sse.optimizingWithProgress', { progress: Math.round(uploadingImage.optimizeProgress || 0) });
      case 'generating-title':
        return t('sse.generatingTitleLowercase');
      case 'error':
        return t('common.error');
      default:
        return null;
    }
  };

  const statusText = getStatusText();

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`list-item ${isDragging ? 'dragging' : ''} ${isDeleting ? 'deleting' : ''} ${isUploading ? 'uploading' : ''}`}
      onPointerDown={draggable ? event => {
        if (!(event.target as Element).closest('.list-item-actions')) listeners?.onPointerDown?.(event);
      } : undefined}
    >
      {/* Thumbnail */}
      <div className="list-item-thumbnail">
        {draggable && (
          <button
            className="photo-drag-target"
            type="button"
            aria-label={title}
            {...attributes}
            onKeyDown={event => listeners?.onKeyDown?.(event)}
          />
        )}
        {thumbnailUrl ? (
          <>
            <img
              src={`${API_URL}${thumbnailUrl}?i=${cacheBustValue}`}
              alt=""
              loading="lazy"
              draggable={false}
            />
            {photoData?.media_type === 'video' && (
              <div className="album-video-indicator">
                <VideoIcon width="20" height="20" />
              </div>
            )}
          </>
        ) : isUploading && uploadingImage.state !== 'error' ? (
          <div className="thumbnail-placeholder" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', width: '100%' }}>
            <div className="loading-spinner" style={{ width: '24px', height: '24px', marginTop: '12px' }} />
          </div>
        ) : (
          <div className="thumbnail-placeholder" />
        )}
      </div>

      {/* Title */}
      <div className="list-item-title">
        {uploadingImage?.state === 'error' ? (
          <div className="upload-list-error">
            <UploadError upload={uploadingImage} canEdit={canEdit} selectedAlbum={selectedAlbum} onRetryUpload={onRetryUpload} />
          </div>
        ) : (
          <>
            <div className="title-text" title={title}>{title}</div>
            {statusText && <div className="status-text">{statusText}</div>}
            {photoData?.optimizationError && <div className="error-reason">{t('albumsManager.optimizationFailed')}</div>}
            {photoData?.aiError && <div className="error-reason">{t('albumsManager.aiGenerationFailed')}</div>}
          </>
        )}
      </div>
      {draggable && photoData && <PhotoActions photo={photoData} view="list" {...actions} />}
    </div>
  );
};

