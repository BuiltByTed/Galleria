import { useRef, useState, useEffect, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import Hls from 'hls.js';
import { API_URL } from '../../../../config';

interface VideoThumbnailPickerProps {
  album: string;
  filename: string;
  onThumbnailUpdated: () => void;
}

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export default function VideoThumbnailPicker({ album, filename, onThumbnailUpdated }: VideoThumbnailPickerProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [busy, setBusy] = useState<'frame' | 'upload' | null>(null);
  const [status, setStatus] = useState<{ message: string; failed: boolean } | null>(null);
  const [videoError, setVideoError] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const playlist = `${API_URL}/api/video/${encodeURIComponent(album)}/${encodeURIComponent(filename)}/master.m3u8`;
    let hls: Hls | undefined;
    let recovered = false;
    setDuration(0);
    setCurrentTime(0);
    setVideoError(false);
    setBusy(null);
    setStatus(null);

    const fail = () => setVideoError(true);
    if (Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
        xhrSetup: xhr => { xhr.withCredentials = true; },
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        // HLS has already exhausted network retries by the time an error is fatal.
        if (!data.fatal) return;
        if (!recovered && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          recovered = true;
          hls?.recoverMediaError();
          return;
        }
        hls?.stopLoad();
        fail();
      });
      hls.loadSource(playlist);
      hls.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.addEventListener('error', fail);
      video.src = playlist;
    } else {
      fail();
    }

    return () => {
      pending.current?.abort();
      pending.current = null;
      video.removeEventListener('error', fail);
      hls?.destroy();
      video.removeAttribute('src');
    };
  }, [album, filename]);

  const update = async (file?: File) => {
    if (pending.current || (!file && (!duration || videoError))) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(file ? 'upload' : 'frame');
    setStatus(null);

    try {
      const formData = new FormData();
      if (file) formData.append('thumbnail', file);
      const action = file ? 'upload-thumbnail' : 'update-thumbnail';
      const response = await fetch(
        `${API_URL}/api/albums/${encodeURIComponent(album)}/video/${encodeURIComponent(filename)}/${action}`,
        {
          method: 'POST',
          credentials: 'include',
          signal: controller.signal,
          headers: file ? undefined : { 'Content-Type': 'application/json' },
          body: file ? formData : JSON.stringify({ timestamp: currentTime }),
        }
      );
      if (!response.ok) throw new Error('Thumbnail request failed');
      if (controller.signal.aborted) return;
      onThumbnailUpdated();
      setStatus({
        failed: false,
        message: file ? t('albumsManager.thumbnailUploaded') : t('albumsManager.thumbnailUpdated'),
      });
    } catch {
      if (controller.signal.aborted) return;
      setStatus({
        failed: true,
        message: file ? t('albumsManager.failedToUploadThumbnail') : t('albumsManager.failedToUpdateThumbnail'),
      });
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(null);
      }
    }
  };

  const handleFileUpload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setStatus({ failed: true, message: t('albumsManager.pleaseSelectImageFile') });
      return;
    }
    void update(file);
  };

  // The end of a stream is beyond its final frame.
  const lastTime = Math.max(0, duration - 0.1);
  return (
    <div className="video-thumbnail-picker">
      <video
        ref={videoRef}
        hidden={videoError}
        preload="metadata"
        playsInline
        muted
        crossOrigin="use-credentials"
        onDurationChange={event => {
          const seconds = event.currentTarget.duration;
          if (Number.isFinite(seconds)) setDuration(seconds);
        }}
      />
      {videoError ? (
        <p role="alert">{t('albumsManager.unableToLoadVideo')}</p>
      ) : (
        <>
          <input
            type="range"
            min="0"
            max={lastTime}
            step="0.1"
            value={currentTime}
            aria-label={t('albumsManager.updateThumbnail')}
            aria-valuetext={formatTime(currentTime)}
            onChange={event => {
              const time = event.target.valueAsNumber;
              if (videoRef.current) videoRef.current.currentTime = time;
              setCurrentTime(time);
              setStatus(null);
            }}
            disabled={!duration || !!busy}
          />
          <div className="thumbnail-time"><span>{formatTime(currentTime)}</span><span>{formatTime(duration)}</span></div>
        </>
      )}

      <div className="thumbnail-buttons">
        {!videoError && (
          <button
            type="button"
            className="photos-btn photos-btn-primary"
            onClick={() => void update()}
            disabled={!!busy || !duration}
          >
            {busy === 'frame' ? t('albumsManager.updating') : t('albumsManager.useCurrentFrame')}
          </button>
        )}
        <button
          type="button"
          className="photos-btn photos-btn-secondary"
          onClick={() => fileInputRef.current?.click()}
          disabled={!!busy}
        >
          {busy === 'upload' ? t('albumsManager.uploading') : t('albumsManager.uploadThumbnail')}
        </button>
        <input ref={fileInputRef} hidden type="file" accept="image/*" onChange={handleFileUpload} />
      </div>
      {status && <p role={status.failed ? 'alert' : 'status'}>{status.message}</p>}
    </div>
  );
}
