import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Hls from 'hls.js';
import { trackVideoQualityChange } from '../../utils/analytics';
import { mediaUrl } from './mediaUrl';
import './VideoPlayer.css';

interface VideoPlayerProps {
  album: string;
  filename: string;
  videoTitle?: string;
  posterUrl?: string;
  onLoadStart?: () => void;
  onLoaded?: () => void;
  secretKey?: string;
  autoPlay?: boolean;
}

export default function VideoPlayer({
  album, filename, videoTitle, posterUrl, onLoadStart, onLoaded, secretKey, autoPlay = false,
}: VideoPlayerProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const callbacks = useRef({ onLoadStart, onLoaded });

  useEffect(() => {
    callbacks.current = { onLoadStart, onLoaded };
  }, [onLoadStart, onLoaded]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const playlist = mediaUrl(
      `/api/video/${encodeURIComponent(album)}/${encodeURIComponent(filename)}/master.m3u8`, secretKey
    );
    if (!playlist) {
      setFailed(true);
      return;
    }

    let hls: Hls | undefined;
    let recovered = false;
    const fail = () => setFailed(true);
    const ready = () => callbacks.current.onLoaded?.();

    const start = () => {
      callbacks.current.onLoadStart?.();
      if (Hls.isSupported()) {
        // The server signs playlist children. Do not append credentials to arbitrary
        // playlist URLs, duplicate keys, or pin playback to one resolution.
        const origin = new URL(playlist).origin;
        hls = new Hls({
          maxMaxBufferLength: 60,
          backBufferLength: 90,
          xhrSetup(xhr, url) {
            if (new URL(url, playlist).origin !== origin) throw new Error('Unexpected video origin');
            xhr.withCredentials = true;
          },
        });
        hls.on(Hls.Events.MANIFEST_PARSED, ready);
        hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
          const level = hls?.levels[data.level];
          if (level) {
            trackVideoQualityChange(`${album}/${filename}`, album, videoTitle || '', `${level.height}p`, true);
          }
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (!data.fatal || !hls) return;
          if (!recovered && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            recovered = true;
            hls.recoverMediaError();
          } else {
            // HLS has already exhausted its own network retries.
            hls.stopLoad();
            fail();
          }
        });
        hls.loadSource(playlist);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.addEventListener('loadedmetadata', ready);
        video.addEventListener('error', fail);
        video.src = playlist;
      } else {
        fail();
      }
    };

    setFailed(false);
    // Avoid starting a worker and buffering segments for every offscreen
    // video on a long video-only album page.
    let observer: IntersectionObserver | undefined;
    if (!autoPlay && 'IntersectionObserver' in window) {
      observer = new IntersectionObserver(entries => {
        if (!observer || !entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        observer = undefined;
        start();
      }, { rootMargin: '300px' });
      observer.observe(video);
    } else {
      start();
    }

    return () => {
      observer?.disconnect();
      observer = undefined;
      video.removeEventListener('loadedmetadata', ready);
      video.removeEventListener('error', fail);
      if (hls) {
        hls.destroy();
      } else if (video.hasAttribute('src')) {
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [album, filename, videoTitle, secretKey, attempt, autoPlay]);

  return (
    <div className="galleria-player">
      <video
        ref={videoRef}
        aria-label={videoTitle || filename}
        controls
        crossOrigin="use-credentials"
        playsInline
        autoPlay={autoPlay}
        preload="metadata"
        poster={posterUrl ? mediaUrl(posterUrl, secretKey) : undefined}
      />
      {failed && (
        <div className="galleria-player-error" role="alert">
          <span>{t('videoPage.failedToLoad')}</span>
          <button onClick={() => setAttempt(n => n + 1)}>{t('common.retry')}</button>
        </div>
      )}
    </div>
  );
}
