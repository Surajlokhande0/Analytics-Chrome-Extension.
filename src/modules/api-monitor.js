/**
 * API Response Monitoring Module
 *
 * Security & Read-Only Boundaries:
 * - Only observes public WinGo 30S game endpoints on allowlisted hosts.
 * - Never modifies original API requests or responses.
 * - Never reads or retains authorization headers, cookies, signatures, or account info.
 * - Never triggers betting, wallet, or account actions.
 */

import {
  API_HOST_LIST,
  DISALLOWED_GAME_CODES,
  TARGET_GAME_CODE,
  WINGO_ENDPOINT_CONFIG,
} from '../shared/constants.js';
import { parseGameSnapshot, parseHistoricalResults } from './data-parser.js';
import {
  getStoredMatches,
  getStoredResults,
  getStoredSnapshots,
  saveMatches,
  saveResults,
  saveSnapshot,
  serializeStorageTask,
} from './local-storage.js';
import {
  inspectIssueAlignment,
  reconcileHistoricalResults,
} from './result-matcher.js';

const DISALLOWED_PATTERNS = DISALLOWED_GAME_CODES.map((code) => code.toLowerCase());

const monitorState = {
  active: false,
  implemented: true,
  mode: 'read-only',
  gameCode: TARGET_GAME_CODE,
  mainWorldInjected: false,
  bridgeReady: false,
  fetchHooked: false,
  xhrHooked: false,
  activeTabIds: [],
  lastEventAt: null,
  lastIgnoredReason: null,
  lastError: null,
};

/**
 * Validates whether a URL belongs to an allowlisted HTTPS API host.
 *
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isAllowlistedApiUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return false;
  }

  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && API_HOST_LIST.includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Classifies an allowlisted URL into 'snapshot', 'historical', or null.
 * Strictly enforces WinGo_30S and rejects WinGo_1M / 3M / 5M / 10M and unrelated routes.
 *
 * @param {string} rawUrl
 * @returns {'snapshot' | 'historical' | null}
 */
export function classifyMonitoredEndpoint(rawUrl) {
  if (!isAllowlistedApiUrl(rawUrl)) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const pathname = parsed.pathname;
  const lowerPath = pathname.toLowerCase();

  if (DISALLOWED_PATTERNS.some((disallowed) => lowerPath.includes(disallowed))) {
    return null;
  }

  const queryGameCode = parsed.searchParams.get('gameCode');
  if (queryGameCode && queryGameCode !== TARGET_GAME_CODE) {
    return null;
  }

  if (WINGO_ENDPOINT_CONFIG.SNAPSHOT_PATHS.some((p) => pathname === p || pathname.endsWith(p))) {
    return 'snapshot';
  }

  if (
    WINGO_ENDPOINT_CONFIG.HISTORICAL_JSON_PATHS.some((p) => pathname === p || pathname.endsWith(p))
  ) {
    return 'historical';
  }

  if (
    WINGO_ENDPOINT_CONFIG.HISTORICAL_API_PATHS.some((p) => pathname === p || pathname.endsWith(p))
  ) {
    return 'historical';
  }

  return null;
}

/**
 * Returns the current status of the API response monitor.
 *
 * @returns {{ active: boolean, implemented: boolean, mode: 'read-only', gameCode: string, mainWorldInjected: boolean, bridgeReady: boolean, fetchHooked: boolean, xhrHooked: boolean, activeTabCount: number, lastEventAt: string | null, lastError: string | null }}
 */
export function getMonitorStatus() {
  return {
    active: monitorState.active,
    implemented: monitorState.implemented,
    mode: monitorState.mode,
    gameCode: monitorState.gameCode,
    mainWorldInjected: monitorState.mainWorldInjected,
    bridgeReady: monitorState.bridgeReady,
    fetchHooked: monitorState.fetchHooked,
    xhrHooked: monitorState.xhrHooked,
    activeTabCount: monitorState.activeTabIds.length,
    lastEventAt: monitorState.lastEventAt,
    lastError: monitorState.lastError,
  };
}

/**
 * Marks passive read-only API response monitoring active ONLY once MAIN-world injection,
 * isolated bridge handshake, and fetch/XHR interception hooks are verified ready.
 *
 * @param {{ tabId?: number, mainWorldReady?: boolean, bridgeReady?: boolean, fetchHooked?: boolean, xhrHooked?: boolean, activeTabIds?: number[] }} [readiness]
 * @returns {{ started: boolean, active: boolean, implemented: boolean, mode: string }}
 */
export function startApiMonitoring(readiness = {}) {
  const mainReady = Boolean(readiness.mainWorldReady);
  const bridgeReady = Boolean(readiness.bridgeReady);
  const fetchHooked = Boolean(readiness.fetchHooked);
  const xhrHooked = Boolean(readiness.xhrHooked);

  monitorState.mainWorldInjected = mainReady;
  monitorState.bridgeReady = bridgeReady;
  monitorState.fetchHooked = fetchHooked;
  monitorState.xhrHooked = xhrHooked;

  if (Array.isArray(readiness.activeTabIds)) {
    monitorState.activeTabIds = [...readiness.activeTabIds];
  } else if (typeof readiness.tabId === 'number' && !monitorState.activeTabIds.includes(readiness.tabId)) {
    monitorState.activeTabIds.push(readiness.tabId);
  }

  const readyToActivate = mainReady && bridgeReady && fetchHooked && xhrHooked;
  if (!readyToActivate) {
    monitorState.active = false;
    console.log('[WinGo Analytics][api-monitor]', {
      event: 'start_rejected',
      mainWorldReady: mainReady,
      bridgeReady,
      fetchHooked,
      xhrHooked,
      activeTabCount: monitorState.activeTabIds.length,
    });
    return {
      started: false,
      active: false,
      implemented: true,
      mode: monitorState.mode,
    };
  }

  const wasActive = monitorState.active;
  monitorState.active = true;
  monitorState.lastError = null;
  if (!wasActive) {
    console.log('[WinGo Monitor] Monitoring initialized');
  }
  return {
    started: true,
    active: true,
    implemented: true,
    mode: monitorState.mode,
  };
}

/**
 * Marks passive API response monitoring inactive and optionally records reason.
 *
 * @param {string | null} [reason]
 * @returns {{ stopped: boolean, active: boolean }}
 */
export function stopApiMonitoring(reason = null) {
  const wasActive = monitorState.active;
  monitorState.active = false;
  monitorState.mainWorldInjected = false;
  monitorState.bridgeReady = false;
  monitorState.fetchHooked = false;
  monitorState.xhrHooked = false;
  monitorState.activeTabIds = [];
  monitorState.lastError = reason;
  if (wasActive || reason) {
    console.log('[WinGo Analytics][api-monitor]', {
      event: 'monitor_stopped',
      wasActive,
      reason,
    });
  }
  return {
    stopped: true,
    active: false,
  };
}

function logMatcherDiagnostic(event, details = {}) {
  console.log('[WinGo Analytics][api-monitor]', {
    event,
    gameType: TARGET_GAME_CODE,
    ...details,
  });
}

/**
 * Reconciles stored snapshots with stored historical results using exact issueNumber
 * and emits structured matching diagnostics from actual chrome.storage.local records.
 *
 * Must run inside serializeStorageTask() when triggered alongside saves.
 *
 * @param {{ trigger?: string, incomingIssues?: string[], onlyIfUnreconciled?: boolean }} [context]
 * @returns {Promise<{ matchedCount: number, newMatchesCount: number, totalSnapshots: number, totalResults: number, unmatchedSnapshotCount: number }>}
 */
async function reconcileAndPersistMatches(context = {}) {
  const trigger = context.trigger || 'reconcile';
  const incomingIssueSet = new Set(
    Array.isArray(context.incomingIssues)
      ? context.incomingIssues.map((v) => String(v || '').trim()).filter(Boolean)
      : [],
  );

  const [snapshots, results, previousMatches] = await Promise.all([
    getStoredSnapshots(TARGET_GAME_CODE),
    getStoredResults(TARGET_GAME_CODE),
    getStoredMatches(TARGET_GAME_CODE),
  ]);

  const previousByIssue = new Map(
    previousMatches.map((item) => [String(item.issueNumber || '').trim(), item.snapshotCount || 0]),
  );

  const alignment = inspectIssueAlignment(snapshots, results);
  const reconciled = reconcileHistoricalResults(snapshots, results, previousMatches);
  const saveOutcome = await saveMatches(reconciled, TARGET_GAME_CODE);

  const unmatchedIncomingIssues = [...incomingIssueSet].filter(
    (issue) => !reconciled.some((match) => match.issueNumber === issue),
  );

  for (const match of reconciled) {
    const prevSnapCount = previousByIssue.get(match.issueNumber);
    const isNewMatch = prevSnapCount === undefined;
    const grewSnapshots = prevSnapCount !== undefined && match.snapshotCount > prevSnapCount;
    const isIncoming = incomingIssueSet.has(match.issueNumber);

    if (isNewMatch || grewSnapshots || isIncoming) {
      logMatcherDiagnostic('issue_match_found', {
        trigger,
        issueNumber: match.issueNumber,
        gameType: match.gameType,
        snapshotCount: match.snapshotCount,
        resultNumber: match.result?.number,
        isNewMatch,
      });
      if (isNewMatch || grewSnapshots) {
        console.log('[WinGo Monitor] Issue matched', {
          issueNumber: match.issueNumber,
          snapshotCount: match.snapshotCount,
          resultNumber: match.result?.number,
        });
      }
    }
  }

  if (alignment.unmatchedSnapshotIssues.length > 0 || unmatchedIncomingIssues.length > 0) {
    logMatcherDiagnostic('issue_match_not_found', {
      trigger,
      unmatchedSnapshotIssues: alignment.unmatchedSnapshotIssues,
      unmatchedIncomingIssues,
      storedResultIssues: alignment.resultIssues.slice(-12),
      gameTypeMismatchIssues: alignment.gameTypeMismatchIssues,
      reason:
        alignment.gameTypeMismatchIssues.length > 0
          ? 'game_type_mismatch'
          : results.length === 0
            ? 'no_stored_results'
            : snapshots.length === 0
              ? 'no_stored_snapshots'
              : 'no_exact_issue_overlap',
    });
  }

  logMatcherDiagnostic('reconciliation_completed', {
    trigger,
    totalSnapshots: snapshots.length,
    totalResults: results.length,
    matchedCount: saveOutcome.matchedCount,
    newMatchesCount: saveOutcome.newMatchesCount,
    unmatchedSnapshotCount: alignment.unmatchedSnapshotIssues.length,
  });

  return {
    matchedCount: saveOutcome.matchedCount,
    newMatchesCount: saveOutcome.newMatchesCount,
    totalSnapshots: snapshots.length,
    totalResults: results.length,
    unmatchedSnapshotCount: alignment.unmatchedSnapshotIssues.length,
  };
}

/**
 * Safely reconciles all locally persisted snapshots and historical results inside
 * the serialized storage queue (used at worker startup and before popup summary).
 *
 * @param {string} [trigger]
 * @returns {Promise<{ matchedCount: number, newMatchesCount: number, totalSnapshots: number, totalResults: number, unmatchedSnapshotCount: number }>}
 */
export function reconcileStoredRecordsNow(trigger = 'startup_reconcile') {
  return serializeStorageTask(() => reconcileAndPersistMatches({ trigger }));
}

/**
 * Validates, parses, stores, and reconciles a captured read-only API response event.
 *
 * @param {{ kind?: string, url: string, rawBody: string | object, capturedAt?: string, gameCode?: string }} eventPayload
 * @returns {Promise<{ ok: boolean, kind?: string, ignored?: boolean, saved?: boolean, insertedCount?: number, matchedCount?: number, error?: string }>}
 */
export async function processMonitoredApiResponse(eventPayload) {
  if (!eventPayload || typeof eventPayload !== 'object' || typeof eventPayload.url !== 'string') {
    monitorState.lastIgnoredReason = 'missing_url';
    console.log('[WinGo Monitor] Invalid response ignored', { reason: 'missing_url' });
    return { ok: false, ignored: true };
  }

  const endpointKind = classifyMonitoredEndpoint(eventPayload.url);
  if (!endpointKind) {
    monitorState.lastIgnoredReason = 'non_allowlisted_endpoint';
    console.log('[WinGo Monitor] Invalid response ignored', {
      reason: 'non_allowlisted_endpoint',
    });
    return { ok: false, ignored: true };
  }

  const capturedAt = typeof eventPayload.capturedAt === 'string' && eventPayload.capturedAt
    ? eventPayload.capturedAt
    : new Date().toISOString();

  const parseMeta = {
    capturedAt,
    sourceEndpoint: eventPayload.url,
    gameCode: eventPayload.gameCode,
  };

  if (endpointKind === 'snapshot') {
    const parsedSnapshot = parseGameSnapshot(eventPayload.rawBody, parseMeta);
    if (!parsedSnapshot) {
      monitorState.lastIgnoredReason = 'invalid_snapshot_payload';
      console.log('[WinGo Monitor] Invalid response ignored', {
        kind: 'snapshot',
        reason: 'invalid_snapshot_payload',
      });
      return { ok: false, kind: 'snapshot', ignored: true };
    }

    return serializeStorageTask(async () => {
      const storageResult = await saveSnapshot(parsedSnapshot);
      if (!storageResult.saved && storageResult.error) {
        return { ok: false, kind: 'snapshot', saved: false, error: storageResult.error };
      }

      monitorState.lastEventAt = capturedAt;
      if (storageResult.saved) {
        console.log('[WinGo Monitor] Snapshot captured', {
          issueNumber: parsedSnapshot.issueNumber,
          snapNo: parsedSnapshot.snapshot.snapNo,
          phase: parsedSnapshot.phase,
          itemCount: parsedSnapshot.snapshot.list.length,
        });
      }

      logMatcherDiagnostic('snapshot_received_for_matching', {
        issueNumber: parsedSnapshot.issueNumber,
        snapshotGameType: parsedSnapshot.gameType,
        snapNo: parsedSnapshot.snapshot.snapNo,
        saved: Boolean(storageResult.saved),
        duplicate: Boolean(storageResult.duplicate),
        totalSnapshots: storageResult.totalCount ?? null,
      });

      const matchOutcome = await reconcileAndPersistMatches({
        trigger: 'snapshot',
        incomingIssues: [parsedSnapshot.issueNumber],
      });
      return {
        ok: true,
        kind: 'snapshot',
        saved: storageResult.saved,
        duplicate: Boolean(storageResult.duplicate),
        matchedCount: matchOutcome.matchedCount,
      };
    });
  }

  const parsedResults = parseHistoricalResults(eventPayload.rawBody, parseMeta);
  if (!parsedResults || parsedResults.length === 0) {
    monitorState.lastIgnoredReason = 'invalid_historical_payload';
    console.log('[WinGo Monitor] Invalid response ignored', {
      kind: 'historical',
      reason: 'invalid_historical_payload',
    });
    return { ok: false, kind: 'historical', ignored: true };
  }

  return serializeStorageTask(async () => {
    const storageResult = await saveResults(parsedResults);
    if (!storageResult.saved && storageResult.error) {
      return { ok: false, kind: 'historical', saved: false, error: storageResult.error };
    }

    monitorState.lastEventAt = capturedAt;
    if (storageResult.insertedCount > 0) {
      console.log('[WinGo Monitor] Historical result captured', {
        insertedCount: storageResult.insertedCount,
        totalCount: storageResult.totalCount,
        latestIssue: parsedResults[0]?.issueNumber,
      });
    }

    const incomingIssues = parsedResults.map((r) => r.issueNumber);
    logMatcherDiagnostic('result_received_for_matching', {
      resultCountInPayload: parsedResults.length,
      insertedCount: storageResult.insertedCount ?? 0,
      resultGameType: parsedResults[0]?.gameType || TARGET_GAME_CODE,
      issueNumbers: incomingIssues,
      totalResults: storageResult.totalCount ?? null,
    });

    const matchOutcome = await reconcileAndPersistMatches({
      trigger: 'historical',
      incomingIssues,
    });
    return {
      ok: true,
      kind: 'historical',
      saved: storageResult.saved,
      insertedCount: storageResult.insertedCount,
      matchedCount: matchOutcome.matchedCount,
    };
  });
}
