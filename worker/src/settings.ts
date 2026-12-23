/**
 * The S3 browser's numeric settings, read from the environment once at startup. Unset or blank is
 * the default; anything else must be a positive whole number (a presign TTL, at most S3's one-week
 * limit; the search budget, at most SEARCH_BUDGET_MAX_MS), or the worker does not start: a value
 * that does not parse would otherwise turn the upload cap off (NaN compares false), a TTL that does
 * not parse or is over a week would make every presign throw, and a longer search would outlast
 * the time service-api waits for its answer.
 */
export class SettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingError";
  }
}

type Env = Record<string, string | undefined>;

/** The longest expiry S3 accepts on a SigV4 presigned URL: one week, in seconds. */
export const PRESIGN_MAX_SECONDS = 604_800;

/**
 * The longest one `search-objects` keeps asking S3 for more keys. It is a sync read: service-api
 * waits its specification's `timeout_ms` (20 s) for the whole answer, so the search gets at most half
 * of it, and the other half is for the checks and the claim before it, the S3 page that runs past the
 * budget, the seal, and the PATCH that ends the action. A longer budget would be cut off by that wait, and the answer would never be read.
 */
export const SEARCH_BUDGET_MAX_MS = 10_000;

/** A positive whole number from `env[name]`, at most `max`, or `fallback` when it is unset or blank. */
export function positiveInteger(env: Env, name: string, unit: string, fallback: number, max?: number): number;
export function positiveInteger(env: Env, name: string, unit: string, fallback?: number, max?: number): number | undefined;
export function positiveInteger(env: Env, name: string, unit: string, fallback?: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value <= 0) throw new SettingError(`${name} must be a positive whole number of ${unit}, not ${JSON.stringify(env[name])}`);
  if (value > max) throw new SettingError(`${name} must be at most ${max} ${unit}, not ${value}`);
  return value;
}

export interface BrowserSettings {
  downloadTtlSeconds: number;
  viewTtlSeconds: number;
  uploadTtlSeconds: number;
  searchBudgetMs: number;
  /** Undefined: the handler's default (DEFAULT_UPLOAD_MAX_BYTES). */
  uploadMaxBytes?: number;
}

/** Every numeric S3_BROWSER_* setting, or a SettingError naming the first one that is not valid. */
export function browserSettingsOf(env: Env): BrowserSettings {
  return {
    downloadTtlSeconds: positiveInteger(env, "S3_BROWSER_DOWNLOAD_TTL_SECONDS", "seconds", 300, PRESIGN_MAX_SECONDS),
    viewTtlSeconds: positiveInteger(env, "S3_BROWSER_VIEW_TTL_SECONDS", "seconds", 60, PRESIGN_MAX_SECONDS),
    uploadTtlSeconds: positiveInteger(env, "S3_BROWSER_UPLOAD_TTL_SECONDS", "seconds", 300, PRESIGN_MAX_SECONDS),
    searchBudgetMs: positiveInteger(env, "S3_BROWSER_SEARCH_BUDGET_MS", "milliseconds", 8000, SEARCH_BUDGET_MAX_MS),
    uploadMaxBytes: positiveInteger(env, "S3_BROWSER_UPLOAD_MAX_BYTES", "bytes"),
  };
}
