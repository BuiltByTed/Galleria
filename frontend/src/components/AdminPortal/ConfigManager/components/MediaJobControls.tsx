import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import { ModalDialog } from '../../ModalDialog';
import { useMediaJobs, type Action } from '../utils/mediaJobs';
import type { SectionProps } from '../types';

interface MediaJobControlsProps extends SectionProps {
  kind: 'title' | 'image' | 'video';
  disabled: boolean;
  automatic?: boolean;
}

export function MediaJobControls({ kind, setMessage, disabled, automatic }: MediaJobControlsProps) {
  const { t } = useTranslation();
  const { run, busy, running, stop } = useMediaJobs(kind, setMessage);
  const [pending, setPending] = useState<Action | null>(null);
  const [missing, setMissing] = useState<boolean | null | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (kind !== 'title' || running || disabled) return;
    const controller = new AbortController();
    setMissing(undefined);
    fetch(`${API_URL}/api/ai-titles/check-missing`, { credentials: 'include', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) setMissing(data.hasMissingTitles);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMissing(null);
      });
    return () => controller.abort();
  }, [kind, running, disabled, attempt]);

  const options = {
    image: {
      description: t('advancedSettings.regenerationControls.imageOptimizationDescription'),
      action: t('advancedSettings.regenerationControls.forceRegenerateImages'),
      confirm: t('advancedSettings.regenerationControls.forceRegenerateImagesConfirm'),
    },
    video: {
      description: t('advancedSettings.regenerationControls.videoOptimizationDescription'),
      action: t('videoOptimization.forceRegenerate'),
      confirm: t('advancedSettings.regenerationControls.forceRegenerateVideosConfirm'),
    },
    title: {
      description: t(automatic ? 'openAI.generateTitles.autoEnabledDescription' : 'openAI.generateTitles.autoDisabledDescription'),
      action: t('openAI.generateTitles.regenerateAll'),
      confirm: t('advancedSettings.regenerationControls.forceRegenerateAllConfirm'),
    },
  }[kind];

  const alternateLabel = kind === 'image' ? t('advancedSettings.regenerationControls.optimizeMissing')
    : kind === 'video' ? t('advancedSettings.regenerationControls.regenerateVideoPlaylists')
      : t(missing === false ? 'openAI.generateTitles.noMissingTitles' : 'openAI.generateTitles.generateMissing');

  return (
    <div className="settings-section media-job-controls">
      <p>{options.description}</p>
      <div className="section-button-group">
        {running ? (
          <button type="button" className="btn-danger" disabled={!stop} onClick={() => stop?.()}>
            {t('common.stop')}
          </button>
        ) : (
          <>
            <button type="button" className="btn-secondary" disabled={busy || disabled || (kind === 'title' && !missing)}
              onClick={() => setPending(kind === 'video' ? 'playlists' : 'missing')}>
              {alternateLabel}
            </button>
            {kind === 'title' && missing === null && (
              <button type="button" className="btn-secondary" onClick={() => setAttempt(value => value + 1)}>
                {t('common.retry')}
              </button>
            )}
            <button type="button" className="btn-danger" disabled={busy || disabled} onClick={() => setPending('all')}>
              {options.action}
            </button>
          </>
        )}
      </div>
      {pending && (
        <ModalDialog title={pending === 'all' ? options.action : alternateLabel}
          maxWidth={500} onClose={() => setPending(null)}>
          <div className="generic-modal-content">
            <p>{pending === 'all' ? options.confirm : options.description}</p>
            <div className="section-button-group">
              <button type="button" className="btn-secondary" onClick={() => setPending(null)}>
                {t('common.cancel')}
              </button>
              <button type="button" className="btn-primary" disabled={busy || disabled} onClick={() => {
                setPending(null);
                run(pending);
              }}>
                {t('common.confirm')}
              </button>
            </div>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
