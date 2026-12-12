import { useEffect, useState, lazy, Suspense } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { SITE_URL } from '../config';
import { useAuth } from '../contexts/AuthContext';
import type { Photo } from '../types/photo';
import VideoPlayer from './ContentModal/VideoPlayer';
import { ShareIcon } from './icons';
import LinkifiedText from './LinkifiedText';
import './VideoListView.css';

const VideoShareModal = lazy(() => import('./AdminPortal/VideoShareModal'));

interface VideoListViewProps {
  videos: Photo[];
  secretKey?: string;
  albumPublished: boolean;
  backToAlbum?: string;
}

export default function VideoListView({ videos, secretKey, albumPublished, backToAlbum }: VideoListViewProps) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canShare = !secretKey && (albumPublished || user?.role === 'admin' || user?.role === 'manager');

  return (
    <div className="video-list-view">
      {backToAlbum && <Link className="video-back-link" to={backToAlbum}>{t('videoPage.backToAlbum')}</Link>}
      {videos.map(video => {
        const filename = video.id.split('/').pop() || video.id;
        return (
          <article key={video.id} className="video-list-item">
            <div className="video-player-wrapper">
              <VideoPlayer
                album={video.album}
                filename={filename}
                videoTitle={video.title}
                posterUrl={video.modal}
                secretKey={secretKey}
              />
            </div>
            <div className="video-header">
              <h2 className="video-title">{video.title || filename}</h2>
              {canShare && <ShareVideo video={video} filename={filename} published={albumPublished} />}
            </div>
            {video.description && (
              <p className="video-description"><LinkifiedText text={video.description} /></p>
            )}
          </article>
        );
      })}
    </div>
  );
}

function ShareVideo({ video, filename, published }: { video: Photo; filename: string; published: boolean }) {
  const { t } = useTranslation();
  const [state, setState] = useState<'ready' | 'modal' | 'copied' | 'manual'>('ready');
  // Homepage videos belong to their source albums, never to a pseudo-album.
  const url = `${SITE_URL}/album/${encodeURIComponent(video.album)}?video=${encodeURIComponent(filename)}`;
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('ready'), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  const share = async () => {
    if (!published) return setState('modal');
    try {
      await navigator.clipboard.writeText(url);
      setState('copied');
    } catch {
      setState('manual');
    }
  };

  return (
    <>
      <button className="video-share-button" onClick={share} title={t('videoList.shareVideo')}>
        <ShareIcon width={18} height={18} />
        <span aria-live="polite">{state === 'copied' ? t('photo.copied') : t('videoList.share')}</span>
      </button>
      {state === 'manual' && published && (
        <input
          type="text" className="video-copy-link" readOnly value={url}
          aria-label={t('videoList.copyShareLink')} autoFocus
          onFocus={e => e.currentTarget.select()}
        />
      )}
      {state === 'modal' && !published && (
        <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
          <VideoShareModal
            album={video.album}
            filename={filename}
            videoTitle={video.title}
            onClose={() => setState('ready')}
          />
        </Suspense>
      )}
    </>
  );
}
