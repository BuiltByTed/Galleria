import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { OptimizationCard } from './OptimizationCard';
import { useOptimizationSave, type OptimizationProps } from './useOptimizationSave';

const imageSizes = [
  { key: 'thumbnail', min: 128, max: 4096, fallback: { quality: 60, maxDimension: 640 } },
  { key: 'modal', min: 512, max: 8192, fallback: { quality: 90, maxDimension: 2048 } },
  { key: 'download', min: 1024, max: 16383, fallback: { quality: 100, maxDimension: 4096 } },
] as const;

type Size = typeof imageSizes[number]['key'];
type SizeDraft = { quality: number; maxDimension: string };

export default function ImageOptimizationSection(props: OptimizationProps) {
  const { t } = useTranslation();
  const save = useOptimizationSave(props);
  const [drafts, setDrafts] = useState<Partial<Record<Size, SizeDraft>>>({});
  const [parallelJobs, setParallelJobs] = useState<string>();
  const { config, savingSection } = props;
  if (!config) return null;

  const images = config.environment.optimization?.images;
  const concurrency = config.environment.optimization?.concurrency ?? 4;
  const concurrencyTitle = t('imageOptimization.maxParallelJobs');
  const busy = savingSection !== null;
  const reset = (key: Size) => setDrafts(previous => ({ ...previous, [key]: undefined }));

  return (
    <div className="config-grid-inner">
      {imageSizes.map(({ key, min, max, fallback }) => {
        const title = t(`imageOptimization.${key}`);
        const saved = images?.[key] ?? fallback;
        const draft = drafts[key] ?? { quality: saved.quality, maxDimension: String(saved.maxDimension) };
        const update = (patch: Partial<SizeDraft>) =>
          setDrafts(previous => ({ ...previous, [key]: { ...draft, ...patch } }));
        const { quality, maxDimension } = draft;
        return (
          <OptimizationCard
            key={key}
            title={title}
            changed={quality !== saved.quality || maxDimension !== String(saved.maxDimension)}
            savingSection={savingSection}
            onCancel={() => reset(key)}
            onSave={async () => {
              const size = { quality, maxDimension: Number(maxDimension) };
              if (await save(title, { images: { [key]: size } })) reset(key);
            }}
          >
            <label className="branding-label" htmlFor={`${key}-quality`}>
              {t('imageOptimization.quality')} · {quality}%
            </label>
            <input
              id={`${key}-quality`} type="range" min="1" max="100"
              value={quality} disabled={busy}
              onChange={event => update({ quality: event.target.valueAsNumber })}
              className="quality-slider"
              style={{
                height: '6px', borderRadius: '3px', width: '100%', cursor: 'pointer',
                background: `linear-gradient(to right, var(--primary-color) ${quality}%, #ffffff26 ${quality}%)`,
              }}
            />
            <label className="branding-label" htmlFor={`${key}-dimension`}>
              {t('imageOptimization.maxDimension')} (px)
            </label>
            <input
              id={`${key}-dimension`} type="number" min={min} max={max} required
              value={maxDimension} disabled={busy}
              onChange={event => update({ maxDimension: event.target.value })}
              className="branding-input"
            />
          </OptimizationCard>
        );
      })}
      <OptimizationCard
        title={concurrencyTitle}
        changed={parallelJobs !== undefined && parallelJobs !== String(concurrency)}
        savingSection={savingSection}
        onCancel={() => setParallelJobs(undefined)}
        onSave={async () => {
          if (await save(concurrencyTitle, { concurrency: Number(parallelJobs) })) setParallelJobs(undefined);
        }}
      >
        <p className="branding-description" id="parallel-jobs-description">
          {t('imageOptimization.concurrencyDescription1')}
        </p>
        <input
          type="number" min="1" max="256" required
          aria-label={concurrencyTitle} aria-describedby="parallel-jobs-description"
          value={parallelJobs ?? concurrency} disabled={busy}
          onChange={event => setParallelJobs(event.target.value)}
          className="branding-input"
        />
      </OptimizationCard>
    </div>
  );
}
