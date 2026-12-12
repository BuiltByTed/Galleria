import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, TouchEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { SITE_NAME, SITE_URL } from '../../config';
import { trackPhotoNavigation, trackPhotoDownload, trackModalClose } from '../../utils/analytics';
import { fetchWithRateLimitCheck } from '../../utils/fetchWrapper';
import type { Photo } from './types';
import ModalControls from './ModalControls';
import InfoPanel from './InfoPanel';
import ImageCanvas from './ImageCanvas';
import ModalNavigation from './ModalNavigation';
import { mediaUrl } from './mediaUrl';
import './PhotoModal.css';

const VideoPlayer = lazy(() => import('./VideoPlayer'));
const AUTOPLAY_INTERVAL_MS = 5000;

interface ContentModalProps {
  selectedPhoto: Photo;
  album: string;
  currentIndex: number;
  totalPhotos: number;
  onNavigatePrev: () => void;
  onNavigateNext: () => void;
  onClose: () => void;
  clickedVideo?: boolean;
  secretKey?: string;
  albumPublished?: boolean;
  isHomepage?: boolean;
}

// Keep the current route, including /shared/:key, unrelated filters, fragment
// and React Router's history state. Only the viewer owns the photo parameter.
function setPhotoParameter(value?: string) {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set('photo', value);
  else url.searchParams.delete('photo');
  window.history.replaceState(window.history.state, '', url);
}

function usePhotoTitle(photo: Photo, title: string, permalink: string, isPublic: boolean) {
  useEffect(() => {
    const previous = document.title;
    document.title = title;
    const restore: (() => void)[] = [];
    function meta(attribute: string, name: string, value: string) {
      const existing = document.head.querySelector<HTMLMetaElement>(`meta[${attribute}="${name}"]`);
      const node = existing || document.createElement('meta');
      const original = node.content;
      node.setAttribute(attribute, name);
      node.content = value;
      if (!existing) document.head.appendChild(node);
      restore.push(() => {
        if (node.content !== value) return;
        if (existing) node.content = original;
        else node.remove();
      });
    }

    // Avoid exposing shared or unpublished content as social metadata.
    if (isPublic && photo.title) {
      const image = mediaUrl(photo.modal);
      meta('property', 'og:title', title);
      meta('property', 'og:url', permalink);
      meta('property', 'og:type', 'article');
      meta('property', 'og:description', photo.title);
      meta('property', 'twitter:title', title);
      meta('property', 'twitter:description', photo.title);
      meta('name', 'twitter:card', 'summary_large_image');
      meta('name', 'description', photo.title);
      if (image) {
        meta('property', 'og:image', image);
        meta('property', 'twitter:image', image);
      }
    }
    return () => {
      if (document.title === title) document.title = previous;
      restore.forEach(reset => reset());
    };
  }, [photo.title, photo.modal, title, permalink, isPublic]);
}

export default function ContentModal({
  selectedPhoto: photo, currentIndex, totalPhotos, onNavigatePrev, onNavigateNext,
  onClose, clickedVideo, secretKey, isHomepage, albumPublished = true,
}: ContentModalProps) {
  const { t } = useTranslation();
  const [showInfo, setShowInfo] = useState(false);
  const [notice, setNotice] = useState<'copied' | 'error' | 'manual' | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isAutoplay, setIsAutoplay] = useState(false);
  const [isHoverPaused, setIsHoverPaused] = useState(false);
  const [isVideoPlaying, setIsVideoPlaying] = useState(false);
  const [showHint, setShowHint] = useState(() => {
    try { return !localStorage.getItem('hideNavigationHint'); }
    catch { return true; }
  });
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const openedAt = useRef(0);
  const actionScope = useRef<AbortController | null>(null);

  const filename = photo.id.split('/').pop() || photo.id;
  const title = photo.title || filename;
  const runtime = (window as Window & { __RUNTIME_BRANDING__?: { siteName?: string } }).__RUNTIME_BRANDING__;
  const siteName = runtime?.siteName || SITE_NAME || 'Galleria';
  const isVideo = photo.media_type === 'video';
  const isPublic = albumPublished && !secretKey;
  const canNavigate = totalPhotos > 1;
  const canDownload = !isVideo && photo.downloads_enabled !== false && Boolean(photo.download);
  const photoParameter = isHomepage ? photo.id : filename;
  const page = isHomepage ? '/' : `/album/${encodeURIComponent(photo.album)}`;
  const permalink = `${SITE_URL}${page}?photo=${encodeURIComponent(photoParameter)}`;
  usePhotoTitle(photo, `${title} - ${siteName}`, permalink, isPublic);

  useLayoutEffect(() => {
    const element = dialog.current!;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    element.showModal();
    frame.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    const scope = new AbortController();
    actionScope.current = scope;
    openedAt.current = Date.now();
    setNotice(null);
    setDownloading(false);
    setIsVideoPlaying(false);
    setPhotoParameter(photoParameter);
    return () => scope.abort();
  }, [photo.id, photoParameter, secretKey]);

  useEffect(() => {
    if (!notice || notice === 'manual') return;
    const timer = window.setTimeout(() => setNotice(null), 2500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    const update = () => setIsFullscreen(document.fullscreenElement === frame.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);

  const navigate = useCallback((direction: 'previous' | 'next') => {
    if (!canNavigate) return;
    if (showHint) {
      setShowHint(false);
      try { localStorage.setItem('hideNavigationHint', 'true'); }
      catch { /* Navigation still works if storage is blocked. */ }
    }
    if (direction === 'previous') onNavigatePrev();
    else onNavigateNext();
    trackPhotoNavigation(direction, photo.id, photo.album, photo.title, Date.now() - openedAt.current);
  }, [canNavigate, showHint, onNavigatePrev, onNavigateNext, photo]);

  useEffect(() => {
    if (!canNavigate || !isAutoplay || isHoverPaused || isVideoPlaying || showInfo || notice === 'manual') return;
    const timer = window.setInterval(() => {
      if (!document.hidden) navigate('next');
    }, AUTOPLAY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [canNavigate, isAutoplay, isHoverPaused, isVideoPlaying, showInfo, notice, navigate]);

  function close() {
    setPhotoParameter();
    onClose();
    trackModalClose(photo.id, photo.album, photo.title, Date.now() - openedAt.current);
  }

  function dismiss() {
    if (notice === 'manual') {
      setNotice(null);
      frame.current?.focus({ preventScroll: true });
    } else if (showInfo) {
      setShowInfo(false);
      frame.current?.focus({ preventScroll: true });
    } else {
      close();
    }
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === frame.current) await document.exitFullscreen();
      else await frame.current?.requestFullscreen();
    } catch {
      setNotice('error');
    }
  }

  function toggleAutoplay() {
    setShowInfo(false);
    setNotice(null);
    setIsHoverPaused(false);
    setIsAutoplay(value => !value);
  }

  async function copyLink() {
    const signal = actionScope.current?.signal;
    try {
      await navigator.clipboard.writeText(permalink);
      if (!signal?.aborted) setNotice('copied');
    } catch {
      if (!signal?.aborted) {
        setShowInfo(false);
        setNotice('manual');
      }
    }
  }

  async function download() {
    if (!canDownload || downloading) return;
    const signal = actionScope.current?.signal;
    setDownloading(true);
    try {
      const url = mediaUrl(photo.download, secretKey);
      if (!url) throw new Error('Missing download');
      const response = await fetchWithRateLimitCheck(url, { signal, referrerPolicy: 'no-referrer' });
      if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/')) {
        throw new Error('Download unavailable');
      }
      const blob = await response.blob();
      if (signal?.aborted) return;
      const link = document.createElement('a');
      const extension = filename.match(/\.[^.]+$/)?.[0] || '';
      const name = photo.title ? `${siteName} - ${photo.title}${extension}` : filename;
      link.download = name.replace(/[/\\?%*:|"<>]/g, '-');
      const objectUrl = URL.createObjectURL(blob);
      link.href = objectUrl;
      try {
        frame.current?.appendChild(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
      trackPhotoDownload(photo.id, photo.album, photo.title);
    } catch {
      if (!signal?.aborted) setNotice('error');
    } finally {
      if (!signal?.aborted) setDownloading(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      if (document.fullscreenElement) return;
      event.preventDefault();
      dismiss();
      return;
    }
    const target = event.target as HTMLElement;
    if (!canNavigate || target.closest('video, input, textarea, select, [contenteditable=true]')) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      navigate(event.key === 'ArrowLeft' ? 'previous' : 'next');
    } else if (event.key === ' ' && !event.repeat && !target.closest('button, a')) {
      event.preventDefault();
      toggleAutoplay();
    }
  }

  function startSwipe(event: TouchEvent<HTMLDivElement>) {
    touch.current = null;
    if (!canNavigate || event.touches.length !== 1 || (event.target as HTMLElement).closest('video, button, aside, input')) return;
    const point = event.touches[0];
    touch.current = { x: point.clientX, y: point.clientY };
  }

  function endSwipe(event: TouchEvent<HTMLDivElement>) {
    const start = touch.current;
    touch.current = null;
    if (!start || !event.changedTouches.length) return;
    const point = event.changedTouches[0];
    const dx = point.clientX - start.x;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(point.clientY - start.y)) {
      navigate(dx > 0 ? 'previous' : 'next');
    }
  }

  return (
    <dialog
      ref={dialog}
      className="content-viewer"
      aria-label={title}
      aria-modal="true"
      onKeyDown={handleKeyDown}
      onCancel={event => { event.preventDefault(); dismiss(); }}
    >
      <div className="viewer-frame" ref={frame} tabIndex={-1}>
        <ModalControls
          showInfo={showInfo}
          copiedLink={notice === 'copied'}
          isFullscreen={isFullscreen}
          isAutoplay={isAutoplay}
          downloading={downloading}
          onToggleInfo={() => { setNotice(null); setShowInfo(value => !value); }}
          onCopyLink={isPublic ? copyLink : undefined}
          onDownload={canDownload ? download : undefined}
          onToggleAutoplay={canNavigate ? toggleAutoplay : undefined}
          onToggleFullscreen={document.fullscreenEnabled ? toggleFullscreen : undefined}
          onClose={close}
        />
        <div
          className="viewer-stage"
          onTouchStart={startSwipe}
          onTouchEnd={endSwipe}
          onTouchCancel={() => { touch.current = null; }}
          onClick={event => {
            if (event.currentTarget === event.target) dismiss();
            else if ((event.target as HTMLElement).tagName === 'IMG') {
              setNotice(null);
              setShowInfo(false);
            }
          }}
          onPointerEnter={event => { if (event.pointerType === 'mouse') setIsHoverPaused(true); }}
          onPointerLeave={() => setIsHoverPaused(false)}
          onPlay={() => setIsVideoPlaying(true)}
          onPause={() => setIsVideoPlaying(false)}
          onEnded={() => setIsVideoPlaying(false)}
          onError={event => { if ((event.target as HTMLElement).tagName === 'VIDEO') setIsVideoPlaying(false); }}
        >
          {showInfo && <InfoPanel key={photo.id} photo={photo} secretKey={secretKey} />}
          {isVideo ? (
            <Suspense fallback={<div role="status">{t('common.loading')}</div>}>
              <VideoPlayer
                key={photo.id}
                album={photo.album}
                filename={filename}
                videoTitle={title}
                posterUrl={photo.thumbnail}
                secretKey={secretKey}
                autoPlay={clickedVideo}
              />
            </Suspense>
          ) : <ImageCanvas key={photo.id} photo={photo} secretKey={secretKey} />}
          {notice === 'manual' && isPublic ? (
            <input
              className="viewer-notice"
              readOnly
              autoFocus
              aria-label={t('photo.copyLink')}
              onFocus={event => event.currentTarget.select()}
              value={permalink}
            />
          ) : notice && (
            <div role="status" className="viewer-notice">
              {notice === 'copied' ? t('photo.copied') : t('common.error')}
            </div>
          )}
        </div>
        <ModalNavigation
          showHint={showHint}
          currentIndex={currentIndex}
          totalPhotos={totalPhotos}
          title={title}
          onPrevious={() => navigate('previous')}
          onNext={() => navigate('next')}
        />
      </div>
    </dialog>
  );
}
