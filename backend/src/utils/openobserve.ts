interface OpenObserveSettings {
  enabled?: boolean;
  endpoint?: string;
  organization?: string;
  stream?: string;
  serviceToken?: string;
  username?: string;
  password?: string;
}

/** Read settings at request time so disabling analytics takes effect immediately. */
export function openObserveConnection(settings?: OpenObserveSettings) {
  if (settings?.enabled !== true) return null;
  const { endpoint, organization, stream, username, password, serviceToken } = settings;
  if (typeof endpoint !== 'string' || typeof organization !== 'string' || !organization.trim()) return null;
  if (organization === '.' || organization === '..') return null;
  // Stream is used as a quoted identifier in predefined dashboard queries.
  if (typeof stream !== 'string' || !/^[\w-][\w.-]*$/.test(stream)) return null;
  if (serviceToken) {
    if (typeof serviceToken !== 'string' || !serviceToken.trim() || /[\r\n]/.test(serviceToken)) return null;
  } else if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
    return null;
  }

  try {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const baseUrl = url.href.replace(/\/+$/, '') + '/' + encodeURIComponent(organization);
    const authorization = serviceToken
      ? `Bearer ${serviceToken}`
      : `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    return { baseUrl, stream, headers: { 'Content-Type': 'application/json', Authorization: authorization } };
  } catch {
    return null;
  }
}
