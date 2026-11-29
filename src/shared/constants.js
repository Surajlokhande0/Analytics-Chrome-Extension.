/**
 * Shared read-only configuration constants for WinGo Analytics.
 * Strictly scopes allowed hostnames, verified WinGo endpoints, and non-sensitive storage keys.
 */

export const EXTENSION_NAME = 'WinGo Analytics';

export const TARGET_GAME_CODE = 'WinGo_30S';

export const DISALLOWED_GAME_CODES = Object.freeze([
  'WinGo_1M',
  'WinGo_3M',
  'WinGo_5M',
  'WinGo_10M',
]);

export const ALLOWED_HOSTS = Object.freeze({
  SITE: 'damansuperstar1.com',
  SAAS_API: 'h5.ar-lottery06.com',
  SAAS_DRAW: 'draw.ar-lottery06.com',
  SAAS_ALT_API: 'api.ar-lottery06.com',
  LEGACY_API: 'api.ar-lottery01.com',
  LEGACY_DRAW: 'draw.ar-lottery01.com',
});

export const TARGET_SITE_ORIGINS = Object.freeze([
  'https://damansuperstar1.com',
]);

export const TARGET_SITE_HOSTS = Object.freeze([
  ALLOWED_HOSTS.SITE,
]);

export const TARGET_SITE_MATCH_PATTERNS = Object.freeze([
  'https://damansuperstar1.com/*',
]);

/**
 * Verified WinGo game API hosts (excludes main lobby/auth/wallet host api.damanapiopawer.com).
 */
export const API_HOST_LIST = Object.freeze([
  ALLOWED_HOSTS.SAAS_API,
  ALLOWED_HOSTS.SAAS_DRAW,
  ALLOWED_HOSTS.SAAS_ALT_API,
  ALLOWED_HOSTS.LEGACY_API,
  ALLOWED_HOSTS.LEGACY_DRAW,
]);

export const ALLOWED_HOST_LIST = Object.freeze([
  ALLOWED_HOSTS.SITE,
  ...API_HOST_LIST,
]);

/**
 * Centralized endpoint allowlist for WinGo 30S read-only monitoring.
 */
export const WINGO_ENDPOINT_CONFIG = Object.freeze({
  GAME_CODE: TARGET_GAME_CODE,
  SNAPSHOT_PATHS: Object.freeze([
    '/api/Energy/GetPanel',
    '/Energy/GetPanel',
  ]),
  HISTORICAL_JSON_PATHS: Object.freeze([
    '/WinGo/WinGo_30S/GetHistoryIssuePage.json',
  ]),
  HISTORICAL_API_PATHS: Object.freeze([
    '/api/Lottery/GetHistoryIssuePage',
    '/Lottery/GetHistoryIssuePage',
    '/api/webapi/GetNoaverageEmerdList',
    '/GetNoaverageEmerdList',
  ]),
});

export const BRIDGE_CONFIG = Object.freeze({
  MAIN_SOURCE: 'WINGO_ANALYTICS_MAIN_MONITOR',
  ISOLATED_SOURCE: 'WINGO_ANALYTICS_ISOLATED_BRIDGE',
  EVENT_API_RESPONSE: 'WINGO_API_RESPONSE',
  EVENT_BRIDGE_READY: 'WINGO_BRIDGE_READY',
});

export const STORAGE_KEYS = Object.freeze({
  METADATA: 'wingo_analytics_metadata',
  SNAPSHOTS: 'wingo_snapshots',
  RESULTS: 'wingo_results',
  MATCHES: 'wingo_matches',
  BACKTEST_METRICS: 'wingo_backtest_metrics',
  NEXT_ROUND_CACHE: 'wingo_next_round_cache',
});

/**
 * Verified WinGo 30S number-to-color and size mapping rules:
 * - Small: 0..4, Big: 5..9
 * - Primary Green: 1,3,5,7,9 (5 includes Violet)
 * - Primary Red: 0,2,4,6,8 (0 includes Violet)
 * - Violet: 0,5
 */
export const WINGO_NUMBER_RULES = Object.freeze({
  0: Object.freeze({ number: 0, primaryColor: 'red', hasViolet: true, colors: Object.freeze(['red', 'violet']), size: 'Small' }),
  1: Object.freeze({ number: 1, primaryColor: 'green', hasViolet: false, colors: Object.freeze(['green']), size: 'Small' }),
  2: Object.freeze({ number: 2, primaryColor: 'red', hasViolet: false, colors: Object.freeze(['red']), size: 'Small' }),
  3: Object.freeze({ number: 3, primaryColor: 'green', hasViolet: false, colors: Object.freeze(['green']), size: 'Small' }),
  4: Object.freeze({ number: 4, primaryColor: 'red', hasViolet: false, colors: Object.freeze(['red']), size: 'Small' }),
  5: Object.freeze({ number: 5, primaryColor: 'green', hasViolet: true, colors: Object.freeze(['green', 'violet']), size: 'Big' }),
  6: Object.freeze({ number: 6, primaryColor: 'red', hasViolet: false, colors: Object.freeze(['red']), size: 'Big' }),
  7: Object.freeze({ number: 7, primaryColor: 'green', hasViolet: false, colors: Object.freeze(['green']), size: 'Big' }),
  8: Object.freeze({ number: 8, primaryColor: 'red', hasViolet: false, colors: Object.freeze(['red']), size: 'Big' }),
  9: Object.freeze({ number: 9, primaryColor: 'green', hasViolet: false, colors: Object.freeze(['green']), size: 'Big' }),
});

export const ANALYTICS_WINDOWS = Object.freeze([10, 25, 50, 100]);
export const TRANSITION_WINDOWS = Object.freeze([25, 50, 100]);
export const NEXT_ROUND_CONTINUITY_SCHEMA_VERSION = 2;

export const MAX_OPERATIONAL_RECORDS_PER_GAME = 500;
export const ARCHIVE_DB_NAME = 'wingo_analytics_archive';
export const ARCHIVE_DB_VERSION = 2;
export const ARCHIVE_STORES = Object.freeze({
  COMPLETED_ROUNDS: 'completed_rounds',
  INCOMPLETE_ROUNDS: 'incomplete_rounds',
  ARCHIVE_METADATA: 'archive_metadata',
  ARCHIVAL_ERRORS: 'archival_errors',
  PAPER_PREDICTIONS: 'paper_predictions',
  PAPER_EVALUATIONS: 'paper_prediction_evaluations',
  PAPER_METADATA: 'paper_test_metadata',
});

export const PAPER_MODEL_VERSION = 'wingo-paper-v1';
export const PAPER_POLICY_VERSION = 'first-eligible-snapshot-v1';
export const PAPER_EVALUATION_STATUSES = Object.freeze({
  EVALUATED: 'evaluated',
  NO_PREDICTION: 'no_prediction',
  INVALID_PREDICTION: 'invalid_prediction',
  RESULT_WITHOUT_ELIGIBLE_SNAPSHOT: 'result_without_eligible_snapshot',
});
export const PAPER_BASELINES = Object.freeze({
  NUMBER_TOP1: 0.1,
  NUMBER_TOP3: 0.3,
  COLOR_PRIMARY: 0.5,
  BIG_SMALL: 0.5,
  VIOLET_BRIER: 0.16,
  NUMBER_BRIER: 0.9,
  NUMBER_LOG_LOSS: -Math.log(0.1),
  BINARY_BRIER: 0.25,
  BINARY_LOG_LOSS: -Math.log(0.5),
});
export const ARCHIVE_STATUS_LABELS = Object.freeze({
  INITIALIZING: 'Archive Initializing',
  BACKFILL_RUNNING: 'Backfill Running',
  ACTIVE: 'Archive Active',
  SYNC_PENDING: 'Archive Sync Pending',
  ERROR: 'Archive Error',
  COMPLETE: 'Archive Complete',
});

export const DEFAULT_METADATA = Object.freeze({
  snapshotCount: 0,
  resultCount: 0,
  matchedCount: 0,
  lastCaptureAt: null,
});

export const CONNECTION_STATES = Object.freeze({
  CONNECTED_ACTIVE_SITE: 'connected_active_site',
  CONNECTED_IDLE: 'connected_idle',
  DISCONNECTED: 'disconnected',
});

/**
 * Field names that must never be collected, logged, or persisted.
 */
export const SENSITIVE_FIELD_NAMES = Object.freeze([
  'authorization',
  'auth',
  'token',
  'access_token',
  'refresh_token',
  'cookie',
  'set-cookie',
  'signature',
  'sign',
  'secret',
  'password',
  'session',
  'session_id',
  'uid',
  'user_id',
  'account',
  'phone',
  'mobile',
  'email',
  'wallet',
  'balance',
  'amount',
]);
