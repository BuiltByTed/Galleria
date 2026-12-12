import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Breadcrumbs from '../components/Breadcrumbs';
import { ConfigLoading } from '../components/SettingsForm';
import { MediaJobControls } from '../components/MediaJobControls';
import ImageOptimizationSection from '../sections/ImageOptimizationSection';
import { useConfig } from '../utils/configHelpers';
import type { SectionProps } from '../types';

export default function ImageQualityPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry } = useConfig();
  const [savingSection, setSavingSection] = useState<string | null>(null);
  if (!config || !originalConfig) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h2 className="settings-page-title">{t('settings.imageQuality.title')}</h2>
        <p className="settings-page-description">{t('settings.imageQuality.pageDescription')}</p>
      </div>
      <Breadcrumbs section={t('settings.imageQuality.title')} />
      <ImageOptimizationSection
        config={config}
        originalConfig={originalConfig}
        setConfig={setConfig}
        setOriginalConfig={setOriginalConfig}
        savingSection={savingSection}
        setSavingSection={setSavingSection}
        setMessage={setMessage}
      />
      <MediaJobControls kind="image" setMessage={setMessage} disabled={savingSection !== null} />
    </div>
  );
}
