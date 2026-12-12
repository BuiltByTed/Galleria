import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { API_URL } from '../../../../config';
import { useSSEToaster } from '../../../../contexts/SSEToasterContext';
import {
  trackAITitleGenerationStarted, trackAITitleGenerationStopped,
  trackImageOptimizationStarted, trackImageOptimizationStopped,
} from '../../../../utils/analytics';
import type { SectionProps } from '../types';

const paths = {
  title: 'ai-titles',
  image: 'image-optimization',
  video: 'video-optimization',
};
type Kind = keyof typeof paths;
export type Action = 'missing' | 'all' | 'playlists';

export function jobPath(kind: Kind, action: Action, reconnect: boolean) {
  const operation = kind === 'title' ? 'generate' : kind === 'image' ? 'optimize'
    : action === 'playlists' ? 'regenerate' : 'reprocess';
  const query = reconnect ? '?reconnect=true' : kind === 'title' ? `?forceRegenerate=${action === 'all'}` : '';
  return `${API_URL}/api/${paths[kind]}/${operation}${query}`;
}

// Our server writes one data line per event. Bytes may split at any point,
// including inside a UTF-8 character, a JSON payload or the terminal marker.
export async function* mediaEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('data: ')) yield line.slice(6);
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
}

export function useMediaJobs(kind: Kind, setMessage: SectionProps['setMessage']) {
  const { t } = useTranslation();
  const toaster = useSSEToaster();
  const titles = kind === 'title';
  const base = `${API_URL}/api/${paths[kind]}`;
  const active = titles ? toaster.titlesAbortController : toaster.optimizationAbortController;
  const setOutput = titles ? toaster.setTitlesOutput : toaster.setOptimizationLogs;
  const setRunning = titles ? toaster.setGeneratingTitles : toaster.setIsOptimizationRunning;
  const setProgress = titles ? toaster.setTitlesProgress : toaster.setOptimizationProgress;
  const setStop = titles ? toaster.setStopTitlesHandler : toaster.setStopOptimizationHandler;
  const running = titles ? toaster.generatingTitles : toaster.isOptimizationRunning && toaster.optimizationKind === kind;
  const stop = titles ? toaster.stopTitlesHandler : toaster.stopOptimizationHandler;
  const busy = toaster.generatingTitles || toaster.isOptimizationRunning;

  async function run(action: Action, reconnect = false) {
    if (toaster.titlesAbortController.current || toaster.optimizationAbortController.current) return;
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    setOutput([]);
    setProgress(0);
    if (titles) toaster.setTitlesWaiting(null);
    else toaster.setOptimizationKind(kind);
    toaster.setOptimizationComplete(false);
    toaster.resetToasterState();

    let stopping = false;
    setStop(() => async () => {
      if (stopping || active.current !== controller) return;
      stopping = true;
      try {
        const response = await fetch(`${base}/stop`, {
          method: 'POST', credentials: 'include', signal: controller.signal,
        });
        if (!response.ok || !(await response.json()).success) throw new Error();
        if (titles) trackAITitleGenerationStopped(true);
        if (kind === 'image') trackImageOptimizationStopped(true);
        controller.abort();
      } catch {
        if (active.current === controller && !controller.signal.aborted) {
          setMessage({ type: 'error', text: t('common.networkError') });
          stopping = false;
        }
      }
    });

    try {
      const response = await fetch(jobPath(kind, action, reconnect), {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
        ...(kind === 'image' && !reconnect ? {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: action === 'all' }),
        } : {}),
      });
      // A running job may have ended between checking its status and connecting.
      if (reconnect && response.status === 409) return;
      if (!response.ok || !response.body) throw new Error();
      if (!reconnect) {
        if (titles) trackAITitleGenerationStarted(action === 'all');
        if (kind === 'image') trackImageOptimizationStarted('all');
      }

      for await (const line of mediaEvents(response.body)) {
        if (controller.signal.aborted || active.current !== controller) return;
        if (titles && line === '__COMPLETE__') {
          setMessage({ type: 'success', text: t('notifications.backend.aiTitlesComplete') });
          return;
        }
        if (titles && line.startsWith('__ERROR__')) {
          if (!stopping) setMessage({ type: 'error', text: line.slice(9).trim() || t('notifications.backend.aiTitlesFailed') });
          return;
        }
        if (titles && line.startsWith('TITLE_UPDATE:')) {
          try {
            const { album, filename, title } = JSON.parse(line.slice(13));
            if ([album, filename, title].every(value => typeof value === 'string')) {
              toaster.addTitleUpdate(album, filename, title);
            }
          } catch {
            // A malformed update cannot be applied. Keep receiving future events.
          }
          continue;
        }

        let data;
        try {
          data = JSON.parse(line);
        } catch {
          setOutput(previous => [...previous, line]);
          continue;
        }
        if (data?.type === 'progress') {
          setProgress(data.percent);
          if (titles) toaster.setTitlesWaiting(null);
        } else if (titles && data?.type === 'waiting') {
          toaster.setTitlesWaiting(data.seconds);
          continue;
        }
        const message = typeof data?.message === 'string' ? data.message : line;
        setOutput(previous => [...previous, message]);
        if (data?.type === 'complete' || data?.type === 'error') {
          const success = data.type === 'complete' && data.exitCode === 0;
          if (!titles) toaster.setOptimizationComplete(success);
          if (stopping) return;
          setMessage({
            type: success ? 'success' : 'error',
            text: kind === 'image' && data.type === 'complete'
              ? t(success ? 'notifications.backend.imageOptimizationComplete' : 'notifications.backend.imageOptimizationFailed')
              : message,
          });
          return;
        }
      }
      // EOF without a terminal event is an interrupted stream.
      throw new Error();
    } catch {
      if (!controller.signal.aborted) setMessage({ type: 'error', text: t('common.networkError') });
    } finally {
      if (active.current === controller) {
        active.current = null;
        setRunning(false);
        setStop(null);
        if (titles) toaster.setTitlesWaiting(null);
      }
    }
  }

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    fetch(`${base}/status`, { credentials: 'include', signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const data = await response.json();
        if (data.running && !data.isComplete && !controller.signal.aborted) {
          // The reattached stream replays the server's retained output once.
          run(data.operation === 'regenerate' ? 'playlists' : 'all', true);
        }
      })
      .catch(() => { /* A failed status probe must never start a replacement job. */ });
    // Only cancel the status probe. A started stream belongs to the global toaster across navigation.
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);

  return { run, running, busy, stop };
}
