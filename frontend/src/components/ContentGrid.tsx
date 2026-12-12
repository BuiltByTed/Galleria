import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../contexts/AuthContext';
import { API_URL } from '../config';
import { trackPhotoClick, trackError } from '../utils/analytics';
import { fetchWithRateLimitCheck } from '../utils/fetchWrapper';
import { distributePhotos, findLinkedPhoto, getNumColumns, reconstructPhoto } from '../utils/photoHelpers';
import type { ImageDimensions, Photo } from '../types/photo';
import ContentModal from './ContentModal';
import { mediaUrl } from './ContentModal/mediaUrl';
import NotFound from './Misc/NotFound';
import { ImageIcon, PlayIcon } from './icons';
import './ContentGrid.css';

const VideoListView = lazy(() => import('./VideoListView'));
const BATCH_SIZE = 100;

interface ContentGridProps {
  album: string;
  albums?: { name: string; published: boolean | number }[];
  onAlbumNotFound?: () => void;
  initialPhotos?: Photo[];
  secretKey?: string;
  videoFilename?: string | null;
}

interface AlbumData {
  photos: Photo[];
  published: boolean;
}

/** The server injects the same compact rows that it serves as static JSON. */
function fromStatic(data: unknown, album: string): AlbumData {
  const rows = data && typeof data === 'object' && 'photos' in data ? data.photos : data;
  if (!Array.isArray(rows)) throw new Error('Invalid album data');
  const photos = rows.map(row => reconstructPhoto(row, album));
  if (album === 'homepage' && !Array.isArray(data) && (data as { shuffle?: boolean }).shuffle !== false) {
    for (let i = photos.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [photos[i], photos[j]] = [photos[j], photos[i]];
    }
  }
  return { photos, published: true };
}

async function loadAlbum(album: string, initialData: unknown, signal: AbortSignal): Promise<AlbumData | null> {
  const homepage = album === 'homepage';
  const path = `${API_URL}/api/albums/${encodeURIComponent(album)}`;
  const init: RequestInit = { signal, cache: 'no-store', referrerPolicy: 'no-referrer' };
  // Compact rows only exist for published albums. Private albums require the full response.
  try {
    if (homepage && initialData) return fromStatic(initialData, album);
    const response = await fetchWithRateLimitCheck(`${path}/photos-json`, init);
    if (response.ok) return fromStatic(await response.json(), album);
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.message === 'Rate limited')) throw error;
    // An unavailable compact response can be replaced by a full one.
  }
  const response = await fetchWithRateLimitCheck(homepage ? `${API_URL}/api/random-photos` : `${path}/photos`, init);
  if (!homepage && [400, 401, 403, 404].includes(response.status)) return null;
  if (!response.ok) throw new Error('Album request failed');
  const data = await response.json();
  const photos = Array.isArray(data) ? data : data.photos;
  if (!Array.isArray(photos)) throw new Error('Invalid album response');
  // The backend already applies the administrator's sort order.
  return { photos, published: Array.isArray(data) || data.published === true || data.published === 1 };
}

function Loading() {
  const { t } = useTranslation();
  return (
    <div className="photo-grid-loading" role="status">
      <div className="loading-spinner" />
      <p>{t('app.loadingAlbum')}</p>
    </div>
  );
}

export default function ContentGrid(props: ContentGridProps) {
  const { isAuthenticated, isLoading } = useAuth();
  const publicOnly = props.album === 'homepage' || !!props.initialPhotos;
  if (!publicOnly && isLoading) return <Loading />;
  // Clear private state synchronously when the session, album or share changes.
  const key = JSON.stringify([props.album, props.secretKey, !publicOnly && isAuthenticated]);
  return <AlbumContent key={key} {...props} />;
}

function AlbumContent({ album, albums, initialPhotos, secretKey, onAlbumNotFound, videoFilename }: ContentGridProps) {
  const { t } = useTranslation();
  const { isAuthenticated, user } = useAuth();
  const { search } = useLocation();
  const [result, setResult] = useState<AlbumData | 'missing' | 'error' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const bootstrap = (window as Window & { __INITIAL_DATA__?: { homepage?: unknown } }).__INITIAL_DATA__;
  const [initialData] = useState(() => album === 'homepage' ? bootstrap?.homepage : undefined);
  useEffect(() => {
    // A later visit must use current publication status, even after in-app edits.
    if (bootstrap && initialData && bootstrap.homepage === initialData) delete bootstrap.homepage;
  }, [bootstrap, initialData]);
  const notFound = useRef(onAlbumNotFound);
  useEffect(() => { notFound.current = onAlbumNotFound; }, [onAlbumNotFound]);
  const canReadUnpublished = album !== 'homepage' && isAuthenticated;

  useEffect(() => {
    if (initialPhotos) return;
    const controller = new AbortController();
    const { signal } = controller;
    loadAlbum(album, initialData, signal).then(data => {
      if (signal.aborted) return;
      if (!data || (!data.published && !canReadUnpublished)) {
        notFound.current?.();
        setResult('missing');
        return;
      }
      setResult(data);
    }).catch(() => {
      if (signal.aborted) return;
      setResult('error');
      trackError('Album request failed', 'photo_fetch');
    });
    return () => controller.abort();
  }, [album, attempt, initialData, initialPhotos, canReadUnpublished]);

  if (result === 'missing') return <Navigate to="/404" replace />;
  if (result === 'error') {
    return (
      <div className="gallery-empty" role="alert">
        <p>{t('app.unableToConnect')}</p>
        <button className="gallery-action" onClick={() => { setResult(null); setAttempt(n => n + 1); }}>
          {t('common.retry')}
        </button>
      </div>
    );
  }
  const photos = initialPhotos ?? result?.photos;
  if (!photos) return <Loading />;

  const params = new URLSearchParams(search);
  const photoParam = params.get('photo');
  const allVideos = photos.length > 0 && photos.every(photo => photo.media_type === 'video');
  // The server's video scope takes precedence over an edited or removed query.
  const requestedVideo = videoFilename || params.get('video') || (allVideos && photoParam);
  const video = requestedVideo && findLinkedPhoto(photos, requestedVideo);
  if (requestedVideo && (!video || video.media_type !== 'video')) return <NotFound />;

  if (!photos.length) {
    const visibleAlbums = albums?.filter(item => item.published === true || item.published === 1);
    if (album === 'homepage' && visibleAlbums?.length) {
      return (
        <nav className="gallery-empty" aria-label={t('header.albums')}>
          <h2>{t('header.albums')}</h2>
          <ul className="gallery-albums">
            {visibleAlbums.map(item => (
              <li key={item.name}>
                <Link to={`/album/${encodeURIComponent(item.name)}`} className="gallery-action">
                  <ImageIcon />{item.name}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      );
    }
    const canManage = !secretKey && (user?.role === 'admin' || user?.role === 'manager');
    return (
      <div className="gallery-empty">
        <ImageIcon width={40} height={40} />
        <h2>{t('photo.noContentYet')}</h2>
        {canManage && album === 'homepage' && <p>{t('photo.homepageEmpty')}</p>}
        {(canManage || album !== 'homepage') && (
          <Link to={canManage ? '/admin/albums' : '/'} className="gallery-action">
            {t(canManage ? 'photo.goToAdminPanel' : 'notFound.goHome')}
          </Link>
        )}
      </div>
    );
  }

  if (video || allVideos) {
    return (
      <Suspense fallback={<Loading />}>
        <VideoListView
          videos={video ? [video] : photos}
          secretKey={secretKey}
          albumPublished={result?.published ?? false}
          backToAlbum={video && !secretKey ? `/album/${encodeURIComponent(video.album)}` : undefined}
        />
      </Suspense>
    );
  }

  return (
    <MediaGrid album={album} photos={photos} photoParam={photoParam}
      secretKey={secretKey} albumPublished={result?.published ?? false} />
  );
}

interface MediaGridProps {
  album: string;
  photos: Photo[];
  photoParam: string | null;
  albumPublished: boolean;
  secretKey?: string;
}

function MediaGrid({ album, photos, photoParam, secretKey, albumPublished }: MediaGridProps) {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [clickedVideoId, setClickedVideoId] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<ImageDimensions>({});
  const [limit, setLimit] = useState(BATCH_SIZE);
  const [columnCount, setColumnCount] = useState(() => getNumColumns(photos.length));
  const moreButton = useRef<HTMLButtonElement>(null);
  const selectedPhoto = selectedIndex == null ? undefined : photos[selectedIndex];
  const photoIndex = useMemo(() => new Map(photos.map((photo, index) => [photo.id, index])), [photos]);
  const columns = useMemo(() => distributePhotos(photos.slice(0, limit), columnCount, dimensions),
    [photos, limit, columnCount, dimensions]);

  useEffect(() => {
    if (!photoParam) return;
    const match = findLinkedPhoto(photos, photoParam);
    if (match) setSelectedIndex(photoIndex.get(match.id) ?? null);
  }, [photos, photoParam, photoIndex]);

  useEffect(() => {
    const resize = () => setColumnCount(getNumColumns(photos.length));
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [photos.length]);

  // Fetch the next batch near the bottom, leaving a keyboard-accessible fallback.
  useEffect(() => {
    const button = moreButton.current;
    if (!button || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setLimit(limit + BATCH_SIZE);
      }
    }, { rootMargin: '600px' });
    observer.observe(button);
    return () => observer.disconnect();
  }, [limit, photos.length]);

  const previous = useCallback(() => {
    setSelectedIndex(index => index == null ? null : (index - 1 + photos.length) % photos.length);
    setClickedVideoId(null);
  }, [photos.length]);
  const next = useCallback(() => {
    setSelectedIndex(index => index == null ? null : (index + 1) % photos.length);
    setClickedVideoId(null);
  }, [photos.length]);

  const onSize = useCallback((id: string, width: number, height: number) => {
    if (!width || !height) return;
    setDimensions(prev => prev[id]?.width === width && prev[id]?.height === height
      ? prev : { ...prev, [id]: { width, height } });
  }, []);

  return (
    <>
      <div className="photo-grid" style={{ gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))` }}>
        {columns.map((column, index) => (
          <div key={index} className="photo-column">
            {column.map(photo => {
              const position = photoIndex.get(photo.id)!;
              const isVideo = photo.media_type === 'video';
              const size = dimensions[photo.id];
              return (
                <button
                  type="button"
                  key={photo.id}
                  className="photo-item"
                  aria-label={`${photo.album} – ${photo.title}`}
                  aria-haspopup="dialog"
                  style={{ aspectRatio: size ? `${size.width} / ${size.height}` : '4 / 3' }}
                  onClick={() => {
                    setSelectedIndex(position);
                    setClickedVideoId(isVideo ? photo.id : null);
                    trackPhotoClick(photo.id, photo.album, photo.title);
                  }}
                >
                  <img
                    src={mediaUrl(photo.thumbnail, secretKey)}
                    alt={photo.title}
                    referrerPolicy="no-referrer"
                    loading={position < 6 ? 'eager' : 'lazy'}
                    decoding="async"
                    onLoad={event => {
                      const img = event.currentTarget;
                      img.className = 'loaded';
                      onSize(photo.id, img.naturalWidth, img.naturalHeight);
                    }}
                    onError={event => { event.currentTarget.className = 'unavailable'; }}
                  />
                  <span className="photo-caption" aria-hidden="true">{photo.title}</span>
                  {isVideo && <span className="photo-video-play" aria-hidden="true"><PlayIcon /></span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {limit < photos.length && (
        <button ref={moreButton} className="gallery-action gallery-more" onClick={() => setLimit(limit + BATCH_SIZE)}>
          {t('metrics.viewMore')}
        </button>
      )}
      {selectedIndex !== null && selectedPhoto && (
        <ContentModal
          selectedPhoto={selectedPhoto}
          album={album}
          currentIndex={selectedIndex}
          totalPhotos={photos.length}
          albumPublished={albumPublished}
          onNavigatePrev={previous}
          onNavigateNext={next}
          onClose={() => { setSelectedIndex(null); setClickedVideoId(null); }}
          clickedVideo={clickedVideoId === selectedPhoto.id}
          secretKey={secretKey}
          isHomepage={album === 'homepage'}
        />
      )}
    </>
  );
}
