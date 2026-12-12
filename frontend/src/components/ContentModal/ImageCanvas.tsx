import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Photo } from './types';
import { mediaUrl } from './mediaUrl';

interface ImageCanvasProps {
  photo: Photo;
  secretKey?: string;
}

// The parent keys this component by photo. A late load from a previous image
// cannot affect the new image or leave its controls hidden.
export default function ImageCanvas({ photo, secretKey }: ImageCanvasProps) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [full, setFull] = useState<'loading' | 'loaded' | 'error'>('loading');
  const thumbnail = mediaUrl(photo.thumbnail, secretKey);
  const image = mediaUrl(photo.modal, secretKey);
  const failed = !image || full === 'error';
  const alt = photo.title || photo.id.split('/').pop() || photo.album;

  return (
    <>
      {full !== 'loaded' && thumbnail && preview !== 'error' && (
        <img
          key={`preview-${attempt}`}
          src={thumbnail}
          referrerPolicy="no-referrer"
          alt={failed ? alt : ''}
          onLoad={() => setPreview('loaded')}
          onError={() => setPreview('error')}
          className="viewer-preview"
        />
      )}
      {!failed && (
        <img
          key={`image-${attempt}`}
          src={image}
          referrerPolicy="no-referrer"
          alt={alt}
          onLoad={() => setFull('loaded')}
          onError={() => setFull('error')}
          className={full === 'loaded' ? 'viewer-image ready' : 'viewer-image'}
        />
      )}
      {!failed && preview !== 'loaded' && full !== 'loaded' && (
        <div role="status" aria-label={t('common.loading')} className="photo-loading-overlay">
          <div className="photo-loading-spinner" />
        </div>
      )}
      {failed && (
        <button
          className="viewer-retry"
          onClick={() => {
            setPreview('loading');
            setFull('loading');
            setAttempt(n => n + 1);
          }}
        >
          {t('common.retry')}
        </button>
      )}
    </>
  );
}
