import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import type { EnvironmentConfig } from '../types';
import { OptimizationCard } from './OptimizationCard';
import { useOptimizationSave, type OptimizationProps } from './useOptimizationSave';
import { ModalDialog } from '../../ModalDialog';
import { mediaEvents } from '../utils/mediaJobs';
import '../../AlbumsManager.css';

type Video = NonNullable<EnvironmentConfig['optimization']['video']>;
type Resolutions = NonNullable<Video['resolutions']>;

const defaultResolutions: Resolutions = {
  '240p': { enabled: true, height: 240, videoBitrate: '400k', audioBitrate: '128k' },
  '360p': { enabled: true, height: 360, videoBitrate: '800k', audioBitrate: '128k' },
  '720p': { enabled: true, height: 720, videoBitrate: '2500k', audioBitrate: '192k' },
  '1080p': { enabled: true, height: 1080, videoBitrate: '5000k', audioBitrate: '192k' },
};

export default function VideoOptimizationSection(props: OptimizationProps) {
  const { t } = useTranslation();
  const save = useOptimizationSave(props);
  const [duration, setDuration] = useState<string>();
  const [hardware, setHardware] = useState<boolean>();
  const [rates, setRates] = useState<Resolutions>();
  const [showGpuTest, setShowGpuTest] = useState(false);
  const { config, savingSection } = props;
  if (!config) return null;

  const video = config.environment.optimization?.video;
  const savedDuration = String(video?.segmentDuration ?? 4);
  const savedHardware = video?.hardwareAcceleration ?? false;
  const savedRates = video?.resolutions ?? defaultResolutions;
  const hardwareEnabled = hardware ?? savedHardware;
  const resolutions = rates ?? savedRates;
  const enabledCount = Object.values(resolutions).filter(item => item.enabled).length;
  const busy = savingSection !== null;
  const durationTitle = t('videoOptimization.segmentDuration');
  const hardwareTitle = t('videoOptimization.hardwareTranscoding');
  const resolutionsTitle = t('videoOptimization.videoResolutionsSection');

  // Older configurations have no video settings. Seed the fallback resolutions
  // on the first save so the transcoder can read custom hardware and HLS settings.
  const saveVideo = (title: string, change: Video) =>
    save(title, { video: { ...(!video?.resolutions && { resolutions: defaultResolutions }), ...change } });

  return (
    <div className="config-grid-inner">
      <OptimizationCard
        title={durationTitle}
        changed={duration !== undefined && duration !== savedDuration}
        savingSection={savingSection}
        onCancel={() => setDuration(undefined)}
        onSave={async () => {
          if (await saveVideo(durationTitle, { segmentDuration: Number(duration) })) setDuration(undefined);
        }}
      >
        <input
          type="number" min="1" max="10" required
          aria-label={durationTitle} aria-describedby="segment-duration-description"
          value={duration ?? savedDuration} disabled={busy}
          onChange={event => setDuration(event.target.value)}
          className="branding-input"
        />
        <p className="branding-description" id="segment-duration-description">
          {t('videoOptimization.segmentDurationHelp')}
        </p>
      </OptimizationCard>

      <OptimizationCard
        title={hardwareTitle}
        changed={hardwareEnabled !== savedHardware}
        savingSection={savingSection}
        onCancel={() => setHardware(undefined)}
        onSave={async () => {
          if (await saveVideo(hardwareTitle, { hardwareAcceleration: hardwareEnabled })) setHardware(undefined);
        }}
      >
        <p className="branding-description">{t('videoOptimization.hardwareTranscodingDescription')}</p>
        <div className="toggle-container" style={{ flexWrap: 'wrap' }}>
          <label className="toggle-switch">
            <input
              type="checkbox" aria-label={hardwareTitle} checked={hardwareEnabled} disabled={busy}
              onChange={event => setHardware(event.target.checked)}
            />
            <span className="toggle-slider" />
            <span className="toggle-label">{hardwareEnabled ? t('common.enabled') : t('common.disabled')}</span>
          </label>
          <button type="button" className="btn-secondary" onClick={() => setShowGpuTest(true)}>
            {t('videoOptimization.testGpu', 'Test NVIDIA GPU')}
          </button>
        </div>
      </OptimizationCard>

      <OptimizationCard
        title={resolutionsTitle}
        fullWidth
        changed={JSON.stringify(resolutions) !== JSON.stringify(savedRates)}
        savingSection={savingSection}
        onCancel={() => setRates(undefined)}
        onSave={async () => {
          if (await saveVideo(resolutionsTitle, { resolutions })) setRates(undefined);
        }}
      >
        <p className="branding-description">{t('videoOptimization.resolutionsDescription')}</p>
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 17rem), 1fr))',
          gap: '1rem',
        }}>
          {Object.entries(resolutions).map(([name, resolution]) => {
            const { enabled } = resolution;
            const update = (change: Partial<Resolutions[string]>) =>
              setRates({ ...resolutions, [name]: { ...resolution, ...change } });
            return (
              <div className="branding-group" key={name} style={{
                minWidth: 0,
                borderColor: enabled ? 'color-mix(in srgb, var(--primary-color) 36%, transparent)' : undefined,
              }}>
                <div className="toggle-container">
                  <strong>{name}</strong>
                  <label className="toggle-switch">
                    <input
                      type="checkbox" checked={enabled}
                      aria-label={name}
                      disabled={busy || (enabled && enabledCount === 1)}
                      onChange={event => {
                        // Drop incomplete, now-hidden rates when turning a profile off.
                        if (!event.target.checked) update({ ...savedRates[name], enabled: false });
                        else update({ enabled: true });
                      }}
                    />
                    <span className="toggle-slider" />
                    <span className="toggle-label">{enabled ? t('videoOptimization.on') : t('videoOptimization.off')}</span>
                  </label>
                </div>
                {enabled && (['videoBitrate', 'audioBitrate'] as const).map(field => {
                  const example = t(`videoOptimization.${field}Example`);
                  return (
                    <div key={field} style={{ display: 'grid', gap: '0.5rem' }}>
                      <label className="branding-label" htmlFor={`${name}-${field}`}>{t(`videoOptimization.${field}`)}</label>
                      <input
                        id={`${name}-${field}`} className="branding-input" type="text" required
                        pattern={field === 'videoBitrate' ? '[1-9][0-9]{0,5}[kK]' : '[1-9][0-9]{0,2}[kK]'}
                        title={example} aria-describedby={`${name}-${field}-example`}
                        value={resolution[field]} disabled={busy} style={{ minWidth: 0 }}
                        onChange={event => update({ [field]: event.target.value })}
                      />
                      <small id={`${name}-${field}-example`} className="branding-description">{example}</small>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </OptimizationCard>
      {showGpuTest && <GpuTest onClose={() => setShowGpuTest(false)} />}
    </div>
  );
}

function GpuTest({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [lines, setLines] = useState<string[]>([]);
  const [testing, setTesting] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = async () => {
      // This API checks the authenticated browser origin, as do the other
      // optimization endpoints. It has no separate token endpoint.
      const response = await fetch(`${API_URL}/api/video-optimization/test-gpu`, {
        method: 'POST', credentials: 'include', signal,
      });
      if (!response.ok || !response.body) throw new Error('GPU diagnostic unavailable');

      for await (const line of mediaEvents(response.body)) {
        if (signal.aborted) return;
        const data = JSON.parse(line);
        if (typeof data.message !== 'string') continue;
        const message = data.type === 'error' ? `✗ ${data.message}` : data.message;
        setLines(previous => [...previous.slice(-255), message]);
        if (data.type === 'error' || data.type === 'complete') return;
      }
      throw new Error('GPU test interrupted');
    };
    read().catch(() => {
      if (!signal.aborted) setFailed(true);
    }).finally(() => {
      if (!signal.aborted) setTesting(false);
    });
    return () => controller.abort();
  }, [attempt]);

  return (
    <ModalDialog title="NVIDIA GPU" className="gpu-test-modal" maxWidth={900} onClose={onClose}>
      <div className="generic-modal-content">
        <div className="gpu-test-output" role="log">
          {lines.map((line, index) => (
            <div key={index} className={`gpu-test-line ${/[✓✅]/.test(line) ? 'success' : /[✗❌]/.test(line) ? 'error' : line.includes('⚠') ? 'warning' : ''}`}>
              {line}
            </div>
          ))}
          {failed && <div role="alert" className="gpu-test-line error">{t('videoOptimization.gpuFailed', 'GPU diagnostic failed')}</div>}
          {testing && <div className="gpu-test-line testing">{t('common.loading')}</div>}
        </div>
        <div className="gpu-test-actions">
          {!testing && (
            <button type="button" className="btn-secondary" onClick={() => {
              setTesting(true);
              setFailed(false);
              setLines([]);
              setAttempt(value => value + 1);
            }}>
              {t('common.retry')}
            </button>
          )}
          <button type="button" onClick={onClose} className="btn-primary">{t('common.close')}</button>
        </div>
      </div>
    </ModalDialog>
  );
}
