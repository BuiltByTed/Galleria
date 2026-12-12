import { useTranslation } from 'react-i18next';

interface CardProps {
  title: string;
  changed: boolean;
  savingSection: string | null;
  onSave: () => void;
  onCancel: () => void;
  children: React.ReactNode;
  fullWidth?: boolean;
}

export function OptimizationCard({
  title, changed, savingSection, onSave, onCancel, children, fullWidth,
}: CardProps) {
  const { t } = useTranslation();
  return (
    <form
      aria-label={title}
      className="settings-section"
      style={{ minWidth: 0, gridColumn: fullWidth ? '1 / -1' : undefined }}
      onSubmit={event => {
        event.preventDefault();
        if (changed && savingSection === null) onSave();
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
        <h3 className="settings-section-label">{title}</h3>
        {changed && (
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn-secondary btn-small" disabled={savingSection !== null} onClick={onCancel}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn-primary btn-small" disabled={savingSection !== null}>
              {savingSection === title ? t('common.saving') : t('common.save')}
            </button>
          </div>
        )}
      </div>
      {children}
    </form>
  );
}
