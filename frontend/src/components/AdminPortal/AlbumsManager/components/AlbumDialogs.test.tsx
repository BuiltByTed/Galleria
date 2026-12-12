import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { AlbumListItem } from './AlbumListItem';
import AlbumGridItem from './AlbumGridItem';
import AlbumContentPanelHeader from './AlbumContentPanelHeader';
import DeleteFolderDialog from './DeleteFolderDialog';
import ModalsCollection from './ModalsCollection';
import MoveToAlbumModal from './MoveToAlbumModal';
import SortableFolderCard from './SortableFolderCard';
import VideoThumbnailPicker from './VideoThumbnailPicker';
import type { Photo, UploadingImage } from '../types';

vi.mock('../../../../config', () => ({ API_URL: '', cacheBustValue: 0 }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('../../ShareModal', () => ({ default: () => null }));
vi.mock('hls.js', () => ({ default: { isSupported: () => false } }));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const photo: Photo = {
  album: 'Holidays',
  id: 'Holidays/50%20off.jpg',
  title: 'Example',
  thumbnail: '/thumbnail.jpg',
  modal: '/modal.jpg',
  download: '/download.jpg',
  media_type: 'photo',
};

const failed: UploadingImage = {
  file: new File(['img'], 'failed.jpg'),
  filename: 'failed.jpg',
  uploadIndex: 3,
  state: 'error',
  error: 'Request failed',
};

describe('album actions', () => {
  it.each([AlbumGridItem, AlbumListItem])('keeps raw filenames intact when moving and deleting media in both views', Item => {
    const onDelete = vi.fn();
    const onMove = vi.fn();
    render(<Item photo={photo} deletingPhotoId={null} onDelete={onDelete} onMove={onMove} canEdit />);
    fireEvent.click(screen.getByTitle('albumsManager.moveToAlbum'));
    fireEvent.click(screen.getByTitle('albumsManager.deletePhoto'));
    for (const action of [onMove, onDelete]) {
      expect(action).toHaveBeenCalledWith('Holidays', '50%20off.jpg', 'Example', '/thumbnail.jpg', 'photo');
    }
  });

  it.each([AlbumGridItem, AlbumListItem])('retries the exact failed upload and respects terminal errors in both views', Item => {
    const onRetryUpload = vi.fn();
    const props = { deletingPhotoId: null, selectedAlbum: 'Holidays', onRetryUpload, canEdit: true };
    const { rerender } = render(<Item {...props} uploadingImage={failed} />);
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
    expect(onRetryUpload).toHaveBeenCalledWith('failed.jpg', 'Holidays', 3);
    rerender(<Item {...props} uploadingImage={{ ...failed, isRetryable: false }} />);
    expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('Request failed');
  });

  it('does not refetch list thumbnails on every render', () => {
    const props = { photo, deletingPhotoId: null, canEdit: true };
    const { container, rerender } = render(<AlbumListItem {...props} />);
    const src = container.querySelector('img')?.src;
    vi.spyOn(Date, 'now').mockReturnValue(1100);
    rerender(<AlbumListItem {...props} photo={{ ...photo, title: 'New title' }} />);
    expect(container.querySelector('img')?.src).toBe(src);
  });

  it('keeps upload available after an error and reports mixed media counts', () => {
    render(
      <AlbumContentPanelHeader
        selectedAlbum="Holidays"
        localAlbums={[{ name: 'Holidays' }]}
        albumPhotos={[photo, { ...photo, media_type: 'video', id: 'Holidays/video.mp4' }]}
        uploadingImages={[failed]}
        viewMode="grid"
        onClose={vi.fn()}
        onUploadPhotos={vi.fn()}
        onDeleteAlbum={vi.fn()}
        onShareAlbum={vi.fn()}
        onPreviewAlbum={vi.fn()}
        onUpdateVisibility={vi.fn()}
        onViewModeChange={vi.fn()}
        onRenameAlbum={vi.fn()}
        uploadInputRef={createRef()}
        canEdit
      />
    );
    expect(screen.getByText('1 albumsManager.photo')).toBeDefined();
    expect(screen.getByText('1 albumsManager.video')).toBeDefined();
    const upload = screen.getByRole('button', { name: 'albumsManager.upload' }) as HTMLButtonElement;
    expect(upload.disabled).toBe(false);
    expect(screen.getByTitle('albumsManager.gridView').getAttribute('aria-pressed')).toBe('true');
  });

  it('requires explicit confirmation before moving a private item into a published album', async () => {
    const onMoveToAlbum = vi.fn().mockResolvedValue(false);
    render(
      <MoveToAlbumModal
        filename="photo.jpg" photoTitle="Example" currentAlbum="Private"
        albums={[{ name: 'Private', published: false }, { name: 'Public', published: true }]}
        onClose={vi.fn()} onMoveToAlbum={onMoveToAlbum}
      />
    );
    fireEvent.click(screen.getByRole('radio'));
    expect(onMoveToAlbum).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('albumsManager.publishedAlbumsVisible');
    fireEvent.click(screen.getByRole('button', { name: 'albumsManager.moveToAlbum' }));
    await waitFor(() => expect(screen.getByText('albumsManager.failedToMovePhoto')).toBeDefined());
    expect(onMoveToAlbum).toHaveBeenCalledWith('Public');
  });

  it('defaults to retaining albums and requires a separate confirmation for permanent deletion', () => {
    const onConfirm = vi.fn();
    render(<DeleteFolderDialog folder={{ name: 'Private', albumCount: 3 }} onClose={vi.fn()} onConfirm={onConfirm} />);
    const choice = screen.getByRole('radio', { name: /albumsManager.deleteEverything/ }) as HTMLInputElement;
    expect(choice.checked).toBe(false);
    fireEvent.click(choice);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'albumsManager.deleteEverything' }));
    expect(onConfirm).toHaveBeenCalledWith('Private', true);
  });

  it('binds folder upload input immediately and releases the reference on unmount', () => {
    const refs = { current: new Map<number, React.RefObject<HTMLInputElement>>() };
    const onChoose = vi.fn((id: number) => refs.current.get(id)?.current.click());
    const { container, unmount } = render(
      <SortableFolderCard
        folder={{ name: 'Private', id: 5, published: false, created_at: '', updated_at: '' }}
        albums={[]} selectedAlbum={null} animatingAlbum={null} dragOverAlbum={null}
        isDragOver={false} isGhostTileDragOver={false} uploadingImages={[]}
        folderGhostTileRefs={refs} onDelete={vi.fn()} onTogglePublished={vi.fn()}
        onAlbumClick={vi.fn()} onAlbumDragOver={vi.fn()} onAlbumDragLeave={vi.fn()} onAlbumDrop={vi.fn()}
        onCreateAlbumInFolder={vi.fn()} onGhostTileClick={onChoose} onGhostTileDragOver={vi.fn()}
        onGhostTileDragLeave={vi.fn()} onGhostTileDrop={vi.fn()} onGhostTileFileSelect={vi.fn()}
        hasFolders canEdit
      />
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const click = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByRole('button', { name: 'albumsManager.upload' }));
    expect(onChoose).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    unmount();
    expect(refs.current.size).toBe(0);
  });

  it('requests an AI draft without persisting it when the edit is cancelled', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    const onTitle = vi.fn();
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ configured: true }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ title: 'Sunrise' }) });
    vi.stubGlobal('fetch', request);
    const { unmount } = render(
      <ModalsCollection
        showEditModal editingPhoto={photo} editTitleValue="Example" setEditTitleValue={onTitle}
        editDescriptionValue="" setEditDescriptionValue={vi.fn()} handleCloseEditModal={onClose} handleSaveTitle={onSave}
        showFolderModal={false} setShowFolderModal={vi.fn()} folderModalError="" setFolderModalError={vi.fn()}
        folderManagement={{ newFolderName: '', setNewFolderName: vi.fn(), isCreatingFolder: false, handleCreateFolder: vi.fn() }}
        showFolderDeleteModal={false} setShowFolderDeleteModal={vi.fn()} folderToDelete={null} handleDeleteFolderWithAlbums={vi.fn()}
        localFolders={[]} localAlbums={[]} showNewAlbumModal={false} setShowNewAlbumModal={vi.fn()}
        newAlbumNameInput="" setNewAlbumNameInput={vi.fn()} newAlbumPublished={false} setNewAlbumPublished={vi.fn()}
        newAlbumModalError="" handleCreateAlbumSubmit={vi.fn()} targetFolderId={null}
        showShareModal={false} shareAlbumName={null} setShowShareModal={vi.fn()}
        showMoveToFolderModal={false} moveToFolderAlbumName={null} setShowMoveToFolderModal={vi.fn()} handleMoveToFolder={vi.fn()}
        showConfirmModal={false} confirmConfig={null} setShowConfirmModal={vi.fn()}
      />
    );
    fireEvent.click(await screen.findByTitle('albumsManager.generateAITitle'));
    await waitFor(() => expect(onTitle).toHaveBeenCalledWith('Sunrise'));
    expect(request.mock.calls[0][0]).toBe('/api/ai-titles/availability');
    const [url, options] = request.mock.calls[1];
    expect(url).toBe('/api/ai-titles/generate-single');
    expect(JSON.parse(options.body)).toEqual({
      album: 'Holidays', filename: '50%20off.jpg', language: 'en', dryRun: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    unmount();
    expect(options.signal.aborted).toBe(true);
  });

  it('allows an uploaded thumbnail when video playback is unavailable', async () => {
    const updated = vi.fn();
    const request = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', request);
    const { container } = render(<VideoThumbnailPicker album="Album 1" filename="a.mp4" onThumbnailUpdated={updated} />);
    expect(screen.getByRole('alert').textContent).toBe('albumsManager.unableToLoadVideo');
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(['test'], 'custom.jpg', { type: 'image/jpeg' })] },
    });
    await waitFor(() => expect(updated).toHaveBeenCalledTimes(1));
    expect(request.mock.calls[0][0]).toBe('/api/albums/Album%201/video/a.mp4/upload-thumbnail');
  });
});
