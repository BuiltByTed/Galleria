import type { UploadingImage } from '../types';
import type { WatchJob } from './optimizationStreamHandlers';
import { retryPhotoOptimization } from './photoHandlers';
import { applyOptimizationUpdate } from './optimizationStreamState';
import { API_URL } from '../../../../config';
import { validateImageFiles } from '../utils/albumHelpers';
import { readDroppedFiles } from '../utils/droppedFiles';
import { trackPhotoUploaded } from '../../../../utils/analytics';

interface UploadHandlersProps {
  uploadingImages: UploadingImage[];
  setUploadingImages: React.Dispatch<React.SetStateAction<UploadingImage[]>>;
  uploadBatchSizeRef: React.MutableRefObject<number>;
  setUploadingAlbum: React.Dispatch<React.SetStateAction<string>>;
  setDragOverAlbum: (album: string | null) => void;
  selectedAlbum: string | null;
  canEdit: boolean;
  mounted: React.RefObject<boolean>;
  watchJob: WatchJob;
  setMessage: (message: { type: 'success' | 'error'; text: string }) => void;
  language: string;
  t: (key: string) => string;
}

export const createUploadHandlers = ({
  uploadingImages, setUploadingImages, uploadBatchSizeRef, setUploadingAlbum,
  setDragOverAlbum, selectedAlbum, canEdit, mounted, watchJob, setMessage, language, t,
}: UploadHandlersProps) => {
  const uploadSingleImage = async (item: UploadingImage, album: string) => {
    // Different directories can contain identically named files. The server may
    // also rename them, so always update by the original batch position.
    const update = (change: (img: UploadingImage) => UploadingImage) => {
      if (mounted.current) {
        setUploadingImages(prev => prev.map(img => img.uploadIndex === item.uploadIndex ? change(img) : img));
      }
    };
    const fail = (error: string, isRetryable: boolean) =>
      update(img => ({ ...img, state: 'error', error, isRetryable }));

    const watch = (filename: string, jobId: string) => {
      update(img => ({ ...img, filename, state: 'optimizing', progress: 100, optimizeProgress: 0 }));
      watchJob(jobId, job => {
        if (job.album !== album || job.filename !== filename) {
          fail(t('albumsManager.invalidServerResponse'), false);
          return;
        }
        if (job.state === 'complete') trackPhotoUploaded(album, 1, [filename]);
        update(img => applyOptimizationUpdate(img, job));
      }, () => fail(t('albumsManager.networkErrorOccurred'), false));
    };

    if (item.retryOptimization) {
      update(img => ({ ...img, state: 'optimizing', error: undefined }));
      try {
        const jobId = await retryPhotoOptimization(album, item.filename);
        if (mounted.current) watch(item.filename, jobId);
      } catch {
        fail(t('albumsManager.failedToRetryOptimization'), true);
      }
      return;
    }

    update(img => ({ ...img, state: 'uploading', progress: 0, error: undefined }));
    try {
      const xhr = new XMLHttpRequest();
      const formData = new FormData();
      formData.append('photo', item.file, item.file.name);
      formData.append('language', language);
      const cancelUpload = () => xhr.abort();
      window.addEventListener('user-logged-out', cancelUpload);
      await new Promise<void>((resolve, reject) => {
        xhr.open('POST', `${API_URL}/api/albums/${encodeURIComponent(album)}/upload`);
        xhr.timeout = 7200000;
        xhr.withCredentials = true;
        xhr.upload.onprogress = e => {
          if (e.lengthComputable && e.total) {
            const progress = Math.round(100 * e.loaded / e.total);
            update(img => ({ ...img, progress }));
          }
        };
        xhr.onload = () => resolve();
        xhr.onerror = xhr.onabort = () => reject(new Error(t('albumsManager.networkErrorOccurred')));
        xhr.ontimeout = () => reject(new Error(t('albumsManager.uploadTimedOut')));
        xhr.send(formData);
      }).finally(() => window.removeEventListener('user-logged-out', cancelUpload));

      if (!mounted.current) return;
      let result;
      try {
        result = JSON.parse(xhr.responseText);
      } catch {
        fail(t('albumsManager.invalidServerResponse'), xhr.status >= 500);
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300 || result?.success !== true) {
        const reason = typeof result?.error === 'string' ? result.error : t('albumsManager.uploadFailed');
        fail(reason, xhr.status >= 500 || xhr.status === 429);
        return;
      }
      const { filename, jobId } = result;
      if (!filename || typeof filename !== 'string' || !jobId || typeof jobId !== 'string') {
        fail(t('albumsManager.invalidServerResponse'), false);
        return;
      }
      watch(filename, jobId);
    } catch (err) {
      // A lost response can still mean the server stored the file. Never replay
      // this non-idempotent POST automatically and create duplicate originals.
      fail(err instanceof Error ? err.message : t('albumsManager.uploadFailed'), true);
    }
  };

  const canStart = () => {
    if (!canEdit || !mounted.current) return false;
    if (uploadBatchSizeRef.current > 0) {
      setMessage({ type: 'error', text: t('albumsManager.uploadInProgress') });
      return false;
    }
    return true;
  };

  const handleUploadToAlbum = async (album: string, files: File[]) => {
    if (!canStart()) return;
    const { valid, invalid } = validateImageFiles(files);
    if (!valid.length) {
      setMessage({ type: 'error', text: t('albumsManager.noValidImageFiles') });
      return;
    }
    const queue: UploadingImage[] = valid.map((file, uploadIndex) => ({
      filename: file.name, state: 'queued', file, uploadIndex,
    }));
    const rejected: UploadingImage[] = invalid.map((file, index) => ({
      filename: file.name, state: 'error', file, uploadIndex: valid.length + index,
      error: t('albumsManager.noValidImageFiles'), isRetryable: false,
    }));
    uploadBatchSizeRef.current = queue.length + rejected.length;
    setUploadingAlbum(album);
    setUploadingImages([...queue, ...rejected]);

    // Never send a queued file under a subsequent user's session. This listener
    // also covers uploads continuing after navigation to another admin tab.
    let signedOut = false;
    const cancelQueue = () => { signedOut = true; };
    window.addEventListener('user-logged-out', cancelQueue);
    let next = 0;
    const uploadNext = async () => {
      while (!signedOut && next < queue.length) await uploadSingleImage(queue[next++], album);
    };
    try {
      await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, uploadNext));
    } finally {
      window.removeEventListener('user-logged-out', cancelQueue);
    }
  };

  const handleUploadPhotos = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (selectedAlbum && files.length) await handleUploadToAlbum(selectedAlbum, files);
  };

  const handleDragOver = (e: React.DragEvent, album?: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (canEdit && !uploadBatchSizeRef.current && album) setDragOverAlbum(album);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverAlbum(null);
  };

  const handleDrop = async (e: React.DragEvent, album = selectedAlbum) => {
    handleDragLeave(e);
    if (!album || !canStart()) return;
    try {
      const { files } = await readDroppedFiles(e.dataTransfer);
      await handleUploadToAlbum(album, files);
    } catch {
      setMessage({ type: 'error', text: t('albumsManager.uploadFailed') });
    }
  };

  const handleRetryUpload = async (filename: string, album: string, uploadIndex?: number) => {
    const img = uploadingImages.find(i => i.filename === filename && i.state === 'error' &&
      i.isRetryable !== false && (uploadIndex === undefined || i.uploadIndex === uploadIndex));
    if (!img || album !== selectedAlbum || !canStart()) return;
    uploadBatchSizeRef.current = uploadingImages.length;
    setUploadingAlbum(album);
    await uploadSingleImage(img, album);
  };

  return { handleUploadToAlbum, handleUploadPhotos, handleDragOver, handleDragLeave, handleDrop, handleRetryUpload };
};
