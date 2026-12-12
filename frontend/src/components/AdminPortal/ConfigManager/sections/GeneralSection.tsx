/**
 * General Section Component
 * Manages general site settings including logo, metadata, and language
 */

import React, { useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import type { BrandingConfig } from '../../types';
import { SUPPORTED_LANGUAGES } from '../../../LanguageSwitcher.languages';
import { trackBrandingUpdate, trackAvatarUpload } from '../../../../utils/analytics';
import CustomDropdown from '../components/CustomDropdown';
import { LICENSE_OPTIONS, getLicenseById } from '../../../../utils/licenses';
import '../../BrandingManager.css';
import './GeneralSection.css';

interface GeneralSectionProps {
  branding: BrandingConfig;
  setBranding: (branding: BrandingConfig) => void;
  loadBranding: () => Promise<void>;
  setMessage: (message: { type: "success" | "error"; text: string }) => void;
}

type TextField = 'siteName' | 'metaDescription' | 'metaKeywords' | 'customCSS';
type ColorField = 'primaryColor' | 'secondaryColor' | 'headerBackgroundColor' | 'headerTextColor' | 'headerBorderColor';
type Save = (patch: Partial<BrandingConfig>, messageKey: string) => Promise<boolean>;

const hex = /^#[a-f0-9]{6}$/i;
const headerColors = ['headerBackgroundColor', 'headerTextColor', 'headerBorderColor'] as const;
const headerSliders = ['headerOpacity', 'headerBlur', 'headerBorderOpacity'] as const;

function previewHeader(detail: Partial<BrandingConfig>) {
  window.dispatchEvent(new CustomEvent('header-theme-preview', { detail }));
}

function BrandingActions({ disabled, saving, cancel }: {
  disabled: boolean;
  saving: boolean;
  cancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="section-button-group">
      <button type="button" className="btn-secondary btn-small" onClick={cancel} disabled={disabled}>
        {t('common.cancel')}
      </button>
      <button type="submit" className="btn-primary btn-small" disabled={disabled}>
        {saving ? t('common.saving') : t('common.save')}
      </button>
    </div>
  );
}

function ColorInput({ field, value, disabled, onChange }: {
  field: ColorField;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const label = t(`general.${field}`);
  return (
    <div className="branding-color">
      <label className="branding-label" htmlFor={field}>{label}</label>
      <div>
        <input
          type="color" aria-label={label} className="color-picker"
          disabled={disabled} value={hex.test(value) ? value : '#000000'}
          onChange={event => onChange(event.target.value)}
        />
        <input
          type="text" id={field} required pattern="#[a-fA-F0-9]{6}" placeholder="#123456"
          autoCapitalize="none" autoComplete="off" spellCheck={false}
          className="branding-input" maxLength={7} disabled={disabled}
          value={value} onChange={event => onChange(event.target.value)}
        />
      </div>
    </div>
  );
}

function HeaderEditor({ branding, save, saving }: {
  branding: BrandingConfig;
  save: Save;
  saving: string | null;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Partial<BrandingConfig>>({});
  const original = {
    headerBackgroundColor: branding.headerBackgroundColor ?? '#e7e7e7',
    headerTextColor: branding.headerTextColor ?? '#1e1e1e',
    headerBorderColor: branding.headerBorderColor ?? '#1e1e1e',
    headerOpacity: branding.headerOpacity ?? 1,
    headerBlur: branding.headerBlur ?? 0,
    headerBorderOpacity: branding.headerBorderOpacity ?? 0.2,
  };
  const changed = [...headerColors, ...headerSliders].some(field =>
    draft[field] !== undefined && draft[field] !== original[field]
  );

  // Preview only valid values. Clearing the patch restores the latest saved
  // theme, including after cancel, navigation or a completed save.
  useEffect(() => {
    const preview = { ...draft };
    for (const field of headerColors) {
      if (preview[field] !== undefined && !hex.test(preview[field])) delete preview[field];
    }
    previewHeader(preview);
  }, [draft]);
  useEffect(() => () => previewHeader({}), []);

  const update = (field: keyof typeof original, value: string | number) => {
    setDraft(previous => ({ ...previous, [field]: value }));
  };

  return (
    <form className="header-editor" onSubmit={async event => {
      event.preventDefault();
      if (changed && await save(draft, 'headerColorsSaved')) setDraft({});
    }}>
      {headerColors.map(field => (
        <ColorInput key={field} field={field} value={draft[field] ?? original[field]}
          disabled={saving !== null} onChange={value => update(field, value)} />
      ))}
      {headerSliders.map(field => {
        const blur = field === 'headerBlur';
        const value = draft[field] ?? original[field];
        const display = blur ? `${value}px` : `${Math.round(value * 100)}%`;
        return (
          <div key={field} className="branding-slider">
            <label className="branding-label" htmlFor={field}>{t(`general.${field}`)} · {display}</label>
            <input
              type="range" id={field} value={value} min="0" max={blur ? 20 : 1} step={blur ? 1 : 0.05}
              aria-valuetext={display} disabled={saving !== null}
              onChange={event => update(field, event.target.valueAsNumber)}
            />
          </div>
        );
      })}
      {changed && <BrandingActions disabled={saving !== null} saving={saving === 'headerColorsSaved'}
        cancel={() => setDraft({})} />}
    </form>
  );
}

export default function GeneralSection({ branding, setBranding, setMessage }: GeneralSectionProps) {
  const { t, i18n } = useTranslation();
  const [saving, setSaving] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<TextField | ColorField, string>>>({});
  const [avatar, setAvatar] = useState<File>();
  const [avatarPreview, setAvatarPreview] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const busy = saving !== null;

  useEffect(() => {
    if (!avatar) {
      setAvatarPreview(undefined);
      return;
    }
    const url = URL.createObjectURL(avatar);
    setAvatarPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [avatar]);

  const chooseAvatar = (file?: File) => {
    if (!file || busy) return;
    if (!file.type.startsWith('image/') || !file.size || file.size > 5 * 1024 * 1024) {
      setMessage({ type: 'error', text: t('oobe.avatarHint') });
      return;
    }
    setAvatar(file);
  };

  // The parent holds only committed values. Each save sends its own patch,
  // so changing the language cannot publish unfinished CSS or metadata.
  const save: Save = async (patch, messageKey) => {
    if (busy) return false;
    setSaving(messageKey);
    try {
      const response = await fetch(`${API_URL}/api/branding`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        setMessage({ type: 'error', text: data?.error || t('general.failedToSaveSetting') });
        return false;
      }
      setBranding({ ...branding, ...patch });
      if (patch.language) await i18n.changeLanguage(patch.language);
      window.dispatchEvent(new Event('branding-updated'));
      setMessage({ type: 'success', text: i18n.t(`general.${messageKey}`) });
      trackBrandingUpdate(Object.keys(patch));
      return true;
    } catch {
      setMessage({ type: 'error', text: t('common.networkError') });
      return false;
    } finally {
      setSaving(null);
    }
  };

  const uploadAvatar = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!avatar || busy) return;
    setSaving('LogoSaved');
    try {
      const body = new FormData();
      body.append('avatar', avatar);
      const response = await fetch(`${API_URL}/api/branding/upload-avatar`, {
        method: 'POST', credentials: 'include', body,
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.avatarPath) {
        setMessage({ type: 'error', text: data?.error || t('general.failedToSave', { section: t('general.logo') }) });
        return;
      }
      const { avatarPath, headerAvatarPath, avatarCacheBust, faviconPath } = data;
      setBranding({ ...branding, avatarPath, headerAvatarPath, avatarCacheBust, faviconPath });
      setAvatar(undefined);
      window.dispatchEvent(new Event('branding-updated'));
      setMessage({ type: 'success', text: t('general.LogoSaved') });
      trackAvatarUpload();
    } catch {
      setMessage({ type: 'error', text: t('common.networkError') });
    } finally {
      setSaving(null);
    }
  };

  const edit = (field: TextField | ColorField, value?: string) =>
    setDrafts(previous => ({ ...previous, [field]: value }));

  const fieldForm = (field: TextField | 'primaryColor' | 'secondaryColor') => {
    const value = drafts[field] ?? branding[field] ?? '';
    const changed = value !== (branding[field] ?? '');
    const message = `${field}Saved`;
    const css = field === 'customCSS';
    return (
      <form className="branding-group" aria-label={t(`general.${field}`)}
        onSubmit={async event => {
          event.preventDefault();
          if (changed && await save({ [field]: value }, message)) edit(field);
        }}>
        {field === 'primaryColor' || field === 'secondaryColor' ? (
          <ColorInput field={field} value={value} onChange={color => edit(field, color)} disabled={busy} />
        ) : (
          <>
            <label className="branding-label" htmlFor={field}>{t(`general.${field}`)}</label>
            {field === 'siteName' ? (
              <input
                id={field} type="text" className="branding-input" maxLength={500} required pattern={'.*\\S.*'}
                placeholder={t('general.siteNamePlaceholder')} value={value}
                disabled={busy} onChange={event => edit(field, event.target.value)}
              />
            ) : (
              <>
                {css && <p className="branding-description">{t('general.customCSSDescription')}</p>}
                <textarea
                  id={field} className="branding-textarea" rows={css ? 7 : 3}
                  maxLength={css ? 50000 : 500} spellCheck={!css}
                  placeholder={t(`general.${field}Placeholder`)} value={value}
                  disabled={busy} onChange={event => edit(field, event.target.value)}
                />
              </>
            )}
          </>
        )}
        {changed && <BrandingActions disabled={busy} saving={saving === message} cancel={() => edit(field)} />}
      </form>
    );
  };

  const licenseDescriptions: Record<string, string> = {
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
  const license = branding.photoLicense || 'cc-by';
  const themes = [
    { value: 'light', label: t('general.headerThemeLight') },
    { value: 'dark', label: t('general.headerThemeDark') },
  ];
  const avatarSrc = avatarPreview || (branding.avatarPath && `${API_URL}${branding.avatarPath}?v=${branding.avatarCacheBust}`);

  return (
    <div className="branding-grid general-settings">
      <form className="branding-group" onSubmit={uploadAvatar}>
        <span className="branding-label">{t('general.logo')}</span>
        <button
          className={`avatar-upload-container ${dragging ? 'dragging-over' : ''}`}
          type="button" disabled={busy}
          onDragOver={event => { event.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={event => {
            event.preventDefault();
            setDragging(false);
            chooseAvatar(event.dataTransfer.files[0]);
          }}
          onClick={() => fileInput.current?.click()}
        >
          {avatarSrc && (
            <img
              key={avatarSrc} src={avatarSrc} className="current-avatar-preview"
              alt={t('general.currentAvatar')} onError={event => { event.currentTarget.hidden = true; }}
            />
          )}
          <span>{t('general.clickOrDrag')}</span>
        </button>
        <input
          ref={fileInput} type="file" hidden accept="image/*" disabled={busy}
          onChange={event => {
            chooseAvatar(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
        {avatar && <BrandingActions disabled={busy} saving={saving === 'LogoSaved'} cancel={() => setAvatar(undefined)} />}
      </form>

      {fieldForm('siteName')}
      {fieldForm('primaryColor')}
      {fieldForm('secondaryColor')}

      <div className="branding-group">
        <label className="branding-label" htmlFor="photoLicense">{t('general.photoLicense')}</label>
        <p className="branding-description">{t('general.photoLicenseDescription')}</p>
        <CustomDropdown id="photoLicense" value={license} disabled={busy}
          options={LICENSE_OPTIONS.map(item => ({ value: item.id, label: item.name }))}
          onChange={photoLicense => save({ photoLicense }, 'photoLicenseUpdated')} />
        <p className="branding-description">{licenseDescriptions[license] || getLicenseById(license)?.description}</p>
      </div>

      <div className="branding-group">
        <label className="branding-label" htmlFor="language">{t('general.language')}</label>
        <p className="branding-description">{t('general.languageDescription')}</p>
        <CustomDropdown id="language" value={branding.language || i18n.language || 'en'} disabled={busy}
          options={SUPPORTED_LANGUAGES.map(lang => ({ value: lang.code, label: lang.name, emoji: lang.flag }))}
          onChange={language => save({ language }, 'languageUpdated')} />
      </div>

      {fieldForm('metaDescription')}
      {fieldForm('metaKeywords')}

      {([
        ['shuffleHomepage', 'shuffleHomepage', 'homepageShuffleSaved'],
        ['enableAnimatedBackground', 'animatedBackground', 'animatedBackgroundSaved'],
      ] as const).map(([field, label, message]) => (
        <div key={field} className="branding-group">
          <label className="branding-label" htmlFor={field}>{t(`general.${label}`)}</label>
          <p className="branding-description">{t(`general.${label}Description`)}</p>
          <label className="toggle-switch">
            <input type="checkbox" id={field} aria-label={t(`general.${label}`)}
              checked={branding[field] ?? true} disabled={busy}
              onChange={event => save({ [field]: event.target.checked }, message)}
            />
            <span className="toggle-slider" />
            <span className="toggle-label">{branding[field] ?? true ? t('common.enabled') : t('common.disabled')}</span>
          </label>
        </div>
      ))}

      <div className="branding-group">
        <label className="branding-label" htmlFor="headerTheme">{t('general.headerTheme')}</label>
        <p className="branding-description">{t('general.headerThemeDescription')}</p>
        <CustomDropdown id="headerTheme" value={branding.headerTheme || 'light'} disabled={busy}
          options={[...themes, { value: 'custom', label: t('general.headerThemeCustom') }]}
          onChange={value => save({ headerTheme: value as BrandingConfig['headerTheme'] }, 'headerThemeSaved')} />
        {branding.headerTheme === 'custom' && <HeaderEditor branding={branding} saving={saving} save={save} />}
      </div>

      {fieldForm('customCSS')}

      {([
        ['photoGridTheme', 'dark', 'photoGridThemeSaved'],
        ['headerDropdownTheme', 'light', 'dropdownStyleSaved'],
      ] as const).map(([field, fallback, message]) => (
        <div key={field} className="branding-group">
          <label className="branding-label" htmlFor={field}>{t(`general.${field}`)}</label>
          <p className="branding-description">{t(`general.${field}Description`)}</p>
          <CustomDropdown id={field} value={branding[field] || fallback} options={themes} disabled={busy}
            onChange={value => save({ [field]: value }, message)} />
        </div>
      ))}

      <div className="branding-group full-width">
        <h3 className="branding-label">{t('general.gridColumns')}</h3>
        <p className="branding-description">{t('general.gridColumnsDescription')}</p>
        <div className="branding-breakpoints">
          {([
            ['gridColumns0', '< 600px', 1],
            ['gridColumns600', '600–899px', 2],
            ['gridColumns900', '900–1199px', 3],
            ['gridColumns1200', '1200–1599px', 4],
            ['gridColumns1600', '1600px+', 5],
          ] as const).map(([field, label, fallback]) => (
            <div key={field}>
              <label htmlFor={field}>{label}</label>
              <CustomDropdown id={field} value={String(branding[field] ?? fallback)} disabled={busy}
                options={Array.from({ length: 8 }, (_, index) => ({
                  value: String(index + 1),
                  label: `${index + 1} ${index === 0 ? t('general.column') : t('general.columns')}`,
                }))}
                onChange={value => save({ [field]: Number(value) }, 'gridColumnsSaved')} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
