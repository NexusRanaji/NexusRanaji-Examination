function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats an ISO timestamp or Date object into a local `YYYY-MM-DDTHH:mm` string
 * suitable for `<input type="datetime-local">` without applying UTC slice shifts.
 */
export function toLocalDateTimeInputValue(value?: string | Date | null): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * Converts a `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm`)
 * interpreted in local time to a canonical ISO-8601 UTC string for storage.
 */
export function localDateTimeInputToIso(localValue: string): string {
  if (!localValue) return '';
  const date = new Date(localValue);
  if (isNaN(date.getTime())) return '';
  return date.toISOString();
}

export function formatExamDateTime(isoValue?: string | null): string {
  if (!isoValue) return '';
  const date = new Date(isoValue);
  if (isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatExamTime(isoValue?: string | null): string {
  if (!isoValue) return '';
  const date = new Date(isoValue);
  if (isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
}
