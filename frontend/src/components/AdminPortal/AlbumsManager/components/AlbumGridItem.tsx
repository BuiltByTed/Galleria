/**
 * Unified Album Grid Item Component
 * Handles all photo/video states: queued, uploading, optimizing, generating-title, complete, error
 * Supports both uploading images/videos and completed photos/videos with drag-and-drop
 */

import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Photo, UploadingImage } from '../types';
import { cacheBustValue } from '../../../../config';
import { HourglassIcon, VideoIcon } from '../../../icons';
import { PhotoActions, UploadError, type PhotoActionProps } from './PhotoActions';


interface AlbumGridItemProps extends PhotoActionProps {
  // For uploading images
  uploadingImage?: UploadingImage;
  uploadingIndex?: number;
  
  // For completed photos
  photo?: Photo;
  
  // State
  deletingPhotoId?: string | null;
  activeOverlayId?: string | null;
  setActiveOverlayId?: (id: string | null) => void;
  
  // Permissions
  canEdit: boolean;
}

const AlbumGridItem: React.FC<AlbumGridItemProps> = ({
  uploadingImage,
  uploadingIndex,
  photo,
  onRetryUpload,
  deletingPhotoId,
  activeOverlayId,
  setActiveOverlayId,
  selectedAlbum,
  canEdit,
  ...actions
}) => {
  const { t } = useTranslation();
  const isUploading = !!uploadingImage && uploadingImage.state !== 'complete';
  const isComplete = !!photo || (uploadingImage?.state === 'complete' && uploadingImage.photo);
  
  // Get the actual photo data (either from photo prop or completed uploadingImage)
  const photoData = photo || uploadingImage?.photo;
  
  // Use either the photo ID or a unique uploading ID for sortable
  const itemId = photoData ? photoData.id : `uploading-${uploadingIndex}`;
  
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ 
    id: itemId, 
    disabled: !canEdit || isUploading 
  });

  const showOverlay = activeOverlayId === itemId;
  const isDeleting = photoData && deletingPhotoId === photoData.id;
  const draggable = canEdit && !!isComplete && !isDeleting;

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0 : 1,
  };

  // Get filename for display
  const filename = photoData
    ? photoData.id.split('/').pop() || photoData.id
    : uploadingImage?.filename || '';

  // Get thumbnail URL
  const thumbnailUrl = photoData
    ? `${API_URL}${photoData.thumbnail}?i=${cacheBustValue}`
    : uploadingImage?.thumbnailUrl;

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-photo-id={itemId}
      className={`admin-photo-item ${isDragging ? 'dragging' : ''} ${showOverlay ? 'show-overlay' : ''} ${isUploading ? 'uploading' : ''} ${isDeleting ? 'crt-delete' : ''}`}
    >
      {draggable && (
        <button
          type="button"
          className="photo-drag-target"
          aria-label={photoData?.title || filename}
          aria-expanded={showOverlay}
          onClick={() => setActiveOverlayId?.(showOverlay ? null : itemId)}
          {...attributes}
          {...listeners}
        />
      )}
      {/* Thumbnail or placeholder */}
      {isUploading ? (
        <div className="admin-photo-thumbnail uploading-placeholder"></div>
      ) : (
        <img
          src={thumbnailUrl}
          alt={draggable ? '' : photoData?.title || filename}
          loading="lazy"
          draggable={false}
          className="admin-photo-thumbnail"
        />
      )}

      {/* Video indicator icon */}
      {!isUploading && photoData?.media_type === 'video' && (
        <div className="album-video-indicator">
          <VideoIcon width="20" height="20" />
        </div>
      )}

      {/* Uploading States */}
      {isUploading && uploadingImage && (
        <>
          {uploadingImage.state === 'queued' && (
            <div className="photo-state-overlay queued">
              <HourglassIcon width="32" height="32" style={{ opacity: 0.8 }} />
              <span className="state-text">{t('sse.queued')}</span>
            </div>
          )}
          {uploadingImage.state === 'uploading' && (
            <div className="photo-state-overlay uploading">
              <div className="progress-circle">
                <svg className="progress-ring" width="60" height="60">
                  <circle
                    className="progress-ring-circle"
                    stroke="var(--primary-color)"
                    strokeWidth="4"
                    fill="transparent"
                    r="26"
                    cx="30"
                    cy="30"
                    style={{
                      strokeDasharray: `${2 * Math.PI * 26}`,
                      strokeDashoffset: `${2 * Math.PI * 26 * (1 - (uploadingImage.progress || 0) / 100)}`,
                    }}
                  />
                </svg>
                <div className="progress-percentage">{uploadingImage.progress || 0}%</div>
              </div>
              <span className="state-text">{t('sse.uploadingLabel')}</span>
            </div>
          )}
          {uploadingImage.state === 'optimizing' && (
            <div className="photo-state-overlay optimizing">
              {(uploadingImage.optimizeProgress || 0) === 0 ? (
                // Show spinner when progress is 0 (waiting/processing)
                <div className="spinner"></div>
              ) : (
                // Show progress circle when we have actual progress
                <div className="progress-circle">
                  <svg className="progress-ring" width="60" height="60">
                    <circle
                      className="progress-ring-circle"
                      stroke="var(--primary-color)"
                      strokeWidth="4"
                      fill="transparent"
                      r="26"
                      cx="30"
                      cy="30"
                      style={{
                        strokeDasharray: `${2 * Math.PI * 26}`,
                        strokeDashoffset: `${2 * Math.PI * 26 * (1 - (uploadingImage.optimizeProgress || 0) / 100)}`,
                      }}
                    />
                  </svg>
                  <div className="progress-percentage">{Math.round(uploadingImage.optimizeProgress || 0)}%</div>
                </div>
              )}
              <span className="state-text">
                {uploadingImage.videoStage 
                  ? uploadingImage.videoStage.match(/^\d+p$/) // Is it a resolution like "720p"?
                    ? `${uploadingImage.videoStage} (${Math.round(uploadingImage.videoStageProgress || 0)}%)`
                    : uploadingImage.videoStage // Show stage name for rotation/thumbnail
                  : t('sse.optimizing')}
              </span>
            </div>
          )}
          {uploadingImage.state === 'generating-title' && (
            <div className="photo-state-overlay generating-title">
              <div className="spinner"></div>
              <span className="state-text">{t('sse.generatingTitle')}</span>
            </div>
          )}
          {uploadingImage.state === 'error' && (
            <div className="photo-state-overlay error">
              <UploadError upload={uploadingImage} canEdit={canEdit} selectedAlbum={selectedAlbum} onRetryUpload={onRetryUpload} />
            </div>
          )}
        </>
      )}

      {isComplete && photoData && (photoData.optimizationError || photoData.aiError) && (
        <div className="photo-error-badge optimization-error" title={photoData.optimizationError || photoData.aiError}>
          {photoData.optimizationError ? t('albumsManager.optimizationFailed') : t('albumsManager.aiGenerationFailed')}
        </div>
      )}

      {draggable && photoData && (
        <div className="photo-overlay">
          <PhotoActions photo={photoData} view="grid" {...actions} />
        </div>
      )}
    </div>
  );
};

export default AlbumGridItem;

