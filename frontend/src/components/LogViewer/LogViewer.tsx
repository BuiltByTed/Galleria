import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { API_URL } from "../../config";

// /logs normally bypasses React. When a proxy serves the SPA for this URL,
// redirect only to a distinct backend endpoint to avoid a reload loop.
export default function LogViewer() {
  const { t } = useTranslation();
  const target = new URL(`${API_URL}/logs`, window.location.origin).href;
  useEffect(() => {
    if (target !== window.location.href) window.location.replace(target);
  }, [target]);

  return (
    <main className="gallery-empty">
      <p role="alert">{t("app.unableToConnect")}</p>
      <a className="gallery-action" href={target} referrerPolicy="no-referrer">
        {t("advancedSettings.viewLiveLogs")}
      </a>
    </main>
  );
}
