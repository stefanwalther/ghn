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

    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("private mode");
    });

    fireEvent.click(screen.getByRole("radio", { name: "Manual only" }));
    await waitFor(() => {
      expect(
        screen.getByRole("radio", { name: "On open and tab return" })
      ).toHaveAttribute("aria-checked", "true");
    });
  });
});
