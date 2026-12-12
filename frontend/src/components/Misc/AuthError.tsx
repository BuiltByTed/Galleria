import { useSearchParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import './Account.css';
import { getErrorMessage } from '../../utils/errorMessages';
import { ErrorCircleIcon } from '../icons';

export default function AuthError() {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const error = getErrorMessage(searchParams.get('reason') || 'unknown');

  return (
    <div className="account-page">
      <div className="account-card" role="alert">
        <ErrorCircleIcon width={32} height={32} />
        <h1>{error.title}</h1>
        <p>{error.message}</p>
        <p>{error.details}</p>
        <Link to="/admin" className="account-action">{t('passwordReset.backToLogin')}</Link>
        <Link to="/">{t('notFound.goHome')}</Link>
      </div>
    </div>
  );
}
