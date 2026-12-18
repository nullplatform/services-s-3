/**
 * The S3 browser's settings, read from the environment once at startup.
 *
 * The numeric ones: unset or blank is the default; anything else must be a positive whole number (a
 * presign TTL, at most S3's one-week limit; the search budget, at most SEARCH_BUDGET_MAX_MS), or the
 * worker does not start: a value that does not parse would otherwise turn the upload cap off (NaN
 * compares false), a TTL that does not parse or is over a week would make every presign throw, and a
 * longer search would outlast the time service-api waits for its answer.
 *
 * The permissions (S3_BROWSER_PERMISSION_*): unset is the default; anything else must be a
 * permission name, or the worker does not start. Blank is refused too, not taken as the default: a
 * value someone set and left empty would otherwise check a permission nobody chose.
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
 * The longest one `search-objects` keeps asking S3 for more keys. It is an ephemeral read: service-api
 * waits its specification's `timeout_ms` (20 s) for the whole answer, so the search gets at most half
 * of it, and the other half is for the checks before it, the S3 page that runs past the budget, and
 * the seal. A longer budget would be cut off by that wait, and the answer would never be read.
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

/** A permission name as authz takes it: lowercase letters, digits, `_` and `-`, in segments joined by `:`. */
const PERMISSION_NAME = /^[a-z0-9_-]+(:[a-z0-9_-]+)*$/;
export const PERMISSION_NAME_MAX_LENGTH = 60;

/** A permission name from `env[name]`, or `fallback` when it is unset. Blank or anything else that is not a permission name is refused. */
export function permissionName(env: Env, name: string, fallback: string): string {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (value.length > PERMISSION_NAME_MAX_LENGTH || !PERMISSION_NAME.test(value)) {
    throw new SettingError(`${name} must be a permission name (lowercase letters, digits, _ and -, in segments joined by :, at most ${PERMISSION_NAME_MAX_LENGTH} characters), not ${JSON.stringify(raw)}`);
  }
  return value;
}

/** The permission the user who created a link action needs on the link, by what the action does to the bucket. */
export interface LinkPermissions {
  /** `list-objects`, `search-objects`, `head-object`, `presign-download`. */
  read: string;
  /** `presign-upload`. */
  write: string;
  /** `delete-object`, `delete-folder`. */
  delete: string;
}

/** The services permission that reads the link for reading its bucket, and the one that changes the link for changing it. */
export const DEFAULT_LINK_PERMISSIONS: Readonly<LinkPermissions> = { read: "service:link:read", write: "service:link:write", delete: "service:link:write" };

export interface BrowserSettings {
  downloadTtlSeconds: number;
  viewTtlSeconds: number;
  uploadTtlSeconds: number;
  searchBudgetMs: number;
  /** Undefined: the handler's default (DEFAULT_UPLOAD_MAX_BYTES). */
  uploadMaxBytes?: number;
  permissions: LinkPermissions;
}

/** Every S3_BROWSER_* setting above, or a SettingError naming the first one that is not valid. */
export function browserSettingsOf(env: Env): BrowserSettings {
  return {
    downloadTtlSeconds: positiveInteger(env, "S3_BROWSER_DOWNLOAD_TTL_SECONDS", "seconds", 300, PRESIGN_MAX_SECONDS),
    viewTtlSeconds: positiveInteger(env, "S3_BROWSER_VIEW_TTL_SECONDS", "seconds", 60, PRESIGN_MAX_SECONDS),
    uploadTtlSeconds: positiveInteger(env, "S3_BROWSER_UPLOAD_TTL_SECONDS", "seconds", 300, PRESIGN_MAX_SECONDS),
    searchBudgetMs: positiveInteger(env, "S3_BROWSER_SEARCH_BUDGET_MS", "milliseconds", 8000, SEARCH_BUDGET_MAX_MS),
    uploadMaxBytes: positiveInteger(env, "S3_BROWSER_UPLOAD_MAX_BYTES", "bytes"),
    permissions: {
      read: permissionName(env, "S3_BROWSER_PERMISSION_READ", DEFAULT_LINK_PERMISSIONS.read),
      write: permissionName(env, "S3_BROWSER_PERMISSION_WRITE", DEFAULT_LINK_PERMISSIONS.write),
      delete: permissionName(env, "S3_BROWSER_PERMISSION_DELETE", DEFAULT_LINK_PERMISSIONS.delete),
    },
  };
}
