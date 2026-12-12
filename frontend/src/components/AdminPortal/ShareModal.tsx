import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL, SITE_URL } from '../../config';
import { trackShareLinkCreated, trackShareLinkDeleted } from '../../utils/analytics';
import { formatDate } from '../../utils/formatters';
import { error as logError } from '../../utils/logger';
import { ModalDialog } from './ModalDialog';
import './ShareModal.css';

interface ShareModalProps {
  album: string;
  video?: { filename: string; title: string };
  onClose: () => void;
}

interface ShareLinkItem {
  id: number;
  album: string;
  videoFilename: string | null;
  secretKey: string;
  expiresAt: string | null;
  createdAt: string;
  expired?: boolean;
}

function linkUrl(link: ShareLinkItem) {
  const url = new URL(`/shared/${encodeURIComponent(link.secretKey)}`, SITE_URL);
  if (link.videoFilename) url.searchParams.set('video', link.videoFilename);
  return url.href;
}

// SQLite CURRENT_TIMESTAMP is UTC but has neither an offset nor a T separator.
function creationDate(value: string) {
  return formatDate(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? value.replace(' ', 'T') + 'Z' : value);
}

function expired(link: ShareLinkItem, now: number) {
  return link.expired || (link.expiresAt !== null && !(Date.parse(link.expiresAt) > now));
}

export default function ShareModal(props: ShareModalProps) {
  // Never carry links, errors or pending operations over to another item.
  return <ShareDialog key={JSON.stringify([props.album, props.video?.filename])} {...props} />;
}

function ShareDialog({ album, video, onClose }: ShareModalProps) {
  const { t } = useTranslation();
  const expirationId = useId();
  const minutesId = useId();
  const videoFilename = video?.filename;
  const [expiration, setExpiration] = useState('1440');
  const [customMinutes, setCustomMinutes] = useState('');
  const [links, setLinks] = useState<ShareLinkItem[]>([]);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [manualCopyId, setManualCopyId] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now);
  const listRef = useRef<HTMLUListElement>(null);
  const busy = creating || revokingId !== null;

  useEffect(() => {
    if (listState !== 'loading') return;
    const controller = new AbortController();
    const { signal } = controller;

    const load = async () => {
      const query = videoFilename === undefined ? '' : `?videoFilename=${encodeURIComponent(videoFilename)}`;
      const response = await fetch(
        `${API_URL}/api/share-links/album/${encodeURIComponent(album)}${query}`,
        { credentials: 'include', cache: 'no-store', signal }
      );
      if (!response.ok) throw new Error('Failed to load share links');
      const data = await response.json();
      if (signal.aborted) return;
      // Older servers ignored videoFilename and created album-wide links instead.
      if ((videoFilename !== undefined && (!videoFilename || data.videoFilename !== videoFilename))
        || !Array.isArray(data.shareLinks)) {
        throw new Error('Unexpected share scope');
      }
      setLinks(data.shareLinks.filter((link: ShareLinkItem) =>
        link.album === album && (link.videoFilename ?? undefined) === videoFilename
      ));
      setNow(Date.now());
      setListState('ready');
    };

    load().catch(err => {
      if (signal.aborted) return;
      logError('Error loading share links:', err);
      setListState('error');
    });
    return () => controller.abort();
  }, [album, videoFilename, listState]);

  useEffect(() => {
    if (copiedId === null) return;
    const timeout = setTimeout(() => setCopiedId(null), 2000);
    return () => clearTimeout(timeout);
  }, [copiedId]);

  useEffect(() => {
    const next = links.reduce((time, link) =>
      link.expiresAt && !expired(link, now) ? Math.min(time, Date.parse(link.expiresAt)) : time, Infinity);
    if (!Number.isFinite(next)) return;
    const timeout = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 2_147_483_647));
    return () => clearTimeout(timeout);
  }, [links, now]);

  const createLink = async () => {
    if (busy || listState !== 'ready') return;
    const minutes = expiration === 'custom' ? customMinutes : expiration;
    const expirationMinutes = minutes === 'never' ? null : Number(minutes);
    if (expirationMinutes !== null && (
      !/^\d+$/.test(minutes) || !Number.isSafeInteger(expirationMinutes) || expirationMinutes < 1 ||
      !Number.isFinite(new Date(Date.now() + expirationMinutes * 60_000).getTime())
    )) {
      setError(t('shareModal.invalidMinutes'));
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const response = await fetch(`${API_URL}/api/share-links/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ album, videoFilename, expirationMinutes }),
      });

      if (!response.ok) throw new Error('Share creation failed');
      const { shareLink }: { shareLink: ShareLinkItem } = await response.json();
      if (shareLink.album !== album || (shareLink.videoFilename ?? undefined) !== videoFilename || !shareLink.secretKey) {
        throw new Error('Unexpected share scope');
      }
      setLinks(prev => [shareLink, ...prev.filter(link => link.id !== shareLink.id)]);
      setNow(Date.now());
      if (listRef.current) listRef.current.scrollTop = 0;
      trackShareLinkCreated(album, expirationMinutes);
    } catch (err) {
      logError('Error creating share link:', err);
      setError(t('shareModal.failedToCreate'));
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async (link: ShareLinkItem) => {
    if (expired(link, Date.now())) {
      setNow(Date.now());
      return;
    }
    setManualCopyId(null);
    try {
      await navigator.clipboard.writeText(linkUrl(link));
      setCopiedId(link.id);
    } catch {
      // Clipboard access may be unavailable on a local HTTP installation.
      setManualCopyId(link.id);
    }
  };

  const handleRevoke = async (link: ShareLinkItem) => {
    if (busy) return;
    setRevokingId(link.id);
    setError(null);
    try {
      const response = await fetch(`${API_URL}/api/share-links/${link.id}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!response.ok && response.status !== 404) throw new Error('Revocation failed');
      setLinks(prev => prev.filter(item => item.id !== link.id));
      if (response.ok) trackShareLinkDeleted(album, link.id);
    } catch (err) {
      logError('Error revoking share link:', err);
      setError(t('shareModal.failedToRevoke'));
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <ModalDialog
      title={video ? t('videoShare.shareVideo') : t('shareModal.shareAlbum', { album })}
      onClose={onClose}
      busy={busy}
    >
      <div className="generic-modal-content">
        {video && (
          <div className="video-share-info">
            <div className="video-share-title">{video.title || video.filename}</div>
            <div className="video-share-album">{album}</div>
            <p className="video-share-note">
              {t('videoShare.albumAccess', 'Album links also give access to this video. Review and revoke older links in the album’s sharing settings.')}
            </p>
          </div>
        )}
        <p className="share-description">
          {video ? t('videoShare.description') : t('shareModal.description')}
        </p>
        <div className="share-links-section">
          <h3 className="share-links-heading">
            {t('shareModal.activeLinks')}{listState === 'ready' && ` (${links.filter(link => !expired(link, now)).length})`}
          </h3>
          {listState === 'loading' ? (
            <div role="status" className="share-loading">{t('shareModal.loadingLinks')}</div>
          ) : listState === 'error' ? (
            <div role="alert" className="share-error">
              {t('shareModal.failedToLoad')}
              <button type="button" className="share-link-action-btn" onClick={() => setListState('loading')}>
                {t('common.retry')}
              </button>
            </div>
          ) : links.length === 0 ? (
            <div className="share-links-empty">
              {video ? t('videoShare.noActiveLinks', 'No active share links for this video.') : t('shareModal.noActiveLinks')}
            </div>
          ) : (
            <ul className="share-links-list" ref={listRef} aria-live="polite">
              {links.map(link => {
                const isExpired = expired(link, now);
                return (
                  <li key={link.id} className={`share-link-row${isExpired ? ' share-link-row--expired' : ''}`}>
                    <div className="share-link-meta">
                      <div className="share-link-meta-line">
                        <span className="share-link-meta-label">{t('shareModal.created')}:</span>{' '}
                        {creationDate(link.createdAt)}
                      </div>
                      <div className="share-link-meta-line">
                        <span className="share-link-meta-label">{t('shareModal.expires')}:</span>{' '}
                        {isExpired ? t('shareModal.expired') : link.expiresAt ? formatDate(link.expiresAt) : t('shareModal.neverExpires')}
                      </div>
                    </div>
                    <div className="share-link-row-actions">
                      <button
                        type="button"
                        className="share-link-action-btn share-link-copy-btn"
                        onClick={() => handleCopy(link)}
                        disabled={isExpired || revokingId === link.id}
                      >
                        {copiedId === link.id ? t('shareModal.copied') : t('shareModal.copyLink')}
                      </button>
                      <button
                        type="button"
                        className="share-link-action-btn share-link-revoke-btn"
                        onClick={() => handleRevoke(link)}
                        disabled={busy}
                      >
                        {revokingId === link.id ? t('shareModal.revoking') : t('shareModal.revoke')}
                      </button>
                    </div>
                    {manualCopyId === link.id && !isExpired && (
                      <input
                        aria-label={t('shareModal.copyLink')}
                        className="share-link-input"
                        readOnly
                        autoFocus
                        value={linkUrl(link)}
                        onFocus={event => event.currentTarget.select()}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {listState === 'ready' && (
          <form className="share-create-section" onSubmit={event => {
            event.preventDefault();
            event.stopPropagation();
            void createLink();
          }}>
            <h3 className="share-links-heading">{t('shareModal.createNew')}</h3>
            <label htmlFor={expirationId}>{t('shareModal.linkExpiresIn')}</label>
            <select
              id={expirationId}
              value={expiration}
              disabled={busy}
              onChange={event => {
                setExpiration(event.target.value);
                setError(null);
              }}
            >
              <option value="15">{t('shareModal.expiration15Minutes')}</option>
              <option value="60">{t('shareModal.expiration1Hour')}</option>
              <option value="720">{t('shareModal.expiration12Hours')}</option>
              <option value="1440">{t('shareModal.expiration1Day')}</option>
              <option value="10080">{t('shareModal.expiration1Week')}</option>
              <option value="43200">{t('shareModal.expiration1Month')}</option>
              <option value="never">{t('shareModal.expirationForever')}</option>
              <option value="custom">{t('shareModal.expirationCustom')}</option>
            </select>
            {expiration === 'custom' && (
              <>
                <label htmlFor={minutesId}>{t('shareModal.customMinutes')}</label>
                <input
                  id={minutesId}
                  type="number"
                  min="1"
                  step="1"
                  required
                  disabled={busy}
                  autoFocus
                  value={customMinutes}
                  onChange={event => setCustomMinutes(event.target.value)}
                  placeholder={t('shareModal.enterMinutes')}
                />
              </>
            )}
            {error && <div className="share-error" role="alert">{error}</div>}
            <button type="submit" className="copy-link-button" disabled={busy}>
              {creating ? t('shareModal.generating') : t('shareModal.createLink')}
            </button>
          </form>
        )}
      </div>
    </ModalDialog>
  );
}
