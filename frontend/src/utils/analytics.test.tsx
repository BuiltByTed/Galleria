import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initAnalytics, trackPageView, trackSharedAlbumView, trackUserInvited } from './analytics';

vi.mock('../config', () => ({ API_URL: 'https://gallery.example.test' }));

describe('analytics queue', () => {
  const deliver = vi.fn().mockResolvedValue({ ok: true });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', deliver);
    initAnalytics(true);
  });
  afterEach(() => {
    initAnalytics(false);
    window.history.replaceState({}, '', '/');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    deliver.mockClear();
  });

  it('drops account details and credentials before batching', () => {
    window.history.replaceState({}, '', '/shared/private?key=private#private');
    trackSharedAlbumView('private');
    trackUserInvited('private@example.test', 'editor');
    trackPageView('/invite/private');
    trackPageView('/reset-password/private');
    window.dispatchEvent(new Event('pagehide'));
    expect(deliver).toHaveBeenCalledTimes(1);
    const [, request] = deliver.mock.calls[0];
    expect(request.keepalive).toBe(true);
    expect(request.credentials).toBe('omit');
    expect(request.referrerPolicy).toBe('origin');
    expect(request.body).not.toContain('private');
    expect(JSON.parse(request.body).map((event: { page_path: string }) => event.page_path))
      .toEqual(['/shared', '/shared', '/invite', '/reset-password']);
  });

  it('discards pending data on opt-out and installs only one flush handler', () => {
    trackPageView('/album/old');
    initAnalytics(false);
    vi.advanceTimersByTime(5000);
    window.dispatchEvent(new Event('pagehide'));
    expect(deliver).not.toHaveBeenCalled();

    initAnalytics(true);
    initAnalytics(true);
    trackPageView('/album/new');
    vi.advanceTimersByTime(5000);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][1].body).not.toContain('old');
    expect(deliver.mock.calls[0][1].body).toContain('/album/new');
  });
});
