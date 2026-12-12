import { useTranslation } from 'react-i18next';
import {
  InfoIcon, CheckmarkIcon, LinkIcon, DownloadIcon, PlayIcon,
  PauseIcon, FullscreenIcon, CloseIcon,
} from '../icons/';

interface ModalControlsProps {
  showInfo: boolean;
  copiedLink: boolean;
  isFullscreen: boolean;
  isAutoplay: boolean;
  downloading: boolean;
  onToggleInfo: () => void;
  onCopyLink?: () => void;
  onDownload?: () => void;
  onToggleAutoplay?: () => void;
  onToggleFullscreen?: () => void;
  onClose: () => void;
}

export default function ModalControls({
  showInfo, copiedLink, isFullscreen, isAutoplay, downloading,
  onToggleInfo, onCopyLink, onDownload, onToggleAutoplay, onToggleFullscreen, onClose,
}: ModalControlsProps) {
  const { t } = useTranslation();
  const copy = copiedLink ? t('photo.copied') : t('photo.copyLink');
  const slideshow = isAutoplay ? t('photo.pauseSlideshow') : t('photo.playSlideshow');
  const fullscreen = isFullscreen ? t('photo.exitFullscreen') : t('photo.fullscreen');

  return (
    <div className="modal-controls-top">
      <div className="modal-controls-left">
        <button
          onClick={onToggleInfo}
          aria-expanded={showInfo}
          aria-controls={showInfo ? 'viewer-info' : undefined}
          title={t('photo.photoInformation')}
          aria-label={t('photo.photoInformation')}
        >
          <InfoIcon />
        </button>
        {onCopyLink && (
          <button onClick={onCopyLink} title={copy} aria-label={copy}>
            {copiedLink ? <CheckmarkIcon /> : <LinkIcon />}
          </button>
        )}
        {onDownload && (
          <button
            onClick={onDownload}
            disabled={downloading}
            aria-busy={downloading}
            title={t('photo.downloadPhoto')}
            aria-label={t('photo.downloadPhoto')}
          >
            <DownloadIcon />
          </button>
        )}
      </div>

      <div className="modal-controls-right">
        {onToggleAutoplay && (
          <button
            onClick={onToggleAutoplay}
            title={slideshow}
            aria-pressed={isAutoplay}
            aria-label={slideshow}
          >
            {isAutoplay ? <PauseIcon /> : <PlayIcon />}
          </button>
        )}
        {onToggleFullscreen && (
          <button onClick={onToggleFullscreen} title={fullscreen} aria-label={fullscreen}>
            <FullscreenIcon isExit={isFullscreen} />
          </button>
        )}
        <button onClick={onClose} title={t('photo.close')} aria-label={t('photo.close')}>
          <CloseIcon />
        </button>
      </div>
    </div>
  );
}
