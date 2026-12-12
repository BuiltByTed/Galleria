/**
 * ModalsCollection Component
 * Contains all modal dialogs used in AlbumsManager
 */

import React, { useState, useEffect } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { API_URL, cacheBustValue } from '../../../../config';
import { createPortal } from 'react-dom';
import ShareModal from '../../ShareModal';
import MoveToFolderModal from './MoveToFolderModal';
import MoveToAlbumModal from './MoveToAlbumModal';
import { Album, Photo, Folder, type ConfirmModalConfig } from '../types';
import { MagicWandIcon, FolderArrowIcon } from '../../../icons';
import { error } from '../../../../utils/logger';
import VideoThumbnailPicker from './VideoThumbnailPicker';
import { ModalDialog } from '../../ModalDialog';
import DeleteFolderDialog from './DeleteFolderDialog';


interface ModalsCollectionProps {
  // Edit Photo Modal
  showEditModal: boolean;
  editingPhoto: Photo | null;
  editTitleValue: string;
  setEditTitleValue: (value: string) => void;
  editDescriptionValue: string;
  setEditDescriptionValue: (value: string) => void;
  handleCloseEditModal: () => void;
  handleSaveTitle: () => Promise<boolean>;
  onOpenMoveFromEdit?: () => void;

  // Move Photo to Album Modal
  showMoveToAlbumModal?: boolean;
  movePhotoAlbum?: string | null;
  movePhotoFilename?: string | null;
  movePhotoTitle?: string;
  setShowMoveToAlbumModal?: (show: boolean) => void;
  handleMovePhotoToAlbum?: (destinationAlbum: string) => Promise<boolean>;
  isMovingPhoto?: boolean;
  
  // New Folder Modal
  showFolderModal: boolean;
  setShowFolderModal: (show: boolean) => void;
  folderModalError: string;
  setFolderModalError: (error: string) => void;
  folderManagement: {
    newFolderName: string;
    setNewFolderName: (value: string) => void;
    isCreatingFolder: boolean;
    handleCreateFolder: () => Promise<void>;
  };
  
  // Folder Delete Modal (with album options)
  showFolderDeleteModal: boolean;
  setShowFolderDeleteModal: (show: boolean) => void;
  folderToDelete: { name: string; albumCount: number } | null;
  handleDeleteFolderWithAlbums: (folderName: string, deleteAlbums: boolean) => void;
  
  localFolders: Folder[];
  localAlbums: Album[];
  
  // New Album Modal
  showNewAlbumModal: boolean;
  setShowNewAlbumModal: (show: boolean) => void;
  newAlbumNameInput: string;
  newAlbumFileCount?: number;
  setNewAlbumNameInput: (value: string) => void;
  newAlbumPublished: boolean;
  setNewAlbumPublished: (value: boolean) => void;
  newAlbumModalError: string;
  handleCreateAlbumSubmit: () => Promise<void>;
  targetFolderId: number | null;
  
  // Share Modal
  showShareModal: boolean;
  shareAlbumName: string | null;
  setShowShareModal: (show: boolean) => void;
  
  // Move to Folder Modal
  showMoveToFolderModal: boolean;
  moveToFolderAlbumName: string | null;
  setShowMoveToFolderModal: (show: boolean) => void;
  handleMoveToFolder: (albumName: string, folderId: number | null) => void;
  
  // Confirm Modal
  showConfirmModal: boolean;
  confirmConfig: ConfirmModalConfig | null;
  setShowConfirmModal: (show: boolean) => void;
}

const ModalsCollection: React.FC<ModalsCollectionProps> = ({
  // Edit Photo Modal
  showEditModal,
  editingPhoto,
  editTitleValue,
  setEditTitleValue,
  editDescriptionValue,
  setEditDescriptionValue,
  handleCloseEditModal,
  handleSaveTitle,
  onOpenMoveFromEdit,

  // Move Photo to Album Modal
  showMoveToAlbumModal = false,
  movePhotoAlbum = null,
  movePhotoFilename = null,
  movePhotoTitle = '',
  setShowMoveToAlbumModal,
  handleMovePhotoToAlbum,
  isMovingPhoto = false,
  
  // New Folder Modal
  showFolderModal,
  setShowFolderModal,
  folderModalError,
  setFolderModalError,
  folderManagement,
  
  // Folder Delete Modal (with album options)
  showFolderDeleteModal,
  setShowFolderDeleteModal,
  folderToDelete,
  handleDeleteFolderWithAlbums,
  
  localFolders,
  localAlbums,
  
  // New Album Modal
  showNewAlbumModal,
  setShowNewAlbumModal,
  newAlbumNameInput,
  newAlbumFileCount = 0,
  setNewAlbumNameInput,
  newAlbumPublished,
  setNewAlbumPublished,
  newAlbumModalError,
  handleCreateAlbumSubmit,
  targetFolderId,
  
  // Share Modal
  showShareModal,
  shareAlbumName,
  setShowShareModal,
  
  // Move to Folder Modal
  showMoveToFolderModal,
  moveToFolderAlbumName,
  setShowMoveToFolderModal,
  handleMoveToFolder,
  
  // Confirm Modal
  showConfirmModal,
  confirmConfig,
  setShowConfirmModal,
}) => {
  const { t, i18n } = useTranslation();
  // Check if OpenAI is configured
  const [hasOpenAI, setHasOpenAI] = useState(false);
  const [generatingAITitle, setGeneratingAITitle] = useState(false);
  const [aiTitleError, setAiTitleError] = useState<string | null>(null);
  
  const aiRequest = React.useRef<AbortController | null>(null);
  const [isCreatingAlbum, setIsCreatingAlbum] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const saveMetadata = async () => {
    if (isSaving || generatingAITitle) return;
    setIsSaving(true);
    setSaveFailed(false);
    try {
      if (!await handleSaveTitle()) setSaveFailed(true);
    } catch {
      setSaveFailed(true);
    } finally {
      setIsSaving(false);
    }
  };

  useEffect(() => {
    setHasOpenAI(false);
    setSaveFailed(false);
    setGeneratingAITitle(false);
    setAiTitleError(null);
    if (!showEditModal || !editingPhoto) return;

    const controller = new AbortController();
    aiRequest.current = controller;
    const checkOpenAI = async () => {
      try {
        const res = await fetch(`${API_URL}/api/ai-titles/availability`, {
          credentials: 'include',
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!controller.signal.aborted) setHasOpenAI(data.configured === true);
      } catch (err) {
        if (!controller.signal.aborted) error('Failed to check AI title availability:', err);
      }
    };
    void checkOpenAI();
    return () => {
      controller.abort();
      aiRequest.current = null;
    };
  }, [showEditModal, editingPhoto]);

  const createAlbum = async () => {
    if (isCreatingAlbum) return;
    setIsCreatingAlbum(true);
    try {
      await handleCreateAlbumSubmit();
    } finally {
      setIsCreatingAlbum(false);
    }
  };

  // Generate AI title for current photo
  const handleGenerateAITitle = async () => {
    const signal = aiRequest.current?.signal;
    if (!editingPhoto || generatingAITitle || !signal) return;
    
    setGeneratingAITitle(true);
    setAiTitleError(null);
    try {
      const album = editingPhoto.album;
      const filename = editingPhoto.id.split('/').pop();
      
      const res = await fetch(`${API_URL}/api/ai-titles/generate-single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ album, filename, language: i18n.language, dryRun: true }),
        signal,
        credentials: 'include',
      });
      
      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || t('albumsManager.failedToRetryAIGeneration'));
      }
      
      const data = await res.json();
      if (!signal.aborted && data.title) {
        setEditTitleValue(data.title);
      }
    } catch (err) {
      if (signal.aborted) return;
      error('Failed to generate AI title:', err);
      setAiTitleError(err instanceof Error ? err.message : t('common.unknownError'));
    } finally {
      if (!signal.aborted) setGeneratingAITitle(false);
    }
  };
  
  return (
    <>
      {/* Edit Photo/Video Title Modal */}
      {showEditModal && editingPhoto && createPortal(
        <ModalDialog title={t('albumsManager.editMetadata')} busy={isSaving} onClose={handleCloseEditModal} className="edit-modal" maxWidth={540}>
          <div className="edit-modal-body">
            {/* Only show thumbnail preview for photos, not videos */}
            {editingPhoto.media_type !== 'video' && (
              <div className="edit-modal-photo">
                <img
                  src={`${API_URL}${editingPhoto.thumbnail}?i=${cacheBustValue}`}
                  alt=""
                />
              </div>
            )}
            
            {/* Video Thumbnail Picker - show first for videos */}
            {editingPhoto.media_type === 'video' && (
              <VideoThumbnailPicker
                album={editingPhoto.album}
                filename={editingPhoto.id.split('/').pop() || editingPhoto.id}
                onThumbnailUpdated={() => {
                  // Match the exact resource without interpolating filenames into selectors.
                  const src = `${API_URL}${editingPhoto.thumbnail}`;
                  const timestamp = Date.now();
                  for (const img of document.querySelectorAll<HTMLImageElement>('.photos-modal img')) {
                    if (img.getAttribute('src')?.split('?')[0] === src) {
                      img.src = `${src}?i=${timestamp}`;
                    }
                  }
                }}
              />
            )}

            <div className="edit-modal-info" style={{ marginTop: '1rem' }}>
              <label htmlFor="album-photo-title" className="edit-modal-label">
                {t('albumsManager.titleLabel')}
              </label>
              <div style={{ position: 'relative', marginBottom: '1rem' }}>
                <input
                  type="text"
                  id="album-photo-title"
                  data-initial-focus
                  readOnly={generatingAITitle || isSaving}
                  value={editTitleValue}
                  onChange={(e) => setEditTitleValue(e.target.value)}
                  className="edit-modal-input"
                  placeholder={t('albumsManager.enterTitle')}
                  style={{ paddingRight: hasOpenAI ? '3rem' : undefined }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !generatingAITitle && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void saveMetadata();
                    }
                  }}
                />
                {hasOpenAI && (
                  <button
                    onClick={handleGenerateAITitle}
                    disabled={generatingAITitle || isSaving}
                    style={{
                      position: 'absolute',
                      right: '0.5rem',
                      top: '55%',
                      transform: 'translateY(-50%)',
                      background: 'transparent',
                      border: 'none',
                      cursor: generatingAITitle ? 'wait' : 'pointer',
                      color: generatingAITitle ? '#888' : '#4ade80',
                      padding: '0.5rem',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      transition: 'all 0.2s ease',
                      opacity: generatingAITitle ? 0.5 : 1,
                    }}
                    title={generatingAITitle ? t('albumsManager.generatingAITitle') : t('albumsManager.generateAITitle')}
                    type="button"
                  >
                    {generatingAITitle ? (
                      <div style={{
                        width: '18px',
                        height: '18px',
                        border: '1px solid transparent',
                        borderTopColor: '#888',
                        borderRadius: '50%',
                        animation: 'spin 0.8s linear infinite'
                      }} />
                    ) : (
                      <MagicWandIcon width="18" height="18" />
                    )}
                  </button>
                )}
              </div>
              {aiTitleError && (
                <p role="alert" style={{
                  color: '#ff9999',
                  fontSize: '0.875rem',
                  marginTop: '-0.5rem',
                  marginBottom: '1rem'
                }}>
                  {aiTitleError}
                </p>
              )}

              {saveFailed && <p role="alert">{t('general.failedToSave', { section: t('albumsManager.editMetadata') })}</p>}
              <label htmlFor="album-photo-description" className="edit-modal-label">
                {t('albumsManager.descriptionLabel')}
              </label>
              <textarea
                id="album-photo-description"
                readOnly={isSaving}
                value={editDescriptionValue}
                onChange={(e) => setEditDescriptionValue(e.target.value)}
                className="edit-modal-input"
                placeholder={t('albumsManager.enterDescription')}
                rows={3}
                style={{ resize: 'vertical', minHeight: '80px' }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !generatingAITitle && !e.nativeEvent.isComposing) {
                    void saveMetadata();
                  }
                }}
              />
            </div>
          </div>

          <div className="edit-modal-footer" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
            {onOpenMoveFromEdit && (
              <button
                onClick={onOpenMoveFromEdit}
                disabled={generatingAITitle || isSaving}
                className="btn-secondary"
                type="button"
                style={{
                  flex: '1 1 100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.5rem',
                }}
              >
                <FolderArrowIcon width="16" height="16" />
                {t('albumsManager.moveToAlbum')}
              </button>
            )}
            <button
              disabled={isSaving}
              onClick={handleCloseEditModal}
              className="btn-secondary"
              style={{ flex: 1 }}
            >
              {t('common.cancel')}
            </button>
            <button
              className="btn-primary"
              onClick={saveMetadata}
              disabled={generatingAITitle || isSaving}
              style={{ flex: 1 }}
            >
              {isSaving ? t('common.saving') : t('common.save')}
            </button>
          </div>
        </ModalDialog>,
        document.body
      )}

      {/* Move Photo to Album Modal */}
      {showMoveToAlbumModal && movePhotoAlbum && movePhotoFilename && setShowMoveToAlbumModal && handleMovePhotoToAlbum && createPortal(
        <MoveToAlbumModal
          photoTitle={movePhotoTitle || ''}
          filename={movePhotoFilename}
          currentAlbum={movePhotoAlbum}
          albums={localAlbums}
          onClose={() => !isMovingPhoto && setShowMoveToAlbumModal(false)}
          onMoveToAlbum={handleMovePhotoToAlbum}
          isMoving={isMovingPhoto}
        />,
        document.body
      )}

      {/* New Folder Modal */}
      {showFolderModal && createPortal(
        <ModalDialog
          title={t('albumsManager.createFolder')}
          busy={folderManagement.isCreatingFolder} onClose={() => {
            setShowFolderModal(false);
            setFolderModalError('');
          }} className="edit-modal" maxWidth={540}>
          <div className="edit-modal-body">
            <div className="edit-modal-info" style={{ width: '100%', marginTop: '1rem' }}>
              <label htmlFor="folder-name" className="edit-modal-label">{t('albumsManager.folderName')}</label>
              <input
                type="text"
                id="folder-name"
                value={folderManagement.newFolderName}
                onChange={(e) => folderManagement.setNewFolderName(e.target.value)}
                className="edit-modal-input"
                placeholder={t('albumsManager.folderNamePlaceholder')}
                data-initial-focus
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !folderManagement.isCreatingFolder && !e.nativeEvent.isComposing) {
                    folderManagement.handleCreateFolder();
                  }
                }}
              />
              {folderModalError && (
                <p role="alert" style={{ color: '#ff9999', fontSize: '0.9rem', marginTop: '0.5rem' }}>
                  {folderModalError}
                </p>
              )}
              <p style={{ color: '#888', fontSize: '0.9rem', marginTop: '0.5rem' }}>
                {t('albumsManager.foldersHelpOrganize')}
              </p>
            </div>
          </div>

          <div className="edit-modal-footer">
            <button
              onClick={() => {
                setShowFolderModal(false);
                setFolderModalError('');
              }}
              className="btn-secondary"
              disabled={folderManagement.isCreatingFolder}
            >
              {t('common.cancel')}
            </button>
            <button
              onClick={folderManagement.handleCreateFolder}
              className="btn-primary"
              disabled={folderManagement.isCreatingFolder}
            >
              {folderManagement.isCreatingFolder ? t('common.creating') : t('albumsManager.createFolder')}
            </button>
          </div>
        </ModalDialog>,
        document.body
      )}

      {showFolderDeleteModal && folderToDelete && createPortal(
        <DeleteFolderDialog
          key={folderToDelete.name}
          folder={folderToDelete}
          onClose={() => setShowFolderDeleteModal(false)}
          onConfirm={handleDeleteFolderWithAlbums}
        />,
        document.body
      )}

      {/* New Album Modal */}
      {showNewAlbumModal && createPortal(
        <ModalDialog title={t('albumsManager.createAlbum')} busy={isCreatingAlbum} onClose={() => setShowNewAlbumModal(false)} className="edit-modal" maxWidth={540}>
          <div className="edit-modal-body">
            <div className="edit-modal-info" style={{ width: '100%', marginTop: '1rem' }}>
              {newAlbumFileCount > 0 && <p>{t('albumsManager.upload')} · {newAlbumFileCount}</p>}
              <label htmlFor="new-album-name" className="edit-modal-label">{t('albumsManager.albumName')}</label>
              <input
                type="text"
                id="new-album-name"
                disabled={isCreatingAlbum}
                value={newAlbumNameInput}
                onChange={(e) => setNewAlbumNameInput(e.target.value)}
                className="edit-modal-input"
                placeholder={t('albumsManager.albumNamePlaceholder')}
                data-initial-focus
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    void createAlbum();
                  }
                }}
              />
              {newAlbumModalError && newAlbumModalError === 'HOMEPAGE_RESERVED' ? (
                <div style={{
                  marginTop: '1rem',
                  padding: '1rem',
                  background: 'rgba(59, 130, 246, 0.1)',
                  border: '1px solid rgba(59, 130, 246, 0.3)',
                  borderRadius: '8px'
                }}>
                  <p style={{ color: '#60a5fa', fontSize: '0.95rem', margin: '0 0 0.75rem 0', fontWeight: 500 }}>
                    {t('albumsManager.homepageReservedMessage')}
                  </p>
                  <p style={{ color: '#ccc', fontSize: '0.9rem', margin: '0 0 0.75rem 0', lineHeight: '1.5' }}>
                    <Trans i18nKey="albumsManager.homepageReservedInstructions" />
                  </p>
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.75rem',
                    padding: '0.75rem',
                    background: 'rgba(255, 255, 255, 0.05)',
                    borderRadius: '6px',
                    border: '1px solid rgba(255, 255, 255, 0.1)'
                  }}>
                    <span style={{ color: '#aaa', fontSize: '0.9rem' }}>{t('albumsManager.showOnHomepage')}</span>
                    <div style={{
                      position: 'relative',
                      width: '44px',
                      height: '24px',
                      background: '#4ade80',
                      borderRadius: '12px',
                      boxShadow: 'inset 0 2px 4px rgba(0,0,0,0.2)'
                    }}>
                      <div style={{
                        position: 'absolute',
                        top: '2px',
                        right: '2px',
                        width: '20px',
                        height: '20px',
                        background: '#fff',
                        borderRadius: '50%',
                        boxShadow: '0 2px 4px rgba(0,0,0,0.3)'
                      }} />
                    </div>
                  </div>
                </div>
              ) : newAlbumModalError ? (
                <p role="alert" style={{ color: '#ff9999', fontSize: '0.9rem', marginTop: '0.5rem' }}>
                  {newAlbumModalError}
                </p>
              ) : null}
              {!newAlbumModalError && (
                <p style={{ color: '#888', fontSize: '0.9rem', marginTop: '0.5rem' }}>
                  {t('albumsManager.albumNameRules')}
                </p>
              )}

              {(() => {
                // If creating in uncategorized (no folder), show the publish toggle
                if (targetFolderId === null) {
                  return (
                    <div style={{ marginTop: '1rem' }}>
                      <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          disabled={isCreatingAlbum}
                          checked={newAlbumPublished}
                          onChange={(e) => setNewAlbumPublished(e.target.checked)}
                          style={{
                            marginRight: '0.75rem',
                            width: '18px',
                            height: '18px',
                            cursor: 'pointer'
                          }}
                        />
                        <span style={{ color: '#fff', fontSize: '1rem' }}>{t('albumsManager.publishAlbumImmediately')}</span>
                      </label>
                      <p style={{ color: '#aaa', fontSize: '0.875rem', marginTop: '0.375rem', marginLeft: '1.875rem' }}>
                        {t('albumsManager.publishedAlbumsVisible')}
                      </p>
                    </div>
                  );
                }
                
                // If creating in a folder, check if folder is published
                const targetFolder = localFolders.find(f => f.id === targetFolderId);
                if (targetFolder && targetFolder.published) {
                  // Published folder - show green informational text (localized below)
                  return (
                    <div style={{
                      marginTop: '1rem',
                      padding: '0.75rem 1rem',
                      background: 'rgba(34, 197, 94, 0.1)',
                      border: '1px solid rgba(34, 197, 94, 0.3)',
                      borderRadius: '6px'
                    }}>
                      <p style={{ color: '#4ade80', fontSize: '0.9rem', margin: 0 }}>
                        {t('albumsManager.albumWillBePublished')}
                      </p>
                      <p style={{ color: '#aaa', fontSize: '0.85rem', marginTop: '0.25rem', marginBottom: 0 }}>
                        {t('albumsManager.albumsInPublishedFolders')}
                      </p>
                    </div>
                  );
                } else if (targetFolder && !targetFolder.published) {
                  // Unpublished folder - show lock informational text
                  return (
                    <div style={{
                      marginTop: '1rem',
                      padding: '0.75rem 1rem',
                      background: 'rgba(255, 180, 0, 0.1)',
                      border: '1px solid rgba(255, 180, 0, 0.3)',
                      borderRadius: '6px'
                    }}>
                      <p style={{ color: '#ffb400', fontSize: '0.9rem', margin: 0 }}>
                        {t('albumsManager.albumWillBePrivate')}
                      </p>
                      <p style={{ color: '#aaa', fontSize: '0.85rem', marginTop: '0.25rem', marginBottom: 0 }}>
                        {t('albumsManager.albumsInUnpublishedFolders')}
                      </p>
                    </div>
                  );
                }

                return null;
              })()}
            </div>
          </div>

          <div className="edit-modal-footer">
            <button
              disabled={isCreatingAlbum}
              onClick={() => setShowNewAlbumModal(false)}
              className="btn-secondary"
            >
              {t('common.cancel')}
            </button>
            <button
              disabled={isCreatingAlbum}
              onClick={createAlbum}
              className="btn-primary"
            >
              {isCreatingAlbum ? t('common.creating') : t('albumsManager.createAlbum')}
            </button>
          </div>
        </ModalDialog>,
        document.body
      )}

      {/* Share Modal */}
      {showShareModal && shareAlbumName && (
        <ShareModal
          album={shareAlbumName}
          onClose={() => setShowShareModal(false)}
        />
      )}

      {/* Move to Folder Modal */}
      {showMoveToFolderModal && moveToFolderAlbumName && (
        <MoveToFolderModal
          albumName={moveToFolderAlbumName}
          folders={localFolders}
          currentFolderId={localAlbums.find(a => a.name === moveToFolderAlbumName)?.folder_id}
          onClose={() => setShowMoveToFolderModal(false)}
          onMoveToFolder={handleMoveToFolder}
        />
      )}

      {/* Generic Confirmation Modal */}
      {showConfirmModal && confirmConfig && (
        <ModalDialog title={confirmConfig.photo
                ? (confirmConfig.confirmText === t('albumsManager.deleteVideo')
                    ? t('albumsManager.deleteVideoQuestion') 
                    : t('albumsManager.deletePhotoQuestion'))
                : t('albumsManager.confirmAction')} onClose={() => setShowConfirmModal(false)} className="edit-modal confirm-modal" maxWidth={540}>
          <div className="edit-modal-body">
            <div className="edit-modal-info" style={{ width: '100%', marginTop: '1rem' }}>
              {confirmConfig.photo ? (
                <div style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center'
                }}>
                  <div className="edit-modal-photo">
                    <img
                      src={`${API_URL}${confirmConfig.photo.thumbnail}?i=${cacheBustValue}`}
                      alt=""
                    />
                  </div>
                  <p>{confirmConfig.photo.title || confirmConfig.photo.filename}</p>
                  <small>{t('common.actionCannotBeUndone')}</small>
                </div>
              ) : (
                <p style={{ color: '#ccc', margin: 0 }}>{confirmConfig.message}</p>
              )}
            </div>
          </div>

          <div className="edit-modal-footer">
            <button
              onClick={() => setShowConfirmModal(false)}
              className="btn-secondary"
              style={{ flex: 1 }}
            >
              {t('common.cancel')}
            </button>
            <button
              onClick={() => {
                confirmConfig.onConfirm();
                setShowConfirmModal(false);
              }}
              className={confirmConfig.isDanger ? 'btn-danger' : 'btn-primary'}
              style={{ flex: 1 }}
            >
              {confirmConfig.confirmText || t('albumsManager.confirmAction')}
            </button>
          </div>
        </ModalDialog>
      )}
    </>
  );
};

export default ModalsCollection;

