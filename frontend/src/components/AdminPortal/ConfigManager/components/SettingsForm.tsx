import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import Breadcrumbs from './Breadcrumbs';

export function ConfigLoading({ loadFailed, retry }: { loadFailed: boolean; retry: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="settings-page">
      <div className="loading-container" role="status">
        {loadFailed ? (
          <>
            <p>{t('adminPortal.failedToLoadConfig')}</p>
            <button type="button" className="btn-secondary" onClick={retry}>{t('common.retry')}</button>
          </>
        ) : (
          <>
            <div className="loading-spinner" />
            <p>{t('adminPortal.loadingSettings')}</p>
          </>
        )}
      </div>
    </div>
  );
}

interface SettingsFormProps {
  section: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
  dirty: boolean;
  saving: boolean;
  onCancel: () => void;
  onSave: () => void;
}

export function SettingsForm({
  section, children, actions, dirty, saving, onCancel, onSave,
}: SettingsFormProps) {
  const { t } = useTranslation();
  const title = t(`settings.${section}.title`);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  return (
    <form className="settings-page" onSubmit={event => {
      event.preventDefault();
      if (dirty && !saving) onSave();
    }}>
      <div className="settings-page-header">
        <h2 className="settings-page-title">{title}</h2>
        <p className="settings-page-description">{t(`settings.${section}.pageDescription`)}</p>
      </div>
      <Breadcrumbs section={title} actions={(dirty || actions) && (
        <>
          {actions}
          {dirty && (
            <>
              <button type="button" className="btn-secondary" disabled={saving} onClick={onCancel}>
                {t('common.cancel')}
              </button>
              <button type="submit" className="btn-primary" disabled={saving}>
                {t(saving ? 'common.saving' : 'common.save')}
              </button>
            </>
          )}
        </>
      )} />
      <fieldset disabled={saving} className="settings-fields">
        {children}
      </fieldset>
    </form>
  );
}
