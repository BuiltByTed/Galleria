/**
 * Main application component for the photography website.
 * This component handles the routing and layout of the entire application.
 */

import { useState, useEffect, useLayoutEffect, useMemo, useRef, lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "./contexts/AuthContext";
import i18n from "./i18n/config";
import {
  BrowserRouter as Router,
  Routes,
  Route,
  useMatch,
  useLocation,
  useNavigate,
  Link,
} from "react-router-dom";
import "./App.css";
import ContentGrid from "./components/ContentGrid";
import Header, { type ExternalLink } from "./components/Header";
import Footer from "./components/Footer";
import NotFound from "./components/Misc/NotFound";
import ScrollToTop from "./components/Misc/ScrollToTop";
import { SEO } from "./components/Misc/SEO";
import { StructuredData } from "./components/Misc/StructuredData";
import { API_URL, SITE_URL } from "./config";
import { trackPageView, trackError } from "./utils/analytics";
import { fetchWithRateLimitCheck } from "./utils/fetchWrapper";
import { error } from "./utils/logger";
import { SSEToasterProvider } from "./contexts/SSEToasterProvider";
import { AuthProvider } from "./contexts/AuthProvider";
import SSEToaster from "./components/SSEToaster";
import { processAlbumData } from "./utils/albumFilters";
import { useServiceWorkerNavigationReload } from "./utils/navigationInterceptor";

// Lazy load components that aren't needed on initial page load
const AdminPortal = lazy(() => import("./components/AdminPortal"));
const License = lazy(() => import("./components/Misc/License"));
const AuthError = lazy(() => import("./components/Misc/AuthError"));
const SharedAlbum = lazy(() => import("./components/SharedAlbum"));
const SetupWizard = lazy(() => import("./components/SetupWizard"));
const InviteSignup = lazy(() => import("./components/Misc/InviteSignup"));
const PasswordResetRequest = lazy(
  () => import("./components/Misc/PasswordResetRequest")
);
const PasswordResetComplete = lazy(
  () => import("./components/Misc/PasswordResetComplete")
);
const LogViewer = lazy(() => import("./components/LogViewer/LogViewer"));
const VideoPage = lazy(() => import("./components/VideoPage"));

interface AlbumBootstrapData {
  albums?: Array<{
    name: string;
    published: boolean | number;
    folder_id?: number | null;
  }>;
  folders?: Array<{
    id: number;
    name: string;
    published: boolean | number;
  }>;
}

type AlbumsBootstrapData =
  | AlbumBootstrapData
  | Array<string | { name: string; published: boolean }>;

interface ExternalLinksBootstrapData {
  externalLinks: ExternalLink[];
}

interface BrandingBootstrapData {
  siteName?: string;
  enableAnimatedBackground?: boolean;
  customCSS?: string;
  headerAvatarPath?: string;
  headerAvatarBase64?: string | null;
  avatarCacheBust?: number;
  primaryColor?: string;
  secondaryColor?: string;
  language?: string;
  headerTheme?: "light" | "dark" | "custom";
  headerBackgroundColor?: string;
  headerTextColor?: string;
  headerOpacity?: number;
  headerBlur?: number;
  headerBorderColor?: string;
  headerBorderOpacity?: number;
  headerDropdownTheme?: "light" | "dark";
  photoGridTheme?: "light" | "dark";
}

const DEFAULT_BRANDING = {
  siteName: "Galleria",
  headerAvatarPath: "/photos/avatar-header.webp",
  avatarCacheBust: 0,
  primaryColor: "#4ade80",
  secondaryColor: "#3b82f6",
  headerTheme: "light",
  headerBackgroundColor: "#e7e7e7",
  headerTextColor: "#1e1e1e",
  headerOpacity: 1,
  headerBlur: 0,
  headerBorderColor: "#1e1e1e",
  headerBorderOpacity: 0.2,
  headerDropdownTheme: "light",
  photoGridTheme: "dark",
} satisfies BrandingBootstrapData;

interface RuntimeWindow extends Window {
  __INITIAL_DATA__?: {
    albums?: AlbumsBootstrapData;
    externalLinks?: ExternalLinksBootstrapData;
  };
  __RUNTIME_BRANDING__?: BrandingBootstrapData;
}

const EMPTY_ALBUMS: AlbumsBootstrapData = [];
const EMPTY_LINKS: ExternalLinksBootstrapData = { externalLinks: [] };

// Server-rendered content is public. Refresh the album index when the session
// changes, and refresh only the affected resource when a setting changes.
function useBootstrapResource<T>(
  endpoint: string,
  changedEvent: string,
  initial: T | undefined,
  fallback: T,
  ready: boolean,
  authenticated = false
) {
  const [value, setValue] = useState(initial ?? fallback);
  const useInitial = useRef(initial !== undefined);

  useEffect(() => {
    if (!ready) return;
    let request: AbortController | undefined;
    const refresh = async () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const response = await fetchWithRateLimitCheck(`${API_URL}${endpoint}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error(`Failed to fetch ${endpoint}`);
        const data: T = await response.json();
        if (!controller.signal.aborted) setValue(data ?? fallback);
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.message === "Rate limited")) return;
        error(`Failed to fetch ${endpoint}`, err);
        trackError(`Failed to fetch ${endpoint}`, "app_initialization");
        setValue(fallback);
      }
    };
    if (!useInitial.current || authenticated) void refresh();
    useInitial.current = false;
    window.addEventListener(changedEvent, refresh);
    return () => {
      request?.abort();
      window.removeEventListener(changedEvent, refresh);
    };
  }, [endpoint, changedEvent, fallback, ready, authenticated]);

  return value;
}

// PrimesRedirect component forces a full page load to the primes static page
function PrimesRedirect() {
  const { t } = useTranslation();
  useEffect(() => {
    // Force a full page reload to the primes page
    window.location.replace("/primes/");
  }, []);
  return <div className="loading">{t("common.loading")}</div>;
}

// NotFoundRedirect component updates URL to /404 for catch-all routes
function NotFoundRedirect() {
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    // Only redirect if we're not already at /404
    if (location.pathname !== "/404") {
      navigate("/404", { replace: true });
    }
  }, [navigate, location.pathname]);

  return <NotFound />;
}

// RateLimitError component for 429 error page
function RateLimitError() {
  const { t } = useTranslation();

  return (
    <div className="error rate-limit-error">
      <h1>{t("seo.rateLimitDescription")}</h1>
      <p>{t("app.rateLimitAction")}</p>
      <div className="not-found-actions">
        <Link to="/" className="home-button" reloadDocument>
          {t("app.headBackHome")}
        </Link>
      </div>
    </div>
  );
}

/**
 * Main App component that:
 * - Manages application state
 * - Handles data fetching
 * - Sets up routing
 * - Renders the main layout
 */
function App() {
  const { t } = useTranslation();

  const location = useLocation();
  const navigate = useNavigate();
  const { isAuthenticated } = useAuth();
  const [setupComplete, setSetupComplete] = useState<boolean | null>(null);
  const [missingAlbum, setMissingAlbum] = useState<string>();
  // React Router already decodes route params, including literal percent signs.
  const currentAlbum = useMatch("/album/:album")?.params.album;
  const runtime = window as RuntimeWindow;
  const ready = setupComplete === true;
  const albumData = useBootstrapResource(
    "/api/albums", "albums-updated", runtime.__INITIAL_DATA__?.albums,
    EMPTY_ALBUMS, ready, isAuthenticated
  );
  const { albums, folders } = useMemo(
    () => processAlbumData(albumData, isAuthenticated),
    [albumData, isAuthenticated]
  );
  const { externalLinks } = useBootstrapResource(
    "/api/external-pages", "external-links-updated",
    runtime.__INITIAL_DATA__?.externalLinks, EMPTY_LINKS, ready
  );
  const branding = useBootstrapResource<BrandingBootstrapData>(
    "/api/branding", "branding-updated", runtime.__RUNTIME_BRANDING__,
    DEFAULT_BRANDING, ready
  );
  const [preview, setPreview] = useState<BrandingBootstrapData>({});
  const {
    siteName, headerAvatarPath, headerAvatarBase64, avatarCacheBust,
    primaryColor, secondaryColor, headerTheme, headerBackgroundColor,
    headerTextColor, headerOpacity, headerBlur, headerBorderColor,
    headerBorderOpacity, headerDropdownTheme, photoGridTheme,
  } = { ...DEFAULT_BRANDING, ...branding, ...preview };
  const headerProps = {
    albums, folders, externalLinks, siteName,
    headerAvatarPath, headerAvatarBase64, avatarCacheBust,
  };

  useServiceWorkerNavigationReload();

  useEffect(() => {
    // The responsive column helper also reads this value after branding edits.
    runtime.__RUNTIME_BRANDING__ = branding;
    document.documentElement.dataset.animatedBackground = String(branding.enableAnimatedBackground !== false);
    if (branding.language && i18n.language !== branding.language) {
      void i18n.changeLanguage(branding.language);
    }
  }, [branding, runtime]);

  // Custom site styling must leave the document before the first paint of
  // sensitive views, even when React Router navigates without a page reload.
  const publicGallery = setupComplete !== false &&
    /^\/(?:license|album\/[^/]+|video\/[^/]+\/[^/]+)?\/?$/i.test(location.pathname);
  useLayoutEffect(() => {
    const style = document.getElementById("custom-css") ?? document.createElement("style");
    if (!publicGallery || !branding.customCSS) {
      style.remove();
      return;
    }
    style.id = "custom-css";
    style.textContent = branding.customCSS;
    if (!style.isConnected) document.head.appendChild(style);
    return () => style.remove();
  }, [branding.customCSS, publicGallery]);

  useEffect(() => {
    const controller = new AbortController();
    // A stalled setup probe must not block existing installations indefinitely.
    const timeout = window.setTimeout(() => {
      controller.abort();
      setSetupComplete(true);
    }, 10000);
    fetchWithRateLimitCheck(`${API_URL}/api/setup/status`, {
      signal: controller.signal,
      cache: "no-store",
    }).then(async (response) => {
      if (!response.ok) throw new Error(`Setup status returned ${response.status}`);
      const data = await response.json();
      if (!controller.signal.aborted) setSetupComplete(data.setupComplete !== false);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      error("Setup check failed:", err);
      // Only show the setup wizard after explicit confirmation.
      setSetupComplete(true);
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  useEffect(() => {
    // Make rate limiting a normal route so the history and home links still work.
    window.handleRateLimit = () => {
      if (window.location.pathname !== "/429") navigate("/429", { replace: true });
    };
    return () => {
      delete window.handleRateLimit;
    };
  }, [navigate]);

  // Apply theme colors to CSS custom properties
  useEffect(() => {
    document.documentElement.style.setProperty("--primary-color", primaryColor);
    document.documentElement.style.setProperty(
      "--secondary-color",
      secondaryColor
    );
  }, [primaryColor, secondaryColor]);

  // Apply header theme to document for CSS styling
  useEffect(() => {
    document.documentElement.setAttribute("data-header-theme", headerTheme);
    document.documentElement.setAttribute("data-photo-grid-theme", photoGridTheme);
    document.documentElement.setAttribute("data-header-dropdown-theme", headerDropdownTheme);
    // Apply custom colors as CSS variables when custom theme is selected
    if (headerTheme === "custom") {
      document.documentElement.style.setProperty("--header-bg-color", headerBackgroundColor);
      document.documentElement.style.setProperty("--header-text-color", headerTextColor);
      document.documentElement.style.setProperty("--header-opacity", String(headerOpacity));
      document.documentElement.style.setProperty("--header-blur", String(headerBlur));
      document.documentElement.style.setProperty("--header-border-color", headerBorderColor);
      document.documentElement.style.setProperty("--header-border-opacity", String(headerBorderOpacity));
    }
  }, [headerTheme, headerBackgroundColor, headerTextColor, headerOpacity, headerBlur, headerBorderColor, headerBorderOpacity, headerDropdownTheme, photoGridTheme]);

  useEffect(() => {
    const update = (event: Event) => {
      const changes = (event as CustomEvent<BrandingBootstrapData>).detail;
      setPreview(changes);
    };
    window.addEventListener("header-theme-preview", update);
    return () => window.removeEventListener("header-theme-preview", update);
  }, []);

  useEffect(() => {
    setMissingAlbum(undefined);
    const path = location.pathname;
    // Do not include access tokens in page-view events.
    const publicPath = path.replace(/^\/(shared|invite|reset-password)\/.+$/i, "/$1");
    const title = currentAlbum ? `${currentAlbum} - Album` :
      path === "/" ? "Homepage" : path === "/license" ? "License" : undefined;
    trackPageView(publicPath, title);
  }, [location.pathname, currentAlbum]);

  // A fresh install has no avatar or albums. Wait for setup status before
  // requesting them, while preserving the instant server-rendered homepage.
  if (setupComplete === null && !runtime.__INITIAL_DATA__) {
    return <div className="photo-grid-loading" role="status">{t("common.checkingSetupStatus")}</div>;
  }

  // Show setup wizard if setup is not complete
  if (setupComplete === false) {
    return (
      <Suspense
        fallback={
          <div className="photo-grid-loading">
            <div className="loading-spinner"></div>
            <p>{t("app.loadingSetup")}</p>
          </div>
        }
      >
        <SetupWizard />
      </Suspense>
    );
  }

  // Check if current route is a standalone page (no main layout)
  const isStandalonePage = /^\/(shared|setup|logs|video)(?:\/|$)/i.test(location.pathname);

  // Standalone pages render without the main layout
  if (isStandalonePage) {
    return (
      <div className="app">
        <Suspense
          fallback={
            <div className="photo-grid-loading">
              <div className="loading-spinner"></div>
              <p>{t("common.loading")}</p>
            </div>
          }
        >
          <Routes>
            <Route path="/shared/:secretKey" element={<SharedAlbum {...headerProps} />} />
            <Route path="/setup" element={<SetupWizard />} />
            <Route path="/logs" element={<LogViewer />} />
            <Route path="/video/:album/:filename" element={<VideoPage />} />
            <Route path="*" element={<NotFoundRedirect />} />
          </Routes>
        </Suspense>
      </div>
    );
  }

  // Main application layout for regular pages
  return (
    <div className="app">
      <Header
        {...headerProps}
        currentAlbum={currentAlbum !== missingAlbum ? currentAlbum : undefined}
      />

      {isAuthenticated && <SSEToaster />}

      <main className="main-content">
        {currentAlbum && currentAlbum !== missingAlbum && (
          <h1 className="main-content-title">{currentAlbum}</h1>
        )}
        <StructuredData siteName={siteName} />
        <Suspense
          fallback={
            <div className="photo-grid-loading">
              <div className="loading-spinner"></div>
              <p>{t('common.loading')}</p>
            </div>
          }
        >
          <Routes>
            <Route
              path="/"
              element={
                <>
                  <SEO
                    title={t("seo.homepageTitle", { siteName })}
                    description={t("seo.homepageDescription", { siteName })}
                  />
                  <ContentGrid album="homepage" albums={albums} />
                </>
              }
            />
            <Route
              path="/album/:album"
              element={
                <>
                  <SEO
                    title={t("seo.albumTitle", { albumName: currentAlbum, siteName })}
                    description={t("seo.albumDescription", { albumName: currentAlbum, siteName })}
                    url={`${SITE_URL}/album/${encodeURIComponent(currentAlbum ?? "")}`}
                    image={`${SITE_URL}/photos/avatar.png`}
                  />
                  <ContentGrid
                    key={currentAlbum}
                    album={currentAlbum ?? ""}
                    onAlbumNotFound={() => setMissingAlbum(currentAlbum)}
                  />
                </>
              }
            />
            <Route
              path="/license"
              element={
                <>
                  <SEO
                    title={t("seo.licenseTitle", { siteName })}
                    description={t("seo.licenseDescription", { siteName })}
                    url={`${SITE_URL}/license`}
                  />
                  <License />
                </>
              }
            />
            <Route path="/admin" element={<AdminPortal />} />
            <Route path="/admin/login" element={<AdminPortal />} />
            <Route path="/admin/login/password" element={<AdminPortal />} />
            <Route path="/admin/login/passkey" element={<AdminPortal />} />
            <Route path="/admin/albums" element={<AdminPortal />} />
            <Route path="/admin/metrics" element={<AdminPortal />} />
            <Route path="/admin/settings/*" element={<AdminPortal />} />
            <Route path="/admin/profile" element={<AdminPortal />} />
            <Route
              path="/auth/error"
              element={
                <>
                  <SEO
                    title={t("seo.authErrorTitle", { siteName })}
                    description={t("seo.authErrorDescription")}
                    url={`${SITE_URL}/auth/error`}
                  />
                  <AuthError />
                </>
              }
            />
            <Route
              path="/invite/:token"
              element={
                <>
                  <SEO
                    title={t("seo.inviteTitle", { siteName })}
                    description={t("seo.inviteDescription")}
                    url={`${SITE_URL}/invite`}
                  />
                  <InviteSignup />
                </>
              }
            />
            <Route
              path="/reset-password"
              element={
                <>
                  <SEO
                    title={t("seo.passwordResetTitle", { siteName })}
                    description={t("seo.passwordResetDescription")}
                    url={`${SITE_URL}/reset-password`}
                  />
                  <PasswordResetRequest />
                </>
              }
            />
            <Route
              path="/reset-password/:token"
              element={
                <>
                  <SEO
                    title={t("seo.passwordResetCompleteTitle", { siteName })}
                    description={t("seo.passwordResetCompleteDescription")}
                    url={`${SITE_URL}/reset-password`}
                  />
                  <PasswordResetComplete />
                </>
              }
            />
            <Route path="/primes" element={<PrimesRedirect />} />
            <Route path="/primes/*" element={<PrimesRedirect />} />
            <Route
              path="/404"
              element={
                <>
                  <SEO
                    title={t("seo.notFoundTitle", { siteName })}
                    description={t("seo.notFoundDescription")}
                    url={`${SITE_URL}/404`}
                  />
                  <NotFound />
                </>
              }
            />
            <Route
              path="/429"
              element={
                <>
                  <SEO
                    title={t("seo.rateLimitTitle", { siteName })}
                    description={t("seo.rateLimitDescription")}
                    url={`${SITE_URL}/429`}
                  />
                  <RateLimitError />
                </>
              }
            />
            <Route
              path="*"
              element={
                <>
                  <SEO
                    title={t("seo.notFoundTitle", { siteName })}
                    description={t("seo.notFoundDescription")}
                    url={`${SITE_URL}/404`}
                  />
                  <NotFoundRedirect />
                </>
              }
            />
          </Routes>
        </Suspense>
      </main>
      {!location.pathname.startsWith("/admin") && <Footer siteName={siteName} />}
    </div>
  );
}

/**
 * AppWrapper component that:
 * - Sets up the router
 * - Includes ScrollToTop component
 * - Wraps app with SSEToasterProvider for global job state
 * - Renders the main App component
 */
function AppWrapper() {
  return (
    <Router>
      <AuthProvider>
        <SSEToasterProvider>
          <ScrollToTop />
          <App />
        </SSEToasterProvider>
      </AuthProvider>
    </Router>
  );
}

export default AppWrapper;
