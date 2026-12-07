import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import SettingsPage from "@/app/settings/page";
import { FEATURE_FLAGS_KEY } from "@/lib/feature-flags";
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

function toggle(): HTMLElement {
  return screen.getByRole("checkbox", { name: "Show the event queue progressbar" });
}

beforeEach(() => {
  localStorage.clear();
  resetUIStore();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings experimental features", () => {
  test("the progressbar toggle is off by default", async () => {
    stubSettingsFetch();
    renderWithQuery(<SettingsPage />);

    await screen.findByText("Experimental features");
    expect(toggle()).not.toBeChecked();
  });

  test("toggling persists the flag and survives a remount", async () => {
    stubSettingsFetch();
    const { unmount } = renderWithQuery(<SettingsPage />);

    await screen.findByText("Experimental features");
    fireEvent.click(toggle());

    await waitFor(() => {
      expect(toggle()).toBeChecked();
    });
    expect(JSON.parse(localStorage.getItem(FEATURE_FLAGS_KEY) as string)).toEqual({
      eventQueue: false,
      eventQueueProgressbar: true,
    });

    unmount();
    renderWithQuery(<SettingsPage />);

    await screen.findByText("Experimental features");
    await waitFor(() => {
      expect(toggle()).toBeChecked();
    });

    fireEvent.click(toggle());
    await waitFor(() => {
      expect(toggle()).not.toBeChecked();
    });
    expect(JSON.parse(localStorage.getItem(FEATURE_FLAGS_KEY) as string)).toEqual({
      eventQueue: false,
      eventQueueProgressbar: false,
    });
  });
});
