/// <reference types="vite/client" />

interface Window {
  __GALLERIA_ANALYTICS_ENABLED__?: boolean;
  handleRateLimit?: () => void;
  __pendingServiceWorkerUpdate?: boolean;
}
