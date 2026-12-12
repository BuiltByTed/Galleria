/**
 * Analytics tracking utility for sending events to the backend API.
 * The backend then forwards events to OpenObserve with authentication.
 * This keeps credentials secure and never exposes them in the frontend.
 * 
 * Events are validated by origin on the backend to prevent unauthorized tracking.
 */

import { API_URL } from '../config';
import { debug } from '../utils/logger';
import { analyticsEvent } from '../../../shared/analytics-event.js';

type AnalyticsEvent = Record<string, string | number | boolean>;

let analyticsEnabled = false;
let eventQueue: AnalyticsEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
const FLUSH_INTERVAL = 5000;
const BATCH_SIZE = 20;

function flushOnExit() {
  void flushQueue(true);
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') flushOnExit();
}

export function initAnalytics(enabled: boolean) {
  analyticsEnabled = enabled;
  if (enabled) {
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flushOnExit);
  } else {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', flushOnExit);
    eventQueue = [];
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
}

async function flushQueue(keepalive = false) {
  if (!analyticsEnabled || eventQueue.length === 0) return;
  const events = eventQueue;
  eventQueue = [];
  clearTimeout(flushTimer);
  flushTimer = undefined;
  try {
    // Unlike sendBeacon, fetch lets us omit cookies and prevent token-bearing
    // URLs from also being sent as the same-origin Referer header.
    await fetch(`${API_URL}/api/analytics/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'origin',
      redirect: 'error',
      keepalive,
      body: JSON.stringify(events),
    });
  } catch (error) {
    debug('Analytics tracking failed:', error);
  }
}

function sendEvent(eventData: Partial<AnalyticsEvent>) {
  if (!analyticsEnabled) return;
  const event = analyticsEvent({
    timestamp: new Date().toISOString(),
    page_url: window.location.origin,
    page_path: window.location.pathname,
    referrer: document.referrer,
    screen_width: window.screen.width,
    screen_height: window.screen.height,
    viewport_width: window.innerWidth,
    viewport_height: window.innerHeight,
    ...eventData,
  });
  if (!event) return;
  eventQueue.push(event);
  if (eventQueue.length >= BATCH_SIZE) {
    void flushQueue();
  } else if (flushTimer === undefined) {
    flushTimer = setTimeout(() => void flushQueue(), FLUSH_INTERVAL);
  }
}

/**
 * Track a page view
 */
export function trackPageView(pagePath: string, _pageTitle?: string) {
  sendEvent({
    event_type: 'pageview',
    page_path: pagePath,
  });
}

/**
 * Track a photo click (opening modal)
 */
export function trackPhotoClick(photoId: string, album: string, photoTitle: string) {
  sendEvent({
    event_type: 'photo_click',
    photo_id: photoId,
    album: album,
    photo_title: photoTitle,
  });
}

/**
 * Track photo navigation in modal
 */
export function trackPhotoNavigation(direction: 'next' | 'previous', photoId: string, album: string, photoTitle: string, viewDuration?: number) {
  sendEvent({
    event_type: 'photo_navigation',
    direction: direction,
    photo_id: photoId,
    album: album,
    photo_title: photoTitle,
    view_duration_ms: viewDuration,
  });
}

/**
 * Track photo download
 */
export function trackPhotoDownload(photoId: string, album: string, photoTitle: string) {
  sendEvent({
    event_type: 'photo_download',
    photo_id: photoId,
    album: album,
    photo_title: photoTitle,
  });
}

/**
 * Track modal close
 */
export function trackModalClose(photoId: string, album: string, photoTitle: string, viewDuration?: number) {
  sendEvent({
    event_type: 'modal_close',
    photo_id: photoId,
    album: album,
    photo_title: photoTitle,
    view_duration_ms: viewDuration,
  });
}

/**
 * Track album navigation
 */
export function trackAlbumNavigation(albumName: string, source: 'header' | 'footer' | 'mobile_menu') {
  sendEvent({
    event_type: 'album_navigation',
    album: albumName,
    navigation_source: source,
  });
}

/**
 * Track external link click
 */
export function trackExternalLinkClick(linkTitle: string, linkUrl: string, source: 'header' | 'mobile_menu') {
  sendEvent({
    event_type: 'external_link_click',
    link_title: linkTitle,
    link_url: linkUrl,
    navigation_source: source,
  });
}

/**
 * Track dropdown interactions
 */
export function trackDropdownOpen(dropdownType: 'albums' | 'links' | 'mobile_menu') {
  sendEvent({
    event_type: 'dropdown_interaction',
    action: 'open',
    dropdown_type: dropdownType,
  });
}

/**
 * Track dropdown close
 */
export function trackDropdownClose(dropdownType: 'albums' | 'links' | 'mobile_menu', reason: 'click' | 'scroll' | 'navigation' | 'outside_click') {
  sendEvent({
    event_type: 'dropdown_interaction',
    action: 'close',
    dropdown_type: dropdownType,
    close_reason: reason,
  });
}

/**
 * Track error events
 */
export function trackError(_errorMessage: string, _errorContext?: string) {
  sendEvent({
    event_type: 'error',
  });
}

/**
 * Track search or filter actions
 */
export function trackSearch(_query: string, resultCount: number) {
  sendEvent({
    event_type: 'search',
    result_count: resultCount,
  });
}

/**
 * Track successful admin login/portal access
 */
export function trackLoginSucceeded(_userEmail?: string, _userName?: string) {
  sendEvent({
    event_type: 'login_succeeded',
  });
}

/**
 * Track logout
 */
export function trackLogout(_userEmail?: string) {
  sendEvent({
    event_type: 'logout',
  });
}

/**
 * Track admin tab navigation
 */
export function trackAdminTabChange(tabName: string) {
  sendEvent({
    event_type: 'admin_tab_change',
    tab_name: tabName,
  });
}

/**
 * Track album creation
 */
export function trackAlbumCreated(album: string) {
  sendEvent({
    event_type: 'album_created',
    album: album,
  });
}

/**
 * Track album deletion
 */
export function trackAlbumDeleted(album: string) {
  sendEvent({
    event_type: 'album_deleted',
    album: album,
  });
}

/**
 * Track photo upload
 */
export function trackPhotoUploaded(album: string, photoCount: number, _photoTitles: string[]) {
  sendEvent({
    event_type: 'photo_uploaded',
    album: album,
    photo_count: photoCount,
  });
}

/**
 * Track photo deletion
 */
export function trackPhotoDeleted(album: string, photoId: string, photoTitle: string) {
  sendEvent({
    event_type: 'photo_deleted',
    album: album,
    photo_id: photoId,
    photo_title: photoTitle,
  });
}

/**
 * Track photo/video moved to another album
 */
export function trackPhotoMoved(
  sourceAlbum: string,
  destinationAlbum: string,
  photoId: string,
  photoTitle: string
) {
  sendEvent({
    event_type: 'photo_moved',
    album: sourceAlbum,
    destination_album: destinationAlbum,
    photo_id: photoId,
    photo_title: photoTitle,
  });
}

/**
 * Track external links management
 */
export function trackExternalLinksUpdate(linkCount: number) {
  sendEvent({
    event_type: 'admin_external_links_update',
    link_count: linkCount,
  });
}

/**
 * Track branding settings updates
 */
export function trackBrandingUpdate(fields: string[]) {
  sendEvent({
    event_type: 'admin_branding_update',
    updated_fields: fields.join(','),
    field_count: fields.length,
  });
}

/**
 * Track avatar uploads
 */
export function trackAvatarUpload() {
  sendEvent({
    event_type: 'admin_avatar_upload',
  });
}

/**
 * Track album rename
 */
export function trackAlbumRenamed(oldAlbumName: string, newAlbumName: string) {
  sendEvent({
    event_type: 'album_renamed',
    old_album_name: oldAlbumName,
    new_album_name: newAlbumName,
  });
}

/**
 * Track album publish/unpublish
 */
export function trackAlbumPublishToggle(albumName: string, published: boolean) {
  sendEvent({
    event_type: 'album_publish_toggle',
    album: albumName,
    published: published,
  });
}

/**
 * Track album show on homepage toggle
 */
export function trackAlbumHomepageToggle(albumName: string, showOnHomepage: boolean) {
  sendEvent({
    event_type: 'album_homepage_toggle',
    album: albumName,
    show_on_homepage: showOnHomepage,
  });
}

/**
 * Track album moved to folder
 */
export function trackAlbumMovedToFolder(albumName: string, folderName: string | null, folderId: number | null) {
  sendEvent({
    event_type: 'album_moved_to_folder',
    album: albumName,
    folder_name: folderName || 'uncategorized',
    folder_id: folderId || 0,
  });
}

/**
 * Track share link created
 */
export function trackShareLinkCreated(albumName: string, expirationMinutes: number | null) {
  sendEvent({
    event_type: 'share_link_created',
    album: albumName,
    expiration_minutes: expirationMinutes || 0,
    expires_never: expirationMinutes === null,
  });
}

/**
 * Track share link deleted
 */
export function trackShareLinkDeleted(albumName: string, shareId: number) {
  sendEvent({
    event_type: 'share_link_deleted',
    album: albumName,
    share_id: shareId,
  });
}

/**
 * Track AI title generation started
 */
export function trackAITitleGenerationStarted(forceRegenerate: boolean) {
  sendEvent({
    event_type: 'ai_title_generation_started',
    force_regenerate: forceRegenerate,
  });
}

/**
 * Track AI title generation stopped
 */
export function trackAITitleGenerationStopped(manuallyStopped: boolean) {
  sendEvent({
    event_type: 'ai_title_generation_stopped',
    manually_stopped: manuallyStopped,
  });
}

/**
 * Track image optimization started
 */
export function trackImageOptimizationStarted(scope: 'all' | 'single', album?: string, filename?: string) {
  sendEvent({
    event_type: 'image_optimization_started',
    scope: scope,
    album: album || '',
    filename: filename || '',
  });
}

/**
 * Track image optimization stopped
 */
export function trackImageOptimizationStopped(manuallyStopped: boolean) {
  sendEvent({
    event_type: 'image_optimization_stopped',
    manually_stopped: manuallyStopped,
  });
}

/**
 * Track photo title edited
 */
export function trackPhotoTitleEdited(album: string, photoId: string, oldTitle: string, newTitle: string) {
  sendEvent({
    event_type: 'photo_title_edited',
    album: album,
    photo_id: photoId,
    old_title: oldTitle,
    new_title: newTitle,
  });
}

/**
 * Track photo order saved
 */
export function trackPhotoOrderSaved(album: string, photoCount: number) {
  sendEvent({
    event_type: 'photo_order_saved',
    album: album,
    photo_count: photoCount,
  });
}

/**
 * Track photo shuffle
 */
export function trackPhotoShuffle(album: string) {
  sendEvent({
    event_type: 'photo_shuffle',
    album: album,
  });
}

/**
 * Track photo retry optimization
 */
export function trackPhotoRetryOptimization(album: string, photoId: string) {
  sendEvent({
    event_type: 'photo_retry_optimization',
    album: album,
    photo_id: photoId,
  });
}

/**
 * Track photo retry AI title generation
 */
export function trackPhotoRetryAI(album: string, photoId: string) {
  sendEvent({
    event_type: 'photo_retry_ai',
    album: album,
    photo_id: photoId,
  });
}

/**
 * Track folder created
 */
export function trackFolderCreated(folderName: string) {
  sendEvent({
    event_type: 'folder_created',
    folder_name: folderName,
  });
}

/**
 * Track folder deleted
 */
export function trackFolderDeleted(folderName: string, deleteAlbums: boolean, albumCount: number) {
  sendEvent({
    event_type: 'folder_deleted',
    folder_name: folderName,
    delete_albums: deleteAlbums,
    album_count: albumCount,
  });
}

/**
 * Track folder renamed
 */
export function trackFolderRenamed(oldFolderName: string, newFolderName: string) {
  sendEvent({
    event_type: 'folder_renamed',
    old_folder_name: oldFolderName,
    new_folder_name: newFolderName,
  });
}

/**
 * Track folder publish/unpublish toggle
 */
export function trackFolderPublishToggle(folderName: string, published: boolean, albumsUpdated: number) {
  sendEvent({
    event_type: 'folder_publish_toggle',
    folder_name: folderName,
    published: published,
    albums_updated: albumsUpdated,
  });
}

/**
 * Track config settings saved
 */
export function trackConfigSettingsSaved(section: string) {
  sendEvent({
    event_type: 'admin_config_settings_saved',
    section: section,
  });
}

/**
 * Track user invited
 */
export function trackUserInvited(_userEmail: string, role: string) {
  sendEvent({
    event_type: 'admin_user_invited',
    role: role,
  });
}

/**
 * Track user deleted
 */
export function trackUserDeleted(_userEmail: string, _userId: number) {
  sendEvent({
    event_type: 'admin_user_deleted',
  });
}

/**
 * Track user role changed
 */
export function trackUserRoleChanged(_userEmail: string, _userId: number, oldRole: string, newRole: string) {
  sendEvent({
    event_type: 'admin_user_role_changed',
    old_role: oldRole,
    new_role: newRole,
  });
}

/**
 * Track MFA reset
 */
export function trackMFAReset(_userEmail: string, _userId: number) {
  sendEvent({
    event_type: 'admin_mfa_reset',
  });
}

/**
 * Track password reset sent
 */
export function trackPasswordResetSent(_userEmail: string, _userId: number) {
  sendEvent({
    event_type: 'admin_password_reset_sent',
  });
}

/**
 * Track shared album view
 */
export function trackSharedAlbumView(albumName: string) {
  sendEvent({
    event_type: 'shared_album_view',
    album: albumName,
  });
}

/**
 * Track video play (when play starts)
 */
export function trackVideoPlay(videoId: string, album: string, videoTitle: string, currentTime: number, duration: number) {
  sendEvent({
    event_type: 'video_play',
    video_id: videoId,
    album: album,
    video_title: videoTitle,
    current_time_seconds: Math.round(currentTime),
    duration_seconds: Math.round(duration),
    watch_percentage: Math.round((currentTime / duration) * 100),
  });
}

/**
 * Track video pause
 */
export function trackVideoPause(videoId: string, album: string, videoTitle: string, currentTime: number, duration: number) {
  sendEvent({
    event_type: 'video_pause',
    video_id: videoId,
    album: album,
    video_title: videoTitle,
    current_time_seconds: Math.round(currentTime),
    duration_seconds: Math.round(duration),
    watch_percentage: Math.round((currentTime / duration) * 100),
  });
}

/**
 * Track video ended (completed watching)
 */
export function trackVideoEnd(videoId: string, album: string, videoTitle: string, duration: number, totalWatchTime: number) {
  sendEvent({
    event_type: 'video_ended',
    video_id: videoId,
    album: album,
    video_title: videoTitle,
    duration_seconds: Math.round(duration),
    total_watch_time_seconds: Math.round(totalWatchTime),
    completion_percentage: 100,
  });
}

/**
 * Track video progress milestones (25%, 50%, 75%, 100%)
 */
export function trackVideoProgress(videoId: string, album: string, videoTitle: string, currentTime: number, duration: number, milestone: number) {
  sendEvent({
    event_type: 'video_progress',
    video_id: videoId,
    album: album,
    video_title: videoTitle,
    current_time_seconds: Math.round(currentTime),
    duration_seconds: Math.round(duration),
    milestone_percentage: milestone,
  });
}

/**
 * Track video seek (user jumps to different time)
 */
export function trackVideoSeek(videoId: string, album: string, videoTitle: string, fromTime: number, toTime: number, duration: number) {
  sendEvent({
    event_type: 'video_seek',
    video_id: videoId,
    album: album,
    video_title: videoTitle,
    from_time_seconds: Math.round(fromTime),
    to_time_seconds: Math.round(toTime),
    duration_seconds: Math.round(duration),
    seek_distance_seconds: Math.round(Math.abs(toTime - fromTime)),
  });
}

/**
 * Track video quality change
 */
export function trackVideoQualityChange(videoId: string, album: string, videoTitle: string, quality: string, isAutomatic: boolean) {
  sendEvent({
    event_type: 'video_quality_change',
    video_id: videoId,
    album: album,
    video_title: videoTitle,
    quality: quality,
    automatic: isAutomatic,
  });
}

/**
 * Track video session summary (when modal closes or video changes)
 */
export function trackVideoSession(videoId: string, album: string, videoTitle: string, duration: number, totalWatchTime: number, maxPercentageReached: number, playCount: number, pauseCount: number, seekCount: number) {
  sendEvent({
    event_type: 'video_session_summary',
    video_id: videoId,
    album: album,
    video_title: videoTitle,
    duration_seconds: Math.round(duration),
    total_watch_time_seconds: Math.round(totalWatchTime),
    max_percentage_reached: maxPercentageReached,
    play_count: playCount,
    pause_count: pauseCount,
    seek_count: seekCount,
    engagement_rate: totalWatchTime > 0 ? Math.round((totalWatchTime / duration) * 100) : 0,
  });
}
