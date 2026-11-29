/**
 * Historical Result Matching Module
 *
 * Links captured WinGo snapshots with finalized historical draw results strictly
 * using exact issueNumber equality within the same game type.
 * Never matches by timestamps or approximate issue numbers.
 */

import { TARGET_GAME_CODE } from '../shared/constants.js';

/**
 * Returns implementation readiness of the historical matcher module.
 *
 * @returns {{ implemented: boolean, strategy: string }}
 */
export function getMatcherStatus() {
  return {
    implemented: true,
    strategy: 'exact_issue_number',
  };
}

/**
 * Normalizes an issueNumber string strictly without approximation.
 *
 * @param {unknown} rawIssue
 * @returns {string}
 */
function normalizeExactIssueNumber(rawIssue) {
  if (typeof rawIssue !== 'string' && typeof rawIssue !== 'number') {
    return '';
  }
  return String(rawIssue).trim();
}

/**
 * Normalizes a gameType strictly (defaults to WinGo_30S only when absent/blank).
 *
 * @param {unknown} rawGameType
 * @returns {string}
 */
function normalizeExactGameType(rawGameType) {
  if (typeof rawGameType !== 'string' || !rawGameType.trim()) {
    return TARGET_GAME_CODE;
  }
  return rawGameType.trim();
}

/**
 * Compares stored snapshots and historical results without mutation, surfacing exact matches,
 * unmatched snapshot issues, and any cross-gameType issueNumber collisions for diagnostics.
 *
 * @param {Array<Object>} snapshots
 * @param {Array<Object>} historicalResults
 * @returns {{ snapshotIssues: Array<{ gameType: string, issueNumber: string, count: number }>, resultIssues: Array<{ gameType: string, issueNumber: string }>, matchedIssues: string[], unmatchedSnapshotIssues: Array<{ gameType: string, issueNumber: string, count: number }>, gameTypeMismatchIssues: Array<{ issueNumber: string, snapshotGameType: string, resultGameTypes: string[] }> }}
 */
export function inspectIssueAlignment(snapshots, historicalResults) {
  const safeSnapshots = Array.isArray(snapshots) ? snapshots : [];
  const safeResults = Array.isArray(historicalResults) ? historicalResults : [];

  const resultKeys = new Set();
  const resultGameTypesByIssue = new Map();
  const seenResultPairs = new Set();
  const resultIssues = [];

  for (const result of safeResults) {
    if (!result || typeof result !== 'object') {
      continue;
    }
    const issueNumber = normalizeExactIssueNumber(result.issueNumber);
    const gameType = normalizeExactGameType(result.gameType);
    if (!issueNumber) {
      continue;
    }
    const key = `${gameType}::${issueNumber}`;
    resultKeys.add(key);

    if (!seenResultPairs.has(key)) {
      seenResultPairs.add(key);
      resultIssues.push({ gameType, issueNumber });
    }

    const typeSet = resultGameTypesByIssue.get(issueNumber) || new Set();
    typeSet.add(gameType);
    resultGameTypesByIssue.set(issueNumber, typeSet);
  }

  const snapshotBuckets = new Map();
  for (const snapshot of safeSnapshots) {
    if (!snapshot || typeof snapshot !== 'object') {
      continue;
    }
    const issueNumber = normalizeExactIssueNumber(snapshot.issueNumber);
    const gameType = normalizeExactGameType(snapshot.gameType);
    if (!issueNumber) {
      continue;
    }
    const key = `${gameType}::${issueNumber}`;
    const existing = snapshotBuckets.get(key) || { gameType, issueNumber, count: 0 };
    existing.count += 1;
    snapshotBuckets.set(key, existing);
  }

  const snapshotIssues = [...snapshotBuckets.values()];
  const matchedIssues = [];
  const unmatchedSnapshotIssues = [];
  const gameTypeMismatchIssues = [];

  for (const entry of snapshotIssues) {
    const key = `${entry.gameType}::${entry.issueNumber}`;
    if (resultKeys.has(key)) {
      matchedIssues.push(entry.issueNumber);
      continue;
    }

    unmatchedSnapshotIssues.push(entry);
    const otherGameTypes = resultGameTypesByIssue.get(entry.issueNumber);
    if (otherGameTypes && otherGameTypes.size > 0) {
      gameTypeMismatchIssues.push({
        issueNumber: entry.issueNumber,
        snapshotGameType: entry.gameType,
        resultGameTypes: [...otherGameTypes],
      });
    }
  }

  return {
    snapshotIssues,
    resultIssues,
    matchedIssues,
    unmatchedSnapshotIssues,
    gameTypeMismatchIssues,
  };
}

/**
 * Matches a single captured snapshot against historical draw results using exact issueNumber.
 *
 * @param {import('./data-parser.js').PublicSnapshot | null} snapshot
 * @param {import('./data-parser.js').PublicGameResult[]} historicalResults
 * @returns {{ matched: boolean, implemented: boolean, issueNumber: string | null, record: Object | null }}
 */
export function matchSnapshotToHistory(snapshot, historicalResults) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(historicalResults)) {
    return {
      matched: false,
      implemented: true,
      issueNumber: null,
      record: null,
    };
  }

  const issueNumber = normalizeExactIssueNumber(snapshot.issueNumber);
  const gameType = normalizeExactGameType(snapshot.gameType);

  if (!issueNumber) {
    return {
      matched: false,
      implemented: true,
      issueNumber: null,
      record: null,
    };
  }

  const matchedResult = historicalResults.find((result) => {
    if (!result || typeof result !== 'object') {
      return false;
    }
    const resultGameType = normalizeExactGameType(result.gameType);
    return (
      resultGameType === gameType &&
      normalizeExactIssueNumber(result.issueNumber) === issueNumber
    );
  });

  if (!matchedResult) {
    return {
      matched: false,
      implemented: true,
      issueNumber,
      record: null,
    };
  }

  return {
    matched: true,
    implemented: true,
    issueNumber,
    record: {
      gameType,
      issueNumber,
      snapshot,
      result: matchedResult,
      matchedAt: new Date().toISOString(),
    },
  };
}

/**
 * Reconciles all locally captured snapshots against historical draw results
 * using exact issueNumber equality within the same gameType, preserving all
 * snapshots belonging to each issue and preventing duplicate matches.
 *
 * @param {import('./data-parser.js').PublicSnapshot[]} snapshots
 * @param {import('./data-parser.js').PublicGameResult[]} historicalResults
 * @param {Array<{ gameType?: string, issueNumber?: string, matchedAt?: string }>} [existingMatches]
 * @returns {Array<{ gameType: string, issueNumber: string, snapshots: any[], snapshotCount: number, result: any, matchedAt: string }>}
 */
export function reconcileHistoricalResults(snapshots, historicalResults, existingMatches = []) {
  if (!Array.isArray(snapshots) || !Array.isArray(historicalResults)) {
    return [];
  }

  const existingMatchedAtByKey = new Map();
  if (Array.isArray(existingMatches)) {
    for (const match of existingMatches) {
      if (!match || typeof match !== 'object') {
        continue;
      }
      const issueNumber = normalizeExactIssueNumber(match.issueNumber);
      const gameType = normalizeExactGameType(match.gameType);
      if (issueNumber && typeof match.matchedAt === 'string' && match.matchedAt) {
        existingMatchedAtByKey.set(`${gameType}::${issueNumber}`, match.matchedAt);
      }
    }
  }

  const resultsByKey = new Map();
  for (const result of historicalResults) {
    if (!result || typeof result !== 'object') {
      continue;
    }
    const issueNumber = normalizeExactIssueNumber(result.issueNumber);
    const gameType = normalizeExactGameType(result.gameType);
    if (!issueNumber) {
      continue;
    }
    resultsByKey.set(`${gameType}::${issueNumber}`, result);
  }

  const groupedSnapshots = new Map();
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot !== 'object') {
      continue;
    }
    const issueNumber = normalizeExactIssueNumber(snapshot.issueNumber);
    const gameType = normalizeExactGameType(snapshot.gameType);
    const key = `${gameType}::${issueNumber}`;

    if (!issueNumber || !resultsByKey.has(key)) {
      continue;
    }

    const bucket = groupedSnapshots.get(key) || [];
    bucket.push(snapshot);
    groupedSnapshots.set(key, bucket);
  }

  const matchedRecords = [];
  const defaultMatchedAt = new Date().toISOString();

  for (const [key, issueSnapshots] of groupedSnapshots.entries()) {
    const result = resultsByKey.get(key);
    const issueNumber = normalizeExactIssueNumber(result.issueNumber);
    const gameType = normalizeExactGameType(result.gameType);

    matchedRecords.push({
      gameType,
      issueNumber,
      snapshots: issueSnapshots,
      snapshotCount: issueSnapshots.length,
      result,
      matchedAt: existingMatchedAtByKey.get(key) || defaultMatchedAt,
    });
  }

  return matchedRecords;
}
