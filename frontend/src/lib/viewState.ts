/**
 * Per-tab view state for list pages — the filters, sort and paging a user has
 * set up. Opening a record and coming back remounts the page, which would
 * otherwise reset every dropdown to its default; saving the view keeps the list
 * exactly as it was left.
 *
 * Stored in sessionStorage: this belongs to the tab and the current sitting, not
 * to the browser forever, so a fresh tab still starts from the defaults. Keyed by
 * user id as well, so another user signing in on the same tab never inherits the
 * previous one's filters.
 */

export const VIEW_STATE_PREFIX = 'leadforge-view:';

const VERSION = 1;

interface ViewRecord<T> {
  v: number;
  values: T;
}

type ViewStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): ViewStorage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    // Storage disabled (private mode, blocked cookies) — the view just won't persist
    return null;
  }
}

export function viewStateKey(userId: string, viewId: string) {
  return `${VIEW_STATE_PREFIX}${userId}:${viewId}`;
}

export function saveViewState<T>(
  userId: string | null | undefined,
  viewId: string,
  values: T,
  storage: ViewStorage | null = defaultStorage(),
) {
  if (!userId || !storage) return;
  const record: ViewRecord<T> = { v: VERSION, values };
  try {
    storage.setItem(viewStateKey(userId, viewId), JSON.stringify(record));
  } catch {
    // Quota exceeded / storage disabled — persisting the view is best-effort
  }
}

export function loadViewState<T>(
  userId: string | null | undefined,
  viewId: string,
  storage: ViewStorage | null = defaultStorage(),
): T | null {
  if (!userId || !storage) return null;
  const key = viewStateKey(userId, viewId);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const record = JSON.parse(raw) as ViewRecord<T>;
    if (record?.v !== VERSION || !record.values) {
      storage.removeItem(key);
      return null;
    }
    return record.values;
  } catch {
    try { storage.removeItem(key); } catch { /* ignore */ }
    return null;
  }
}

export function clearViewState(
  userId: string | null | undefined,
  viewId: string,
  storage: ViewStorage | null = defaultStorage(),
) {
  if (!userId || !storage) return;
  try { storage.removeItem(viewStateKey(userId, viewId)); } catch { /* ignore */ }
}

/** Keeps a restored value only when it is still a list of strings. */
export function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : null;
}
