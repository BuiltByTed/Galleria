import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

interface BreadcrumbsProps {
  section?: string;
  parentSection?: { title: string; path: string };
  actions?: React.ReactNode;
}

const Breadcrumbs: React.FC<BreadcrumbsProps> = ({ section, parentSection, actions }) => {
  const { t } = useTranslation();

  return (
    <div className="breadcrumbs-container">
      <nav className="breadcrumbs" aria-label={t('adminPortal.settings')}>
        <Link className="breadcrumb-link" to="/admin/settings">{t('adminPortal.settings')}</Link>
        {parentSection && (
          <>
            <span className="breadcrumb-separator" aria-hidden="true">›</span>
            <Link className="breadcrumb-link" to={parentSection.path}>{parentSection.title}</Link>
          </>
        )}
        {section && (
          <>
            <span className="breadcrumb-separator" aria-hidden="true">›</span>
            <span className="breadcrumb-current" aria-current="page">{section}</span>
          </>
        )}
      </nav>
      {actions && <div className="breadcrumbs-actions">{actions}</div>}
    </div>
  );
};

export default Breadcrumbs;
