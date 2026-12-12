/**
 * License Page Component
 * Displays the full license text for the photography portfolio
 */

import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../config';
import { getLicenseById } from '../../utils/licenses';
import './License.css';

function License() {
  const { t } = useTranslation();
  const [branding, setBranding] = useState<{ siteName: string; photoLicense: string }>();
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch(`${API_URL}/api/branding`, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) return;
        const data = await response.json();
        if (!controller.signal.aborted && typeof data?.siteName === 'string' && data.siteName.trim()) {
          setBranding(data);
        }
      } catch {
        // Never publish the default license when branding cannot be retrieved.
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [retry]);

  const license = branding && getLicenseById(branding.photoLicense);
  if (loading || !license || !branding) {
    return (
      <div className="license-page">
        <div className="license-container">
          <h1>{t('license.title')}</h1>
          {loading ? <p role="status">{t('common.loading')}</p> : (
            <>
              <p role="alert">{t('license.unavailable', 'The license is currently unavailable.')}</p>
              <button type="button" className="retry-button" onClick={() => {
                setLoading(true);
                setRetry(retry + 1);
              }}>{t('common.retry')}</button>
            </>
          )}
        </div>
      </div>
    );
  }
  const { siteName } = branding;
  const currentYear = new Date().getFullYear();

  // Get translated license description
  const getLicenseDescription = (licenseId: string): string => {
    const descMap: Record<string, string> = {
      'all-rights-reserved': t('license.allRightsReservedDesc'),
      'cc-by': t('license.ccByDesc'),
      'cc-by-sa': t('license.ccBySaDesc'),
      'cc-by-nd': t('license.ccByNdDesc'),
      'cc-by-nc': t('license.ccByNcDesc'),
      'cc-by-nc-sa': t('license.ccByNcSaDesc'),
      'cc-by-nc-nd': t('license.ccByNcNdDesc'),
      'cc0': t('license.cc0Desc'),
      'public-domain': t('license.publicDomainDesc'),
    };
    return descMap[licenseId] || license.description;
  };

  // Get translated license full text
  const getLicenseFullText = (licenseId: string): string => {
    const fullTextMap: Record<string, string> = {
      'all-rights-reserved': t('license.allRightsReservedFullText'),
      'cc-by': t('license.ccByFullText'),
      'cc-by-sa': t('license.ccBySaFullText'),
      'cc-by-nd': t('license.ccByNdFullText'),
      'cc-by-nc': t('license.ccByNcFullText'),
      'cc-by-nc-sa': t('license.ccByNcSaFullText'),
      'cc-by-nc-nd': t('license.ccByNcNdFullText'),
      'cc0': t('license.cc0FullText'),
      'public-domain': t('license.publicDomainFullText'),
    };
    return fullTextMap[licenseId] || license.fullText;
  };

  return (
    <div className="license-page">
        <div className="license-container">
          <h1>{t('license.title')}</h1>
          
          <div className="license-section">
            <h2>{license.name}</h2>
            {license.url && (
              <p className="license-url">
                <a href={license.url} target="_blank" rel="noopener noreferrer">
                  {license.url}
                </a>
              </p>
            )}
          </div>

          <div className="license-section">
            <h3>{t('license.summary')}</h3>
            <p>{getLicenseDescription(license.id)}</p>
          </div>

          <div className="license-section">
            <h3>{t('license.fullLicenseText')}</h3>
            <p className="license-full-text">{getLicenseFullText(license.id)}</p>
          </div>

          <div className="license-section">
            <h3>{t('license.copyright')}</h3>
            <p>
              {t('license.copyrightText', { year: currentYear, siteName })}
            </p>
          </div>

          {license.id.startsWith('cc-') && license.id !== 'cc0' && (
            <div className="license-section license-notice">
              <h3>{t('license.howToAttribute')}</h3>
              <p>{t('license.attributionText')}</p>
              <div className="license-attribution-example">
                <code>
                  {t('license.attributionExample', { 
                    siteName, 
                    licenseName: license.shortName,
                    url: license.url ? ` (${license.url})` : ''
                  })}
                </code>
              </div>
            </div>
          )}

          {license.id === 'all-rights-reserved' && (
            <div className="license-section license-notice">
              <h3>{t('license.permissions')}</h3>
              <p>
                {t('license.permissionsText')}
              </p>
            </div>
          )}
        </div>
      </div>
  );
}

export default License;
