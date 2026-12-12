function inlineJSON(value) {
  // Escaping the opening bracket prevents the HTML parser from terminating
  // the script early, even inside a JSON string.
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

// Keep credentials and private configuration out of both render paths.
export function publicBranding(branding = {}, headerAvatarBase64 = null) {
  return {
    siteName: branding.siteName || "Galleria",
    metaDescription: branding.metaDescription,
    metaKeywords: branding.metaKeywords,
    avatarPath: branding.avatarPath || "/photos/avatar.png",
    headerAvatarPath: branding.headerAvatarPath || "/photos/avatar-header.webp",
    headerAvatarBase64,
    enableAnimatedBackground: branding.enableAnimatedBackground ?? true,
    customCSS: typeof branding.customCSS === 'string' ? branding.customCSS : '',
    avatarCacheBust: branding.avatarCacheBust || 0,
    primaryColor: branding.primaryColor || "#4ade80",
    secondaryColor: branding.secondaryColor || "#22c55e",
    language: branding.language || "en",
    headerTheme: branding.headerTheme || "light",
    headerBackgroundColor: branding.headerBackgroundColor || "#e7e7e7",
    headerTextColor: branding.headerTextColor || "#1e1e1e",
    headerOpacity: branding.headerOpacity ?? 1,
    headerBlur: branding.headerBlur ?? 0,
    headerBorderColor: branding.headerBorderColor || "#1e1e1e",
    headerBorderOpacity: branding.headerBorderOpacity ?? 0.2,
    headerDropdownTheme: branding.headerDropdownTheme || "light",
    photoGridTheme: branding.photoGridTheme || "dark",
    gridColumns0: branding.gridColumns0,
    gridColumns600: branding.gridColumns600,
    gridColumns900: branding.gridColumns900,
    gridColumns1200: branding.gridColumns1200,
    gridColumns1600: branding.gridColumns1600
  };
}

// This function runs in the browser before the React bundle loads.
function applyTheme(branding) {
  const root = document.documentElement;
  root.setAttribute('data-header-theme', branding.headerTheme);
  root.setAttribute('data-header-dropdown-theme', branding.headerDropdownTheme);
  root.setAttribute('data-photo-grid-theme', branding.photoGridTheme);
  if (branding.headerTheme === 'custom') {
    root.style.setProperty('--header-bg-color', branding.headerBackgroundColor);
    root.style.setProperty('--header-text-color', branding.headerTextColor);
    root.style.setProperty('--header-opacity', branding.headerOpacity);
    root.style.setProperty('--header-blur', branding.headerBlur);
    root.style.setProperty('--header-border-color', branding.headerBorderColor);
    root.style.setProperty('--header-border-opacity', branding.headerBorderOpacity);
  }
}

function buildRuntimeScript(apiUrl, branding, analyticsEnabled, initialData) {
  return [
    `window.__RUNTIME_API_URL__ = ${inlineJSON(apiUrl)};`,
    `window.__RUNTIME_BRANDING__ = ${inlineJSON(branding)};`,
    `window.__GALLERIA_ANALYTICS_ENABLED__ = ${analyticsEnabled === true};`,
    initialData ? `window.__INITIAL_DATA__ = ${inlineJSON(initialData)};` : '',
    `(${applyTheme})(window.__RUNTIME_BRANDING__);`,
  ].join(' ');
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderPage(template, {
  siteUrl, apiUrl, nonce, branding, analyticsEnabled, preview, initialData,
  sensitive = false, publicGallery = false, homepage = false,
}) {
  const { siteName, avatarPath, language } = branding;
  const title = preview ? `${preview.title} - ${siteName}` : siteName;
  const description = preview?.description || branding.metaDescription || `Photography portfolio by ${siteName}.`;
  const canonical = preview?.url || siteUrl + '/';
  const image = preview?.image || apiUrl + (homepage ? '/api/preview-grid/homepage' : avatarPath);
  const meta = {
    title,
    description,
    keywords: branding.metaKeywords || `${siteName}, photography, portfolio`,
    author: siteName,
    robots: sensitive ? 'noindex, nofollow' : 'index, follow',
    'apple-mobile-web-app-title': siteName,
    'og:type': preview?.type || 'website',
    'og:url': canonical,
    'og:title': title,
    'og:description': description,
    'og:image': image,
    'og:site_name': siteName,
    'twitter:url': canonical,
    'twitter:title': title,
    'twitter:description': description,
    'twitter:image': image,
  };
  const extra = [`<meta property="og:image:alt" content="${escapeHtml(title)}" />`];
  if (image.startsWith('https://')) {
    extra.push(`<meta property="og:image:secure_url" content="${escapeHtml(image)}" />`);
  }
  if (preview?.grid || homepage) {
    extra.push('<meta property="og:image:type" content="image/jpeg" />',
      '<meta property="og:image:width" content="1200" />', '<meta property="og:image:height" content="630" />');
  }
  const css = publicGallery && branding.customCSS.replaceAll('<', '\\3c ');
  if (css) extra.push(`<style id="custom-css">${css}</style>`);
  const script = buildRuntimeScript(apiUrl, branding, analyticsEnabled, initialData);
  const version = encodeURIComponent(branding.avatarCacheBust || 0);
  // Function replacements keep user text literal, including dollar sequences
  // that String.replace would otherwise expand as captures or template text.
  return template
    .replace('<html lang="en"', () => `<html lang="${escapeHtml(language)}"`)
    .replace(/<title>.*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`)
    .replace(/<link rel="canonical" href="[^"]*" \/>/, () => `<link rel="canonical" href="${escapeHtml(canonical)}" />`)
    .replace(/<meta (name|property)="([^"]+)" content="[^"]*" \/>/g, (tag, attr, key) =>
      Object.hasOwn(meta, key) ? `<meta ${attr}="${key}" content="${escapeHtml(meta[key])}" />` : tag)
    .replace(/href="(\/(?:favicon\.ico|icon-192\.png|icon-512\.png|apple-touch-icon\.png))"/g,
      (_, filename) => `href="${filename}?v=${version}"`)
    .replace('</head>', () => `${extra.join('\n    ')}\n  </head>`)
    .replace('<script type="module"', () => `<script nonce="${nonce}">${script}</script>\n    <script type="module"`);
}
