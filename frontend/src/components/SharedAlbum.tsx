import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import ContentGrid from './ContentGrid';
import { API_URL } from '../config';
import { trackSharedAlbumView } from '../utils/analytics';
import { fetchWithRateLimitCheck } from '../utils/fetchWrapper';
import type { Photo } from '../types/photo';
import ExpiredLink from './Misc/ExpiredLink';
import NotFound from './Misc/NotFound';
import Header, { type HeaderProps } from './Header';
import Footer from './Footer';
import './SharedAlbum.css';

interface SharedData {
  album: string;
  photos: Photo[];
  videoFilename?: string | null;
  expiresAt: string | null;
}

export default function SharedAlbum(props: HeaderProps) {
  const { secretKey } = useParams();
  if (!secretKey || !/^[a-f0-9]{64}$/i.test(secretKey)) return <NotFound />;
  // A new link must never briefly display a previous link's media or timer.
  return <Share key={secretKey} secretKey={secretKey} header={props} />;
}

function Share({ secretKey, header }: { secretKey: string; header: HeaderProps }) {
  const { t } = useTranslation();
  const [data, setData] = useState<SharedData | 'expired' | 'missing' | 'error' | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      const response = await fetchWithRateLimitCheck(`${API_URL}/api/shared/${secretKey}`, {
        signal, cache: 'no-store', referrerPolicy: 'no-referrer',
      });
      if (signal.aborted) return;
      if (response.status === 410) return setData('expired');
      if ([400, 401, 403, 404].includes(response.status)) return setData('missing');
      if (!response.ok) return setData('error');
      const share: SharedData = await response.json();
      if (signal.aborted) return;
      if (!share.album || !Array.isArray(share.photos)) return setData('missing');
      if (share.expiresAt != null && !(Date.parse(share.expiresAt) > Date.now())) return setData('expired');
      setData(share);
      trackSharedAlbumView(share.album);
    };
    load().catch(() => {
      if (!signal.aborted) setData('error');
    });
    // Restoring a document from browser history must re-check revoked shares.
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setData(null);
      setAttempt(value => value + 1);
    };
    window.addEventListener('pageshow', restore);
    return () => {
      controller.abort();
      window.removeEventListener('pageshow', restore);
    };
  }, [secretKey, attempt]);

  if (!data) return <main className="photo-grid-loading" role="status">{t('common.loadingSharedAlbum')}</main>;
  if (data === 'expired') return <ExpiredLink />;
  if (data === 'missing') return <NotFound />;
  if (data === 'error') {
    return (
      <main className="gallery-empty" role="alert">
        <p>{t('app.unableToConnect')}</p>
        <button className="gallery-action" onClick={() => { setData(null); setAttempt(value => value + 1); }}>
          {t('common.retry')}
        </button>
      </main>
    );
  }

  return (
    <>
      <Header {...header} currentAlbum={data.album} />
      <main className="main-content">
        <h1 className="main-content-title">{data.album}</h1>
        <ContentGrid album={data.album} initialPhotos={data.photos} secretKey={secretKey} videoFilename={data.videoFilename} />
      </main>
      {data.expiresAt && <ExpiryTimer deadline={Date.parse(data.expiresAt)} expire={setData} />}
      <Footer siteName={header.siteName} />
    </>
  );
}

/** Keep the countdown isolated from the gallery so ticking never remounts media. */
function ExpiryTimer({ deadline, expire }: { deadline: number; expire: (state: 'expired') => void }) {
  const { t } = useTranslation();
  const [seconds, setSeconds] = useState(() => Math.ceil((deadline - Date.now()) / 1000));

  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timeout);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return expire('expired');
      const next = Math.ceil(remaining / 1000);
      setSeconds(next);
      // Wake on second boundaries in the last 30 minutes only.
      const delay = next > 1800 ? remaining - 1_800_000 : remaining - (next - 1) * 1000;
      timeout = setTimeout(update, Math.min(delay, 2_147_483_647));
    };
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('pageshow', update);
    return () => {
      clearTimeout(timeout);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pageshow', update);
    };
  }, [deadline, expire]);

  if (seconds > 1800 || seconds <= 0) return null;
  return (
    <div className="share-countdown" role="timer" data-urgent={seconds <= 30}>
      <span>{t('shareModal.linkExpiresIn')}</span>
      <strong>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</strong>
    </div>
  );
}
