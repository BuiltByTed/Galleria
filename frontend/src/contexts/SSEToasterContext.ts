import { createContext, useContext } from 'react';

interface SSEToasterContextType {
  // Titles job state
  generatingTitles: boolean;
  setGeneratingTitles: (value: boolean) => void;
  titlesOutput: string[];
  setTitlesOutput: (value: string[] | ((prev: string[]) => string[])) => void;
  titlesProgress: number;
  setTitlesProgress: (value: number) => void;
  titlesWaiting: number | null;
  setTitlesWaiting: (value: number | null) => void;
  titlesAbortController: React.MutableRefObject<AbortController | null>;

  // Optimization job state
  optimizationKind: 'image' | 'video';
  setOptimizationKind: (kind: 'image' | 'video') => void;
  isOptimizationRunning: boolean;
  setIsOptimizationRunning: (value: boolean) => void;
  optimizationLogs: string[];
  setOptimizationLogs: (value: string[] | ((prev: string[]) => string[])) => void;
  optimizationProgress: number;
  setOptimizationProgress: (value: number) => void;
  optimizationComplete: boolean;
  setOptimizationComplete: (value: boolean) => void;
  optimizationAbortController: React.MutableRefObject<AbortController | null>;

  // Upload job state
  isUploading: boolean;
  setIsUploading: (value: boolean) => void;
  uploadAlbum: string;
  setUploadAlbum: (value: string) => void;
  uploadCompleted: number;
  setUploadCompleted: (value: number) => void;
  uploadTotal: number;
  setUploadTotal: (value: number) => void;

  panelKey: number;

  // Stop handlers (provided by ConfigManager when mounted)
  stopTitlesHandler: (() => void) | null;
  setStopTitlesHandler: React.Dispatch<React.SetStateAction<(() => void) | null>>;
  stopOptimizationHandler: (() => void) | null;
  setStopOptimizationHandler: React.Dispatch<React.SetStateAction<(() => void) | null>>;

  // Title update callback (provided by AlbumsManager when mounted)
  setOnTitleUpdate: (handler: ((album: string, filename: string, title: string) => void) | null) => void;
  addTitleUpdate: (album: string, filename: string, title: string) => void;
  getBufferedUpdates: (album: string) => Record<string, string>;

  // Helper methods
  resetToasterState: () => void;
}

export const SSEToasterContext = createContext<SSEToasterContextType | undefined>(undefined);

export function useSSEToaster() {
  const context = useContext(SSEToasterContext);
  if (context === undefined) {
    throw new Error('useSSEToaster must be used within a SSEToasterProvider');
  }
  return context;
}
