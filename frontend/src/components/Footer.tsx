import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { API_URL } from "../config";
import { fetchWithRateLimitCheck } from "../utils/fetchWrapper";
import { debug } from "../utils/logger";
import "./Footer.css";

export default function Footer({ siteName = "Galleria" }: { siteName?: string }) {
  const { t } = useTranslation();
  const [currentYear, setCurrentYear] = useState(() => new Date().getFullYear());

  useEffect(() => {
    const controller = new AbortController();
    fetchWithRateLimitCheck(`${API_URL}/api/current-year`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const { year } = await response.json();
        if (Number.isInteger(year)) setCurrentYear(year);
      })
      .catch(err => {
        if (!controller.signal.aborted) debug("Using local year", err);
      });
    return () => controller.abort();
  }, []);

  return (
    <footer className="footer">
      <span className="footer-credit">&copy; {currentYear} {siteName}</span>
      <span className="footer-powered-by">
        {t("footer.poweredBy")}{" "}
        <a href="https://galleria.website" target="_blank" rel="noopener noreferrer">
          Galleria
        </a>
      </span>
      <div className="footer-links">
        <Link to="/license">{t("footer.license")}</Link>
        <Link to="/admin">{t("footer.signIn")}</Link>
      </div>
    </footer>
  );
}
