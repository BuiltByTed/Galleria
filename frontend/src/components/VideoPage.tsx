/** Direct video routes are reserved for authenticated users. */
import { useState, useEffect } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../contexts/AuthContext';
import { API_URL } from '../config';
import type { Photo } from '../types/photo';
import VideoPlayer from './ContentModal/VideoPlayer';
import LinkifiedText from './LinkifiedText';
import { fetchWithRateLimitCheck } from '../utils/fetchWrapper';
import { findLinkedPhoto } from '../utils/photoHelpers';
import './VideoPage.css';

export default function VideoPage() {
  const { album, filename } = useParams<{ album: string; filename: string }>();
  const { isAuthenticated, isLoading } = useAuth();
  if (isLoading) return <Loading />;
  if (!isAuthenticated || !album || !filename) return <Navigate to="/404" replace />;
  return <DirectVideo key={JSON.stringify([album, filename])} album={album} filename={filename} />;
}

function Loading() {
  const { t } = useTranslation();
  return (
    <main className="photo-grid-loading" role="status">
      <div className="loading-spinner" />
      <p>{t('common.loading')}</p>
    </main>
  );
}

function DirectVideo({ album, filename }: { album: string; filename: string }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<Photo | 'missing' | 'error' | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const fetchVideo = async () => {
      // Route parameters have already been decoded by React Router.
      const response = await fetchWithRateLimitCheck(
        `${API_URL}/api/albums/${encodeURIComponent(album)}/photos`, { signal, cache: 'no-store' }
      );
      if (signal.aborted) return;
      if ([400, 401, 403, 404].includes(response.status)) return setResult('missing');
      if (!response.ok) return setResult('error');
      const data = await response.json();
      if (signal.aborted) return;
      const video = findLinkedPhoto(Array.isArray(data) ? data : data.photos, filename);
      setResult(video?.media_type === 'video' ? video : 'missing');
    };
    fetchVideo().catch(() => {
      if (!signal.aborted) setResult('error');
    });
    return () => controller.abort();
  }, [album, filename, attempt]);

  if (!result) return <Loading />;
  if (result === 'missing') return <Navigate to="/404" replace />;
  return (
    <main className="video-page">
      <Link to={`/album/${encodeURIComponent(album)}`}>{t('videoPage.backToAlbum')}</Link>
      {result === 'error' ? (
        <div className="gallery-empty" role="alert">
          <p>{t('videoPage.failedToLoad')}</p>
          <button className="gallery-action" onClick={() => { setResult(null); setAttempt(n => n + 1); }}>
            {t('common.retry')}
          </button>
        </div>
      ) : (
        <>
          <div className="video-page-player">
            <VideoPlayer album={result.album} filename={filename} videoTitle={result.title} posterUrl={result.modal} />
          </div>
          <h1>{result.title || filename}</h1>
          {result.description && <p><LinkifiedText text={result.description} /></p>}
        </>
      )}
    </main>
  );
}
