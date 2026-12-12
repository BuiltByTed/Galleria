import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { SSEToasterProvider } from "./SSEToasterProvider";
import { useSSEToaster } from "./SSEToasterContext";

describe("background job state", () => {
  afterEach(cleanup);

  it("notifies the current title listener and treats arbitrary album names as data", () => {
    const { result } = renderHook(useSSEToaster, { wrapper: SSEToasterProvider });
    const first = vi.fn();
    const second = vi.fn();
    const { addTitleUpdate, getBufferedUpdates, setOnTitleUpdate } = result.current;
    act(() => setOnTitleUpdate(first));
    expect(first).not.toHaveBeenCalled();
    act(() => setOnTitleUpdate(second));
    addTitleUpdate("constructor", "__proto__", "Street");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("constructor", "__proto__", "Street");
    const buffered = getBufferedUpdates("constructor");
    expect(buffered["__proto__"]).toBe("Street");
    expect(Object.keys(getBufferedUpdates("constructor"))).toHaveLength(0);
  });

  it("bounds console output and clears jobs, logs, streams and title buffers at logout", () => {
    const { result } = renderHook(useSSEToaster, { wrapper: SSEToasterProvider });
    const stream = new AbortController();
    result.current.titlesAbortController.current = stream;
    act(() => {
      result.current.setGeneratingTitles(true);
      result.current.setTitlesOutput(Array.from({ length: 1200 }, (_, index) => String(index)));
      result.current.addTitleUpdate("Album", "File", "Title");
    });
    expect(result.current.titlesOutput).toHaveLength(500);
    expect(result.current.titlesOutput[499]).toBe("1199");
    act(() => { window.dispatchEvent(new Event("user-logged-out")); });
    expect(stream.signal.aborted).toBe(true);
    expect(result.current.generatingTitles).toBe(false);
    expect(result.current.titlesOutput).toHaveLength(0);
    expect(Object.keys(result.current.getBufferedUpdates("Album"))).toHaveLength(0);
  });
});
