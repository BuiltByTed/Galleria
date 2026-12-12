import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { HourglassIcon } from '../icons';
import './NotFound.css';

export default function ExpiredLink() {
  const { t } = useTranslation();
  return (
    <div className="not-found-container">
      <HourglassIcon width={40} height={40} />
      <h1>{t('expiredLink.title')}</h1>
      <p>{t('expiredLink.message1')} {t('expiredLink.message2')}</p>
      <Link to="/" className="home-button">{t('expiredLink.backHome')}</Link>
    </div>
  );
}
