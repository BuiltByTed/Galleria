// Both the browser and the proxy apply the same allowlist. This keeps tokens
// out of the browser queue and protects installations with older cached bundles.
const types = new Set(`
  pageview photo_click photo_navigation photo_download modal_close album_navigation
  external_link_click dropdown_interaction error search login_succeeded logout
  admin_tab_change album_created album_deleted photo_uploaded photo_deleted
  photo_moved admin_external_links_update admin_branding_update admin_avatar_upload
  album_renamed album_publish_toggle album_homepage_toggle album_moved_to_folder
  share_link_created share_link_deleted ai_title_generation_started
  ai_title_generation_stopped image_optimization_started image_optimization_stopped
  photo_title_edited photo_order_saved photo_shuffle photo_retry_optimization
  photo_retry_ai folder_created folder_deleted folder_renamed folder_publish_toggle
  admin_config_settings_saved admin_user_invited admin_user_deleted
  admin_user_role_changed admin_mfa_reset admin_password_reset_sent shared_album_view
  video_play video_pause video_ended video_progress video_seek video_quality_change
  video_session_summary
`.trim().split(/\s+/));

const textFields = [
  'direction', 'navigation_source', 'action', 'dropdown_type', 'close_reason',
  'tab_name', 'scope', 'section', 'role', 'old_role', 'new_role', 'quality',
];
const numbers = [
  'screen_width', 'screen_height', 'viewport_width', 'viewport_height',
  'view_duration_ms', 'result_count', 'photo_count', 'link_count', 'field_count',
  'expiration_minutes', 'album_count', 'albums_updated', 'current_time_seconds',
  'duration_seconds', 'watch_percentage', 'total_watch_time_seconds', 'completion_percentage',
  'milestone_percentage', 'from_time_seconds', 'to_time_seconds', 'seek_distance_seconds',
  'max_percentage_reached', 'play_count', 'pause_count', 'seek_count', 'engagement_rate',
];
const flags = [
  'published', 'show_on_homepage', 'expires_never', 'force_regenerate',
  'manually_stopped', 'delete_albums', 'automatic',
];

export function httpOrigin(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  } catch { /* Missing or invalid referrer */ }
  return '';
}

// Share, invitation and reset URLs contain credentials *in the path*. Keep
// only recognized route names and published gallery paths, never query/hash.
export function pagePath(value) {
  if (typeof value !== 'string') return '/';
  const path = value.split(/[?#]/, 1)[0].slice(0, 1024);
  const privateRoute = path.match(/^\/(shared|invite|reset-password)(?:\/|$)/i);
  if (privateRoute) return '/' + privateRoute[1].toLowerCase();
  if (/^\/(?:album\/[^/]+|video\/[^/]+\/[^/]+|admin(?:\/[a-z-]+)*|auth\/error|logs|license|setup|primes|404|429)?\/?$/i.test(path)) {
    return path;
  }
  return '/404';
}

export function analyticsEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !types.has(input.event_type)) return null;
  const path = pagePath(input.page_path);
  const event = {
    event_type: input.event_type,
    page_path: path,
    page_url: httpOrigin(input.page_url) + path,
    referrer: httpOrigin(input.referrer) || 'direct',
  };
  if (typeof input.timestamp === 'string' && Number.isFinite(Date.parse(input.timestamp))) {
    event.timestamp = new Date(input.timestamp).toISOString();
  }
  // Never send account names, email addresses, free text, share key fragments
  // or private media names. The pictures table needs IDs only on public pages.
  if ((path === '/' || path.startsWith('/album/')) && typeof input.photo_id === 'string') {
    event.photo_id = input.photo_id.split(/[?#]/, 1)[0].slice(0, 512);
  }
  if (path === '/' || path.startsWith('/album/') || path.startsWith('/video/')) {
    if (typeof input.album === 'string') event.album = input.album.slice(0, 256);
    if (typeof input.video_id === 'string') event.video_id = input.video_id.split(/[?#]/, 1)[0].slice(0, 512);
  }
  if (input.link_url) event.link_url = httpOrigin(input.link_url);
  for (const key of textFields) {
    if (typeof input[key] === 'string') event[key] = input[key].slice(0, 128);
  }
  for (const key of numbers) {
    if (Number.isFinite(input[key]) && input[key] >= 0 && input[key] <= 2_147_483_647) {
      event[key] = Math.round(input[key]);
    }
  }
  for (const key of flags) {
    if (typeof input[key] === 'boolean') event[key] = input[key];
  }
  return event;
}
