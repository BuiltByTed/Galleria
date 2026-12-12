import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { API_URL } from "../config";
import { useAuth } from "../contexts/AuthContext";
import {
  trackAlbumNavigation, trackExternalLinkClick, trackDropdownOpen,
  trackDropdownClose, trackLogout,
} from "../utils/analytics";
import { error } from "../utils/logger";
import {
  ChevronRightIcon, DropdownArrowIcon, EditIcon, ImageIcon, LinkIcon, LockIcon, LogoutIcon,
} from "./icons";
import "./Header.css";

export interface ExternalLink {
  title: string;
  url: string;
}

export interface AlbumFolder {
  id: number;
  name: string;
  published: boolean | number;
}

export interface AlbumWithFolder {
  name: string;
  folder_id?: number | null;
  published?: boolean | number;
}

export interface HeaderProps {
  albums: string[] | AlbumWithFolder[];
  folders?: AlbumFolder[];
  externalLinks: ExternalLink[];
  currentAlbum?: string;
  siteName: string;
  headerAvatarPath: string;
  headerAvatarBase64?: string | null;
  avatarCacheBust: number;
}

type Menu = "albums" | "links";

function validLink(link: ExternalLink) {
  if (typeof link?.title !== "string" || typeof link.url !== "string") return false;
  try {
    const url = new URL(link.url, window.location.origin);
    return ["https:", "http:"].includes(url.protocol) &&
      (link.url.startsWith("/") ? url.origin === window.location.origin : /^https?:\/\//i.test(link.url));
  } catch {
    return false;
  }
}

function Navigation({
  albums, folders = [], externalLinks, currentAlbum,
}: Pick<HeaderProps, "albums" | "folders" | "externalLinks" | "currentAlbum">) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canEdit = user?.role === "admin" || user?.role === "manager";
  const [menu, setMenu] = useState<Menu | null>(null);
  const [expandedFolder, setExpandedFolder] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const nav = useRef<HTMLElement>(null);
  const links = Array.isArray(externalLinks) ? externalLinks.filter(validLink) : [];
  const albumList = useMemo(() => albums.map((album) =>
    typeof album === "string" ? { name: album, published: true } : album
  ), [albums]);
  const search = query.trim().toLocaleLowerCase();
  const { grouped, loose } = useMemo(() => {
    const grouped = new Map<number, AlbumWithFolder[]>();
    const loose: AlbumWithFolder[] = [];
    const matchingFolders = new Set(folders.filter(folder =>
      folder.name.toLocaleLowerCase().includes(search)
    ).map(folder => folder.id));
    for (const album of albumList) {
      if (!album.name.toLocaleLowerCase().includes(search) &&
          !(album.folder_id != null && matchingFolders.has(album.folder_id))) continue;
      if (album.folder_id == null) {
        loose.push(album);
      } else {
        const group = grouped.get(album.folder_id) ?? [];
        group.push(album);
        grouped.set(album.folder_id, group);
      }
    }
    return { grouped, loose };
  }, [albumList, folders, search]);

  useEffect(() => {
    if (!menu) return;
    const outside = (event: Event) => {
      if (nav.current?.contains(event.target as Node)) return;
      trackDropdownClose(menu, "outside_click");
      setMenu(null);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [menu]);

  function toggle(next: Menu) {
    if (menu) trackDropdownClose(menu, "click");
    if (menu === next) {
      setMenu(null);
      return;
    }
    setMenu(next);
    setQuery("");
    setExpandedFolder(albumList.find(a => a.name === currentAlbum)?.folder_id ?? null);
    trackDropdownOpen(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!menu) return;
    const trigger = nav.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"].nav-trigger');
    if (event.key === "Escape") {
      event.preventDefault();
      trigger?.focus();
      setMenu(null);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = nav.current?.querySelectorAll<HTMLElement>(
      ".dropdown-menu :is(a, button, input)"
    );
    if (!items?.length) return;
    event.preventDefault();
    const index = Array.from(items).indexOf(event.target as HTMLElement);
    const nextIndex = event.key === "ArrowDown" ? index + 1 : index <= 0 ? items.length - 1 : index - 1;
    items[nextIndex % items.length].focus();
  }

  function trigger(name: Menu) {
    const title = t(name === "albums" ? "header.albums" : "header.links");
    return (
      <button
        type="button"
        className="nav-link nav-trigger"
        aria-label={title}
        aria-expanded={menu === name}
        aria-controls={menu === name ? `header-${name}` : undefined}
        onClick={() => toggle(name)}
      >
        <span className="nav-label">{title}</span>
        <span aria-hidden="true" className="nav-icon">{name === "albums" ? <ImageIcon /> : <LinkIcon />}</span>
        <DropdownArrowIcon />
      </button>
    );
  }

  function privateIndicator(published?: boolean | number) {
    if (published !== false && published !== 0) return null;
    return (
      <span className="nav-lock" role="img" aria-label={t("albumsManager.unpublished")}>
        <LockIcon />
      </span>
    );
  }

  function albumLink(album: AlbumWithFolder) {
    return (
      <Link
        key={album.name}
        to={`/album/${encodeURIComponent(album.name)}`}
        className="nav-link"
        aria-current={album.name === currentAlbum ? "page" : undefined}
        onClick={() => {
          setMenu(null);
          trackAlbumNavigation(album.name, "header");
          trackDropdownClose("albums", "navigation");
        }}
      >
        {privateIndicator(album.published)}
        {album.name}
      </Link>
    );
  }

  return (
    <>
      {currentAlbum && (
        <div className="nav-center">
          <h1 className="album-title" title={currentAlbum}>{currentAlbum}</h1>
          {canEdit && currentAlbum !== "homepage" && (
            <Link
              to={`/admin/albums?album=${encodeURIComponent(currentAlbum)}`}
              className="edit-album-btn"
              title={t("header.editAlbum")}
              aria-label={t("header.editAlbum")}
            >
              <EditIcon />
            </Link>
          )}
        </div>
      )}
      <nav className="album-nav" ref={nav} onKeyDown={onKeyDown}>
        {albumList.length > 0 && (
          <div className="dropdown-container">
            {trigger("albums")}
            {menu === "albums" && (
              <div className="dropdown-menu" id="header-albums">
                {albumList.length > 8 && (
                  <input
                    aria-label={t("common.search")}
                    type="search"
                    placeholder={t("common.search")}
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                  />
                )}
                {folders.map(folder => {
                  const entries = grouped.get(folder.id);
                  if (!entries?.length) return null;
                  const expanded = expandedFolder === folder.id || !!search;
                  return (
                    <div key={folder.id} className="folder-item">
                      <button
                        type="button"
                        className="nav-link folder-link"
                        aria-expanded={expanded}
                        disabled={!!search}
                        onClick={() => setExpandedFolder(expanded ? null : folder.id)}
                      >
                        <ChevronRightIcon />
                        {privateIndicator(folder.published)}
                        {folder.name}
                        <span className="folder-count">{entries.length}</span>
                      </button>
                      {expanded && <div className="folder-submenu">{entries.map(albumLink)}</div>}
                    </div>
                  );
                })}
                {loose.map(albumLink)}
                {!loose.length && !grouped.size && (
                  <p role="status" className="nav-no-results">{t("album.albumNotFound")}</p>
                )}
              </div>
            )}
          </div>
        )}
        {links.length > 0 && (
          <div className="dropdown-container">
            {trigger("links")}
            {menu === "links" && (
              <div className="dropdown-menu" id="header-links">
                {links.map((link, index) => (
                  <a
                    key={`${index}-${link.url}`}
                    href={link.url}
                    referrerPolicy="no-referrer"
                    className="nav-link"
                    onClick={() => {
                      setMenu(null);
                      trackDropdownClose("links", "navigation");
                      trackExternalLinkClick(link.title, link.url, "header");
                    }}
                  >
                    {link.title}
                  </a>
                ))}
              </div>
            )}
          </div>
        )}
        {user?.role === "admin" && (
          <Link
            to="/admin/settings/links"
            className="edit-album-btn"
            title={t("header.editLinks")}
            aria-label={t("header.editLinks")}
          >
            <EditIcon />
          </Link>
        )}
      </nav>
    </>
  );
}

export default function Header({
  albums, folders, externalLinks, currentAlbum, siteName,
  headerAvatarPath, headerAvatarBase64, avatarCacheBust,
}: HeaderProps) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { isAuthenticated, logout } = useAuth();
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const avatarSrc = headerAvatarBase64 || `${API_URL}${headerAvatarPath}?v=${avatarCacheBust}`;

  async function handleLogout() {
    setLoggingOut(true);
    setLogoutFailed(false);
    try {
      await logout();
      navigate("/", { replace: true });
    } catch (err) {
      setLogoutFailed(true);
      error("Logout failed:", err);
      return;
    } finally {
      setLoggingOut(false);
    }
    trackLogout();
  }

  return (
    <header className="header">
      <div className="header-left">
        {isAuthenticated && !location.pathname.startsWith("/admin") && (
          <button
            type="button"
            onClick={handleLogout}
            disabled={loggingOut}
            className="logout-btn"
            title={t("header.logout")}
            aria-label={t("header.logout")}
          >
            <LogoutIcon width="20" height="20" />
          </button>
        )}
        {logoutFailed && (
          <div className="logout-failed" role="alert">
            {t("adminPortal.logoutFailed", "Sign-out failed. Please try again.")}
            <button type="button" onClick={handleLogout} disabled={loggingOut}>
              {t("common.retry")}
            </button>
          </div>
        )}
        <Link to="/" aria-label={siteName}>
          {failedAvatar === avatarSrc ? (
            <span aria-hidden="true" className="avatar avatar-initial">{Array.from(siteName)[0]}</span>
          ) : (
            <img src={avatarSrc} alt="" className="avatar" onError={() => setFailedAvatar(avatarSrc)} />
          )}
          <span className="header-title">{siteName}</span>
        </Link>
      </div>
      <Navigation
        key={location.pathname}
        albums={albums}
        folders={folders}
        externalLinks={externalLinks}
        currentAlbum={currentAlbum}
      />
    </header>
  );
}
