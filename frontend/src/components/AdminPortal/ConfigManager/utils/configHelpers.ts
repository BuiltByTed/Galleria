import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import type { ConfigData, SectionProps } from '../types';

export const maskSecret = (value: string) => value ? '********' : '';

/** Load each draft once, ignoring superseded responses on navigation or retry. */
export function useConfig() {
  const [config, setConfig] = useState<ConfigData | null>(null);
  const [originalConfig, setOriginalConfig] = useState<ConfigData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_URL}/api/config`, {
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async response => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!data?.environment) throw new Error();
        if (controller.signal.aborted) return;
        setConfig(data);
        setOriginalConfig(structuredClone(data));
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      });
    return () => controller.abort();
  }, [attempt]);

  function retry() {
    setLoadFailed(false);
    setAttempt(previous => previous + 1);
  }

  return { config, setConfig, originalConfig, setOriginalConfig, loadFailed, retry };
}

/** Only write the settings being edited. Never persist a stale page-wide snapshot. */
export function useConfigSave(setMessage: SectionProps['setMessage']) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);

  async function save(patch: object, section: string) {
    if (saving) return false;
    setSaving(true);
    try {
      const response = await fetch(`${API_URL}/api/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        setMessage({ type: 'error', text: data?.error || t('settings.failedToSave') });
        return false;
      }
      setMessage({ type: 'success', text: t('settings.saved', { section }) });
      return true;
    } catch {
      setMessage({ type: 'error', text: t('common.networkError') });
      return false;
    } finally {
      setSaving(false);
    }
  }

  return { save, saving };
}
