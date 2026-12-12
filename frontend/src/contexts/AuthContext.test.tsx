import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { AuthProvider } from "./AuthProvider";
import { useAuth } from "./AuthContext";

vi.mock("../config", () => ({ API_URL: "" }));

describe("auth state", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("does not report logout success when the server rejects logout", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ authenticated: true, user: { id: 123 } }))
      .mockResolvedValueOnce(Response.json({ success: false }, { status: 503 })));
    const { result } = renderHook(useAuth, { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.isAuthenticated).toBe(true));
    await expect(result.current.logout()).rejects.toThrow();
    expect(result.current.isAuthenticated).toBe(true);
  });

  it("ignores a delayed status response from before logout and refreshes login options", async () => {
    let finish!: (value: Response) => void;
    const slow = new Promise<Response>(resolve => { finish = resolve; });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ authenticated: true, user: { id: 123 } }))
      .mockReturnValueOnce(slow)
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ authenticated: false, availableAuthMethods: { passkey: true } })));
    const { result } = renderHook(useAuth, { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.isAuthenticated).toBe(true));
    await act(async () => {
      const check = result.current.checkAuth();
      await result.current.logout();
      finish(Response.json({ authenticated: true, user: { id: 123 } }));
      await check;
    });
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.user).toBeNull();
    expect(result.current.availableAuthMethods?.passkey).toBe(true);
  });
});
