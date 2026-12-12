import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import GoogleOAuthPage from './GoogleOAuthPage';
import EmailPage from './EmailPage';
import AnalyticsPage from './AnalyticsPage';
import LoggingPage from './LoggingPage';
import PushNotificationsPage from './PushNotificationsPage';
import NotificationEventsPage from './NotificationEventsPage';
import SettingsHome from '../components/SettingsHome';
import { MediaJobControls } from '../components/MediaJobControls';
import { SSEToasterProvider } from '../../../../contexts/SSEToasterProvider';
import { jobPath, mediaEvents } from '../utils/mediaJobs';
import { readPushStatus, subscribeToPush, unsubscribeFromPush } from '../utils/pushSubscription';

vi.mock('../../../../config', () => ({ API_URL: '' }));
vi.mock('../../../../utils/analytics', () => ({ trackConfigSettingsSaved: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const secret = '********';
const fixture = {
  environment: {
    auth: {
      google: { enabled: true, clientId: 'abc', clientSecret: secret },
      sessionSecret: secret,
      authorizedEmails: ['user@example.com'],
    },
    logging: { level: 'error' },
  },
  analytics: {
    scriptPath: '/test.js',
    openobserve: { enabled: false, endpoint: '', organization: '', username: '', password: '', stream: '' },
  },
  openai: { apiKey: secret },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mockConfig() {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(fixture)).mockResolvedValue(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function save() {
  fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
}

it('filters the settings grid without losing the original route targets', async () => {
  mockConfig();
  render(<MemoryRouter><SettingsHome /></MemoryRouter>);
  await screen.findAllByText('common.enabled');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Google' } });
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByRole('link').getAttribute('href')).toBe('/admin/settings/google-oauth');
});

it('persists only the latest OAuth draft and masks the new secret after saving', async () => {
  const fetcher = mockConfig();
  const message = vi.fn();
  render(<MemoryRouter><GoogleOAuthPage setMessage={message} /></MemoryRouter>);
  await screen.findByLabelText('authSettings.googleClientId');
  change('authSettings.googleClientId', 'intermediate');
  change('authSettings.googleClientId', 'latest');
  change('authSettings.googleClientSecret', 'new-client-secret');
  save();
  await waitFor(() => expect(message).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
    environment: {
      auth: { ...fixture.environment.auth, google: { enabled: true, clientId: 'latest', clientSecret: 'new-client-secret' } },
    },
  });
  expect((screen.getByLabelText('authSettings.googleClientSecret') as HTMLInputElement).value).toBe(secret);
  expect(screen.getByText(`${window.location.origin}/api/auth/google/callback`)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
});

it('can retry a failed load and discard analytics changes without writing', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 500 })).mockResolvedValueOnce(Response.json(fixture));
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter><AnalyticsPage setMessage={vi.fn()} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'common.retry' }));
  fireEvent.click(await screen.findByRole('switch', { name: 'analyticsSettings.enableOpenObserve' }));
  change('analyticsSettings.openObserveEndpoint', 'https://example.org');
  fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
  expect(screen.queryByLabelText('analyticsSettings.openObserveEndpoint')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('builds a complete SMTP draft when no email configuration exists', async () => {
  const fetcher = mockConfig();
  const message = vi.fn();
  render(<MemoryRouter><EmailPage setMessage={message} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('switch', { name: 'smtpSettings.enableEmailService' }));
  change('smtpSettings.smtpHost', 'mail.example.org');
  change('smtpSettings.fromEmailAddress', 'from@example.org');
  change('smtpSettings.smtpPassword', 'smtp-password');
  expect(fetcher).toHaveBeenCalledTimes(1);
  save();
  await waitFor(() => expect(message).toHaveBeenCalled());
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
    email: {
      enabled: true,
      smtp: { host: 'mail.example.org', port: 587, secure: false, auth: { user: '', pass: 'smtp-password' } },
      from: { name: '', address: 'from@example.org' },
    },
  });
  expect((screen.getByLabelText('smtpSettings.smtpPassword') as HTMLInputElement).value).toBe(secret);
});

it('rolls the log level back on a failed save', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(fixture)).mockResolvedValueOnce(Response.json({}, { status: 500 }));
  vi.stubGlobal('fetch', fetcher);
  const message = vi.fn();
  render(<MemoryRouter><LoggingPage setMessage={message} /></MemoryRouter>);
  const select = await screen.findByRole('combobox') as HTMLSelectElement;
  fireEvent.change(select, { target: { value: 'debug' } });
  await waitFor(() => expect(select.value).toBe('error'));
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ environment: { logging: { level: 'debug' } } });
  expect(message).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
});

it('uses the newly generated VAPID values and saves the latest subject', async () => {
  const keys = { publicKey: 'public', privateKey: secret, vapidSubject: 'mailto:admin@example.org' };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(fixture))
    .mockResolvedValueOnce(Response.json(keys)).mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  const message = vi.fn();
  render(<MemoryRouter><PushNotificationsPage setMessage={message} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('switch'));
  await screen.findByLabelText('notifications.settings.vapidSubject');
  change('notifications.settings.vapidSubject', 'mailto:test@example.org');
  change('notifications.settings.vapidSubject', 'mailto:final@example.org');
  save();
  await waitFor(() => expect(message).toHaveBeenCalledTimes(2));
  expect(fetcher.mock.calls[1][0]).toBe('/notifications/generate-keys');
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ expectedPublicKey: '' });
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({
    pushNotifications: { vapidSubject: 'mailto:final@example.org' },
  });
});

it('edits only the selected event and reverts on a rejected write', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({
    preferences: { a: false, b: true },
    categories: [{ key: 'group', titleKey: 'group', descriptionKey: 'about',
      notifications: [{ key: 'a', titleKey: 'A', descriptionKey: 'about' }] }],
  })).mockResolvedValueOnce(Response.json({}, { status: 500 }));
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter><NotificationEventsPage setMessage={vi.fn()} /></MemoryRouter>);
  const toggle = await screen.findByRole('switch') as HTMLInputElement;
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(false));
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ preferences: { a: true } });
});

it('replaces a stale browser registration after rotation or an account change', async () => {
  const old = {
    endpoint: 'old',
    options: { applicationServerKey: new Uint8Array([4, 5]).buffer },
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const manager = {
    getSubscription: vi.fn().mockResolvedValue(old),
    subscribe: vi.fn().mockResolvedValue({ toJSON: () => ({ endpoint: 'new' }) }),
  };
  vi.stubGlobal('Notification', { permission: 'granted' });
  vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ pushManager: manager }) } });
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('/config')) return Response.json({ enabled: true, vapidPublicKey: 'AQI' });
    if (url.endsWith('/subscriptions')) return Response.json({ subscriptions: ['other'] });
    if (url.endsWith('/unsubscribe')) return Response.json({}, { status: 503 });
    return Response.json({ success: true });
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await readPushStatus()).toBe(false);
  await subscribeToPush();
  expect(old.unsubscribe).toHaveBeenCalledOnce();
  expect(manager.subscribe).toHaveBeenCalledOnce();
  old.options.applicationServerKey = new Uint8Array([1, 2]).buffer;
  expect(await readPushStatus()).toBe(false);
  expect(fetcher).toHaveBeenCalledWith('/notifications/subscriptions', expect.anything());
  await subscribeToPush();
  expect(old.unsubscribe).toHaveBeenCalledTimes(2);
  await expect(unsubscribeFromPush()).rejects.toThrow();
  expect(old.unsubscribe).toHaveBeenCalledTimes(2);
});

it('buffers UTF-8 and terminal events across arbitrary network boundaries', async () => {
  const payload = 'data: TITLE_UPDATE:{"title":"café"}\r\n\r\n: heartbeat\n\ndata: __COMPLETE__';
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(payload)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const events = [];
  for await (const data of mediaEvents(stream)) events.push(data);
  expect(events).toEqual(['TITLE_UPDATE:{"title":"café"}', '__COMPLETE__']);
});

it('only reattaches to the running operation, never starts a replacement after 409', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ running: true, operation: 'regenerate' }))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }));
  vi.stubGlobal('fetch', fetcher);
  const message = vi.fn();
  render(<SSEToasterProvider><MediaJobControls kind="video" disabled={false} setMessage={message} /></SSEToasterProvider>);
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  expect(fetcher.mock.calls[1][0]).toBe('/api/video-optimization/regenerate?reconnect=true');
  expect(message).not.toHaveBeenCalled();
  expect(jobPath('image', 'all', true)).toBe('/api/image-optimization/optimize?reconnect=true');
  expect(jobPath('title', 'all', true)).toBe('/api/ai-titles/generate?reconnect=true');
  expect(jobPath('video', 'all', false)).toBe('/api/video-optimization/reprocess');
});

it('does not send stored credentials to a changed analytics destination', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({
    ...fixture,
    analytics: {
      ...fixture.analytics,
      openobserve: {
        ...fixture.analytics.openobserve,
        enabled: true,
        endpoint: 'https://old.example.org',
        serviceToken: secret,
        organization: 'example',
        stream: 'web',
      },
    },
  })).mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  const message = vi.fn();
  render(<MemoryRouter><AnalyticsPage setMessage={message} /></MemoryRouter>);
  await screen.findByLabelText('analyticsSettings.openObserveEndpoint');
  change('analyticsSettings.openObserveEndpoint', 'https://new.example.org');
  save();
  expect(message).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  expect(fetcher).toHaveBeenCalledTimes(1);
  change('analyticsSettings.serviceToken', 'updated-token');
  save();
  await waitFor(() => expect(message).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'success' })));
  expect((screen.getByLabelText('analyticsSettings.serviceToken') as HTMLInputElement).value).toBe(secret);
});

it('does not expose a subscribe prompt when the server has disabled push', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ enabled: false }));
  vi.stubGlobal('fetch', fetcher);
  expect(await readPushStatus()).toBe(null);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('opens legacy analytics configurations without an OpenObserve section', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ environment: fixture.environment, analytics: { scriptPath: '/stats.js' } }));
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter><AnalyticsPage setMessage={vi.fn()} /></MemoryRouter>);
  expect((await screen.findByLabelText('analyticsSettings.scriptPath') as HTMLInputElement).value).toBe('/stats.js');
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
  fireEvent.click(screen.getByRole('switch'));
  expect((screen.getByLabelText('analyticsSettings.stream') as HTMLInputElement).value).toBe('website');
});
