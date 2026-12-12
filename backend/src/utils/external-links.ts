type ExternalLink = { title: string; url: string };

function isExternalLink(link: unknown): link is ExternalLink {
  if (!link || typeof link !== "object") return false;
  const { title, url } = link as Partial<ExternalLink>;
  if (typeof title !== "string" || !title.trim() || title.length > 100 ||
      typeof url !== "string" || url.length > 2048 || url.trim() !== url ||
      /[\\\u0000-\u001f\u007f]/.test(url)) return false;
  // A relative link must stay on this site. Require explicit protocols for
  // external sites and keep embedded credentials out of public navigation.
  if (url.startsWith("/")) return !url.startsWith("//");
  if (!/^https?:\/\/[^/]/i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function validLinks(links: unknown): links is ExternalLink[] {
  return Array.isArray(links) && links.length <= 50 && links.every(isExternalLink);
}

// Only share the two public fields, even when reading older config files.
export function publicLinks(links: unknown): ExternalLink[] {
  return Array.isArray(links)
    ? links.filter(isExternalLink).slice(0, 50).map(({ title, url }) => ({ title: title.trim(), url }))
    : [];
}
