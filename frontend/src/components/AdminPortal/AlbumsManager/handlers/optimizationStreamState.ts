import type { Photo, UploadingImage } from '../types';

export interface CompleteOptimizationUpdate {
  state: 'complete';
  album: string;
  filename: string;
  title?: string;
  error?: string;
}

export const applyCompleteOptimizationUpdate = (
  image: UploadingImage,
  update: CompleteOptimizationUpdate
): UploadingImage => {
  const { album, filename, title, error } = update;
  const isVideo = /\.(mp4|mov|avi|mkv|webm)$/i.test(filename);
  const mediaType = isVideo ? 'video' : 'photo';
  const thumbnailFilename = isVideo ? filename.replace(/\.[^.]+$/, '.jpg') : filename;

  const completedPhoto: Photo = {
    id: `${album}/${filename}`,
    thumbnail: `/optimized/thumbnail/${encodeURIComponent(album)}/${encodeURIComponent(thumbnailFilename)}`,
    modal: `/optimized/modal/${encodeURIComponent(album)}/${encodeURIComponent(thumbnailFilename)}`,
    download: isVideo ? '' : `/optimized/download/${encodeURIComponent(album)}/${encodeURIComponent(filename)}`,
    title: title || '',
    album,
    media_type: mediaType,
    ...(error ? { aiError: error } : {})
  };

  return {
    ...image,
    state: 'complete',
    photo: completedPhoto
  };
};

const videoStages = ['rotation', '240p', '360p', '720p', '1080p', 'thumbnail', 'modal-preview'];

export function applyOptimizationUpdate(
  image: UploadingImage,
  update: import('./optimizationStreamHandlers').OptimizationUpdate
): UploadingImage {
  const { state, progress, message } = update;
  if (state === 'complete') return applyCompleteOptimizationUpdate(image, { ...update, state });
  if (state === 'error') {
    // The original has already been stored. Never duplicate it by retrying the upload.
    const isPhoto = !/\.(mp4|mov|avi|mkv|webm)$/i.test(update.filename);
    return { ...image, state: 'error', error: update.error || 'Optimization failed',
      isRetryable: isPhoto, retryOptimization: isPhoto };
  }
  if (state === 'generating-title') return { ...image, state };
  if (state === 'optimizing') return { ...image, state, optimizeProgress: progress };
  const stageIndex = videoStages.indexOf(state);
  if (stageIndex < 0) return image;
  return {
    ...image,
    state: 'optimizing',
    optimizeProgress: Math.round((stageIndex * 100 + progress) / videoStages.length),
    videoStage: state,
    videoStageProgress: progress,
    message,
  };
}

/** Reopening an album mid-batch can return some of these items from the API already. */
export function mergeCompletedPhotos(uploads: Photo[], previous: Photo[]) {
  const ids = new Set(uploads.map(photo => photo.id));
  return [...uploads, ...previous.filter(photo => !ids.has(photo.id))];
}
