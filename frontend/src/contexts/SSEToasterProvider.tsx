import { useState, useRef, ReactNode, useEffect, useMemo, useCallback } from 'react';
import { SSEToasterContext } from './SSEToasterContext';

// Only recent output is visible. A multi-hour job can otherwise retain
// hundreds of thousands of lines and copy the whole array on each update.
function useLogTail() {
  const [lines, setLines] = useState<string[]>([]);
  const update = useCallback((next: string[] | ((prev: string[]) => string[])) => {
    setLines(previous => {
      const result = typeof next === 'function' ? next(previous) : next;
      return result.length > 500 ? result.slice(-500) : result;
    });
  }, []);
  return [lines, update] as const;
}

export function SSEToasterProvider({ children }: { children: ReactNode }) {
  // Titles job state
  const [generatingTitles, setGeneratingTitles] = useState(false);
  const [titlesOutput, setTitlesOutput] = useLogTail();
  const [titlesProgress, setTitlesProgress] = useState(0);
  const [titlesWaiting, setTitlesWaiting] = useState<number | null>(null);
  const titlesAbortController = useRef<AbortController | null>(null);

  // Optimization job state
  const [optimizationKind, setOptimizationKind] = useState<'image' | 'video'>('image');
  const [isOptimizationRunning, setIsOptimizationRunning] = useState(false);
  const [optimizationLogs, setOptimizationLogs] = useLogTail();
  const [optimizationProgress, setOptimizationProgress] = useState(0);
  const [optimizationComplete, setOptimizationComplete] = useState(false);
  const optimizationAbortController = useRef<AbortController | null>(null);

  // Upload job state
  const [isUploading, setIsUploading] = useState(false);
  const [uploadAlbum, setUploadAlbum] = useState('');
  const [uploadCompleted, setUploadCompleted] = useState(0);
  const [uploadTotal, setUploadTotal] = useState(0);

  const [panelKey, setPanelKey] = useState(0);

  // Stop handlers (set by ConfigManager when mounted)
  const [stopTitlesHandler, setStopTitlesHandler] = useState<(() => void) | null>(null);
  const [stopOptimizationHandler, setStopOptimizationHandler] = useState<(() => void) | null>(null);

  // A callback passed to a React state setter is *invoked* as an updater.
  // A ref keeps even long-running streams subscribed to the latest consumer.
  type TitleListener = (album: string, filename: string, title: string) => void;
  const titleListener = useRef<TitleListener | null>(null);
  const setOnTitleUpdate = useCallback((listener: TitleListener | null) => {
    titleListener.current = listener;
  }, []);
  const titleUpdatesBuffer = useRef(new Map<string, Record<string, string>>());
  const addTitleUpdate = useCallback((album: string, filename: string, title: string) => {
    const updates = titleUpdatesBuffer.current.get(album) ?? Object.create(null);
    updates[filename] = title;
    titleUpdatesBuffer.current.set(album, updates);
    titleListener.current?.(album, filename, title);
  }, []);

  const getBufferedUpdates = useCallback((album: string): Record<string, string> => {
    const updates = titleUpdatesBuffer.current.get(album) ?? Object.create(null);
    titleUpdatesBuffer.current.delete(album);
    return updates;
  }, []);

  const resetToasterState = useCallback(() => setPanelKey(key => key + 1), []);

  // The provider stays mounted across navigation. Don't let another account
  // inherit an open stream, private filenames or buffered title updates.
  useEffect(() => {
    const clearJobs = () => {
      titlesAbortController.current?.abort();
      optimizationAbortController.current?.abort();
      titleUpdatesBuffer.current.clear();
      setTitlesOutput([]);
      setOptimizationLogs([]);
      setUploadAlbum('');
      setGeneratingTitles(false);
      setOptimizationKind('image');
      setIsOptimizationRunning(false);
      setIsUploading(false);
      setStopTitlesHandler(null);
      setStopOptimizationHandler(null);
      resetToasterState();
    };
    window.addEventListener('user-logged-out', clearJobs);
    return () => window.removeEventListener('user-logged-out', clearJobs);
  }, [resetToasterState, setTitlesOutput, setOptimizationLogs]);

  const value = useMemo(() => ({
    generatingTitles,
    setGeneratingTitles,
    titlesOutput,
    setTitlesOutput,
    titlesProgress,
    setTitlesProgress,
    titlesWaiting,
    setTitlesWaiting,
    titlesAbortController,
    optimizationKind,
    setOptimizationKind,
    isOptimizationRunning,
    setIsOptimizationRunning,
    optimizationLogs,
    setOptimizationLogs,
    optimizationProgress,
    setOptimizationProgress,
    optimizationComplete,
    setOptimizationComplete,
    optimizationAbortController,
    isUploading,
    setIsUploading,
    uploadAlbum,
    setUploadAlbum,
    uploadCompleted,
    setUploadCompleted,
    uploadTotal,
    setUploadTotal,
    panelKey,
    stopTitlesHandler,
    setStopTitlesHandler,
    stopOptimizationHandler,
    setStopOptimizationHandler,
    setOnTitleUpdate,
    addTitleUpdate,
    getBufferedUpdates,
    resetToasterState,
  }), [
    setTitlesOutput,
    setOptimizationLogs,
    setOnTitleUpdate,
    generatingTitles,
    titlesOutput,
    titlesProgress,
    titlesWaiting,
    titlesAbortController,
    optimizationKind,
    isOptimizationRunning,
    optimizationLogs,
    optimizationProgress,
    optimizationComplete,
    optimizationAbortController,
    isUploading,
    uploadAlbum,
    uploadCompleted,
    uploadTotal,
    panelKey,
    stopTitlesHandler,
    stopOptimizationHandler,
    addTitleUpdate,
    getBufferedUpdates,
    resetToasterState,
  ]);

  return (
    <SSEToasterContext.Provider value={value}>
      {children}
    </SSEToasterContext.Provider>
  );
}
