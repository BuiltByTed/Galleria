/** Small, non-blocking notifications for actions outside the SSE queue. */
export function showToast(message: string, type: 'info' | 'success' | 'error' = 'info', duration = 3000) {
  let container = document.getElementById('analytics-toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'analytics-toast-container';
    container.style.cssText = `
      position: fixed;
      bottom: max(1rem, env(safe-area-inset-bottom));
      right: 1rem;
      z-index: 10000;
      display: grid;
      gap: .625rem;
      max-width: min(22rem, 100vw - 2rem);
      pointer-events: none;
    `;
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  toast.style.cssText = `
    background: ${type === 'error' ? '#a0242f' : type === 'success' ? '#176037' : '#2359aa'};
    color: white;
    padding: .75rem 1rem;
    border-radius: .5rem;
    box-shadow: 0 4px 6px #0003;
    font: .9375rem/1.5 system-ui, sans-serif;
    overflow-wrap: anywhere;
  `;
  toast.textContent = message;
  container.appendChild(toast);
  window.setTimeout(() => {
    toast.remove();
    if (!container.childElementCount) container.remove();
  }, duration);
}
