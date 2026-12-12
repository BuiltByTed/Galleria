import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Breadcrumbs from '../components/Breadcrumbs';
import { ConfigLoading } from '../components/SettingsForm';
import { MediaJobControls } from '../components/MediaJobControls';
import VideoOptimizationSection from '../sections/VideoOptimizationSection';
import { useConfig } from '../utils/configHelpers';
import type { SectionProps } from '../types';

export default function VideoQualityPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry } = useConfig();
  const [savingSection, setSavingSection] = useState<string | null>(null);
  if (!config || !originalConfig) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h2 className="settings-page-title">{t('settings.videoQuality.title')}</h2>
        <p className="settings-page-description">{t('settings.videoQuality.pageDescription')}</p>
      </div>
      <Breadcrumbs section={t('settings.videoQuality.title')} />
      <VideoOptimizationSection
        config={config}
        originalConfig={originalConfig}
        setConfig={setConfig}
        setOriginalConfig={setOriginalConfig}
        savingSection={savingSection}
        setSavingSection={setSavingSection}
        setMessage={setMessage}
      />
      <MediaJobControls kind="video" setMessage={setMessage} disabled={savingSection !== null} />
    </div>
  );
}
