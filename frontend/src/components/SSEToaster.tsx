import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useSSEToaster } from '../contexts/SSEToasterContext';
import { StopIcon, FullscreenIcon, ChevronDownIcon, ChevronUpIcon } from './icons';
import './SSEToaster.css';

type Job = 'upload' | 'titles' | 'optimization';

export default function SSEToaster() {
  const { isUploading, generatingTitles, isOptimizationRunning, panelKey } = useSSEToaster();
  const jobs: Job[] = [];
  if (isUploading) jobs.push('upload');
  if (generatingTitles) jobs.push('titles');
  if (isOptimizationRunning) jobs.push('optimization');
  return jobs.length ? <ProgressPanel jobs={jobs} key={panelKey} /> : null;
}

function ProgressPanel({ jobs }: { jobs: Job[] }) {
  const { t } = useTranslation();
  const {
    titlesOutput, titlesProgress, titlesWaiting, optimizationKind,
    optimizationProgress, optimizationLogs, uploadAlbum, uploadTotal,
    uploadCompleted, stopTitlesHandler, stopOptimizationHandler,
  } = useSSEToaster();
  const [selected, setSelected] = useState<Job>(jobs[0]);
  const [collapsed, setCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [corner, setCorner] = useState('bottom-left');
  const panel = useRef<HTMLElement>(null);
  const output = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const current = jobs.includes(selected) ? selected : jobs[0];
  const labels = {
    upload: t('sse.uploadingTo', { album: uploadAlbum }),
    titles: t('sse.titleGeneration'),
    optimization: optimizationKind === 'video'
      ? t('advancedSettings.regenerationControls.videoOptimization') : t('sse.imageOptimization'),
  };
  const stop = current === 'upload' ? null :
    current === 'titles' ? stopTitlesHandler : stopOptimizationHandler;
  const progress = current === 'upload' ? (uploadTotal ? uploadCompleted * 100 / uploadTotal : 0) :
    current === 'titles' ? titlesProgress : optimizationProgress;
  const percent = Number.isFinite(progress) ? Math.min(100, Math.max(0, Math.round(progress))) : 0;
  const lines = current === 'titles' ? titlesOutput : optimizationLogs;

  // Keep a user's position while reading old logs, even as new messages arrive.
  useLayoutEffect(() => {
    follow.current = true;
  }, [current, collapsed]);
  useLayoutEffect(() => {
    const element = output.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [lines, collapsed, maximized, current]);

  useEffect(() => {
    if (!maximized) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const restore = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMaximized(false);
    };
    document.addEventListener('keydown', restore);
    return () => {
      document.removeEventListener('keydown', restore);
      document.body.style.overflow = previous;
    };
  }, [maximized]);

  function startDrag(event: PointerEvent) {
    if (maximized || event.button !== 0 || window.innerWidth <= 768) return;
    if ((event.target as Element).closest('button, select')) return;
    drag.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent) {
    if (!drag.current || !panel.current) return;
    const { x, y } = drag.current;
    panel.current.style.transform = `translate(${event.clientX - x}px, ${event.clientY - y}px)`;
  }

  function endDrag() {
    if (!drag.current || !panel.current) return;
    const rect = panel.current.getBoundingClientRect();
    const horizontal = rect.left + rect.width / 2 < window.innerWidth / 2 ? 'left' : 'right';
    const vertical = rect.top + rect.height / 2 < window.innerHeight / 2 ? 'top' : 'bottom';
    setCorner(`${vertical}-${horizontal}`);
    drag.current = null;
    panel.current.style.transform = '';
  }

  return (
    <aside
      ref={panel}
      className={`sse-toaster ${corner}${maximized ? ' maximized' : ''}`}
      aria-label={labels[current]}
    >
      <div className="sse-toaster-header"
        onPointerDown={startDrag}
        onPointerMove={move}
        onLostPointerCapture={endDrag}
      >
        <div className="sse-toaster-title">
          <span className="sse-toaster-label" title={labels[current]}>{labels[current]}</span>
          <span className="sse-toaster-progress">
            {current === 'upload' ? `${uploadCompleted}/${uploadTotal}` : `${percent}%`}
          </span>
        </div>
        <div className="sse-toaster-actions">
          {stop && (
            <button
              type="button"
              className="sse-toaster-stop-btn"
              onClick={() => stop()}
              title={t('common.stop')}
              aria-label={t('common.stop')}
            >
              <StopIcon />
            </button>
          )}
          <button
            type="button"
            onClick={() => { setCollapsed(false); setMaximized(!maximized); }}
            title={maximized ? t('common.restore') : t('common.maximize')}
            aria-label={maximized ? t('common.restore') : t('common.maximize')}
          >
            <FullscreenIcon width={18} height={18} isExit={maximized} />
          </button>
          <button
            type="button"
            onClick={() => { setMaximized(false); setCollapsed(!collapsed); }}
            aria-expanded={!collapsed}
            title={collapsed ? t('common.expand') : t('common.collapse')}
            aria-label={collapsed ? t('common.expand') : t('common.collapse')}
          >
            {collapsed ? <ChevronUpIcon /> : <ChevronDownIcon />}
          </button>
        </div>
      </div>
      <progress aria-label={labels[current]} value={percent} max={100} />
      {!collapsed && (
        <>
          {jobs.length > 1 && (
            <div className="sse-jobs">
              {jobs.map(job => (
                <button type="button" key={job} aria-pressed={current === job} onClick={() => setSelected(job)}>
                  {labels[job]}
                </button>
              ))}
            </div>
          )}
          <div
            className="sse-toaster-output"
            ref={output}
            tabIndex={0}
            onScroll={event => {
              const el = event.currentTarget;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
            }}
          >
            {current === 'upload' ? (
              <p>{uploadTotal && uploadCompleted === uploadTotal
                ? t('sse.completingUpload')
                : t('sse.uploadingProgress', { completed: uploadCompleted, total: uploadTotal })}</p>
            ) : (
              <>
                {lines.map((line, index) => <div key={index}>{line}</div>)}
                {current === 'titles' ? (
                  <p>{titlesWaiting === null ? t('sse.generatingTitle') : `${t('sse.queued')} · ${titlesWaiting}s`}</p>
                ) : <p>{t('sse.optimizingWithProgress', { progress: percent })}</p>}
              </>
            )}
          </div>
        </>
      )}
    </aside>
  );
}
