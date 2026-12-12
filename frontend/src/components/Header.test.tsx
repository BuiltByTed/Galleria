import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Header, { type HeaderProps } from "./Header";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("../config", () => ({ API_URL: "" }));
vi.mock("../contexts/AuthContext", () => ({
  useAuth: () => ({ isAuthenticated: false, user: null }),
}));
vi.mock("../utils/analytics", () => ({
  trackDropdownOpen: vi.fn(), trackDropdownClose: vi.fn(), trackAlbumNavigation: vi.fn(),
  trackExternalLinkClick: vi.fn(), trackLogout: vi.fn(),
}));

function renderHeader(props: Partial<HeaderProps> = {}) {
  return render(
    <MemoryRouter>
      <Header
        siteName="Galleria"
        headerAvatarPath="/photos/avatar-header.webp"
        avatarCacheBust={1}
        albums={["100% Fun", "South"]}
        externalLinks={[]}
        {...props}
      />
    </MemoryRouter>
  );
}

describe("gallery navigation", () => {
  afterEach(cleanup);

  it("opens navigable album links, supports arrow keys and restores focus on Escape", () => {
    renderHeader();
    const trigger = screen.getByRole("button", { name: "header.albums" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const first = screen.getByRole("link", { name: "100% Fun" });
    expect(first.getAttribute("href")).toBe("/album/100%25%20Fun");
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("link", { name: "100% Fun" })).toBeNull();
  });

  it("filters large catalogs across collapsed folders", () => {
    renderHeader({
      folders: [{ id: 12, name: "Travel", published: true }],
      albums: [
        ...Array.from({ length: 8 }, (_, index) => ({ name: `Photo ${index}`, published: true })),
        { name: "Vienna", folder_id: 12, published: true },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "header.albums" }));
    expect(screen.queryByRole("link", { name: "Vienna" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "vien" } });
    expect(screen.getByRole("link", { name: "Vienna" }).getAttribute("href")).toBe("/album/Vienna");
    expect(screen.queryByRole("link", { name: "Photo 1" })).toBeNull();
  });

  it("allows safe external links and local paths without leaking the current URL", () => {
    renderHeader({
      externalLinks: [
        { title: "Profile", url: "https://example.com/" },
        { title: "Local", url: "/license" },
        { title: "Protocol-relative", url: "//other.example/" },
        { title: "Unsupported", url: "data:,ignored" },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "header.links" }));
    expect(screen.getByRole("link", { name: "Profile" }).getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(screen.getByRole("link", { name: "Local" }).getAttribute("href")).toBe("/license");
    expect(screen.queryByRole("link", { name: "Protocol-relative" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Unsupported" })).toBeNull();
  });
});
