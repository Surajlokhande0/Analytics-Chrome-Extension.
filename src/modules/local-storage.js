/**
 * Local Data Storage Module
 *
 * Security & Read-Only Boundaries:
 * - Persists only non-sensitive public WinGo 30S analytics data locally via chrome.storage.local.
 * - Maintains separate game-type collections under wingo_snapshots, wingo_results, and wingo_matches.
 * - Never stores authorization tokens, cookies, signatures, or account information.
 */

import {
  DEFAULT_METADATA,
  MAX_OPERATIONAL_RECORDS_PER_GAME,
  STORAGE_KEYS,
  TARGET_GAME_CODE,
} from '../shared/constants.js';
import { compareIssueRecordsAsc } from './analytics.js';
import {
  backfillArchiveFromStorage,
  buildAnalyticsRecordsFromArchive,
  buildArchiveRoundKey,
  readAllArchivedRecords,
  recordIgnoredDuplicatesInArchive,
  syncArchiveIncremental,
} from './archive-db.js';
import { isSensitiveFieldName } from './data-parser.js';
import {
  evaluateSettledResultsForPaperTest,
  generateOfficialPaperPrediction,
} from './paper-testing.js';

const MAX_RECORDS_PER_GAME = MAX_OPERATIONAL_RECORDS_PER_GAME;
let storageTaskQueue = Promise.resolve();

/**
 * Serializes multi-step read-modify-write storage pipelines so concurrent snapshot
 * and historical result arrivals never overwrite metadata or match collections.
 *
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function serializeStorageTask(task) {
  const next = storageTaskQueue.then(() => task(), () => task());
  storageTaskQueue = next.catch(() => {});
  return next;
}

/**
 * Normalizes an issueNumber strictly as a trimmed string without altering source records.
 *
 * @param {unknown} rawIssue
 * @returns {string}
 */
function normalizeIssueKey(rawIssue) {
  if (typeof rawIssue !== 'string' && typeof rawIssue !== 'number') {
    return '';
  }
  return String(rawIssue).trim();
}

/**
 * @typedef {Object} StorageMetadata
 * @property {number} snapshotCount
 * @property {number} resultCount
 * @property {number} matchedCount
 * @property {string | null} lastCaptureAt
 */

/**
 * Recursively checks that an object contains zero forbidden sensitive keys.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function containsSensitiveKeys(value) {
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

/**
 * Normalizes stored metadata to guarantee expected types and defaults.
 *
 * @param {unknown} raw
 * @returns {StorageMetadata}
 */
function normalizeMetadata(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_METADATA };
  }

  return {
    snapshotCount: Number.isFinite(raw.snapshotCount) && raw.snapshotCount >= 0 ? raw.snapshotCount : 0,
    resultCount: Number.isFinite(raw.resultCount) && raw.resultCount >= 0 ? raw.resultCount : 0,
    matchedCount: Number.isFinite(raw.matchedCount) && raw.matchedCount >= 0 ? raw.matchedCount : 0,
    lastCaptureAt: typeof raw.lastCaptureAt === 'string' && raw.lastCaptureAt ? raw.lastCaptureAt : null,
  };
}

/**
 * Normalizes a game-type-keyed collection map ({ [gameType]: Array }).
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown[]>}
 */
function normalizeCollectionMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const normalized = {};
  for (const [gameType, list] of Object.entries(raw)) {
    if (Array.isArray(list)) {
      normalized[gameType] = list;
    }
  }
  return normalized;
}

/**
 * Counts total records across all game-type buckets in a collection map.
 *
 * @param {Record<string, unknown[]>} map
 * @returns {number}
 */
function countCollectionRecords(map) {
  return Object.values(map).reduce(
    (total, list) => total + (Array.isArray(list) ? list.length : 0),
    0,
  );
}

/**
 * Builds a deterministic fingerprint for a snapshot to avoid duplicate identical ticks
 * while preserving multiple distinct snapshots per issueNumber.
 *
 * @param {Object} snapshot
 * @returns {string}
 */
function buildSnapshotFingerprint(snapshot) {
  const listDigest = Array.isArray(snapshot?.snapshot?.list)
    ? snapshot.snapshot.list
        .map((item) => `${item.number}:${item.percent}:${item.rank}:${item.medal ?? ''}:${item.prevRank ?? ''}`)
        .join('|')
    : '';
  return `${snapshot.issueNumber}::${snapshot.snapshot?.snapNo}::${snapshot.phase}::${listDigest}`;
}

/**
 * Initializes default local metadata and collection maps without overwriting existing data.
 *
 * @returns {Promise<StorageMetadata>}
 */
export async function initializeLocalStorage() {
  try {
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.METADATA,
      STORAGE_KEYS.SNAPSHOTS,
      STORAGE_KEYS.RESULTS,
      STORAGE_KEYS.MATCHES,
    ]);

    const updates = {};
    if (!stored?.[STORAGE_KEYS.METADATA] || typeof stored[STORAGE_KEYS.METADATA] !== 'object') {
      updates[STORAGE_KEYS.METADATA] = { ...DEFAULT_METADATA };
    }
    if (!stored?.[STORAGE_KEYS.SNAPSHOTS] || typeof stored[STORAGE_KEYS.SNAPSHOTS] !== 'object') {
      updates[STORAGE_KEYS.SNAPSHOTS] = { [TARGET_GAME_CODE]: [] };
    }
    if (!stored?.[STORAGE_KEYS.RESULTS] || typeof stored[STORAGE_KEYS.RESULTS] !== 'object') {
      updates[STORAGE_KEYS.RESULTS] = { [TARGET_GAME_CODE]: [] };
    }
    if (!stored?.[STORAGE_KEYS.MATCHES] || typeof stored[STORAGE_KEYS.MATCHES] !== 'object') {
      updates[STORAGE_KEYS.MATCHES] = { [TARGET_GAME_CODE]: [] };
    }

    if (Object.keys(updates).length > 0) {
      await chrome.storage.local.set(updates);
    }

    return normalizeMetadata(stored?.[STORAGE_KEYS.METADATA]);
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return { ...DEFAULT_METADATA };
  }
}

/**
 * Reads local capture summary counters directly from actual stored collections
 * in chrome.storage.local (wingo_snapshots, wingo_results, wingo_matches) so popup
 * counts cannot drift from stale metadata.
 *
 * @returns {Promise<StorageMetadata>}
 */
export async function getCaptureSummary() {
  try {
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.SNAPSHOTS,
      STORAGE_KEYS.RESULTS,
      STORAGE_KEYS.MATCHES,
      STORAGE_KEYS.METADATA,
    ]);
    const snapshotMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.SNAPSHOTS]);
    const resultMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.RESULTS]);
    const matchMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.MATCHES]);
    const metadata = normalizeMetadata(stored?.[STORAGE_KEYS.METADATA]);

    const snapshotCount = countCollectionRecords(snapshotMap);
    const resultCount = countCollectionRecords(resultMap);

    // Count unique exact matched issue keys from stored matches to guard against duplicates.
    const uniqueMatchKeys = new Set();
    for (const [bucketGameType, list] of Object.entries(matchMap)) {
      for (const entry of list) {
        const issueNumber = normalizeIssueKey(entry?.issueNumber);
        if (issueNumber) {
          const gameType = typeof entry?.gameType === 'string' && entry.gameType.trim()
            ? entry.gameType.trim()
            : bucketGameType;
          uniqueMatchKeys.add(`${gameType}::${issueNumber}`);
        }
      }
    }

    let lastCaptureAt = metadata.lastCaptureAt;
    if (!lastCaptureAt) {
      const timestamps = [
        ...Object.values(snapshotMap).flat(),
        ...Object.values(resultMap).flat(),
      ]
        .map((item) => item?.capturedAt)
        .filter((ts) => typeof ts === 'string' && ts);
      if (timestamps.length > 0) {
        timestamps.sort();
        lastCaptureAt = timestamps[timestamps.length - 1];
      }
    }

    return {
      snapshotCount,
      resultCount,
      matchedCount: uniqueMatchKeys.size,
      lastCaptureAt,
    };
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return { ...DEFAULT_METADATA };
  }
}

/**
 * Persists a sanitized public snapshot locally under wingo_snapshots[gameType].
 * Allows multiple snapshots per issueNumber while preventing exact duplicates.
 *
 * @param {import('./data-parser.js').PublicSnapshot} snapshot
 * @returns {Promise<{ saved: boolean, duplicate?: boolean, totalCount?: number, error?: string }>}
 */
export async function saveSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.issueNumber || !snapshot.gameType) {
    return { saved: false, error: 'Invalid snapshot record' };
  }
  if (containsSensitiveKeys(snapshot)) {
    return { saved: false, error: 'Rejected sensitive field in snapshot' };
  }

  try {
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.SNAPSHOTS,
      STORAGE_KEYS.METADATA,
    ]);
    const snapshotMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.SNAPSHOTS]);
    const gameList = Array.isArray(snapshotMap[snapshot.gameType])
      ? [...snapshotMap[snapshot.gameType]]
      : [];

    const incomingFingerprint = buildSnapshotFingerprint(snapshot);
    const isDuplicate = gameList.some(
      (existing) => buildSnapshotFingerprint(existing) === incomingFingerprint,
    );

    if (isDuplicate) {
      await recordIgnoredDuplicatesInArchive(1, 'snapshot');
      return {
        saved: false,
        duplicate: true,
        totalCount: countCollectionRecords(snapshotMap),
      };
    }

    let resultMapForPaperTest = null;
    gameList.push(snapshot);
    if (gameList.length > MAX_RECORDS_PER_GAME) {
      const excessCount = gameList.length - MAX_RECORDS_PER_GAME;
      const evictingSnapshots = gameList.slice(0, excessCount);
      const evictingIssues = [
        ...new Set(
          evictingSnapshots.map((item) => normalizeIssueKey(item?.issueNumber)).filter(Boolean),
        ),
      ];

      // Critical ordering: Archive completed rounds belonging to soon-to-be-pruned snapshots
      // BEFORE removing them from the 500-record operational store.
      if (evictingIssues.length > 0) {
        try {
          const extraStored = await chrome.storage.local.get([
            STORAGE_KEYS.RESULTS,
            STORAGE_KEYS.MATCHES,
          ]);
          const resultMap = normalizeCollectionMap(extraStored?.[STORAGE_KEYS.RESULTS]);
          resultMapForPaperTest = resultMap;
          const matchMap = normalizeCollectionMap(extraStored?.[STORAGE_KEYS.MATCHES]);
          await syncArchiveIncremental({
            results: Array.isArray(resultMap[snapshot.gameType]) ? resultMap[snapshot.gameType] : [],
            snapshots: gameList,
            matches: Array.isArray(matchMap[snapshot.gameType]) ? matchMap[snapshot.gameType] : [],
            targetIssues: evictingIssues,
            trigger: 'pre_prune_snapshot',
          });
        } catch (archiveErr) {
          console.warn('[WinGo Archive] Pre-prune snapshot archival error:', archiveErr);
        }
      }

      gameList.splice(0, excessCount);
    }
    snapshotMap[snapshot.gameType] = gameList;

    const totalCount = countCollectionRecords(snapshotMap);
    const metadata = normalizeMetadata(stored?.[STORAGE_KEYS.METADATA]);
    metadata.snapshotCount = totalCount;
    metadata.lastCaptureAt = snapshot.capturedAt || new Date().toISOString();

    await chrome.storage.local.set({
      [STORAGE_KEYS.SNAPSHOTS]: snapshotMap,
      [STORAGE_KEYS.METADATA]: metadata,
    });

    // Live paper prediction trigger: lock one immutable prediction on the first eligible
    // pre-result snapshot. Isolated in try/catch so archive/IDB failures never break capture.
    try {
      if (!resultMapForPaperTest) {
        const resStored = await chrome.storage.local.get([STORAGE_KEYS.RESULTS]);
        resultMapForPaperTest = normalizeCollectionMap(resStored?.[STORAGE_KEYS.RESULTS]);
      }
      const rawGameResults = Array.isArray(resultMapForPaperTest[snapshot.gameType])
        ? resultMapForPaperTest[snapshot.gameType]
        : [];
      const unifiedResults = await mergeUnifiedResultsForGame(snapshot.gameType, rawGameResults);
      await generateOfficialPaperPrediction({
        snapshot,
        historicalResults: unifiedResults,
        gameType: snapshot.gameType,
      });
    } catch (paperErr) {
      console.warn('[WinGo PaperTest] Snapshot prediction error:', paperErr);
    }

    return {
      saved: true,
      duplicate: false,
      totalCount,
    };
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return {
      saved: false,
      error: error?.message || 'Storage error',
    };
  }
}

/**
 * Persists sanitized public draw results locally under wingo_results[gameType],
 * deduplicating strictly by issueNumber.
 *
 * @param {import('./data-parser.js').PublicGameResult[]} results
 * @returns {Promise<{ saved: boolean, insertedCount: number, totalCount?: number, error?: string }>}
 */
export async function saveResults(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return { saved: false, insertedCount: 0 };
  }

  for (const record of results) {
    if (!record || typeof record !== 'object' || !record.issueNumber || !record.gameType) {
      return { saved: false, insertedCount: 0, error: 'Invalid result record' };
    }
    if (containsSensitiveKeys(record)) {
      return { saved: false, insertedCount: 0, error: 'Rejected sensitive field in result' };
    }
  }

  try {
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.RESULTS,
      STORAGE_KEYS.METADATA,
    ]);
    const resultMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.RESULTS]);

    let insertedCount = 0;
    let duplicateCountInPayload = 0;
    let latestTimestamp = null;
    const insertedByGame = new Map();
    const newlyInsertedByGame = new Map();

    for (const record of results) {
      const gameList = Array.isArray(resultMap[record.gameType])
        ? resultMap[record.gameType]
        : (resultMap[record.gameType] = []);

      const recordIssue = normalizeIssueKey(record.issueNumber);
      const exists = gameList.some(
        (existing) => normalizeIssueKey(existing?.issueNumber) === recordIssue,
      );
      if (exists) {
        duplicateCountInPayload += 1;
        continue;
      }

      gameList.push(record);
      insertedCount += 1;
      latestTimestamp = record.capturedAt || latestTimestamp || new Date().toISOString();
      const targetSet = insertedByGame.get(record.gameType) || new Set();
      targetSet.add(recordIssue);
      insertedByGame.set(record.gameType, targetSet);

      const addedList = newlyInsertedByGame.get(record.gameType) || [];
      addedList.push(record);
      newlyInsertedByGame.set(record.gameType, addedList);
    }

    if (duplicateCountInPayload > 0) {
      await recordIgnoredDuplicatesInArchive(duplicateCountInPayload, 'results');
    }

    let snapMapForPaperTest = null;
    let matchMapForPaperTest = null;

    // Archive newly completed and expiring results BEFORE pruning chrome.storage.local beyond 500.
    if (insertedCount > 0 || Object.values(resultMap).some((l) => l.length > MAX_RECORDS_PER_GAME)) {
      try {
        const extraStored = await chrome.storage.local.get([
          STORAGE_KEYS.SNAPSHOTS,
          STORAGE_KEYS.MATCHES,
        ]);
        const snapMap = normalizeCollectionMap(extraStored?.[STORAGE_KEYS.SNAPSHOTS]);
        const matchMap = normalizeCollectionMap(extraStored?.[STORAGE_KEYS.MATCHES]);
        snapMapForPaperTest = snapMap;
        matchMapForPaperTest = matchMap;

        for (const [gameType, gameList] of Object.entries(resultMap)) {
          const targetSet = new Set(insertedByGame.get(gameType) || []);
          if (gameList.length > MAX_RECORDS_PER_GAME) {
            const evictingResults = gameList.slice(0, gameList.length - MAX_RECORDS_PER_GAME);
            for (const ev of evictingResults) {
              const iss = normalizeIssueKey(ev?.issueNumber);
              if (iss) targetSet.add(iss);
            }
          }
          if (targetSet.size > 0) {
            await syncArchiveIncremental({
              results: gameList,
              snapshots: Array.isArray(snapMap[gameType]) ? snapMap[gameType] : [],
              matches: Array.isArray(matchMap[gameType]) ? matchMap[gameType] : [],
              targetIssues: [...targetSet],
              trigger: 'pre_prune_and_new_results',
            });
          }
        }
      } catch (archiveErr) {
        console.warn('[WinGo Archive] Pre-prune result archival error:', archiveErr);
      }
    }

    for (const [gameType, gameList] of Object.entries(resultMap)) {
      if (gameList.length > MAX_RECORDS_PER_GAME) {
        resultMap[gameType] = gameList.slice(gameList.length - MAX_RECORDS_PER_GAME);
      }
    }

    const totalCount = countCollectionRecords(resultMap);
    if (insertedCount === 0) {
      return {
        saved: false,
        insertedCount: 0,
        duplicateCount: duplicateCountInPayload,
        totalCount,
      };
    }

    const metadata = normalizeMetadata(stored?.[STORAGE_KEYS.METADATA]);
    metadata.resultCount = totalCount;
    metadata.lastCaptureAt = latestTimestamp || new Date().toISOString();

    await chrome.storage.local.set({
      [STORAGE_KEYS.RESULTS]: resultMap,
      [STORAGE_KEYS.METADATA]: metadata,
    });

    // Live paper prediction evaluation trigger: automatically settle any newly arrived results.
    // Never backfills pre-existing historical rounds and never mutates paper_predictions.
    try {
      for (const [gameType, newlyAdded] of newlyInsertedByGame.entries()) {
        if (!Array.isArray(newlyAdded) || newlyAdded.length === 0) continue;
        await evaluateSettledResultsForPaperTest({
          results: newlyAdded,
          snapshots: Array.isArray(snapMapForPaperTest?.[gameType])
            ? snapMapForPaperTest[gameType]
            : [],
          matches: Array.isArray(matchMapForPaperTest?.[gameType])
            ? matchMapForPaperTest[gameType]
            : [],
          gameType,
        });
      }
    } catch (paperErr) {
      console.warn('[WinGo PaperTest] Result settlement evaluation error:', paperErr);
    }

    return {
      saved: true,
      insertedCount,
      totalCount,
    };
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return {
      saved: false,
      insertedCount: 0,
      error: error?.message || 'Storage error',
    };
  }
}

/**
 * Persists exact-issueNumber matched records under wingo_matches[gameType]
 * and updates metadata.matchedCount.
 *
 * @param {unknown[]} matches
 * @param {string} [gameType]
 * @returns {Promise<{ saved: boolean, matchedCount: number, newMatchesCount: number, error?: string }>}
 */
export async function saveMatches(matches, gameType = TARGET_GAME_CODE) {
  if (!Array.isArray(matches)) {
    return { saved: false, matchedCount: 0, newMatchesCount: 0, error: 'Invalid matches array' };
  }

  try {
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.MATCHES,
      STORAGE_KEYS.METADATA,
    ]);
    const matchMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.MATCHES]);
    const previousList = Array.isArray(matchMap[gameType]) ? matchMap[gameType] : [];
    const previousIssues = new Set(
      previousList.map((m) => normalizeIssueKey(m?.issueNumber)).filter(Boolean),
    );

    const dedupedByIssue = new Map();
    for (const item of matches) {
      const issueKey = normalizeIssueKey(item?.issueNumber);
      if (!issueKey) {
        continue;
      }
      dedupedByIssue.set(issueKey, item);
    }

    const dedupedMatches = [...dedupedByIssue.values()];
    let newMatchesCount = 0;
    for (const issueKey of dedupedByIssue.keys()) {
      if (!previousIssues.has(issueKey)) {
        newMatchesCount += 1;
      }
    }

    const bounded = dedupedMatches.length > MAX_RECORDS_PER_GAME
      ? dedupedMatches.slice(dedupedMatches.length - MAX_RECORDS_PER_GAME)
      : dedupedMatches;

    const existingMetadata = normalizeMetadata(stored?.[STORAGE_KEYS.METADATA]);
    matchMap[gameType] = bounded;
    const totalMatchedCount = countCollectionRecords(matchMap);

    const isListUnchanged =
      previousList.length === bounded.length &&
      JSON.stringify(previousList) === JSON.stringify(bounded);

    if (isListUnchanged && existingMetadata.matchedCount === totalMatchedCount) {
      return {
        saved: false,
        unchanged: true,
        matchedCount: totalMatchedCount,
        newMatchesCount: 0,
      };
    }

    existingMetadata.matchedCount = totalMatchedCount;

    await chrome.storage.local.set({
      [STORAGE_KEYS.MATCHES]: matchMap,
      [STORAGE_KEYS.METADATA]: existingMetadata,
    });

    // Archive updated/newly matched rounds cleanly before matches can roll out of the 500 window.
    if (bounded.length > 0) {
      try {
        const extraStored = await chrome.storage.local.get([
          STORAGE_KEYS.RESULTS,
          STORAGE_KEYS.SNAPSHOTS,
        ]);
        const resultMap = normalizeCollectionMap(extraStored?.[STORAGE_KEYS.RESULTS]);
        const snapMap = normalizeCollectionMap(extraStored?.[STORAGE_KEYS.SNAPSHOTS]);
        const prevCountByIssue = new Map(
          previousList.map((m) => [normalizeIssueKey(m?.issueNumber), m?.snapshotCount || 0]),
        );
        const changedIssues = bounded
          .filter((m) => {
            const iss = normalizeIssueKey(m?.issueNumber);
            const prevCnt = prevCountByIssue.get(iss);
            return prevCnt === undefined || (m?.snapshotCount || 0) > prevCnt;
          })
          .map((m) => normalizeIssueKey(m?.issueNumber))
          .filter(Boolean);

        if (changedIssues.length > 0) {
          await syncArchiveIncremental({
            results: Array.isArray(resultMap[gameType]) ? resultMap[gameType] : [],
            snapshots: Array.isArray(snapMap[gameType]) ? snapMap[gameType] : [],
            matches: bounded,
            targetIssues: changedIssues,
            trigger: 'match_reconcile_archive',
          });
        }
      } catch (archiveErr) {
        console.warn('[WinGo Archive] Match reconciliation archival error:', archiveErr);
      }
    }

    return {
      saved: true,
      matchedCount: totalMatchedCount,
      newMatchesCount,
    };
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return {
      saved: false,
      matchedCount: 0,
      newMatchesCount: 0,
      error: error?.message || 'Storage error',
    };
  }
}

function deduplicateResultsByIssue(archivedResults = [], rawResults = [], gameType = TARGET_GAME_CODE) {
  const mergedResultsByKey = new Map();
  for (const r of archivedResults) {
    const k = buildArchiveRoundKey(r.gameType || gameType, r.issueNumber);
    if (!mergedResultsByKey.has(k)) {
      mergedResultsByKey.set(k, r);
    }
  }
  for (const r of rawResults) {
    const k = buildArchiveRoundKey(r.gameType || gameType, r.issueNumber);
    if (!mergedResultsByKey.has(k)) {
      mergedResultsByKey.set(k, r);
    }
  }
  return [...mergedResultsByKey.values()].sort(compareIssueRecordsAsc);
}

async function mergeUnifiedResultsForGame(gameType = TARGET_GAME_CODE, rawResults = []) {
  const archiveData = await readAllArchivedRecords(gameType);
  if (!archiveData?.available) {
    return deduplicateResultsByIssue([], rawResults, gameType);
  }
  const { archivedResults } = buildAnalyticsRecordsFromArchive({
    completedRounds: archiveData.completedRounds,
    incompleteRounds: archiveData.incompleteRounds,
  });
  return deduplicateResultsByIssue(archivedResults, rawResults, gameType);
}

/**
 * Unified storage read layer combining recent operational records in chrome.storage.local
 * with long-term completed/incomplete rounds in IndexedDB (`wingo_analytics_archive`).
 * Strictly deduplicates by exact gameType::issueNumber and snapshot fingerprint so rounds
 * present in both stores are never counted twice.
 *
 * @param {string} [gameType]
 * @returns {Promise<{ snapshots: Array<Object>, results: Array<Object>, matchedIssues: Array<Object>, summary: StorageMetadata, archiveData: Object, rawResultsCount: number }>}
 */
export async function getAllAnalyticsInputs(gameType = TARGET_GAME_CODE) {
  try {
    const [stored, archiveData, summary] = await Promise.all([
      chrome.storage.local.get([
        STORAGE_KEYS.SNAPSHOTS,
        STORAGE_KEYS.RESULTS,
        STORAGE_KEYS.MATCHES,
        STORAGE_KEYS.METADATA,
      ]),
      readAllArchivedRecords(gameType),
      getCaptureSummary(),
    ]);
    const snapshotMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.SNAPSHOTS]);
    const resultMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.RESULTS]);
    const matchMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.MATCHES]);

    const rawSnapshots = Array.isArray(snapshotMap[gameType]) ? snapshotMap[gameType] : [];
    const rawResults = Array.isArray(resultMap[gameType]) ? resultMap[gameType] : [];
    const rawMatches = Array.isArray(matchMap[gameType]) ? matchMap[gameType] : [];

    if (!archiveData?.available) {
      return {
        snapshots: rawSnapshots,
        results: rawResults,
        matchedIssues: rawMatches,
        summary,
        archiveData,
        rawResultsCount: rawResults.length,
      };
    }

    const { archivedResults, archivedMatchedIssues } = buildAnalyticsRecordsFromArchive({
      completedRounds: archiveData.completedRounds,
      incompleteRounds: archiveData.incompleteRounds,
    });

    // 1. Deduplicate results by exact gameCode::issueNumber
    const mergedResults = deduplicateResultsByIssue(archivedResults, rawResults, gameType);

    // 2. Deduplicate matchedIssues by exact gameCode::issueNumber, merging distinct snapshots cleanly
    const mergedMatchesByKey = new Map();
    for (const m of archivedMatchedIssues) {
      const k = buildArchiveRoundKey(m.gameType || gameType, m.issueNumber);
      mergedMatchesByKey.set(k, {
        ...m,
        snapshots: [...(m.snapshots || [])],
      });
    }
    for (const rawMatch of rawMatches) {
      const k = buildArchiveRoundKey(rawMatch?.gameType || gameType, rawMatch?.issueNumber);
      const existing = mergedMatchesByKey.get(k);
      if (!existing) {
        mergedMatchesByKey.set(k, rawMatch);
        continue;
      }
      const seenFp = new Set(existing.snapshots.map((s) => buildSnapshotFingerprint(s)));
      for (const s of Array.isArray(rawMatch?.snapshots) ? rawMatch.snapshots : []) {
        const fp = buildSnapshotFingerprint(s);
        if (!seenFp.has(fp)) {
          seenFp.add(fp);
          existing.snapshots.push(s);
        }
      }
      existing.snapshotCount = existing.snapshots.length;
    }
    const mergedMatches = [...mergedMatchesByKey.values()].sort(compareIssueRecordsAsc);

    // 3. Merge snapshots deduplicated by gameCode::issueNumber::fingerprint (preserves pending + long-term)
    const mergedSnapshots = [];
    const seenSnapKeys = new Set();
    const pushUniqueSnap = (snap) => {
      if (!snap || typeof snap !== 'object') return;
      const uniqueId = `${buildArchiveRoundKey(snap.gameType || gameType, snap.issueNumber)}::${buildSnapshotFingerprint(snap)}`;
      if (seenSnapKeys.has(uniqueId)) return;
      seenSnapKeys.add(uniqueId);
      mergedSnapshots.push(snap);
    };
    for (const m of archivedMatchedIssues) {
      for (const s of m.snapshots || []) pushUniqueSnap(s);
    }
    for (const s of rawSnapshots) pushUniqueSnap(s);

    return {
      snapshots: mergedSnapshots,
      results: mergedResults,
      matchedIssues: mergedMatches,
      summary,
      archiveData,
      rawResultsCount: rawResults.length,
    };
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return {
      snapshots: [],
      results: [],
      matchedIssues: [],
      summary: { ...DEFAULT_METADATA },
      archiveData: { available: false, error: error?.message || 'Storage error' },
      rawResultsCount: 0,
    };
  }
}

/**
 * Triggers idempotent batched backfill from existing chrome.storage.local records into IndexedDB
 * inside the serialized storage queue so captures cannot race with backfill.
 *
 * @param {{ gameType?: string, batchSize?: number, resumeFromCursor?: boolean }} [options]
 */
export function runStorageArchiveBackfill({
  gameType = TARGET_GAME_CODE,
  batchSize = 25,
  resumeFromCursor = false,
} = {}) {
  return serializeStorageTask(async () => {
    const stored = await chrome.storage.local.get([
      STORAGE_KEYS.SNAPSHOTS,
      STORAGE_KEYS.RESULTS,
      STORAGE_KEYS.MATCHES,
    ]);
    const snapshotMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.SNAPSHOTS]);
    const resultMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.RESULTS]);
    const matchMap = normalizeCollectionMap(stored?.[STORAGE_KEYS.MATCHES]);

    return backfillArchiveFromStorage({
      results: Array.isArray(resultMap[gameType]) ? resultMap[gameType] : [],
      snapshots: Array.isArray(snapshotMap[gameType]) ? snapshotMap[gameType] : [],
      matches: Array.isArray(matchMap[gameType]) ? matchMap[gameType] : [],
      batchSize,
      resumeFromCursor,
    });
  });
}

/**
 * Persists a derived analytics payload under a dedicated non-source storage key,
 * never altering source snapshots, results, or matches.
 *
 * @param {string} storageKey
 * @param {Object} data
 * @returns {Promise<{ saved: boolean, error?: string }>}
 */
async function saveDerivedRecord(storageKey, data) {
  if (!data || typeof data !== 'object') {
    return { saved: false, error: 'Invalid metrics payload' };
  }
  if (containsSensitiveKeys(data)) {
    return { saved: false, error: 'Rejected sensitive field in derived metrics' };
  }

  try {
    await chrome.storage.local.set({ [storageKey]: data });
    return { saved: true };
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return { saved: false, error: error?.message || 'Storage error' };
  }
}

/**
 * Reads a previously persisted derived analytics record.
 *
 * @param {string} storageKey
 * @returns {Promise<Object | null>}
 */
async function getDerivedRecord(storageKey) {
  try {
    const stored = await chrome.storage.local.get(storageKey);
    const value = stored?.[storageKey];
    return value && typeof value === 'object' ? value : null;
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return null;
  }
}

export function saveDerivedBacktestMetrics(metrics) {
  return saveDerivedRecord(STORAGE_KEYS.BACKTEST_METRICS, metrics);
}

export function getDerivedBacktestMetrics() {
  return getDerivedRecord(STORAGE_KEYS.BACKTEST_METRICS);
}

export function saveDerivedNextRoundCache(cache) {
  return saveDerivedRecord(STORAGE_KEYS.NEXT_ROUND_CACHE, cache);
}

export function getDerivedNextRoundCache() {
  return getDerivedRecord(STORAGE_KEYS.NEXT_ROUND_CACHE);
}

/**
 * Retrieves locally stored snapshots for the specified game type.
 *
 * @param {string} [gameType]
 * @returns {Promise<import('./data-parser.js').PublicSnapshot[]>}
 */
export async function getStoredSnapshots(gameType = TARGET_GAME_CODE) {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.SNAPSHOTS);
    const map = normalizeCollectionMap(stored?.[STORAGE_KEYS.SNAPSHOTS]);
    return Array.isArray(map[gameType]) ? map[gameType] : [];
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return [];
  }
}

/**
 * Retrieves locally stored draw results for the specified game type.
 *
 * @param {string} [gameType]
 * @returns {Promise<import('./data-parser.js').PublicGameResult[]>}
 */
export async function getStoredResults(gameType = TARGET_GAME_CODE) {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.RESULTS);
    const map = normalizeCollectionMap(stored?.[STORAGE_KEYS.RESULTS]);
    return Array.isArray(map[gameType]) ? map[gameType] : [];
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return [];
  }
}

/**
 * Retrieves locally stored matched issue records for the specified game type.
 *
 * @param {string} [gameType]
 * @returns {Promise<unknown[]>}
 */
export async function getStoredMatches(gameType = TARGET_GAME_CODE) {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.MATCHES);
    const map = normalizeCollectionMap(stored?.[STORAGE_KEYS.MATCHES]);
    return Array.isArray(map[gameType]) ? map[gameType] : [];
  } catch (error) {
    console.error('[WinGo Monitor] Storage error', error);
    return [];
  }
}
