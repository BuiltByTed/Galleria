import { useTranslation } from 'react-i18next';
import { ChevronLeftIcon, ChevronRightIcon } from '../icons/';

interface ModalNavigationProps {
  currentIndex: number;
  totalPhotos: number;
  title: string;
  showHint: boolean;
  onPrevious: () => void;
  onNext: () => void;
}

export default function ModalNavigation({
  currentIndex, totalPhotos, title, showHint, onPrevious, onNext,
}: ModalNavigationProps) {
  const { t } = useTranslation();
  const canNavigate = totalPhotos > 1;

  return (
    <div className="modal-navigation">
      <div className="viewer-caption" role="status" aria-atomic="true">
        {canNavigate && <span className="viewer-index">{currentIndex + 1} / {totalPhotos}</span>}
        <span className="viewer-title" title={title}>{title}</span>
      </div>
      {canNavigate && (
        <>
          {showHint && <span className="viewer-hint">{t('photoModal.navigationHint')}</span>}
          <button onClick={onPrevious} aria-label={t('photo.previous')} title={t('photo.previous')}>
            <ChevronLeftIcon />
          </button>
          <button onClick={onNext} aria-label={t('photo.next')} title={t('photo.next')}>
            <ChevronRightIcon />
          </button>
        </>
      )}
    </div>
  );
}
