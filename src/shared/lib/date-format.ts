/** Pads a two-digit calendar or clock component with a leading zero. */
export function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Formats `date` as `YYYY-MM-DD` in local time. */
export function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Formats `date` as `MM-DD` in local time. */
export function localMonthDay(date: Date): string {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Formats `date` as `HH:MM` in local time. */
export function localClock(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Formats `date` as `YYYY-MM-DD HH:MM` in local time. */
export function localDateTime(date: Date): string {
  return `${localDate(date)} ${localClock(date)}`;
}

/** Reports whether `a` and `b` fall on the same local calendar day. */
export function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
