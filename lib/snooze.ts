export interface SnoozePreset {
  value: "1h" | "3h" | "evening" | "tomorrow" | "nextWeek" | "nextMonth";
  label: string;
  at: number;
}

// Cached formatters: presets and labels render for every repository row,
// and building locale data per call was a measurable share of mount time.
let timeFormat: Intl.DateTimeFormat | null = null;
let weekdayFormat: Intl.DateTimeFormat | null = null;
let monthDayFormat: Intl.DateTimeFormat | null = null;

function formatTime(ts: number): string {
  timeFormat ??= new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  return timeFormat.format(ts);
}

function formatWeekday(ts: number): string {
  weekdayFormat ??= new Intl.DateTimeFormat(undefined, { weekday: "short" });
  return weekdayFormat.format(ts);
}

function formatMonthDay(ts: number): string {
  monthDayFormat ??= new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  return monthDayFormat.format(ts);
}

function atTime(base: Date, hours: number, minutes = 0): number {
  const d = new Date(base);
  d.setHours(hours, minutes, 0, 0);
  return d.getTime();
}

export function snoozePresets(now: number): SnoozePreset[] {
  const base = new Date(now);
  const in1h = now + 3600 * 1000;
  const in3h = now + 3 * 3600 * 1000;

  let evening = atTime(base, 18);
  if (evening <= now) {
    const tomorrow = new Date(base);
    tomorrow.setDate(tomorrow.getDate() + 1);
    evening = atTime(tomorrow, 18);
  }
  const tomorrowMorning = new Date(base);
  tomorrowMorning.setDate(tomorrowMorning.getDate() + 1);
  const tomorrowAt = atTime(tomorrowMorning, 9);

  const day = base.getDay();
  const daysUntilMonday = ((8 - day) % 7) || 7;
  const monday = new Date(base);
  monday.setDate(monday.getDate() + daysUntilMonday);
  const mondayAt = atTime(monday, 9);

  // Next month keeps the same day at 09:00, clamped to the last day of
  // the month when the day does not exist (e.g. Jan 31 -> Feb 28).
  const nextMonthBase = new Date(
    base.getFullYear(),
    base.getMonth() + 1,
    1,
    9,
    0,
    0,
    0
  );
  const lastDayNextMonth = new Date(
    base.getFullYear(),
    base.getMonth() + 2,
    0
  ).getDate();
  nextMonthBase.setDate(Math.min(base.getDate(), lastDayNextMonth));
  const nextMonthAt = nextMonthBase.getTime();

  const time = formatTime;
  const weekday = formatWeekday;
  const monthDay = formatMonthDay;

  return [
    { value: "1h", label: `In 1 hour (${time(in1h)})`, at: in1h },
    { value: "3h", label: `In 3 hours (${time(in3h)})`, at: in3h },
    { value: "evening", label: `This evening (${time(evening)})`, at: evening },
    { value: "tomorrow", label: `Tomorrow (${time(tomorrowAt)})`, at: tomorrowAt },
    {
      value: "nextWeek",
      label: `Next week (${weekday(mondayAt)} ${time(mondayAt)})`,
      at: mondayAt,
    },
    {
      value: "nextMonth",
      label: `Next month (${monthDay(nextMonthAt)} ${time(nextMonthAt)})`,
      at: nextMonthAt,
    },
  ];
}

export function isSnoozed(snoozedUntil: number | null, now: number): boolean {
  return snoozedUntil != null && now < snoozedUntil;
}

/**
 * True when a repository was snoozed and its wake time has arrived without
 * being manually unsnoozed or dismissed.
 */
export function isWoke(snoozedUntil: number | null, now: number): boolean {
  return snoozedUntil != null && snoozedUntil <= now;
}

/** The timestamp when a snoozed repository woke up, or null if not woke. */
export function wokeAtOf(snoozedUntil: number | null, now: number): number | null {
  return isWoke(snoozedUntil, now) ? (snoozedUntil as number) : null;
}

/** Earliest future snooze deadline among the given timestamps, or null. */
export function nextSnoozeWakeAt(
  snoozedUntils: Iterable<number | null | undefined>,
  now: number
): number | null {
  let earliest: number | null = null;
  for (const ts of snoozedUntils) {
    if (ts != null && ts > now && (earliest === null || ts < earliest)) {
      earliest = ts;
    }
  }
  return earliest;
}

export function formatSnoozeUntil(snoozedUntil: number | null, now: number): string {
  if (!isSnoozed(snoozedUntil, now)) return "Not snoozed";
  const ts = snoozedUntil as number;
  const time = formatTime(ts);
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const startOfTs = new Date(ts).setHours(0, 0, 0, 0);
  const dayDiff = Math.round((startOfTs - startOfToday) / (24 * 3600 * 1000));
  if (dayDiff <= 0) return `Today ${time}`;
  if (dayDiff === 1) return `Tomorrow ${time}`;
  return `${formatWeekday(ts)} ${time}`;
}

/** Human-readable wake time for tooltips, e.g. "Today 09:00", "Yesterday 18:00". */
export function formatWokeSince(wokeAt: number | null, now: number): string | null {
  if (wokeAt == null) return null;
  const time = formatTime(wokeAt);
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const startOfTs = new Date(wokeAt).setHours(0, 0, 0, 0);
  const dayDiff = Math.round((startOfTs - startOfToday) / (24 * 3600 * 1000));
  if (dayDiff === 0) return `Today ${time}`;
  if (dayDiff === -1) return `Yesterday ${time}`;
  return `${formatMonthDay(wokeAt)} ${time}`;
}
