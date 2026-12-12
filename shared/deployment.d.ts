export function normalizeOrigin(value: unknown): string;
export function publicApiUrl(environment?: any, env?: NodeJS.ProcessEnv): string;
export function publicSiteUrl(environment?: any, env?: NodeJS.ProcessEnv, fallback?: string): string;
export function requestOrigin(req: any): string;
export function proxyTrust(env?: NodeJS.ProcessEnv): string | false;
export function trustsForwardingHeaders(req: any): boolean;
