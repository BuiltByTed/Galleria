import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Photo, ExifData } from './types';
import { formatFileSize } from '../../utils/formatters';
import { fetchWithRateLimitCheck } from '../../utils/fetchWrapper';
import LinkifiedText from '../LinkifiedText';
import { mediaUrl } from './mediaUrl';

interface VideoMetadata {
  width?: number;
  height?: number;
  duration?: number;
}

interface InfoPanelProps {
  photo: Photo;
  secretKey?: string;
}

function dmsToDecimal(value: number | number[] | undefined, ref?: string): number | null {
  if (value === undefined || value === null) return null;
  let decimal: number;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    decimal = value;
  } else if (Array.isArray(value) && value.length >= 1 && value.every(Number.isFinite)) {
    const [degrees, minutes = 0, seconds = 0] = value;
    if (minutes < 0 || minutes >= 60 || seconds < 0 || seconds >= 60) return null;
    decimal = degrees + minutes / 60 + seconds / 3600;
  } else {
    return null;
  }
  return ref === 'S' || ref === 'W' ? -Math.abs(decimal) : decimal;
}

function getGpsCoords(exif: ExifData) {
  const lat = typeof exif.latitude === 'number' && Number.isFinite(exif.latitude)
    ? exif.latitude : dmsToDecimal(exif.GPSLatitude, exif.GPSLatitudeRef);
  const lon = typeof exif.longitude === 'number' && Number.isFinite(exif.longitude)
    ? exif.longitude : dmsToDecimal(exif.GPSLongitude, exif.GPSLongitudeRef);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

function formatCoord(value: number, isLat: boolean): string {
  const hemi = isLat ? (value >= 0 ? 'N' : 'S') : value >= 0 ? 'E' : 'W';
  return `${Math.abs(value).toFixed(5)}° ${hemi}`;
}

function formatDuration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <div className="info-item"><dt>{label}</dt><dd>{children}</dd></div>;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

// Media metadata may contain malformed tags. Only render the expected scalars.
function PhotoDetails({ data }: { data: ExifData }) {
  const { t, i18n } = useTranslation();
  const coords = getGpsCoords(data);
  const date = typeof data.DateTimeOriginal === 'string' ? new Date(data.DateTimeOriginal) : null;
  const camera = [data.Make, data.Model].filter(value => typeof value === 'string').join(' ');
  return (
    <>
      {camera && <Detail label={t('photo.camera')}>{camera}</Detail>}
      {typeof data.LensModel === 'string' && <Detail label={t('photo.lens')}>{data.LensModel}</Detail>}
      {positive(data.FocalLength) && <Detail label={t('photo.focalLength')}>{data.FocalLength} mm</Detail>}
      {positive(data.FNumber) && <Detail label={t('photo.aperture')}>f/{data.FNumber}</Detail>}
      {positive(data.ExposureTime) && (
        <Detail label={t('photo.shutter')}>
          {data.ExposureTime < 1 ? `1/${Math.round(1 / data.ExposureTime)}` : data.ExposureTime} s
        </Detail>
      )}
      {positive(data.ISO) && <Detail label={t('photo.iso')}>{data.ISO}</Detail>}
      {date && Number.isFinite(date.getTime()) && (
        <Detail label={t('photo.dateTaken')}>
          {date.toLocaleDateString(i18n.language, { year: 'numeric', month: 'long', day: 'numeric' })}
        </Detail>
      )}
      {coords && (
        <Detail label={t('photo.location')}>
          {formatCoord(coords.lat, true)}, {formatCoord(coords.lon, false)}{' '}
          <a
            href={`https://www.openstreetmap.org/?mlat=${coords.lat}&mlon=${coords.lon}#map=15/${coords.lat}/${coords.lon}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('photo.viewMap')}
          </a>
        </Detail>
      )}
    </>
  );
}

// The parent mounts this panel only while open, keyed by the active media item.
export default function InfoPanel({ photo, secretKey }: InfoPanelProps) {
  const { t } = useTranslation();
  const [metadata, setMetadata] = useState<(ExifData & VideoMetadata) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const isVideo = photo.media_type === 'video';
  const filename = photo.id.split('/').pop() || photo.id;

  useEffect(() => {
    const controller = new AbortController();
    const path = `/api/${isVideo ? 'videos' : 'photos'}/${encodeURIComponent(photo.album)}/${encodeURIComponent(filename)}/${isVideo ? 'metadata' : 'exif'}`;
    const url = mediaUrl(path, secretKey);
    async function load() {
      setMetadata(null);
      try {
        if (!url) throw new Error('Invalid media path');
        const response = await fetchWithRateLimitCheck(url, { signal: controller.signal, referrerPolicy: 'no-referrer' });
        if (!response.ok) throw new Error('Metadata unavailable');
        const data = await response.json();
        if (!controller.signal.aborted) setMetadata(data || {});
      } catch {
        if (!controller.signal.aborted) setMetadata({ error: 'unavailable' });
      }
    }
    void load();
    return () => controller.abort();
  }, [isVideo, photo.album, filename, secretKey, attempt]);

  return (
    <aside id="viewer-info" className="modal-info-panel" aria-label={t('photo.photoInformation')} tabIndex={0}>
      <h2>{photo.title || filename}</h2>
      {photo.description && <p><LinkifiedText text={photo.description} /></p>}
      <dl>
        <Detail label={t('photo.file')}>{filename}</Detail>
        <Detail label={t('photo.albumLabel')}>{photo.album}</Detail>
        {photo.metadata && <Detail label={t('photo.size')}>{formatFileSize(photo.metadata.size)}</Detail>}
        {metadata && !metadata.error && (isVideo ? (
          <>
            {positive(metadata.width) && positive(metadata.height) && (
              <Detail label={t('video.resolution')}>{metadata.width} × {metadata.height}</Detail>
            )}
            {positive(metadata.duration) && (
              <Detail label={t('video.duration')}>{formatDuration(metadata.duration)}</Detail>
            )}
          </>
        ) : <PhotoDetails data={metadata} />)}
      </dl>
      {!metadata && <p role="status">{t(isVideo ? 'common.loading' : 'photo.loadingExif')}</p>}
      {metadata?.error && <button onClick={() => setAttempt(n => n + 1)}>{t('common.retry')}</button>}
    </aside>
  );
}
