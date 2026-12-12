import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import './GenericModal.css';

interface ModalDialogProps {
  title: ReactNode;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
  maxWidth?: number;
  className?: string;
}

/** Native modality keeps keyboard and screen reader focus inside the active dialog. */
export function ModalDialog({
  title, children, onClose, busy = false, maxWidth = 600, className = '',
}: ModalDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backdropPressed = useRef(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      aria-busy={busy}
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onPointerDown={event => {
        backdropPressed.current = event.target === event.currentTarget;
      }}
      onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget && backdropPressed.current && !busy) onClose();
        backdropPressed.current = false;
      }}
    >
      <div className={`generic-modal ${className}`} style={{ maxWidth }}>
        <div className="generic-modal-header">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="close-button" aria-label={t('common.close')} disabled={busy} onClick={onClose}>
            ×
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
