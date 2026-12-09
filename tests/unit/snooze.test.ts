import { afterEach, describe, expect, test, vi } from "vitest";
import {
  formatSnoozeUntil,
  formatWokeSince,
  isSnoozed,
  isWoke,
  nextSnoozeWakeAt,
  snoozePresets,
  wokeAtOf,
} from "@/lib/snooze";

describe("snooze presets", () => {
  test("presets are ordered and in the future", () => {
    const now = new Date(2026, 5, 15, 10, 0, 0).getTime();
    const presets = snoozePresets(now);
    expect(presets.map((p) => p.value)).toEqual([
      "1h",
      "3h",
      "evening",
      "tomorrow",
      "nextWeek",
      "nextMonth",
    ]);
    for (const p of presets) expect(p.at).toBeGreaterThan(now);
    expect(presets[0]?.at).toBe(now + 3600 * 1000);
    expect(presets[2]?.at).toBe(new Date(2026, 5, 15, 18, 0, 0).getTime());
    expect(presets[3]?.at).toBe(new Date(2026, 5, 16, 9, 0, 0).getTime());
    expect(presets[4]?.at).toBe(new Date(2026, 5, 22, 9, 0, 0).getTime());
    expect(presets[5]?.at).toBe(new Date(2026, 6, 15, 9, 0, 0).getTime());
  });

  test("evening rolls to tomorrow after 18:00", () => {
    const now = new Date(2026, 5, 15, 20, 0, 0).getTime();
    const evening = snoozePresets(now)[2];
    expect(evening?.at).toBe(new Date(2026, 5, 16, 18, 0, 0).getTime());
  });

  test("isSnoozed respects expiry", () => {
    const now = 1000;
    expect(isSnoozed(null, now)).toBe(false);
    expect(isSnoozed(now + 1, now)).toBe(true);
    expect(isSnoozed(now, now)).toBe(false);
    expect(isSnoozed(now - 1, now)).toBe(false);
  });

  test("isWoke and wokeAtOf flip once snoozedUntil elapses", () => {
    const now = 1000;
    expect(isWoke(null, now)).toBe(false);
    expect(isWoke(now + 1, now)).toBe(false);
    expect(isWoke(now, now)).toBe(true);
    expect(isWoke(now - 1, now)).toBe(true);
    expect(wokeAtOf(null, now)).toBeNull();
    expect(wokeAtOf(now + 1, now)).toBeNull();
    expect(wokeAtOf(now, now)).toBe(now);
    expect(wokeAtOf(now - 50, now)).toBe(now - 50);
  });

  test("nextSnoozeWakeAt picks the earliest future wake time", () => {
    const now = 1000;
    expect(nextSnoozeWakeAt([], now)).toBeNull();
    expect(nextSnoozeWakeAt([null, undefined, now - 10, now], now)).toBeNull();
    expect(nextSnoozeWakeAt([null, now + 500, now + 100, now - 5, now + 300], now)).toBe(
      now + 100
    );
  });

  test("formatWokeSince formats today, yesterday, and earlier wakes", () => {
    const now = new Date(2026, 5, 15, 14, 0, 0).getTime();
    expect(formatWokeSince(null, now)).toBeNull();
    expect(formatWokeSince(new Date(2026, 5, 15, 9, 0, 0).getTime(), now)).toContain("Today");
    expect(formatWokeSince(new Date(2026, 5, 14, 18, 0, 0).getTime(), now)).toContain("Yesterday");
    const earlier = new Date(2026, 5, 10, 9, 0, 0).getTime();
    const label = formatWokeSince(earlier, now);
    expect(label).not.toBeNull();
    expect(label).not.toContain("Today");
    expect(label).not.toContain("Yesterday");
  });

  test("formatSnoozeUntil labels", () => {
    const now = new Date(2026, 5, 15, 10, 0, 0).getTime();
    expect(formatSnoozeUntil(null, now)).toBe("Not snoozed");
    expect(formatSnoozeUntil(now - 1, now)).toBe("Not snoozed");
    expect(formatSnoozeUntil(new Date(2026, 5, 15, 18, 0, 0).getTime(), now)).toContain("Today");
    expect(formatSnoozeUntil(new Date(2026, 5, 16, 9, 0, 0).getTime(), now)).toContain("Tomorrow");
    expect(formatSnoozeUntil(new Date(2026, 5, 22, 9, 0, 0).getTime(), now)).toContain("Mon");
  });
});

// The presets and the snooze label run for every repository row, so they
// reuse cached formatters instead of building new locale data per call.
describe("cached date formatting", () => {
  const time = (ts: number) =>
    new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const weekday = (ts: number) =>
    new Date(ts).toLocaleDateString(undefined, { weekday: "short" });
  const monthDay = (ts: number) =>
    new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("preset labels match the locale formatting they replace", () => {
    const now = new Date(2026, 5, 15, 10, 0, 0).getTime();
    const presets = snoozePresets(now);
    const byValue = Object.fromEntries(presets.map((p) => [p.value, p]));
    expect(byValue["1h"]?.label).toBe(`In 1 hour (${time(now + 3600 * 1000)})`);
    expect(byValue["evening"]?.label).toBe(`This evening (${time(byValue["evening"]!.at)})`);
    const mon = byValue["nextWeek"]!.at;
    expect(byValue["nextWeek"]?.label).toBe(`Next week (${weekday(mon)} ${time(mon)})`);
    const month = byValue["nextMonth"]!.at;
    expect(byValue["nextMonth"]?.label).toBe(`Next month (${monthDay(month)} ${time(month)})`);
  });

  test("the snooze label matches the locale formatting it replaces", () => {
    const now = new Date(2026, 5, 15, 10, 0, 0).getTime();
    const today = new Date(2026, 5, 15, 18, 0, 0).getTime();
    const later = new Date(2026, 5, 22, 9, 0, 0).getTime();
    expect(formatSnoozeUntil(today, now)).toBe(`Today ${time(today)}`);
    expect(formatSnoozeUntil(later, now)).toBe(`${weekday(later)} ${time(later)}`);
  });

  test("formatting does not allocate per-call locale formatters", () => {
    const timeSpy = vi.spyOn(Date.prototype, "toLocaleTimeString");
    const dateSpy = vi.spyOn(Date.prototype, "toLocaleDateString");
    const now = new Date(2026, 5, 15, 10, 0, 0).getTime();
    for (let i = 0; i < 50; i++) snoozePresets(now + i * 60_000);
    formatSnoozeUntil(new Date(2026, 5, 22, 9, 0, 0).getTime(), now);
    formatWokeSince(new Date(2026, 5, 10, 9, 0, 0).getTime(), now);
    expect(timeSpy).not.toHaveBeenCalled();
    expect(dateSpy).not.toHaveBeenCalled();
  });
});
