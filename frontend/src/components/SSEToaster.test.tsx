import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SSEToasterProvider } from "../contexts/SSEToasterProvider";
import { useSSEToaster } from "../contexts/SSEToasterContext";
import SSEToaster from "./SSEToaster";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function JobControls({ stop }: { stop: () => void }) {
  const jobs = useSSEToaster();
  return (
    <>
      <button type="button" onClick={() => {
        jobs.setOptimizationKind("video");
        jobs.setIsOptimizationRunning(true);
        jobs.setStopOptimizationHandler(() => stop);
      }}>Start video</button>
      <button type="button" onClick={() => jobs.setIsUploading(true)}>Start upload</button>
      <SSEToaster />
    </>
  );
}

describe("job progress", () => {
  afterEach(() => {
    cleanup();
    document.body.style.overflow = "";
  });

  it("does not expose a video stop button while an upload is selected", () => {
    const stop = vi.fn();
    render(<SSEToasterProvider><JobControls stop={stop} /></SSEToasterProvider>);
    fireEvent.click(screen.getByText("Start upload"));
    fireEvent.click(screen.getByText("Start video"));
    expect(screen.queryByRole("button", { name: "common.stop" })).toBeNull();
    expect(screen.getByRole("progressbar").getAttribute("value")).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "advancedSettings.regenerationControls.videoOptimization" }));
    fireEvent.click(screen.getByRole("button", { name: "common.stop" }));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("restores existing body scroll styles on Escape and unmount", () => {
    document.body.style.overflow = "auto";
    const view = render(<SSEToasterProvider><JobControls stop={vi.fn()} /></SSEToasterProvider>);
    fireEvent.click(screen.getByText("Start video"));
    fireEvent.click(screen.getByRole("button", { name: "common.maximize" }));
    expect(document.body.style.overflow).toBe("hidden");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.body.style.overflow).toBe("auto");
    fireEvent.click(screen.getByRole("button", { name: "common.maximize" }));
    view.unmount();
    expect(document.body.style.overflow).toBe("auto");
  });
});
