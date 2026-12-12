import { expect, test, vi } from "vitest";

// Simulate an outstanding translation even when the shipped catalogs are complete.
vi.mock("./locales/fr.json", () => ({
  default: { fixture: { live: "Traduit", pending: "[EN] Outdated label" } },
}));
vi.mock("./locales/en.json", () => ({
  default: { fixture: { live: "Translated", pending: "Updated label" } },
}));

test("uses runtime branding without another network request, then follows explicit language changes", async () => {
  const fetch = vi.fn();
  const runtime = window as Window & { __RUNTIME_BRANDING__?: { language: string } };
  vi.stubGlobal("fetch", fetch);
  runtime.__RUNTIME_BRANDING__ = { language: "fr" };
  try {
    const { default: i18n, initPromise } = await import("./config");
    await initPromise;
    expect(i18n.resolvedLanguage).toBe("fr");
    expect(document.documentElement.lang).toBe("fr");
    expect(i18n.t("fixture.live")).toBe("Traduit");
    expect(i18n.t("fixture.pending")).toBe("Updated label");
    await i18n.changeLanguage("th");
    expect(document.documentElement.lang).toBe("th");
    const title = i18n.t("seo.albumTitle", { albumName: "Spring", siteName: "Gallery" });
    expect(title).toContain("Spring");
    expect(title).toContain("Gallery");
    expect(i18n.t("sse.progress", { progress: 30 })).toBe("30%");
    expect(fetch).not.toHaveBeenCalled();
    await i18n.changeLanguage("en");
  } finally {
    delete runtime.__RUNTIME_BRANDING__;
    vi.unstubAllGlobals();
  }
});
