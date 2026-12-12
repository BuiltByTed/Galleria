/**
 * Top Pictures by View Duration Table Component
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../config';
import { formatNumber } from '../../../utils/formatters';
import { formatDurationDetailed, normalizeAlbumName } from '../../../utils/metricsHelpers';
import { SkeletonTable } from './SkeletonLoader';

interface Picture {
  photo_id: string;
  total_duration: number;
  avg_duration: number;
  views: number;
}

interface PicturesTableProps {
  pictures: Picture[];
  expandedRows: Set<number>;
  isExpanded: boolean;
  loading?: boolean;
  onToggleRow: (index: number) => void;
  onToggleTable: () => void;
}

const PicturesTable: React.FC<PicturesTableProps> = ({
  pictures,
  expandedRows,
  isExpanded,
  loading,
  onToggleRow,
  onToggleTable,
}) => {
  const { t } = useTranslation();
  const [legacyIds, setLegacyIds] = React.useState<Set<string>>(() => new Set());
  
  if (loading) {
    return <SkeletonTable rows={5} />;
  }
  
  if (!pictures || pictures.length === 0) {
    return <div className="no-data">{t('metrics.picturesTable.noData')}</div>;
  }

  return (
    <>
      <div className={`metrics-table-container ${isExpanded ? 'expanded' : ''}`}>
        <div className="metrics-table" data-table-name="pictures">
          <table>
            <thead>
              <tr>
                <th>{t('metrics.picturesTable.thumbnail')}</th>
                <th className="text-right">{t('metrics.picturesTable.totalTime')}</th>
                <th className="text-right">{t('metrics.picturesTable.avgTime')}</th>
                <th className="text-right">{t('metrics.picturesTable.views')}</th>
              </tr>
            </thead>
            <tbody>
              {(isExpanded ? pictures : pictures.slice(0, 5)).map((picture, index) => {
                // Analytics IDs are untrusted and album paths are case-sensitive.
                const parts = typeof picture.photo_id === 'string' ? picture.photo_id.split('/') : [];
                const [originalAlbum, photoName] = parts;
                // Old analytics lowercase some album IDs. Only use the old map
                // if the exact, case-sensitive thumbnail actually failed.
                const legacyAlbum = originalAlbum && normalizeAlbumName(originalAlbum);
                const albumName = legacyIds.has(picture.photo_id) ? legacyAlbum : originalAlbum;
                const valid = parts.length === 2 && parts.every(part =>
                  part && part !== '.' && part !== '..' && !/[\\\p{Cc}\p{Cs}]/u.test(part)
                );
                const photoUrl = valid ? `/album/${encodeURIComponent(albumName)}?photo=${encodeURIComponent(photoName)}` : null;
                const thumbnailUrl = valid
                  ? `${API_URL}/optimized/thumbnail/${encodeURIComponent(albumName)}/${encodeURIComponent(photoName)}`
                  : null;
                const expanded = expandedRows.has(index);
                
                return (
                  <React.Fragment key={index}>
                    <tr 
                      className={`clickable-row ${expanded ? 'expanded-row' : ''}`}
                      onClick={() => onToggleRow(index)}
                      style={{ cursor: 'pointer' }}
                    >
                      <td className="photo-thumbnail-cell">
                        <button type="button" className="metric-row-toggle" aria-expanded={expanded}>
                          {thumbnailUrl ? (
                            <span className="photo-thumbnail-wrapper">
                              <img
                                loading="lazy"
                                src={thumbnailUrl}
                                alt={photoName}
                                className="photo-thumbnail-small"
                                onError={() => {
                                  if (legacyAlbum !== albumName) {
                                    setLegacyIds(previous => new Set(previous).add(picture.photo_id));
                                  }
                                }}
                              />
                              <span className="photo-thumbnail-preview">
                                <img loading="lazy" src={thumbnailUrl} alt="" />
                              </span>
                            </span>
                          ) : t('common.unknown')}
                        </button>
                      </td>
                      <td className="text-right">{formatDurationDetailed(picture.total_duration)}</td>
                      <td className="text-right">{formatDurationDetailed(picture.avg_duration)}</td>
                      <td className="text-right">{formatNumber(picture.views)}</td>
                    </tr>
                    {expanded && (
                      <tr className="expanded-content-row">
                        <td colSpan={4}>
                          <div className="expanded-content">
                            <div className="expanded-detail">
                              <strong>{t('metrics.picturesTable.photoId')}:</strong> {picture.photo_id}
                            </div>
                            <div className="expanded-detail">
                              <strong>{t('metrics.picturesTable.album')}:</strong> {albumName}
                            </div>
                            <div className="expanded-detail">
                              <strong>{t('metrics.picturesTable.fileName')}:</strong> {photoName}
                            </div>
                            {photoUrl && <div className="expanded-actions">
                              <a 
                                href={photoUrl} 
                                className="view-photo-btn"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {t('metrics.picturesTable.viewPhoto')}
                              </a>
                            </div>}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      {pictures.length > 5 && <button
        type="button"
        aria-expanded={isExpanded}
        className="view-more-btn"
        onClick={onToggleTable}
      >
        {isExpanded ? t('metrics.viewLess') : t('metrics.viewMore')}
      </button>}
    </>
  );
};

export default PicturesTable;

