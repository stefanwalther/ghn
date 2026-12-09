import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import SettingsPage from "@/app/settings/page";
import { SYNC_SETTINGS_KEY } from "@/lib/sync-settings";
import { resetUIStore } from "@/lib/ui-store";
import { renderWithQuery } from "./support/render-with-query";

const settingsDatabasePayload = {
  database: { configPath: "/cfg/config.json", databasePath: "/data/ghn.db", sizeBytes: 4096 },
};

const settingsGithubPayload = {
  github: {
    connected: true,
    viewerLogin: "octo",
    reason: null,
    tokenPresent: true,
    tokenSource: "env",
    ghCliAuthenticated: true,
    ghCliDetail: null,
  },
};

function stubSettingsFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/settings/database")) {
      return Response.json(settingsDatabasePayload);
    }
    if (url.includes("/api/settings/github")) {
      return Response.json(settingsGithubPayload);
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  localStorage.clear();
  resetUIStore();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Settings sync preference", () => {
  test("defaults to on open and tab return", async () => {
    stubSettingsFetch();
    renderWithQuery(<SettingsPage />);

    await screen.findByRole("radiogroup", { name: "Automatic sync" });
    expect(
      screen.getByRole("radio", { name: "On open and tab return" })
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "Manual only" })).toHaveAttribute(
      "aria-checked",
      "false"
    );
  });

  test("persists the selected sync mode across remount and syncs via storage events", async () => {
    stubSettingsFetch();
    const { unmount } = renderWithQuery(<SettingsPage />);

    await screen.findByRole("radiogroup", { name: "Automatic sync" });
    fireEvent.click(screen.getByRole("radio", { name: "Every 5 minutes" }));

    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "Every 5 minutes" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });
    expect(JSON.parse(localStorage.getItem(SYNC_SETTINGS_KEY) as string)).toEqual({
      mode: "5m",
    });

    unmount();
    renderWithQuery(<SettingsPage />);

    await screen.findByRole("radiogroup", { name: "Automatic sync" });
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "Every 5 minutes" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });

    // Simulate another tab switching to Manual only.
    localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify({ mode: "manual" }));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: SYNC_SETTINGS_KEY }));
    });
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "Manual only" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });
  });

  test("reverts to the last confirmed mode when storage writes fail", async () => {
    stubSettingsFetch();
    renderWithQuery(<SettingsPage />);
    await screen.findByRole("radiogroup", { name: "Automatic sync" });

    const setItemSpy = vi.spyOn(window.localStorage, "setItem").mockImplementationOnce(() => {
      throw new Error("private mode");
    });
    try {
      fireEvent.click(screen.getByRole("radio", { name: "Manual only" }));
      await waitFor(() => {
        expect(
          screen.getByRole("radio", { name: "On open and tab return" })
        ).toHaveAttribute("aria-checked", "true");
      });
    } finally {
      setItemSpy.mockRestore();
    }
  });

  test("supports roving tabIndex and arrow-key navigation across options", async () => {
    stubSettingsFetch();
    renderWithQuery(<SettingsPage />);
    await screen.findByRole("radiogroup", { name: "Automatic sync" });

    const focusOpt = screen.getByRole("radio", { name: "On open and tab return" });
    const fiveMinOpt = screen.getByRole("radio", { name: "Every 5 minutes" });
    const fifteenMinOpt = screen.getByRole("radio", { name: "Every 15 minutes" });
    const manualOpt = screen.getByRole("radio", { name: "Manual only" });

    // Only the active radio option participates in the Tab sequence.
    expect(focusOpt).toHaveAttribute("tabindex", "0");
    expect(fiveMinOpt).toHaveAttribute("tabindex", "-1");
    expect(fifteenMinOpt).toHaveAttribute("tabindex", "-1");
    expect(manualOpt).toHaveAttribute("tabindex", "-1");

    focusOpt.focus();
    fireEvent.keyDown(focusOpt, { key: "ArrowRight" });
    expect(document.activeElement).toBe(fiveMinOpt);
    expect(fiveMinOpt).toHaveAttribute("aria-checked", "true");
    expect(fiveMinOpt).toHaveAttribute("tabindex", "0");
    expect(focusOpt).toHaveAttribute("tabindex", "-1");

    fireEvent.keyDown(fiveMinOpt, { key: "ArrowDown" });
    expect(document.activeElement).toBe(fifteenMinOpt);
    expect(fifteenMinOpt).toHaveAttribute("aria-checked", "true");

    // ArrowUp/ArrowLeft move backward and wrap from the first option to the last.
    fireEvent.keyDown(fifteenMinOpt, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(fiveMinOpt);
    fireEvent.keyDown(fiveMinOpt, { key: "ArrowUp" });
    expect(document.activeElement).toBe(focusOpt);
    fireEvent.keyDown(focusOpt, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(manualOpt);
    expect(manualOpt).toHaveAttribute("aria-checked", "true");
  });
});
