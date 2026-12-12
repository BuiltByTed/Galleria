import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { API_URL } from '../../../../config';
import type { ExternalLink } from '../../types';
import type { SectionProps } from '../types';
import { trackExternalLinksUpdate } from '../../../../utils/analytics';
import { ChevronUpIcon, ChevronDownIcon } from '../../../icons';
import '../../LinksManager.css';

interface LinksSectionProps extends SectionProps {
  externalLinks: ExternalLink[];
  setExternalLinks: (links: ExternalLink[]) => void;
  setActionButtons: (buttons: React.ReactNode) => void;
}

export default function LinksSection({
  externalLinks, setExternalLinks, setMessage, setActionButtons,
}: LinksSectionProps) {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const [draft, setDraft] = useState<ExternalLink[]>();
  const [saving, setSaving] = useState(false);
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const focusNewLink = useRef(false);
  const links = draft ?? externalLinks;
  const dirty = draft !== undefined && JSON.stringify(draft) !== JSON.stringify(externalLinks);
  const full = links.length >= 50;

  useEffect(() => {
    if (searchParams.get('section') === 'links') form.current?.scrollIntoView({ block: 'start' });
  }, [searchParams]);

  useEffect(() => {
    if (focusNewLink.current) {
      form.current?.querySelector<HTMLInputElement>('.link-wrapper:last-child input')?.focus();
      focusNewLink.current = false;
    }
  }, [links.length]);

  // Buttons live in the page breadcrumb. Associate them with the form so
  // keyboard submissions and clicks both use the current draft and validation.
  useEffect(() => {
    setActionButtons(
      <>
        <button type="button" className="btn-secondary" disabled={saving || full}
          onClick={() => {
            focusNewLink.current = true;
            setDraft(current => [...(current ?? externalLinks), { title: '', url: '' }]);
          }}>
          + {t('links.addLink')}
        </button>
        {dirty && (
          <>
            <button type="reset" form={formId} className="btn-secondary" disabled={saving}>
              {t('common.cancel')}
            </button>
            <button type="submit" form={formId} className="btn-primary" disabled={saving}>
              {saving ? t('common.saving') : t('links.saveChanges')}
            </button>
          </>
        )}
      </>
    );
  }, [dirty, externalLinks, formId, full, saving, setActionButtons, t]);

  const changeLink = (index: number, patch: Partial<ExternalLink>) => {
    setDraft(links.map((link, i) => i === index ? { ...link, ...patch } : link));
  };

  const moveLink = (index: number, target: number) => {
    const reordered = [...links];
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    setDraft(reordered);
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dirty || saving) return;
    setSaving(true);
    const updated = links.map(({ title, url }) => ({ title: title.trim(), url: url.trim() }));
    try {
      const response = await fetch(`${API_URL}/api/external-links`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ links: updated }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        setMessage({ type: 'error', text: data?.error || t('links.failedToSave') });
        return;
      }
      setExternalLinks(updated);
      setDraft(undefined);
      setMessage({ type: 'success', text: t('links.savedSuccessfully') });
      trackExternalLinksUpdate(updated.length);
      window.dispatchEvent(new Event('external-links-updated'));
    } catch {
      setMessage({ type: 'error', text: t('common.networkError') });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form id={formId} ref={form} style={{ scrollMarginTop: '100px' }} onSubmit={save}
      onReset={event => {
        event.preventDefault();
        setDraft(undefined);
        setMessage({ type: 'success', text: t('links.changesCancelled') });
      }}>
      <div className="links-list">
        {links.map((link, index) => (
          <div key={index} className="link-wrapper">
            <div className="link-item">
              <div className="link-fields">
                <input
                  type="text" maxLength={100} required pattern={'.*\\S.*'}
                  aria-label={`${t('links.titlePlaceholder')} ${index + 1}`}
                  placeholder={t('links.titlePlaceholder')} disabled={saving}
                  value={link.title}
                  onChange={event => changeLink(index, { title: event.target.value })}
                  className="link-input"
                />
                <input
                  type="text" inputMode="url" maxLength={2048} required
                  aria-label={`${t('links.urlPlaceholder')} ${index + 1}`}
                  placeholder="https://example.com" spellCheck={false} disabled={saving}
                  value={link.url}
                  onChange={event => changeLink(index, { url: event.target.value })}
                  className="link-input"
                />
              </div>
              <div className="link-controls">
                <div className="reorder-buttons">
                  <button type="button" onClick={() => moveLink(index, index - 1)}
                    className="btn-reorder" title={t('links.moveUp')}
                    aria-label={`${t('links.moveUp')} · ${link.title || index + 1}`}
                    disabled={saving || index === 0}>
                    <ChevronUpIcon width="20" height="20" />
                  </button>
                  <button type="button" onClick={() => moveLink(index, index + 1)}
                    className="btn-reorder" title={t('links.moveDown')}
                    aria-label={`${t('links.moveDown')} · ${link.title || index + 1}`}
                    disabled={saving || index === links.length - 1}>
                    <ChevronDownIcon width="20" height="20" />
                  </button>
                </div>
                <button type="button" disabled={saving}
                  onClick={() => setDraft(links.filter((_, i) => i !== index))}
                  className="btn-delete-link" title={t('links.deleteLink')}
                  aria-label={`${t('links.deleteLink')} · ${link.title || index + 1}`}>
                  {t('common.delete')}
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </form>
  );
}
