/**
 * IndexedDB Long-Term Historical Archive Engine (`wingo_analytics_archive`)
 *
 * Preserves completed WinGo 30S rounds and all strictly verified pre-result
 * snapshot telemetry indefinitely, decoupling historical analytics & backtesting
 * from the 500-record operational cap in chrome.storage.local.
 *
 * Design guarantees:
 * - Atomic per-batch readwrite transactions across completed_rounds, incomplete_rounds, and archive_metadata.
 * - Strictly validates gameCode equality, exact issueNumber equality, and verifyPreResultSnapshot().
 * - Never fabricates missing snapshots; tracks incomplete rounds separately for future reconciliation.
 * - Never auto-clears or auto-deletes historical archive records.
 * - Bounded archival_errors store (max 100 entries) strictly free of sensitive keys.
 */

import {
  ARCHIVE_DB_NAME,
  ARCHIVE_DB_VERSION,
  ARCHIVE_STATUS_LABELS,
  ARCHIVE_STORES,
  MAX_OPERATIONAL_RECORDS_PER_GAME,
  TARGET_GAME_CODE,
} from '../shared/constants.js';
import { compareIssueRecordsAsc } from './analytics.js';
import { verifyPreResultSnapshot } from './backtest.js';
import { isSensitiveFieldName } from './data-parser.js';

const DEFAULT_ARCHIVE_BATCH_SIZE = 25;
const MAX_ARCHIVAL_ERROR_RECORDS = 100;
const MAX_REJECTED_FINGERPRINTS_PER_ROUND = 100;

let dbInstancePromise = null;
let overrideIdbFactory = null;
let runtimeArchiveState = {
  initialized: false,
  backfillRunning: false,
  pendingSyncIssuesCount: 0,
  lastError: null,
  dbUnavailableReason: null,
};
let archiveTaskQueue = Promise.resolve();

/**
 * Serializes IndexedDB read-modify-write pipelines so concurrent captures,
 * pre-prune hooks, and backfill batches never race on metadata counters.
 *
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function serializeArchiveTask(task) {
  const next = archiveTaskQueue.then(() => task(), () => task());
  archiveTaskQueue = next.catch(() => {});
  return next;
}

/**
 * Optional test seam for injecting a deterministic in-memory or fault-injecting
 * IDBFactory without touching global state permanently.
 *
 * @param {IDBFactory | null} factory
 */
export function setIndexedDBFactoryForTesting(factory) {
  overrideIdbFactory = factory || null;
  dbInstancePromise = null;
  runtimeArchiveState = {
    initialized: false,
    backfillRunning: false,
    pendingSyncIssuesCount: 0,
    lastError: null,
    dbUnavailableReason: null,
  };
}

/**
 * Resets cached connection state cleanly (e.g. after close/abort/SW restart tests).
 */
export function resetArchiveConnectionCache() {
  dbInstancePromise = null;
}

function getIndexedDBFactory() {
  if (overrideIdbFactory) {
    return overrideIdbFactory;
  }
  if (typeof globalThis !== 'undefined' && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
}

export function normalizeIssueKey(rawIssue) {
  if (typeof rawIssue !== 'string' && typeof rawIssue !== 'number') {
    return '';
  }
  return String(rawIssue).trim();
}

export function normalizeGameCode(rawGameCode, fallback = TARGET_GAME_CODE) {
  if (typeof rawGameCode === 'string' && rawGameCode.trim()) {
    return rawGameCode.trim();
  }
  return fallback;
}

export function buildArchiveRoundKey(gameCode, issueNumber) {
  return `${normalizeGameCode(gameCode)}::${normalizeIssueKey(issueNumber)}`;
}

export function containsSensitiveKeys(value) {
  if (!value || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsSensitiveKeys(item));
  }
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveFieldName(key) || containsSensitiveKeys(child)) {
      return true;
    }
  }
  return false;
}

function buildSnapshotFingerprint(snapshot) {
  const listDigest = Array.isArray(snapshot?.snapshot?.list)
    ? snapshot.snapshot.list
        .map(
          (item) =>
            `${item.number}:${item.percent}:${item.rank}:${item.medal ?? ''}:${item.prevRank ?? ''}`,
        )
        .join('|')
    : '';
  return `${normalizeIssueKey(snapshot?.issueNumber)}::${snapshot?.snapshot?.snapNo ?? ''}::${snapshot?.phase ?? ''}::${listDigest}`;
}

function buildRejectedSnapshotFingerprint(snapshot, reason) {
  return `${normalizeIssueKey(snapshot?.issueNumber)}::${snapshot?.snapshot?.snapNo ?? 'x'}::${snapshot?.capturedAt ?? ''}::${reason}`;
}

export function compactSnapshot(snapshot) {
  const list = Array.isArray(snapshot?.snapshot?.list)
    ? snapshot.snapshot.list.map((item) => ({
        number: Number(item.number),
        percent: Number(item.percent),
        rank: Number(item.rank),
        medal: item.medal ?? null,
        prevRank:
          item.prevRank === null || item.prevRank === undefined ? null : Number(item.prevRank),
      }))
    : [];
  return {
    gameType: normalizeGameCode(snapshot.gameType || snapshot.gameCode),
    issueNumber: normalizeIssueKey(snapshot.issueNumber),
    currentIssueNumber: normalizeIssueKey(snapshot.currentIssueNumber || snapshot.issueNumber),
    phase: typeof snapshot.phase === 'string' ? snapshot.phase : '',
    serverTime: snapshot.serverTime ?? null,
    startTime: snapshot.startTime ?? null,
    endTime: snapshot.endTime ?? null,
    snapshot: {
      snapNo: Number(snapshot.snapshot?.snapNo ?? 0),
      list,
    },
    capturedAt: typeof snapshot.capturedAt === 'string' ? snapshot.capturedAt : '',
    sourceEndpoint: typeof snapshot.sourceEndpoint === 'string' ? snapshot.sourceEndpoint : '',
  };
}

function normalizeResultForArchive(result, gameCodeFallback = TARGET_GAME_CODE) {
  if (!result || typeof result !== 'object' || containsSensitiveKeys(result)) {
    return null;
  }
  const gameCode = normalizeGameCode(result.gameType || result.gameCode, gameCodeFallback);
  const issueNumber = normalizeIssueKey(result.issueNumber);
  const digit = Number(result.number);
  if (!issueNumber || !Number.isInteger(digit) || digit < 0 || digit > 9) {
    return null;
  }
  const capturedAt = typeof result.capturedAt === 'string' && result.capturedAt.trim()
    ? result.capturedAt.trim()
    : null;
  if (!capturedAt) {
    return null;
  }
  return {
    gameCode,
    issueNumber,
    resultNumber: digit,
    resultColor: typeof result.color === 'string' ? result.color.trim() : '',
    resultPremium:
      result.premium !== null && result.premium !== undefined ? String(result.premium).trim() : '',
    resultSum: Number.isFinite(Number(result.sum)) ? Number(result.sum) : digit,
    resultCapturedAt: capturedAt,
    resultReceivedAt:
      typeof result.receivedAt === 'string' && result.receivedAt.trim()
        ? result.receivedAt.trim()
        : capturedAt,
    resultSourceEndpoint:
      typeof result.sourceEndpoint === 'string' ? result.sourceEndpoint : '',
  };
}

function createDefaultMetadata() {
  return {
    metaKey: 'summary',
    schemaVersion: ARCHIVE_DB_VERSION,
    firstArchivedIssue: null,
    latestArchivedIssue: null,
    totalUniqueArchivedRounds: 0,
    fullyArchivedRounds: 0,
    incompleteRounds: 0,
    incompleteReasonCounts: {},
    totalArchivedSnapshots: 0,
    duplicateRecordsIgnored: 0,
    incompleteRecordsSkipped: 0,
    malformedRecordsSkipped: 0,
    rejectedSnapshotsCount: 0,
    rejectedReasonCounts: {},
    lastSuccessfulArchivalAt: null,
    migrationStatus: 'not_started',
    migrationCursorIssue: null,
    lastArchivalError: null,
  };
}

function compareIssueAscStr(a, b) {
  return compareIssueRecordsAsc({ issueNumber: a }, { issueNumber: b });
}

function isQuotaOrStorageError(error) {
  const name = String(error?.name || '');
  const msg = String(error?.message || '').toLowerCase();
  return name === 'QuotaExceededError' || msg.includes('quota') || msg.includes('storage');
}

function formatArchiveErrorObject(error, stage = 'archive') {
  return {
    timestamp: new Date().toISOString(),
    code: String(error?.name || 'ArchiveError'),
    stage,
    message: String(error?.message || error || 'Unknown archival error').slice(0, 400),
    isQuotaError: isQuotaOrStorageError(error),
  };
}

export function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

export function txDonePromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction error'));
  });
}

/**
 * Opens or upgrades `wingo_analytics_archive` safely without deleting existing stores or data.
 *
 * @returns {Promise<IDBDatabase | null>}
 */
export async function openArchiveDatabase() {
  const idb = getIndexedDBFactory();
  if (!idb) {
    runtimeArchiveState.dbUnavailableReason = 'IndexedDB API unavailable in current runtime context';
    return null;
  }

  if (dbInstancePromise) {
    try {
      return await dbInstancePromise;
    } catch {
      dbInstancePromise = null;
    }
  }

  dbInstancePromise = new Promise((resolve, reject) => {
    try {
      const req = idb.open(ARCHIVE_DB_NAME, ARCHIVE_DB_VERSION);

      req.onupgradeneeded = (event) => {
        const db = event?.target?.result || req.result;
        if (!db.objectStoreNames.contains(ARCHIVE_STORES.COMPLETED_ROUNDS)) {
          const completed = db.createObjectStore(ARCHIVE_STORES.COMPLETED_ROUNDS, {
            keyPath: 'roundKey',
          });
          completed.createIndex('by_game_issue', ['gameCode', 'issueNumber'], { unique: true });
          completed.createIndex('by_game_archived', ['gameCode', 'archivedAt'], { unique: false });
          completed.createIndex('by_issue', 'issueNumber', { unique: false });
        }

        if (!db.objectStoreNames.contains(ARCHIVE_STORES.INCOMPLETE_ROUNDS)) {
          const incomplete = db.createObjectStore(ARCHIVE_STORES.INCOMPLETE_ROUNDS, {
            keyPath: 'roundKey',
          });
          incomplete.createIndex('by_game_issue', ['gameCode', 'issueNumber'], { unique: true });
          incomplete.createIndex('by_reason', 'incompleteReason', { unique: false });
        }

        if (!db.objectStoreNames.contains(ARCHIVE_STORES.ARCHIVE_METADATA)) {
          db.createObjectStore(ARCHIVE_STORES.ARCHIVE_METADATA, {
            keyPath: 'metaKey',
          });
        }

        if (!db.objectStoreNames.contains(ARCHIVE_STORES.ARCHIVAL_ERRORS)) {
          const errors = db.createObjectStore(ARCHIVE_STORES.ARCHIVAL_ERRORS, {
            keyPath: 'id',
            autoIncrement: true,
          });
          errors.createIndex('by_timestamp', 'timestamp', { unique: false });
        }

        if (!db.objectStoreNames.contains(ARCHIVE_STORES.PAPER_PREDICTIONS)) {
          const predictions = db.createObjectStore(ARCHIVE_STORES.PAPER_PREDICTIONS, {
            keyPath: 'predictionKey',
          });
          predictions.createIndex('by_game_code', 'gameCode', { unique: false });
          predictions.createIndex('by_target_issue', 'targetIssueNumber', { unique: false });
          predictions.createIndex('by_generated_at', 'predictionGeneratedAt', { unique: false });
          predictions.createIndex('by_model_version', 'modelVersion', { unique: false });
        }

        if (!db.objectStoreNames.contains(ARCHIVE_STORES.PAPER_EVALUATIONS)) {
          const evaluations = db.createObjectStore(ARCHIVE_STORES.PAPER_EVALUATIONS, {
            keyPath: 'evaluationKey',
          });
          evaluations.createIndex('by_game_code', 'gameCode', { unique: false });
          evaluations.createIndex('by_target_issue', 'targetIssueNumber', { unique: false });
          evaluations.createIndex('by_evaluated_at', 'evaluatedAt', { unique: false });
          evaluations.createIndex('by_status', 'evaluationStatus', { unique: false });
        }

        if (!db.objectStoreNames.contains(ARCHIVE_STORES.PAPER_METADATA)) {
          db.createObjectStore(ARCHIVE_STORES.PAPER_METADATA, {
            keyPath: 'metaKey',
          });
        }
      };

      req.onblocked = () => {
        console.warn('[WinGo Archive] Database upgrade blocked by open connection');
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // Ignore close errors during version change.
          }
          dbInstancePromise = null;
        };
        db.onclose = () => {
          dbInstancePromise = null;
        };
        runtimeArchiveState.initialized = true;
        runtimeArchiveState.dbUnavailableReason = null;
        resolve(db);
      };

      req.onerror = () => {
        const err = req.error || new Error('Failed to open IndexedDB archive');
        dbInstancePromise = null;
        reject(err);
      };
    } catch (error) {
      dbInstancePromise = null;
      reject(error);
    }
  });

  return dbInstancePromise;
}

/**
 * Logs a bounded, non-sensitive recoverable archival error into `archival_errors`
 * and updates `archive_metadata.lastArchivalError` if possible.
 */
export async function logArchivalFailure(error, stage, context = {}) {
  const formatted = formatArchiveErrorObject(error, stage);
  runtimeArchiveState.lastError = formatted;

  const entry = {
    timestamp: formatted.timestamp,
    code: formatted.code,
    stage: formatted.stage,
    message: formatted.message,
    isQuotaError: formatted.isQuotaError,
    gameCode: normalizeGameCode(context.gameCode),
    issueNumber: context.issueNumber ? normalizeIssueKey(context.issueNumber) : null,
  };
  if (containsSensitiveKeys(entry)) {
    return formatted;
  }

  try {
    const db = await openArchiveDatabase();
    if (!db) {
      return formatted;
    }
    const tx = db.transaction(
      [ARCHIVE_STORES.ARCHIVAL_ERRORS, ARCHIVE_STORES.ARCHIVE_METADATA],
      'readwrite',
    );
    const errStore = tx.objectStore(ARCHIVE_STORES.ARCHIVAL_ERRORS);
    const metaStore = tx.objectStore(ARCHIVE_STORES.ARCHIVE_METADATA);

    await reqToPromise(errStore.add(entry));
    const allKeys = await reqToPromise(errStore.getAllKeys());
    if (Array.isArray(allKeys) && allKeys.length > MAX_ARCHIVAL_ERROR_RECORDS) {
      const excessKeys = allKeys.slice(0, allKeys.length - MAX_ARCHIVAL_ERROR_RECORDS);
      for (const oldKey of excessKeys) {
        await reqToPromise(errStore.delete(oldKey));
      }
    }

    const existingMeta = (await reqToPromise(metaStore.get('summary'))) || createDefaultMetadata();
    existingMeta.lastArchivalError = {
      timestamp: formatted.timestamp,
      code: formatted.code,
      stage: formatted.stage,
      message: formatted.message,
      isQuotaError: formatted.isQuotaError,
    };
    await reqToPromise(metaStore.put(existingMeta));
    await txDonePromise(tx);
  } catch {
    // Even if error store write fails (e.g. disk/quota), runtimeArchiveState keeps the error visible.
  }

  return formatted;
}

/**
 * Strictly validates and classifies candidate snapshots for a completed result round.
 * Enforces exact gameCode & issueNumber matching and verifyPreResultSnapshot().
 */
export function evaluateCandidateSnapshotsForRound(
  normalizedResult,
  candidateSnapshots,
  existingRecord = null,
) {
  const resultProxy = {
    gameType: normalizedResult.gameCode,
    issueNumber: normalizedResult.issueNumber,
    number: normalizedResult.resultNumber,
    capturedAt: normalizedResult.resultCapturedAt,
  };

  const eligibleByFingerprint = new Map();
  let duplicateSnapshotsIgnored = 0;

  if (Array.isArray(existingRecord?.eligibleSnapshots)) {
    for (const prevSnap of existingRecord.eligibleSnapshots) {
      const check = verifyPreResultSnapshot(prevSnap, resultProxy);
      if (check.eligible) {
        const compact = compactSnapshot(prevSnap);
        const fp = buildSnapshotFingerprint(compact);
        if (!eligibleByFingerprint.has(fp)) {
          eligibleByFingerprint.set(fp, {
            snap: compact,
            capturedAtMs: check.capturedAtMs ?? 0,
            snapNo: compact.snapshot.snapNo,
          });
        }
      }
    }
  }

  const seenRejectedSet = new Set(
    Array.isArray(existingRecord?.rejectedFingerprints) ? existingRecord.rejectedFingerprints : [],
  );
  const existingRejectionReasons =
    existingRecord?.rejectionReasons && typeof existingRecord.rejectionReasons === 'object'
      ? { ...existingRecord.rejectionReasons }
      : {};
  let newRejectedCount = 0;
  let newUniqueEligibleAdded = 0;

  for (const rawSnap of Array.isArray(candidateSnapshots) ? candidateSnapshots : []) {
    if (!rawSnap || typeof rawSnap !== 'object' || containsSensitiveKeys(rawSnap)) {
      const rejFp = `invalid_obj::${normalizedResult.issueNumber}`;
      if (!seenRejectedSet.has(rejFp)) {
        seenRejectedSet.add(rejFp);
        newRejectedCount += 1;
        existingRejectionReasons.invalid_snapshot_object =
          (existingRejectionReasons.invalid_snapshot_object || 0) + 1;
      }
      continue;
    }

    const snapGame = normalizeGameCode(rawSnap.gameType || rawSnap.gameCode, '');
    if (snapGame !== normalizedResult.gameCode) {
      const rejFp = buildRejectedSnapshotFingerprint(rawSnap, 'game_code_mismatch');
      if (!seenRejectedSet.has(rejFp)) {
        seenRejectedSet.add(rejFp);
        newRejectedCount += 1;
        existingRejectionReasons.game_code_mismatch =
          (existingRejectionReasons.game_code_mismatch || 0) + 1;
      }
      continue;
    }

    const snapIssue = normalizeIssueKey(rawSnap.issueNumber);
    if (!snapIssue || snapIssue !== normalizedResult.issueNumber) {
      const rejFp = buildRejectedSnapshotFingerprint(rawSnap, 'issue_number_mismatch');
      if (!seenRejectedSet.has(rejFp)) {
        seenRejectedSet.add(rejFp);
        newRejectedCount += 1;
        existingRejectionReasons.issue_number_mismatch =
          (existingRejectionReasons.issue_number_mismatch || 0) + 1;
      }
      continue;
    }

    const check = verifyPreResultSnapshot(rawSnap, resultProxy);
    if (!check.eligible) {
      const rejFp = buildRejectedSnapshotFingerprint(rawSnap, check.reason);
      if (!seenRejectedSet.has(rejFp)) {
        seenRejectedSet.add(rejFp);
        newRejectedCount += 1;
        existingRejectionReasons[check.reason] =
          (existingRejectionReasons[check.reason] || 0) + 1;
      }
      continue;
    }

    const compact = compactSnapshot(rawSnap);
    const fp = buildSnapshotFingerprint(compact);
    if (eligibleByFingerprint.has(fp)) {
      // Only count as duplicate arrival if it was not merely re-read from existingRecord.
      duplicateSnapshotsIgnored += 1;
      continue;
    }

    eligibleByFingerprint.set(fp, {
      snap: compact,
      capturedAtMs: check.capturedAtMs ?? 0,
      snapNo: compact.snapshot.snapNo,
    });
    newUniqueEligibleAdded += 1;
  }

  const sortedEntries = [...eligibleByFingerprint.values()].sort((a, b) => {
    const timeDiff = a.capturedAtMs - b.capturedAtMs;
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.snapNo - b.snapNo;
  });

  const eligibleSnapshots = sortedEntries.map((entry) => entry.snap);
  const eligibleSnapshotCount = eligibleSnapshots.length;
  const earliestEligibleSnapshot = eligibleSnapshotCount > 0 ? eligibleSnapshots[0] : null;
  const latestEligibleSnapshot =
    eligibleSnapshotCount > 0 ? eligibleSnapshots[eligibleSnapshotCount - 1] : null;
  const intermediateEligibleSnapshot =
    eligibleSnapshotCount >= 3
      ? eligibleSnapshots[Math.floor((eligibleSnapshotCount - 1) / 2)]
      : null;

  const rejectedFingerprints = [...seenRejectedSet].slice(
    -MAX_REJECTED_FINGERPRINTS_PER_ROUND,
  );
  const totalRejectedCount =
    (existingRecord?.rejectedSnapshotCount || 0) + newRejectedCount;

  return {
    eligibleSnapshots,
    eligibleSnapshotCount,
    earliestEligibleSnapshot,
    intermediateEligibleSnapshot,
    latestEligibleSnapshot,
    rejectedSnapshotCount: totalRejectedCount,
    newRejectedCount,
    rejectionReasons: existingRejectionReasons,
    rejectedFingerprints,
    newUniqueEligibleAdded,
    duplicateSnapshotsIgnored,
  };
}

function buildRoundRecord(
  normalizedResult,
  evaluated,
  existingComplete,
  existingIncomplete,
  nowIso,
) {
  const existingPrior = existingComplete || existingIncomplete || null;
  const roundKey = buildArchiveRoundKey(normalizedResult.gameCode, normalizedResult.issueNumber);

  if (evaluated.eligibleSnapshotCount > 0) {
    return {
      roundKey,
      gameCode: normalizedResult.gameCode,
      issueNumber: normalizedResult.issueNumber,
      resultNumber: normalizedResult.resultNumber,
      resultColor: normalizedResult.resultColor,
      resultPremium: normalizedResult.resultPremium,
      resultSum: normalizedResult.resultSum,
      resultCapturedAt: normalizedResult.resultCapturedAt,
      resultReceivedAt: existingPrior?.resultReceivedAt || normalizedResult.resultReceivedAt,
      resultSourceEndpoint: normalizedResult.resultSourceEndpoint,
      earliestEligibleSnapshot: evaluated.earliestEligibleSnapshot,
      intermediateEligibleSnapshot: evaluated.intermediateEligibleSnapshot,
      latestEligibleSnapshot: evaluated.latestEligibleSnapshot,
      eligibleSnapshots: evaluated.eligibleSnapshots,
      eligibleSnapshotCount: evaluated.eligibleSnapshotCount,
      rejectedSnapshotCount: evaluated.rejectedSnapshotCount,
      rejectionReasons: evaluated.rejectionReasons,
      rejectedFingerprints: evaluated.rejectedFingerprints,
      isComplete: true,
      completenessStatus: 'complete',
      incompleteReason: null,
      archivedAt: existingPrior?.archivedAt || nowIso,
      lastMergedAt: nowIso,
      schemaVersion: ARCHIVE_DB_VERSION,
    };
  }

  const topRejReason = Object.keys(evaluated.rejectionReasons)[0] || null;
  const incompleteReason =
    evaluated.rejectedSnapshotCount > 0
      ? `all_snapshots_rejected:${topRejReason || 'ineligible'}`
      : 'no_raw_snapshot_in_storage';

  return {
    roundKey,
    gameCode: normalizedResult.gameCode,
    issueNumber: normalizedResult.issueNumber,
    resultNumber: normalizedResult.resultNumber,
    resultColor: normalizedResult.resultColor,
    resultPremium: normalizedResult.resultPremium,
    resultSum: normalizedResult.resultSum,
    resultCapturedAt: normalizedResult.resultCapturedAt,
    resultReceivedAt: existingPrior?.resultReceivedAt || normalizedResult.resultReceivedAt,
    resultSourceEndpoint: normalizedResult.resultSourceEndpoint,
    earliestEligibleSnapshot: null,
    intermediateEligibleSnapshot: null,
    latestEligibleSnapshot: null,
    eligibleSnapshots: [],
    eligibleSnapshotCount: 0,
    rejectedSnapshotCount: evaluated.rejectedSnapshotCount,
    rejectionReasons: evaluated.rejectionReasons,
    rejectedFingerprints: evaluated.rejectedFingerprints,
    isComplete: false,
    completenessStatus:
      evaluated.rejectedSnapshotCount > 0
        ? 'incomplete_all_snapshots_rejected'
        : 'incomplete_no_pre_result_snapshot',
    incompleteReason,
    archivedAt: existingPrior?.archivedAt || nowIso,
    lastMergedAt: nowIso,
    schemaVersion: ARCHIVE_DB_VERSION,
  };
}

function didRoundRecordChange(existingRecord, nextRecord) {
  if (!existingRecord) {
    return true;
  }
  if (
    existingRecord.isComplete !== nextRecord.isComplete ||
    existingRecord.eligibleSnapshotCount !== nextRecord.eligibleSnapshotCount ||
    existingRecord.rejectedSnapshotCount !== nextRecord.rejectedSnapshotCount ||
    existingRecord.incompleteReason !== nextRecord.incompleteReason ||
    existingRecord.resultNumber !== nextRecord.resultNumber ||
    existingRecord.schemaVersion !== nextRecord.schemaVersion
  ) {
    return true;
  }
  return false;
}

function applyMetadataDeltas(meta, {
  wasComplete,
  wasIncomplete,
  oldSnapCount,
  oldRejectedCount,
  oldIncompleteReason,
  nowComplete,
  nowIncomplete,
  newSnapCount,
  newRejectedCount,
  newIncompleteReason,
  issueNumber,
}) {
  if (!wasComplete && !wasIncomplete && (nowComplete || nowIncomplete)) {
    meta.totalUniqueArchivedRounds += 1;
  }
  meta.fullyArchivedRounds += (nowComplete ? 1 : 0) - (wasComplete ? 1 : 0);
  meta.incompleteRounds += (nowIncomplete ? 1 : 0) - (wasIncomplete ? 1 : 0);
  meta.totalArchivedSnapshots += newSnapCount - oldSnapCount;
  meta.rejectedSnapshotsCount += newRejectedCount - oldRejectedCount;

  if (oldIncompleteReason && meta.incompleteReasonCounts[oldIncompleteReason]) {
    meta.incompleteReasonCounts[oldIncompleteReason] -= 1;
    if (meta.incompleteReasonCounts[oldIncompleteReason] <= 0) {
      delete meta.incompleteReasonCounts[oldIncompleteReason];
    }
  }
  if (newIncompleteReason) {
    meta.incompleteReasonCounts[newIncompleteReason] =
      (meta.incompleteReasonCounts[newIncompleteReason] || 0) + 1;
  }

  if (issueNumber) {
    if (!meta.firstArchivedIssue || compareIssueAscStr(issueNumber, meta.firstArchivedIssue) < 0) {
      meta.firstArchivedIssue = issueNumber;
    }
    if (!meta.latestArchivedIssue || compareIssueAscStr(issueNumber, meta.latestArchivedIssue) > 0) {
      meta.latestArchivedIssue = issueNumber;
    }
  }
  meta.incompleteRecordsSkipped = meta.incompleteRounds + meta.malformedRecordsSkipped;
}

/**
 * Persists a single chronological batch inside one readwrite transaction.
 */
async function commitArchiveBatch(batchItems, batchMetaUpdates = {}) {
  const db = await openArchiveDatabase();
  if (!db) {
    return { ok: false, available: false, reason: 'indexeddb_unavailable' };
  }

  const tx = db.transaction(
    [
      ARCHIVE_STORES.COMPLETED_ROUNDS,
      ARCHIVE_STORES.INCOMPLETE_ROUNDS,
      ARCHIVE_STORES.ARCHIVE_METADATA,
    ],
    'readwrite',
  );
  const completedStore = tx.objectStore(ARCHIVE_STORES.COMPLETED_ROUNDS);
  const incompleteStore = tx.objectStore(ARCHIVE_STORES.INCOMPLETE_ROUNDS);
  const metaStore = tx.objectStore(ARCHIVE_STORES.ARCHIVE_METADATA);

  const meta = (await reqToPromise(metaStore.get('summary'))) || createDefaultMetadata();
  if (!meta.incompleteReasonCounts || typeof meta.incompleteReasonCounts !== 'object') {
    meta.incompleteReasonCounts = {};
  }
  if (!meta.rejectedReasonCounts || typeof meta.rejectedReasonCounts !== 'object') {
    meta.rejectedReasonCounts = {};
  }

  const nowIso = new Date().toISOString();
  let newlyArchivedComplete = 0;
  let newlyPromotedComplete = 0;
  let newlyArchivedIncomplete = 0;
  let unchangedSkipped = 0;
  let batchEligibleSnapsAdded = 0;

  for (const item of batchItems) {
    const normalizedResult = normalizeResultForArchive(item.result, item.gameCode);
    if (!normalizedResult) {
      meta.malformedRecordsSkipped += 1;
      meta.incompleteRecordsSkipped = meta.incompleteRounds + meta.malformedRecordsSkipped;
      continue;
    }

    const roundKey = buildArchiveRoundKey(
      normalizedResult.gameCode,
      normalizedResult.issueNumber,
    );
    const existingComplete = (await reqToPromise(completedStore.get(roundKey))) || null;
    const existingIncomplete = (await reqToPromise(incompleteStore.get(roundKey))) || null;
    const existingPrior = existingComplete || existingIncomplete;

    const evaluated = evaluateCandidateSnapshotsForRound(
      normalizedResult,
      item.candidateSnapshots,
      existingPrior,
    );

    const nextRecord = buildRoundRecord(
      normalizedResult,
      evaluated,
      existingComplete,
      existingIncomplete,
      nowIso,
    );

    // If round was already completed and new candidates had 0 valid additions/rejections, skip write!
    if (!didRoundRecordChange(existingPrior, nextRecord)) {
      unchangedSkipped += 1;
      continue;
    }

    // Never downgrade an already complete round back into incomplete_rounds!
    if (existingComplete && !nextRecord.isComplete) {
      unchangedSkipped += 1;
      continue;
    }

    const wasComplete = Boolean(existingComplete);
    const wasIncomplete = Boolean(existingIncomplete);
    const oldSnapCount = existingPrior?.eligibleSnapshotCount || 0;
    const oldRejectedCount = existingPrior?.rejectedSnapshotCount || 0;
    const oldIncompleteReason = existingIncomplete?.incompleteReason || null;

    if (nextRecord.isComplete) {
      await reqToPromise(completedStore.put(nextRecord));
      if (existingIncomplete) {
        await reqToPromise(incompleteStore.delete(roundKey));
        newlyPromotedComplete += 1;
      } else if (!existingComplete) {
        newlyArchivedComplete += 1;
      }
    } else {
      await reqToPromise(incompleteStore.put(nextRecord));
      if (!existingIncomplete) {
        newlyArchivedIncomplete += 1;
      }
    }

    batchEligibleSnapsAdded += Math.max(0, evaluated.eligibleSnapshotCount - oldSnapCount);

    for (const [reasonKey, countVal] of Object.entries(evaluated.rejectionReasons)) {
      const prevCount = existingPrior?.rejectionReasons?.[reasonKey] || 0;
      if (countVal > prevCount) {
        meta.rejectedReasonCounts[reasonKey] =
          (meta.rejectedReasonCounts[reasonKey] || 0) + (countVal - prevCount);
      }
    }

    applyMetadataDeltas(meta, {
      wasComplete,
      wasIncomplete,
      oldSnapCount,
      oldRejectedCount,
      oldIncompleteReason,
      nowComplete: nextRecord.isComplete,
      nowIncomplete: !nextRecord.isComplete,
      newSnapCount: nextRecord.eligibleSnapshotCount,
      newRejectedCount: nextRecord.rejectedSnapshotCount,
      newIncompleteReason: nextRecord.isComplete ? null : nextRecord.incompleteReason,
      issueNumber: nextRecord.issueNumber,
    });
  }

  if (Number.isFinite(batchMetaUpdates.duplicateDelta) && batchMetaUpdates.duplicateDelta > 0) {
    meta.duplicateRecordsIgnored += batchMetaUpdates.duplicateDelta;
  }
  if (typeof batchMetaUpdates.migrationStatus === 'string') {
    meta.migrationStatus = batchMetaUpdates.migrationStatus;
  }
  if (batchMetaUpdates.migrationCursorIssue !== undefined) {
    meta.migrationCursorIssue = batchMetaUpdates.migrationCursorIssue;
  }
  if (
    newlyArchivedComplete > 0 ||
    newlyPromotedComplete > 0 ||
    newlyArchivedIncomplete > 0 ||
    batchEligibleSnapsAdded > 0 ||
    batchMetaUpdates.migrationStatus === 'completed' ||
    !meta.lastSuccessfulArchivalAt
  ) {
    meta.lastSuccessfulArchivalAt = nowIso;
  }
  meta.schemaVersion = ARCHIVE_DB_VERSION;
  meta.lastArchivalError = null;

  await reqToPromise(metaStore.put(meta));
  await txDonePromise(tx);
  runtimeArchiveState.lastError = null;

  return {
    ok: true,
    available: true,
    newlyArchivedComplete,
    newlyPromotedComplete,
    newlyArchivedIncomplete,
    unchangedSkipped,
    batchEligibleSnapsAdded,
    metadata: meta,
  };
}

/**
 * Groups raw results, snapshots, and matchedIssues by exact `gameCode::issueNumber`,
 * deduplicating raw duplicate entries cleanly before archival.
 */
function prepareArchiveRoundInputs({ results = [], snapshots = [], matches = [] }) {
  const resultByKey = new Map();
  let duplicateResultsCount = 0;
  let malformedResultsCount = 0;

  for (const rawResult of Array.isArray(results) ? results : []) {
    const normalized = normalizeResultForArchive(rawResult, TARGET_GAME_CODE);
    if (!normalized) {
      malformedResultsCount += 1;
      continue;
    }
    const key = buildArchiveRoundKey(normalized.gameCode, normalized.issueNumber);
    if (resultByKey.has(key)) {
      duplicateResultsCount += 1;
      continue;
    }
    resultByKey.set(key, rawResult);
  }

  const candidateSnapsByKey = new Map();
  const seenBatchSnapFpByKey = new Map();
  let duplicateSnapshotsInBatch = 0;

  const pushCandidate = (snap, defaultGameCode = TARGET_GAME_CODE, countDuplicates = true) => {
    if (!snap || typeof snap !== 'object') {
      return;
    }
    const gCode = normalizeGameCode(snap.gameType || snap.gameCode, defaultGameCode);
    const iss = normalizeIssueKey(snap.issueNumber);
    if (!iss) {
      return;
    }
    const key = buildArchiveRoundKey(gCode, iss);
    const fp = buildSnapshotFingerprint(snap);
    let fpSet = seenBatchSnapFpByKey.get(key);
    if (!fpSet) {
      fpSet = new Set();
      seenBatchSnapFpByKey.set(key, fpSet);
    }
    if (fpSet.has(fp)) {
      if (countDuplicates) {
        duplicateSnapshotsInBatch += 1;
      }
      return;
    }
    fpSet.add(fp);
    const list = candidateSnapsByKey.get(key) || [];
    list.push(snap);
    candidateSnapsByKey.set(key, list);
  };

  for (const snap of Array.isArray(snapshots) ? snapshots : []) {
    pushCandidate(snap, TARGET_GAME_CODE, true);
  }
  for (const match of Array.isArray(matches) ? matches : []) {
    const gCode = normalizeGameCode(match?.gameType, TARGET_GAME_CODE);
    if (match?.result && !resultByKey.has(buildArchiveRoundKey(gCode, match.issueNumber))) {
      const normalized = normalizeResultForArchive(match.result, gCode);
      if (normalized) {
        resultByKey.set(buildArchiveRoundKey(normalized.gameCode, normalized.issueNumber), match.result);
      }
    }
    for (const snap of Array.isArray(match?.snapshots) ? match.snapshots : []) {
      pushCandidate(snap, gCode, false);
    }
  }

  const sortedEntries = [...resultByKey.entries()]
    .map(([roundKey, result]) => ({
      roundKey,
      gameCode: normalizeGameCode(result.gameType || result.gameCode, TARGET_GAME_CODE),
      result,
      candidateSnapshots: candidateSnapsByKey.get(roundKey) || [],
    }))
    .sort((a, b) => compareIssueRecordsAsc(a.result, b.result));

  return {
    items: sortedEntries,
    duplicateResultsCount,
    duplicateSnapshotsInBatch,
    malformedResultsCount,
  };
}

/**
 * Reconciles metadata counts cleanly against actual object store records
 * (prevents drift even across interrupted migrations or duplicate reruns).
 */
async function reconcileMetadataFromStores(metaUpdates = {}) {
  const db = await openArchiveDatabase();
  if (!db) {
    return null;
  }
  const tx = db.transaction(
    [
      ARCHIVE_STORES.COMPLETED_ROUNDS,
      ARCHIVE_STORES.INCOMPLETE_ROUNDS,
      ARCHIVE_STORES.ARCHIVE_METADATA,
    ],
    'readwrite',
  );
  const completedStore = tx.objectStore(ARCHIVE_STORES.COMPLETED_ROUNDS);
  const incompleteStore = tx.objectStore(ARCHIVE_STORES.INCOMPLETE_ROUNDS);
  const metaStore = tx.objectStore(ARCHIVE_STORES.ARCHIVE_METADATA);

  const [completedAll, incompleteAll, existingMeta] = await Promise.all([
    reqToPromise(completedStore.getAll()),
    reqToPromise(incompleteStore.getAll()),
    reqToPromise(metaStore.get('summary')),
  ]);

  const meta = existingMeta ? { ...createDefaultMetadata(), ...existingMeta } : createDefaultMetadata();
  let totalSnaps = 0;
  let totalRejected = 0;
  let firstIssue = null;
  let latestIssue = null;
  const incompleteReasonCounts = {};
  const rejectedReasonCounts = {};

  for (const rec of completedAll) {
    totalSnaps += rec.eligibleSnapshotCount || 0;
    totalRejected += rec.rejectedSnapshotCount || 0;
    for (const [rKey, cnt] of Object.entries(rec.rejectionReasons || {})) {
      rejectedReasonCounts[rKey] = (rejectedReasonCounts[rKey] || 0) + cnt;
    }
    if (!firstIssue || compareIssueAscStr(rec.issueNumber, firstIssue) < 0) firstIssue = rec.issueNumber;
    if (!latestIssue || compareIssueAscStr(rec.issueNumber, latestIssue) > 0) latestIssue = rec.issueNumber;
  }

  for (const rec of incompleteAll) {
    totalRejected += rec.rejectedSnapshotCount || 0;
    if (rec.incompleteReason) {
      incompleteReasonCounts[rec.incompleteReason] =
        (incompleteReasonCounts[rec.incompleteReason] || 0) + 1;
    }
    for (const [rKey, cnt] of Object.entries(rec.rejectionReasons || {})) {
      rejectedReasonCounts[rKey] = (rejectedReasonCounts[rKey] || 0) + cnt;
    }
    if (!firstIssue || compareIssueAscStr(rec.issueNumber, firstIssue) < 0) firstIssue = rec.issueNumber;
    if (!latestIssue || compareIssueAscStr(rec.issueNumber, latestIssue) > 0) latestIssue = rec.issueNumber;
  }

  meta.schemaVersion = ARCHIVE_DB_VERSION;
  meta.firstArchivedIssue = firstIssue;
  meta.latestArchivedIssue = latestIssue;
  meta.fullyArchivedRounds = completedAll.length;
  meta.incompleteRounds = incompleteAll.length;
  meta.totalUniqueArchivedRounds = completedAll.length + incompleteAll.length;
  meta.totalArchivedSnapshots = totalSnaps;
  meta.rejectedSnapshotsCount = totalRejected;
  meta.incompleteReasonCounts = incompleteReasonCounts;
  meta.rejectedReasonCounts = rejectedReasonCounts;
  meta.incompleteRecordsSkipped = meta.incompleteRounds + meta.malformedRecordsSkipped;

  if (typeof metaUpdates.migrationStatus === 'string') {
    meta.migrationStatus = metaUpdates.migrationStatus;
  }
  if (metaUpdates.migrationCursorIssue !== undefined) {
    meta.migrationCursorIssue = metaUpdates.migrationCursorIssue;
  }
  if (Number.isFinite(metaUpdates.duplicateDelta) && metaUpdates.duplicateDelta > 0) {
    meta.duplicateRecordsIgnored += metaUpdates.duplicateDelta;
  }
  if (metaUpdates.lastSuccessfulArchivalAt) {
    meta.lastSuccessfulArchivalAt = metaUpdates.lastSuccessfulArchivalAt;
  }
  meta.lastArchivalError = null;

  await reqToPromise(metaStore.put(meta));
  await txDonePromise(tx);
  return meta;
}

/**
 * Runs idempotent, resumable, batched migration/backfill from chrome.storage.local records.
 * Processes completed results chronologically in batches (default 25 per transaction).
 *
 * @param {{ results?: Array<Object>, snapshots?: Array<Object>, matches?: Array<Object>, batchSize?: number, resumeFromCursor?: boolean }} options
 */
export async function backfillArchiveFromStorage({
  results = [],
  snapshots = [],
  matches = [],
  batchSize = DEFAULT_ARCHIVE_BATCH_SIZE,
  resumeFromCursor = false,
} = {}) {
  return serializeArchiveTask(async () => {
    const db = await openArchiveDatabase();
    if (!db) {
      return {
        ok: false,
        available: false,
        error: runtimeArchiveState.dbUnavailableReason || 'IndexedDB unavailable',
      };
    }

    runtimeArchiveState.backfillRunning = true;
    let totalBatches = 0;
    let committedBatches = 0;

    try {
      const prepared = prepareArchiveRoundInputs({ results, snapshots, matches });

      // Check existing migration cursor only if caller explicitly asks to resume from cursor.
      let startIdx = 0;
      const metaReadTx = db.transaction(ARCHIVE_STORES.ARCHIVE_METADATA, 'readonly');
      const existingMeta =
        (await reqToPromise(metaReadTx.objectStore(ARCHIVE_STORES.ARCHIVE_METADATA).get('summary'))) ||
        createDefaultMetadata();
      await txDonePromise(metaReadTx);

      const isFirstRun = existingMeta.migrationStatus !== 'completed';
      if (resumeFromCursor && existingMeta.migrationCursorIssue && existingMeta.migrationStatus === 'interrupted') {
        const cursorIdx = prepared.items.findIndex(
          (entry) => compareIssueAscStr(entry.result.issueNumber, existingMeta.migrationCursorIssue) > 0,
        );
        startIdx = cursorIdx === -1 ? prepared.items.length : cursorIdx;
      }

      const sliceToProcess = prepared.items.slice(startIdx);
      const safeBatchSize = Math.max(1, Number(batchSize) || DEFAULT_ARCHIVE_BATCH_SIZE);
      totalBatches = Math.ceil(sliceToProcess.length / safeBatchSize);

      let newlyArchivedComplete = 0;
      let newlyPromotedComplete = 0;
      let newlyArchivedIncomplete = 0;
      let unchangedSkipped = 0;

      for (let i = 0; i < sliceToProcess.length; i += safeBatchSize) {
        const batch = sliceToProcess.slice(i, i + safeBatchSize);
        const isLastBatch = i + safeBatchSize >= sliceToProcess.length;
        const lastIssueInBatch = batch[batch.length - 1]?.result?.issueNumber || null;

        const batchOutcome = await commitArchiveBatch(batch, {
          migrationStatus: isLastBatch ? 'completed' : 'running',
          migrationCursorIssue: isLastBatch ? null : lastIssueInBatch,
          // Count intra-collection duplicates only on initial / explicit resume backfill passes,
          // never duplicating counts on repeated idempotent reruns!
          duplicateDelta:
            isLastBatch && isFirstRun
              ? prepared.duplicateResultsCount + prepared.duplicateSnapshotsInBatch
              : 0,
        });

        committedBatches += 1;
        newlyArchivedComplete += batchOutcome.newlyArchivedComplete || 0;
        newlyPromotedComplete += batchOutcome.newlyPromotedComplete || 0;
        newlyArchivedIncomplete += batchOutcome.newlyArchivedIncomplete || 0;
        unchangedSkipped += batchOutcome.unchangedSkipped || 0;
      }

      const canonicalMeta = await reconcileMetadataFromStores({
        migrationStatus: 'completed',
        migrationCursorIssue: null,
        lastSuccessfulArchivalAt:
          sliceToProcess.length > 0 || !existingMeta.lastSuccessfulArchivalAt
            ? new Date().toISOString()
            : existingMeta.lastSuccessfulArchivalAt,
      });

      return {
        ok: true,
        available: true,
        totalBatches,
        committedBatches,
        processedRoundsCount: sliceToProcess.length,
        newlyArchivedComplete,
        newlyPromotedComplete,
        newlyArchivedIncomplete,
        unchangedSkipped,
        malformedResultsSkipped: prepared.malformedResultsCount,
        metadata: canonicalMeta,
      };
    } catch (error) {
      // Preserve last committed cursor cleanly as 'interrupted' rather than discarding completed batches.
      try {
        const tx = db.transaction(ARCHIVE_STORES.ARCHIVE_METADATA, 'readwrite');
        const store = tx.objectStore(ARCHIVE_STORES.ARCHIVE_METADATA);
        const meta = (await reqToPromise(store.get('summary'))) || createDefaultMetadata();
        meta.migrationStatus = 'interrupted';
        await reqToPromise(store.put(meta));
        await txDonePromise(tx);
      } catch {
        // Ignore secondary update failures.
      }
      const formatted = await logArchivalFailure(error, 'backfill_migration', {
        gameCode: TARGET_GAME_CODE,
      });
      return {
        ok: false,
        available: true,
        totalBatches,
        committedBatches,
        error: formatted.message,
        isQuotaError: formatted.isQuotaError,
      };
    } finally {
      runtimeArchiveState.backfillRunning = false;
    }
  });
}

/**
 * Incrementally archives targeted issues (e.g. snapshots about to be pruned at 500-cap
 * or newly captured results/matches). Skips untouched rounds cleanly to minimize IDB I/O.
 */
export async function syncArchiveIncremental({
  results = [],
  snapshots = [],
  matches = [],
  targetIssues = null,
  trigger = 'incremental_sync',
} = {}) {
  return serializeArchiveTask(async () => {
    try {
      const db = await openArchiveDatabase();
      if (!db) {
        return { ok: false, available: false, reason: 'indexeddb_unavailable' };
      }

      const prepared = prepareArchiveRoundInputs({ results, snapshots, matches });
      const targetSet =
        Array.isArray(targetIssues) && targetIssues.length > 0
          ? new Set(targetIssues.map((iss) => normalizeIssueKey(iss)).filter(Boolean))
          : null;

      const selectedItems = targetSet
        ? prepared.items.filter((entry) => targetSet.has(normalizeIssueKey(entry.result.issueNumber)))
        : prepared.items;

      if (selectedItems.length === 0) {
        return {
          ok: true,
          available: true,
          newlyArchivedComplete: 0,
          newlyPromotedComplete: 0,
          newlyArchivedIncomplete: 0,
          unchangedSkipped: 0,
        };
      }

      const outcome = await commitArchiveBatch(selectedItems, {});
      runtimeArchiveState.pendingSyncIssuesCount = 0;
      return outcome;
    } catch (error) {
      const formatted = await logArchivalFailure(error, trigger, {
        gameCode: TARGET_GAME_CODE,
      });
      return {
        ok: false,
        available: true,
        error: formatted.message,
        isQuotaError: formatted.isQuotaError,
      };
    }
  });
}

/**
 * Records ignored incoming duplicate captures (results or snapshots) into archive metadata
 * inside the serialized archive queue without writing untouched round objects.
 *
 * @param {number} duplicateCount
 * @param {string} [sourceKind]
 */
export async function recordIgnoredDuplicatesInArchive(duplicateCount, sourceKind = 'capture') {
  if (!Number.isFinite(duplicateCount) || duplicateCount <= 0) {
    return { ok: true, recorded: 0 };
  }
  return serializeArchiveTask(async () => {
    try {
      const db = await openArchiveDatabase();
      if (!db) {
        return { ok: false, recorded: 0 };
      }
      const tx = db.transaction(ARCHIVE_STORES.ARCHIVE_METADATA, 'readwrite');
      const metaStore = tx.objectStore(ARCHIVE_STORES.ARCHIVE_METADATA);
      const meta = (await reqToPromise(metaStore.get('summary'))) || createDefaultMetadata();
      meta.duplicateRecordsIgnored += Math.floor(duplicateCount);
      await reqToPromise(metaStore.put(meta));
      await txDonePromise(tx);
      return { ok: true, recorded: Math.floor(duplicateCount), sourceKind };
    } catch (error) {
      await logArchivalFailure(error, `duplicate_track_${sourceKind}`);
      return { ok: false, recorded: 0 };
    }
  });
}

/**
 * Reads all long-term archived completed rounds, incomplete rounds, metadata,
 * and recent bounded errors for a given gameType cleanly.
 *
 * @param {string} [gameType]
 */
export async function readAllArchivedRecords(gameType = TARGET_GAME_CODE) {
  try {
    const db = await openArchiveDatabase();
    if (!db) {
      return {
        available: false,
        schemaVersion: ARCHIVE_DB_VERSION,
        completedRounds: [],
        incompleteRounds: [],
        metadata: createDefaultMetadata(),
        recentErrors: [],
        error: runtimeArchiveState.dbUnavailableReason || 'IndexedDB unavailable',
      };
    }

    const tx = db.transaction(
      [
        ARCHIVE_STORES.COMPLETED_ROUNDS,
        ARCHIVE_STORES.INCOMPLETE_ROUNDS,
        ARCHIVE_STORES.ARCHIVE_METADATA,
        ARCHIVE_STORES.ARCHIVAL_ERRORS,
      ],
      'readonly',
    );
    const [completedAll, incompleteAll, meta, errorsAll] = await Promise.all([
      reqToPromise(tx.objectStore(ARCHIVE_STORES.COMPLETED_ROUNDS).getAll()),
      reqToPromise(tx.objectStore(ARCHIVE_STORES.INCOMPLETE_ROUNDS).getAll()),
      reqToPromise(tx.objectStore(ARCHIVE_STORES.ARCHIVE_METADATA).get('summary')),
      reqToPromise(tx.objectStore(ARCHIVE_STORES.ARCHIVAL_ERRORS).getAll()),
    ]);
    await txDonePromise(tx);

    const targetCode = normalizeGameCode(gameType);
    const completedRounds = (Array.isArray(completedAll) ? completedAll : []).filter(
      (r) => normalizeGameCode(r.gameCode) === targetCode,
    );
    const incompleteRounds = (Array.isArray(incompleteAll) ? incompleteAll : []).filter(
      (r) => normalizeGameCode(r.gameCode) === targetCode,
    );

    return {
      available: true,
      schemaVersion: ARCHIVE_DB_VERSION,
      completedRounds,
      incompleteRounds,
      metadata: meta ? { ...createDefaultMetadata(), ...meta } : createDefaultMetadata(),
      recentErrors: Array.isArray(errorsAll) ? errorsAll.slice(-10) : [],
      error: null,
    };
  } catch (error) {
    runtimeArchiveState.lastError = formatArchiveErrorObject(error, 'read_archive');
    return {
      available: false,
      schemaVersion: ARCHIVE_DB_VERSION,
      completedRounds: [],
      incompleteRounds: [],
      metadata: createDefaultMetadata(),
      recentErrors: [],
      error: error?.message || 'Failed to read archive database',
    };
  }
}

/**
 * Reconstructs clean operational-compatible `result` and `matchedIssue` structures from
 * IndexedDB archived records without modifying source records or injecting future data.
 */
export function buildAnalyticsRecordsFromArchive({ completedRounds = [], incompleteRounds = [] }) {
  const archivedResults = [];
  const archivedMatchedIssues = [];

  for (const rec of [...incompleteRounds, ...completedRounds]) {
    const resultObj = {
      gameType: rec.gameCode,
      issueNumber: rec.issueNumber,
      number: rec.resultNumber,
      color: rec.resultColor,
      premium: rec.resultPremium,
      sum: rec.resultSum,
      capturedAt: rec.resultCapturedAt,
      receivedAt: rec.resultReceivedAt || rec.resultCapturedAt,
      sourceEndpoint: rec.resultSourceEndpoint || '',
    };
    archivedResults.push(resultObj);

    if (rec.isComplete && Array.isArray(rec.eligibleSnapshots) && rec.eligibleSnapshots.length > 0) {
      archivedMatchedIssues.push({
        gameType: rec.gameCode,
        issueNumber: rec.issueNumber,
        snapshots: rec.eligibleSnapshots.map((s) => ({ ...s })),
        snapshotCount: rec.eligibleSnapshots.length,
        result: resultObj,
        matchedAt: rec.archivedAt || rec.lastMergedAt || resultObj.capturedAt,
        sourceArchive: true,
      });
    }
  }

  return {
    archivedResults,
    archivedMatchedIssues,
  };
}

/**
 * Builds structured Section I (`Historical Archive & Storage Health`) monitoring payload.
 */
export function buildArchiveHealthStatus({
  rawSnapshotCount = 0,
  rawMaxCapacity = MAX_OPERATIONAL_RECORDS_PER_GAME,
  rawResultCount = 0,
  uniqueHistoricalDrawsCount = 0,
  rawMatchedCount = 0,
  archiveReadResult = null,
  liveMonitorActive = false,
} = {}) {
  const available = Boolean(archiveReadResult?.available);
  const meta = archiveReadResult?.metadata || createDefaultMetadata();
  const activeError = runtimeArchiveState.lastError || meta.lastArchivalError || (archiveReadResult?.error
    ? { message: archiveReadResult.error, isQuotaError: false }
    : null);

  let status = ARCHIVE_STATUS_LABELS.INITIALIZING;
  let statusTone = 'blue';

  if (!available || activeError) {
    status = ARCHIVE_STATUS_LABELS.ERROR;
    statusTone = 'miss';
  } else if (runtimeArchiveState.backfillRunning || meta.migrationStatus === 'running') {
    status = ARCHIVE_STATUS_LABELS.BACKFILL_RUNNING;
    statusTone = 'blue';
  } else if (meta.migrationStatus === 'not_started') {
    status = ARCHIVE_STATUS_LABELS.INITIALIZING;
    statusTone = 'blue';
  } else if (
    meta.migrationStatus === 'interrupted' ||
    uniqueHistoricalDrawsCount > meta.totalUniqueArchivedRounds ||
    runtimeArchiveState.pendingSyncIssuesCount > 0
  ) {
    status = ARCHIVE_STATUS_LABELS.SYNC_PENDING;
    statusTone = 'warn';
  } else if (liveMonitorActive) {
    status = ARCHIVE_STATUS_LABELS.ACTIVE;
    statusTone = 'ok';
  } else {
    status = ARCHIVE_STATUS_LABELS.COMPLETE;
    statusTone = 'ok';
  }

  const recoverableNote =
    meta.incompleteRounds > 0
      ? `${meta.incompleteRounds} completed round(s) lack pre-result snapshots (older raw snapshots pruned past the ${rawMaxCapacity}-record limit before archival or awaiting match).`
      : null;

  return {
    available,
    databaseName: ARCHIVE_DB_NAME,
    databaseVersion: ARCHIVE_DB_VERSION,
    schemaVersion: meta.schemaVersion || ARCHIVE_DB_VERSION,
    status,
    statusTone,
    rawSnapshotsStored: rawSnapshotCount,
    rawSnapshotCapacity: rawMaxCapacity,
    rawCapturedResultsCount: rawResultCount,
    uniqueHistoricalDrawsCount,
    rawMatchedIssuesCount: rawMatchedCount,
    totalUniqueArchivedRounds: meta.totalUniqueArchivedRounds || 0,
    fullyArchivedRounds: meta.fullyArchivedRounds || 0,
    incompleteRounds: meta.incompleteRounds || 0,
    incompleteReasonCounts: meta.incompleteReasonCounts || {},
    totalArchivedEligibleSnapshots: meta.totalArchivedSnapshots || 0,
    duplicateRecordsIgnored: meta.duplicateRecordsIgnored || 0,
    incompleteRecordsSkipped: meta.incompleteRecordsSkipped || 0,
    malformedRecordsSkipped: meta.malformedRecordsSkipped || 0,
    rejectedSnapshotsCount: meta.rejectedSnapshotsCount || 0,
    rejectedReasonCounts: meta.rejectedReasonCounts || {},
    firstArchivedIssue: meta.firstArchivedIssue || null,
    latestArchivedIssue: meta.latestArchivedIssue || null,
    lastSuccessfulArchivalAt: meta.lastSuccessfulArchivalAt || null,
    migrationStatus: meta.migrationStatus || 'not_started',
    migrationCursorIssue: meta.migrationCursorIssue || null,
    lastError: activeError,
    isQuotaError: Boolean(activeError?.isQuotaError),
    recoverableNote,
    recentErrors: archiveReadResult?.recentErrors || [],
  };
}
