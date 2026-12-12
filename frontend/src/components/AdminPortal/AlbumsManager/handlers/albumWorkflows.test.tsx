import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { createAlbumHandlers } from './albumHandlers';
import { createOptimizationStreamHandlers } from './optimizationStreamHandlers';
import { createUploadHandlers } from './uploadHandlers';
import { mergeCompletedPhotos } from './optimizationStreamState';
import { usePhotoManagement } from '../hooks/usePhotoManagement';
import { readDroppedFiles } from '../utils/droppedFiles';
import { albumNameFromId, extractFolderId, reorderAlbums } from '../utils/dragDropHelpers';
import { isValidAlbumName } from '../utils/albumHelpers';
import type { UploadingImage } from '../types';

vi.mock('../../../../config', () => ({ API_URL: '' }));
vi.mock('../../../../utils/analytics', () => ({
  trackPhotoUploaded: vi.fn(),
  trackAlbumMovedToFolder: vi.fn(),
  trackPhotoRetryOptimization: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => vi.unstubAllGlobals());

it('orders visible siblings without moving albums in other folders', () => {
  const albums = [{ name: 'A' }, { name: 'Other', folder_id: 2 }, { name: 'B', folder_id: null }];
  const expected = [albums[2], albums[1], albums[0]];
  expect(reorderAlbums(albums, 'A', 1)).toEqual(expected);
  expect(reorderAlbums(albums, 'B', 'A')).toEqual(expected);
  expect(reorderAlbums(albums, 'A', 'Other')).toBe(albums);
  expect(reorderAlbums(albums, 'A', -1)).toBe(albums);
  expect(albumNameFromId('album:folder-12')).toBe('folder-12');
  expect(extractFolderId('folder-grid-12')).toBeNull();
  expect(extractFolderId('album:folder-12')).toBeNull();
  expect(extractFolderId('folder-12')).toBe(12);
});

it('rejects reserved and invalid album names before making any request', () => {
  expect(isValidAlbumName(' Homepage ')).toBe(false);
  expect(isValidAlbumName('Albums-List')).toBe(false);
  expect(isValidAlbumName('_metadata')).toBe(false);
  expect(isValidAlbumName('a/b')).toBe(false);
  expect(isValidAlbumName('a')).toBe(false);
  expect(isValidAlbumName('Lake 2026-07')).toBe(true);
});

it('confirms moving a private album into a published folder and guards the destination state', async () => {
  const api = vi.fn().mockResolvedValue(Response.json({ success: true }));
  vi.stubGlobal('fetch', api);
  const confirm = vi.fn();
  const handlers = createAlbumHandlers({
    localAlbums: [{ name: 'Draft', published: false }],
    localFolders: [{ id: 2, name: 'Live', published: true, created_at: '', updated_at: '' }],
    setLocalAlbums: vi.fn(),
    selectedAlbum: null,
    deselectAlbum: vi.fn(),
    selectAlbum: vi.fn(),
    loadAlbums: vi.fn(),
    setMessage: vi.fn(),
    showConfirmation: confirm,
    t: ((key: string) => key) as TFunction,
  });
  await handlers.handleMoveAlbumToFolder('Draft', 2);
  expect(api).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledTimes(1);
  await confirm.mock.calls[0][0].onConfirm();
  expect(api.mock.calls[0][0]).toBe('/api/albums/Draft/move');
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ folderName: 'Live', expectedPublished: true });
});

it('captures all drop handles synchronously and drains batched directory reads', async () => {
  const first = new File(['1'], 'one.jpg');
  const second = new File(['2'], 'two.jpg');
  const last = new File(['3'], 'three.jpg');
  const entry = (file: File) => ({ isFile: true, file: (done: (file: File) => void) => done(file) });
  const batches = [[entry(first)], [entry(second)], []];
  const directory = {
    isDirectory: true,
    createReader: () => ({ readEntries: (done: (files: unknown[]) => void) => done(batches.shift()!) }),
  };
  let accessible = true;
  const pending = readDroppedFiles({
    items: [
      { kind: 'file', webkitGetAsEntry: () => directory, getAsFile: () => null },
      { kind: 'file', getAsFile: () => accessible ? last : null },
    ],
    files: [],
  } as unknown as DataTransfer);
  accessible = false;
  expect((await pending).files).toEqual([first, second, last]);
});

class FakeStream {
  static current: FakeStream;
  static CLOSED = 2;
  readyState = 0;
  onmessage!: (event: MessageEvent) => void;
  onerror!: () => void;
  onopen!: () => void;
  close = vi.fn();
  constructor() { FakeStream.current = this; }
  send(data: object) { this.onmessage(new MessageEvent('message', { data: JSON.stringify(data) })); }
}

describe('upload progress', () => {
  it('recovers early and missed completions without confusing reused filenames', () => {
    vi.stubGlobal('EventSource', FakeStream);
    const { watchJob } = createOptimizationStreamHandlers();
    const first = vi.fn();
    const second = vi.fn();
    const fail = vi.fn();
    watchJob('one', first, fail);
    const stream = FakeStream.current;
    stream.onopen();
    stream.send({ type: 'initial-state', jobs: [
      { jobId: 'old', state: 'complete', filename: 'lake.jpg' },
      { jobId: 'one', state: 'optimizing', filename: 'lake.jpg' },
      { jobId: 'two', state: 'complete' },
    ] });
    watchJob('two', second, fail);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith({ jobId: 'two', state: 'complete' });
    stream.onerror();
    expect(stream.close).not.toHaveBeenCalled();
    stream.onopen();
    stream.send({ type: 'initial-state', jobs: [{ jobId: 'one', state: 'complete' }] });
    expect(first).toHaveBeenLastCalledWith({ jobId: 'one', state: 'complete' });
    expect(fail).not.toHaveBeenCalled();
    expect(stream.close).toHaveBeenCalledTimes(1);
  });

  it('releases jobs lost during a server restart', () => {
    vi.stubGlobal('EventSource', FakeStream);
    const fail = vi.fn();
    createOptimizationStreamHandlers().watchJob('lost', vi.fn(), fail);
    FakeStream.current.send({ type: 'initial-state', jobs: [] });
    expect(fail).toHaveBeenCalledTimes(1);
    expect(FakeStream.current.close).toHaveBeenCalledTimes(1);
  });

  it('stops active and queued transfers on sign-out', async () => {
    const sent = vi.fn();
    const cancelled = vi.fn();
    class FakeUpload {
      upload = {};
      onabort!: () => void;
      open = vi.fn();
      send = sent;
      abort() { cancelled(); this.onabort(); }
    }
    vi.stubGlobal('XMLHttpRequest', FakeUpload);
    const { handleUploadToAlbum } = createUploadHandlers({
      uploadingImages: [],
      uploadBatchSizeRef: { current: 0 },
      selectedAlbum: 'Test Album',
      canEdit: true,
      setUploadingAlbum: vi.fn(),
      mounted: { current: true },
      setUploadingImages: vi.fn(),
      setDragOverAlbum: vi.fn(),
      watchJob: vi.fn(),
      setMessage: vi.fn(),
      language: 'en',
      t: key => key,
    });
    const pending = handleUploadToAlbum('Test Album', Array.from({ length: 6 }, (_, i) =>
      new File(['1'], `${i}.jpg`, { type: 'image/jpeg' })));
    window.dispatchEvent(new Event('user-logged-out'));
    await pending;
    expect(sent).toHaveBeenCalledTimes(4);
    expect(cancelled).toHaveBeenCalledTimes(4);
  });

  it('uploads duplicate basenames independently and retries only the failed optimization', async () => {
    const requests: FakeUpload[] = [];
    class FakeUpload {
      upload = {};
      status = 200;
      responseText = '';
      onload!: () => void;
      open = vi.fn();
      send() { requests.push(this); }
      accept(filename: string, jobId: string) {
        this.responseText = JSON.stringify({ success: true, filename, jobId });
        this.onload();
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeUpload);
    vi.stubGlobal('EventSource', FakeStream);
    const stream = createOptimizationStreamHandlers();
    const files = ['1', '2'].map(data => new File([data], 'lake.jpg', { type: 'image/jpeg' }));
    let images: UploadingImage[] = [];
    const lock = { current: 0 };
    const handlers = () => createUploadHandlers({
      uploadingImages: images,
      uploadBatchSizeRef: lock,
      selectedAlbum: 'Test Album',
      canEdit: true,
      setUploadingAlbum: vi.fn(),
      mounted: { current: true },
      setUploadingImages: change => { images = typeof change === 'function' ? change(images) : change; },
      setDragOverAlbum: vi.fn(),
      watchJob: stream.watchJob,
      setMessage: vi.fn(),
      language: 'en',
      t: key => key,
    });
    const pending = handlers().handleDrop({
      preventDefault: vi.fn(), stopPropagation: vi.fn(), dataTransfer: { files },
    } as unknown as React.DragEvent);
    await Promise.resolve();
    expect(requests[0].open).toHaveBeenCalledWith('POST', '/api/albums/Test%20Album/upload');
    await handlers().handleUploadToAlbum('Other', files);
    expect(requests).toHaveLength(2);
    requests[1].accept('Lake 2.jpg', 'b');
    requests[0].accept('Lake.jpg', 'a');
    await pending;
    FakeStream.current.send({ type: 'initial-state', jobs: [
      { jobId: 'b', album: 'Test Album', filename: 'Lake 2.jpg', state: 'error' },
      { jobId: 'a', album: 'Test Album', filename: 'Lake.jpg', state: 'complete' },
    ] });
    expect(images[0].photo?.id).toBe('Test Album/Lake.jpg');
    expect(images[1].retryOptimization).toBe(true);
    const first = images[0].photo!;
    expect(mergeCompletedPhotos([first], [first])).toEqual([first]);
    images = [images[1]];
    lock.current = 0;
    const retry = vi.fn().mockResolvedValue(Response.json({ jobId: 'c' }));
    vi.stubGlobal('fetch', retry);
    await handlers().handleRetryUpload('Lake 2.jpg', 'Test Album', 1);
    expect(requests).toHaveLength(2);
    expect(retry).toHaveBeenCalledWith('/api/image-optimization/retry-photo', expect.objectContaining({ method: 'POST' }));
    FakeStream.current.send({ type: 'initial-state', jobs: [
      { jobId: 'c', album: 'Test Album', filename: 'Lake 2.jpg', state: 'complete' },
    ] });
    expect(images[0].photo?.id).toBe('Test Album/Lake 2.jpg');
  });
});

it('ignores late album loads and persists selected order independently from completion order', async () => {
  let resolveOld!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { resolveOld = resolve; });
  const api = vi.fn()
    .mockReturnValueOnce(old)
    .mockResolvedValueOnce(Response.json({ photos: [{ id: 'New/B.jpg' }, { id: 'New/A.jpg' }] }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', api);
  const { result, unmount } = renderHook(() => usePhotoManagement({ setMessage: vi.fn() }));
  let first!: Promise<void>;
  act(() => { first = result.current.selectAlbum('Old'); });
  await act(async () => result.current.selectAlbum('New'));
  resolveOld(Response.json({ photos: [{ id: 'Old/A.jpg' }] }));
  await act(async () => first);
  expect(result.current.albumPhotos.map(p => p.id)).toEqual(['New/B.jpg', 'New/A.jpg']);
  await result.current.persistOrder('New', result.current.albumPhotos, true);
  expect(JSON.parse(api.mock.calls[2][1].body)).toEqual({
    prepend: true, photoOrder: [{ filename: 'B.jpg' }, { filename: 'A.jpg' }],
  });
  unmount();
});
