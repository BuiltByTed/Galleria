import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Breadcrumbs from '../components/Breadcrumbs';
import { ConfigLoading } from '../components/SettingsForm';
import { MediaJobControls } from '../components/MediaJobControls';
import OpenAISection from '../sections/OpenAISection';
import { useConfig } from '../utils/configHelpers';
import type { SectionProps } from '../types';

export default function OpenAIPage({ setMessage }: SectionProps) {
  const { t } = useTranslation();
  const { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry } = useConfig();
  const [savingSection, setSavingSection] = useState<string | null>(null);
  if (!config || !originalConfig) return <ConfigLoading loadFailed={loadFailed} retry={retry} />;

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h2 className="settings-page-title">{t('settings.openai.title')}</h2>
        <p className="settings-page-description">{t('settings.openai.pageDescription')}</p>
      </div>
      <Breadcrumbs section={t('settings.openai.title')} />
      <OpenAISection
        config={config}
        originalConfig={originalConfig}
        setConfig={setConfig}
        setOriginalConfig={setOriginalConfig}
        savingSection={savingSection}
        setSavingSection={setSavingSection}
        setMessage={setMessage}
      />
      {originalConfig.openai?.apiKey && config.openai?.apiKey === originalConfig.openai.apiKey && (
        <MediaJobControls kind="title" setMessage={setMessage} disabled={savingSection !== null}
          automatic={originalConfig.ai?.autoGenerateTitlesOnUpload} />
      )}
    </div>
  );
}
