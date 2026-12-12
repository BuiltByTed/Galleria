/** Include session cookies by default and route rate limits to the app's handler. */
export async function fetchWithRateLimitCheck(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const response = await fetch(input, {
    ...init,
    credentials: init?.credentials ?? (input instanceof Request ? input.credentials : 'include'),
  });

  if (response.status === 429) {
    if (typeof window !== 'undefined') window.handleRateLimit?.();
    throw new Error('Rate limited');
  }
  return response;
}
