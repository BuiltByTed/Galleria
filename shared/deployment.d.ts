interface Environment {
  frontend?: { apiUrl?: string; siteUrl?: string };
  backend?: { allowedOrigins?: string[] };
}
export function normalizeOrigin(value: unknown): string;
export function publicApiUrl(environment?: Environment, env?: NodeJS.ProcessEnv): string;
export function publicSiteUrl(environment?: Environment, env?: NodeJS.ProcessEnv, fallback?: string): string;
