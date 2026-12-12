import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConfigData } from '../types';
import type { BrandingConfig, ExternalLink } from '../../types';
import GeneralSection from './GeneralSection';
import LinksSection from './LinksSection';
import ImageOptimizationSection from './ImageOptimizationSection';
import VideoOptimizationSection from './VideoOptimizationSection';
import OpenAISection from './OpenAISection';

vi.mock('../../../../config', () => ({ API_URL: '' }));
vi.mock('../../../../utils/analytics', () => ({
  trackExternalLinksUpdate: vi.fn(),
  trackBrandingUpdate: vi.fn(),
  trackAvatarUpload: vi.fn(),
  trackConfigSettingsSaved: vi.fn(),
}));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t, i18n: { t, language: 'en' } }) };
});

const request = vi.fn();
const message = vi.fn();
const saved = vi.fn();
const body = (index = 0) => JSON.parse(request.mock.calls[index][1].body);

beforeEach(() => {
  vi.stubGlobal('fetch', request);
  request.mockResolvedValue({ ok: true, json: async () => ({ valid: true }) });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function Settings({ page }: { page: 'key' | 'images' | 'video' }) {
  const [config, setConfig] = useState<ConfigData>({
    environment: { optimization: {
      concurrency: 4,
      images: {
        thumbnail: { quality: 60, maxDimension: 640 },
        modal: { quality: 90, maxDimension: 2048 },
        download: { quality: 100, maxDimension: 4096 },
      },
    } },
    openai: { apiKey: '********' },
    ai: { autoGenerateTitlesOnUpload: true },
  } as ConfigData);
  const [originalConfig, setOriginal] = useState(config);
  const [savingSection, setSavingSection] = useState<string | null>(null);
  const Section = { key: OpenAISection, images: ImageOptimizationSection, video: VideoOptimizationSection }[page];
  return <Section config={config} setConfig={setConfig} originalConfig={originalConfig}
    setOriginalConfig={value => { setOriginal(value); saved(value); }}
    savingSection={savingSection} setSavingSection={setSavingSection} setMessage={message} />;
}

it('saves just concurrency and preserves other cards for independent save or cancel', async () => {
  render(<Settings page="images" />);
  const thumbnail = within(screen.getByRole('form', { name: 'imageOptimization.thumbnail' }));
  fireEvent.change(thumbnail.getByRole('slider'), { target: { value: '42' } });
  const parallel = within(screen.getByRole('form', { name: 'imageOptimization.maxParallelJobs' }));
  fireEvent.change(parallel.getByRole('spinbutton'), { target: { value: '8' } });
  fireEvent.click(parallel.getByText('common.save'));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(body()).toEqual({ environment: { optimization: { concurrency: 8 } } });
  expect((thumbnail.getByRole('slider') as HTMLInputElement).value).toBe('42');
  fireEvent.click(thumbnail.getByText('common.cancel'));
  expect((thumbnail.getByRole('slider') as HTMLInputElement).value).toBe('60');
  expect((parallel.getByRole('spinbutton') as HTMLInputElement).value).toBe('8');
});

it('rejects an empty dimension instead of submitting null', () => {
  render(<Settings page="images" />);
  const modal = within(screen.getByRole('form', { name: 'imageOptimization.modal' }));
  fireEvent.change(modal.getByRole('spinbutton'), { target: { value: '' } });
  fireEvent.click(modal.getByText('common.save'));
  expect(request).not.toHaveBeenCalled();
});

it('edits video defaults for older installations and rejects malformed bitrates', async () => {
  render(<Settings page="video" />);
  const field = screen.getAllByLabelText('videoOptimization.videoBitrate')[0];
  fireEvent.change(field, { target: { value: '12M' } });
  fireEvent.click(screen.getByText('common.save'));
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: '600k' } });
  fireEvent.click(screen.getByText('common.save'));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  const resolutions = body().environment.optimization.video.resolutions;
  expect(resolutions['240p'].videoBitrate).toBe('600k');
  expect(resolutions['1080p'].enabled).toBe(true);
});

it('validates a replacement key before saving and keeps only its mask in the form', async () => {
  render(<Settings page="key" />);
  const key = screen.getByLabelText('openAI.apiKey') as HTMLInputElement;
  fireEvent.change(key, { target: { value: 'replacement' } });
  expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('common.save'));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/config/validate-openai-key', '/api/config']);
  expect(body(1)).toEqual({ openai: { apiKey: 'replacement' } });
  expect(key.value).toBe('********');
  expect(saved.mock.calls[0][0].openai.apiKey).toBe('********');
});

it('clears the key and disables generation in a single save', async () => {
  render(<Settings page="key" />);
  fireEvent.change(screen.getByLabelText('openAI.apiKey'), { target: { value: '   ' } });
  fireEvent.click(screen.getByText('common.save'));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(request).toHaveBeenCalledOnce();
  expect(body()).toEqual({ openai: { apiKey: '' }, ai: { autoGenerateTitlesOnUpload: false } });
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
});

function General() {
  const [branding, setBranding] = useState<BrandingConfig>({
    siteName: 'Gallery', language: 'en', primaryColor: '#4ade80', secondaryColor: '#22c55e',
    metaDescription: '', metaKeywords: '', avatarPath: '/avatar.png', headerAvatarPath: '',
    faviconPath: '', avatarCacheBust: 12, headerTheme: 'custom',
  });
  return <GeneralSection branding={branding} setBranding={setBranding} setMessage={message} loadBranding={vi.fn()} />;
}

it('does not silently publish or clear CSS while saving another setting', async () => {
  render(<General />);
  const css = screen.getByRole('textbox', { name: 'general.customCSS' }) as HTMLTextAreaElement;
  const avatar = screen.getByAltText('general.currentAvatar') as HTMLImageElement;
  const src = avatar.src;
  fireEvent.change(css, { target: { value: 'body {color:pink}' } });
  fireEvent.click(screen.getByLabelText('general.shuffleHomepage'));
  await waitFor(() => expect(message).toHaveBeenCalledOnce());
  expect(body()).toEqual({ shuffleHomepage: false });
  expect(request).toHaveBeenCalledOnce();
  expect(css.value).toBe('body {color:pink}');
  expect(avatar.src).toBe(src);
});

it('offers save for keyboard and touch edits to header controls', async () => {
  render(<General />);
  fireEvent.change(screen.getByLabelText(/general.headerBlur/), { target: { value: '8' } });
  fireEvent.click(screen.getByText('common.save'));
  await waitFor(() => expect(message).toHaveBeenCalledOnce());
  expect(body()).toEqual({ headerBlur: 8 });
});

function Links({ initial }: { initial: ExternalLink[] }) {
  const [actions, setActions] = useState<React.ReactNode>();
  return <MemoryRouter>
    {actions}
    <LinksSection externalLinks={initial} setExternalLinks={saved} setMessage={message} setActionButtons={setActions} />
  </MemoryRouter>;
}

it('cancels back to asynchronously loaded links without mutating the parent', () => {
  const { rerender } = render(<Links initial={[]} />);
  const loaded = [{ title: 'Gallery', url: '/gallery' }];
  rerender(<Links initial={loaded} />);
  expect(screen.queryByText('links.saveChanges')).toBeNull();
  const field = screen.getByLabelText('links.titlePlaceholder 1') as HTMLInputElement;
  fireEvent.change(field, { target: { value: 'Draft' } });
  expect(loaded[0].title).toBe('Gallery');
  fireEvent.click(screen.getByText('common.cancel'));
  expect(field.value).toBe('Gallery');
  expect(saved).not.toHaveBeenCalled();
});

it('keeps the draft and prior settings after a rejected update', async () => {
  request.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Not saved' }) });
  render(<Settings page="video" />);
  const duration = screen.getByRole('spinbutton') as HTMLInputElement;
  fireEvent.change(duration, { target: { value: '7' } });
  fireEvent.click(screen.getByText('common.save'));
  await waitFor(() => expect(message).toHaveBeenCalledWith({ type: 'error', text: 'Not saved' }));
  expect(duration.value).toBe('7');
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('common.cancel'));
  expect(duration.value).toBe('4');
});

it('leaves the original key untouched if its replacement fails validation', async () => {
  request.mockResolvedValueOnce({ ok: true, json: async () => ({ valid: false }) });
  render(<Settings page="key" />);
  const key = screen.getByLabelText('openAI.apiKey') as HTMLInputElement;
  fireEvent.change(key, { target: { value: 'rejected' } });
  fireEvent.click(screen.getByText('common.save'));
  await waitFor(() => expect(message).toHaveBeenCalledWith({ type: 'error', text: 'openAI.invalidApiKey' }));
  expect(request).toHaveBeenCalledOnce();
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('common.cancel'));
  expect(key.value).toBe('********');
});

it('runs diagnostics directly and handles events split across chunks', async () => {
  const prototype = HTMLDialogElement.prototype;
  const originalShow = prototype.showModal;
  const originalClose = prototype.close;
  prototype.showModal = vi.fn();
  prototype.close = vi.fn();
  try {
    const encoder = new TextEncoder();
    request.mockResolvedValueOnce({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"st'));
          controller.enqueue(encoder.encode('dout","message":"First line"}\n\ndata: {"type":"complete","message":"Done"}'));
          controller.close();
        },
      }),
    });
    const { unmount } = render(<Settings page="video" />);
    fireEvent.click(screen.getByText('videoOptimization.testGpu'));
    expect(await screen.findByText('Done')).toBeTruthy();
    expect(screen.getByText('First line')).toBeTruthy();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toBe('/api/video-optimization/test-gpu');
    unmount();
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  } finally {
    prototype.showModal = originalShow;
    prototype.close = originalClose;
  }
});

it('uses the uploaded avatar version without resubmitting the branding document', async () => {
  const createObjectURL = vi.fn().mockReturnValue('blob://avatar');
  const revokeObjectURL = vi.fn();
  const original = URL;
  vi.stubGlobal('URL', class extends original {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = revokeObjectURL;
  });
  request.mockResolvedValueOnce({
    ok: true, json: async () => ({ avatarPath: '/avatar.png', avatarCacheBust: 2, headerAvatarPath: '/header.webp', faviconPath: '/favicon.ico' }),
  });
  const { container } = render(<General />);
  const file = new File(['avatar'], 'avatar.png', { type: 'image/png' });
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } });
  fireEvent.click(screen.getByText('common.save'));
  await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob://avatar'));
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toBe('/api/branding/upload-avatar');
  expect(request.mock.calls[0][1].body.get('avatar')).toBe(file);
  expect(screen.getByAltText('general.currentAvatar').getAttribute('src')).toBe('/avatar.png?v=2');
});

it('preserves local link edits after a rejected save and sends the newest values on retry', async () => {
  const initial = [{ title: 'Gallery', url: '/gallery' }];
  render(<Links initial={initial} />);
  const field = screen.getByLabelText('links.urlPlaceholder 1');
  fireEvent.change(field, { target: { value: 'invalid' } });
  request.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Rejected' }) });
  fireEvent.click(screen.getByText('links.saveChanges'));
  await waitFor(() => expect(message).toHaveBeenCalledWith({ type: 'error', text: 'Rejected' }));
  expect(saved).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: '/updated/' } });
  fireEvent.click(screen.getByText('links.saveChanges'));
  await waitFor(() => expect(saved).toHaveBeenCalledWith([{ title: 'Gallery', url: '/updated/' }]));
  expect(body(1)).toEqual({ links: [{ title: 'Gallery', url: '/updated/' }] });
});

it('clears custom header preview on cancellation without rewriting the saved theme', () => {
  const preview = vi.fn();
  window.addEventListener('header-theme-preview', preview);
  try {
    render(<General />);
    fireEvent.change(screen.getByLabelText(/general.headerBlur/), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText(/general.headerOpacity/), { target: { value: '0.2' } });
    expect(preview.mock.lastCall?.[0].detail).toEqual({ headerBlur: 8, headerOpacity: 0.2 });
    fireEvent.click(screen.getByText('common.cancel'));
    expect(preview.mock.lastCall?.[0].detail).toEqual({});
    expect(request).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('header-theme-preview', preview);
  }
});
