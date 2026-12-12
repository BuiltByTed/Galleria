CREATE INDEX IF NOT EXISTS idx_sessions_expire ON sessions(expire);
CREATE INDEX IF NOT EXISTS idx_mfa_attempts_user ON mfa_attempts(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mfa_attempts_created ON mfa_attempts(created_at);
-- Only one successful login may consume a TOTP period, including when two
-- application workers finish verifying it concurrently.
CREATE UNIQUE INDEX IF NOT EXISTS idx_mfa_totp_step ON mfa_attempts(user_id, totp_step)
    WHERE totp_step IS NOT NULL AND success = 1;
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_albums_folder ON albums(folder_id);
CREATE INDEX IF NOT EXISTS idx_album_filename ON image_metadata(album, filename);
CREATE INDEX IF NOT EXISTS idx_share_links_album ON share_links(album);
CREATE INDEX IF NOT EXISTS idx_share_links_secret ON share_links(secret_key);
CREATE INDEX IF NOT EXISTS idx_share_links_video ON share_links(video_id);
CREATE INDEX IF NOT EXISTS idx_share_links_expiry ON share_links(expires_at)
    WHERE notified = 0 AND expires_at IS NOT NULL;

-- Rename the album first. Its name then cascades to share_links before
-- image_metadata changes. Moving an individual video invalidates its links.
CREATE TRIGGER IF NOT EXISTS revoke_moved_video_links
AFTER UPDATE OF album, media_type ON image_metadata
BEGIN
    DELETE FROM share_links WHERE video_id = NEW.id
        AND (album <> NEW.album OR NEW.media_type <> 'video');
END;
