/**
 * Historical Snapshot Ranking & Backtesting Engine
 *
 * Evaluates WinGo 30S snapshot rank telemetry strictly using pre-result snapshots
 * available before draw closure / result availability (zero look-ahead bias).
 * Never treats game-displayed percentages as calibrated probabilities.
 */

import { TARGET_GAME_CODE } from '../shared/constants.js';
import {
  compareIssueRecordsAsc,
  resolveResultColorInfo,
  resolveResultSize,
  toPercent,
} from './analytics.js';

const MIN_RECOMMENDED_EVALUATED = 30;
const ISO_TZ_REGEX = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;
const EXPLICIT_DATETIME_PREFIX_REGEX = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;

/**
 * Parses an unambiguous UTC/epoch timestamp in milliseconds.
 *
 * @param {unknown} raw
 * @param {boolean} [allowNaiveDateTime]
 * @returns {number | null}
 */
export function parseTimestampMs(raw, allowNaiveDateTime = false) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0 ? (num > 1e12 ? num : num > 1e9 ? num * 1000 : null) : null;
  }

  if (ISO_TZ_REGEX.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (allowNaiveDateTime && EXPLICIT_DATETIME_PREFIX_REGEX.test(trimmed)) {
    const normalized = trimmed.replace(' ', 'T');
    const parsed = Date.parse(`${normalized}Z`);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

/**
 * Verifies whether a snapshot was captured strictly before the draw result became available.
 * Never allows look-ahead bias when timestamp metadata indicates post-result capture or is absent.
 *
 * @param {Object} snapshot
 * @param {Object} result
 * @returns {{ eligible: boolean, reason: string, capturedAtMs: number | null }}
 */
export function verifyPreResultSnapshot(snapshot, result) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot?.snapshot?.list) || snapshot.snapshot.list.length === 0) {
    return { eligible: false, reason: 'invalid_snapshot_list', capturedAtMs: null };
  }

  const snapCapturedMs = parseTimestampMs(snapshot.capturedAt, false);
  const resultCapturedMs = parseTimestampMs(result?.capturedAt, false);

  if (snapCapturedMs === null || resultCapturedMs === null) {
    return { eligible: false, reason: 'missing_timing_metadata', capturedAtMs: snapCapturedMs };
  }

  if (snapCapturedMs >= resultCapturedMs) {
    return { eligible: false, reason: 'captured_after_or_at_result', capturedAtMs: snapCapturedMs };
  }

  // Same-clock comparison between serverTime and round endTime when both are supplied.
  const serverMs = parseTimestampMs(snapshot.serverTime, true);
  const endMs = parseTimestampMs(snapshot.endTime, true);
  if (serverMs !== null && endMs !== null && serverMs >= endMs) {
    return { eligible: false, reason: 'server_time_after_round_end', capturedAtMs: snapCapturedMs };
  }

  // Cross-check unambiguous epoch/timezone endTime directly against browser capture timestamp.
  const explicitEndMs = parseTimestampMs(snapshot.endTime, false);
  if (explicitEndMs !== null && snapCapturedMs >= explicitEndMs) {
    return { eligible: false, reason: 'captured_after_round_end', capturedAtMs: snapCapturedMs };
  }

  return { eligible: true, reason: 'pre_result_verified', capturedAtMs: snapCapturedMs };
}

/**
 * Sorts a snapshot's 0-9 list deterministically by rank ASC, percent DESC, number ASC.
 *
 * @param {Object} snapshot
 * @returns {Array<{ number: number, percent: number, rank: number, medal: unknown, prevRank: number | null }>}
 */
function sortRankedEntries(snapshot) {
  const list = Array.isArray(snapshot?.snapshot?.list) ? snapshot.snapshot.list : [];
  return [...list]
    .filter((item) => item && Number.isInteger(Number(item.number)))
    .sort((a, b) => {
      const rankDiff = Number(a.rank) - Number(b.rank);
      if (rankDiff !== 0) {
        return rankDiff;
      }
      const pctDiff = Number(b.percent) - Number(a.percent);
      if (pctDiff !== 0) {
        return pctDiff;
      }
      return Number(a.number) - Number(b.number);
    })
    .map((item) => ({
      number: Number(item.number),
      percent: Number(item.percent),
      rank: Number(item.rank),
      medal: item.medal ?? null,
      prevRank: item.prevRank === null || item.prevRank === undefined ? null : Number(item.prevRank),
    }));
}

/**
 * Evaluates a single snapshot's ranked telemetry against a finalized result digit.
 * Strictly separates Top 1 exact hit from cumulative Top 2 / Top 3 and Rank 2 / Rank 3 hits.
 *
 * @param {Object} snapshot
 * @param {Object} result
 * @returns {Object}
 */
function evaluateSingleSnapshot(snapshot, result) {
  const ranked = sortRankedEntries(snapshot);
  const r1 = ranked[0] || null;
  const r2 = ranked[1] || null;
  const r3 = ranked[2] || null;
  const actualDigit = Number(result?.number);

  const actualEntry = ranked.find((entry) => entry.number === actualDigit) || null;
  const top1ExactHit = r1 !== null && r1.number === actualDigit;
  const rank2ExactHit = r2 !== null && r2.number === actualDigit;
  const rank3ExactHit = r3 !== null && r3.number === actualDigit;
  const top2Hit = top1ExactHit || rank2ExactHit;
  const top3Hit = top2Hit || rank3ExactHit;

  const actualColorInfo = resolveResultColorInfo(result);
  const actualSize = resolveResultSize(result);
  const r1ColorInfo = r1 ? resolveResultColorInfo({ number: r1.number }) : null;
  const r1Size = r1 ? resolveResultSize({ number: r1.number }) : null;

  const primaryColorHit = Boolean(r1ColorInfo && r1ColorInfo.primaryColor === actualColorInfo.primaryColor);
  const bigSmallHit = Boolean(r1Size && actualSize && r1Size === actualSize);
  const exactColorSetHit = Boolean(
    r1ColorInfo &&
      r1ColorInfo.tokens.length === actualColorInfo.tokens.length &&
      r1ColorInfo.tokens.every((token) => actualColorInfo.tokens.includes(token)),
  );
  const predictedViolet = Boolean(r1ColorInfo?.hasViolet);
  const violetExactHit = predictedViolet && actualColorInfo.hasViolet;

  const rankMovementTop3 = [r1, r2, r3].map((entry) => ({
    number: entry?.number ?? null,
    rank: entry?.rank ?? null,
    prevRank: entry?.prevRank ?? null,
    delta: entry && entry.prevRank !== null ? entry.prevRank - entry.rank : null,
    percent: entry?.percent ?? null,
  }));

  return {
    snapNo: snapshot.snapshot?.snapNo ?? null,
    phase: snapshot.phase ?? null,
    capturedAt: snapshot.capturedAt ?? null,
    top1: r1 ? { number: r1.number, rank: r1.rank, percent: r1.percent, prevRank: r1.prevRank } : null,
    top2: r2 ? { number: r2.number, rank: r2.rank, percent: r2.percent, prevRank: r2.prevRank } : null,
    top3: r3 ? { number: r3.number, rank: r3.rank, percent: r3.percent, prevRank: r3.prevRank } : null,
    actualResultRank: actualEntry?.rank ?? null,
    actualResultPercent: actualEntry?.percent ?? null,
    actualResultPrevRank: actualEntry?.prevRank ?? null,
    top1ExactHit,
    rank2ExactHit,
    rank3ExactHit,
    top2Hit,
    top3Hit,
    matchStatus: top1ExactHit ? 'Top 1 Exact' : top2Hit ? 'Top 2' : top3Hit ? 'Top 3' : 'Miss',
    predictedPrimaryColor: r1ColorInfo?.primaryColor ?? null,
    predictedBigSmall: r1Size,
    primaryColorHit,
    exactColorSetHit,
    predictedViolet,
    violetExactHit,
    bigSmallHit,
    rankMovementTop3,
    ranked,
  };
}

/**
 * Aggregates hit rates, classification accuracy, and simple baselines for a set of evaluated rounds.
 *
 * @param {string} strategyId
 * @param {string} label
 * @param {Array<{ evaluation: Object, result: Object }>} entries
 */
function aggregateTimingBucket(strategyId, label, entries) {
  const n = entries.length;
  let top1Hits = 0;
  let rank2ExactHits = 0;
  let rank3ExactHits = 0;
  let top2Hits = 0;
  let top3Hits = 0;
  let primaryColorHits = 0;
  let exactColorSetHits = 0;
  let violetPredictedCount = 0;
  let violetExactHits = 0;
  let bigSmallHits = 0;

  let actualBigCount = 0;
  let actualGreenCount = 0;
  const actualDigitCounts = Array.from({ length: 10 }, () => 0);

  // Number ranking distribution: how each digit 0..9 performs across snapshots in this timing strategy.
  const digitRankStats = Array.from({ length: 10 }, (_, digit) => ({
    number: digit,
    rank1Count: 0,
    rank2Count: 0,
    rank3Count: 0,
    rank1HitCount: 0,
    top3HitCount: 0,
    rankSum: 0,
    percentSum: 0,
    appearances: 0,
  }));

  for (const { evaluation, result } of entries) {
    if (evaluation.top1ExactHit) top1Hits += 1;
    if (evaluation.rank2ExactHit) rank2ExactHits += 1;
    if (evaluation.rank3ExactHit) rank3ExactHits += 1;
    if (evaluation.top2Hit) top2Hits += 1;
    if (evaluation.top3Hit) top3Hits += 1;
    if (evaluation.primaryColorHit) primaryColorHits += 1;
    if (evaluation.exactColorSetHit) exactColorSetHits += 1;
    if (evaluation.predictedViolet) violetPredictedCount += 1;
    if (evaluation.violetExactHit) violetExactHits += 1;
    if (evaluation.bigSmallHit) bigSmallHits += 1;

    const digit = Number(result?.number);
    if (Number.isInteger(digit) && digit >= 0 && digit <= 9) {
      actualDigitCounts[digit] += 1;
    }
    if (resolveResultSize(result) === 'Big') actualBigCount += 1;
    if (resolveResultColorInfo(result).primaryColor === 'green') actualGreenCount += 1;

    if (evaluation.top1) {
      const stat = digitRankStats[evaluation.top1.number];
      stat.rank1Count += 1;
      if (evaluation.top1ExactHit) stat.rank1HitCount += 1;
    }
    if (evaluation.top2) {
      digitRankStats[evaluation.top2.number].rank2Count += 1;
    }
    if (evaluation.top3) {
      digitRankStats[evaluation.top3.number].rank3Count += 1;
    }
    for (const rankEntry of [evaluation.top1, evaluation.top2, evaluation.top3]) {
      if (rankEntry && rankEntry.number === digit) {
        digitRankStats[rankEntry.number].top3HitCount += 1;
      }
    }
    for (const rankedEntry of evaluation.ranked) {
      const stat = digitRankStats[rankedEntry.number];
      if (stat) {
        stat.appearances += 1;
        stat.rankSum += rankedEntry.rank;
        stat.percentSum += rankedEntry.percent;
      }
    }
  }

  const sortedActualDigitsDesc = [...actualDigitCounts].sort((a, b) => b - a);
  const mode1Rate = n > 0 ? toPercent(sortedActualDigitsDesc[0] || 0, n) : 10;
  const mode2Rate = n > 0 ? toPercent((sortedActualDigitsDesc[0] || 0) + (sortedActualDigitsDesc[1] || 0), n) : 20;
  const mode3Rate = n > 0
    ? toPercent((sortedActualDigitsDesc[0] || 0) + (sortedActualDigitsDesc[1] || 0) + (sortedActualDigitsDesc[2] || 0), n)
    : 30;
  const majoritySizeRate = n > 0 ? toPercent(Math.max(actualBigCount, n - actualBigCount), n) : 50;
  const majorityColorRate = n > 0 ? toPercent(Math.max(actualGreenCount, n - actualGreenCount), n) : 50;

  const top1Rate = toPercent(top1Hits, n);
  const top2Rate = toPercent(top2Hits, n);
  const top3Rate = toPercent(top3Hits, n);
  const colorPrimaryRate = toPercent(primaryColorHits, n);
  const bigSmallRate = toPercent(bigSmallHits, n);

  return {
    strategyId,
    label,
    evaluatedRounds: n,
    insufficientSample: n < MIN_RECOMMENDED_EVALUATED,
    top1: {
      hits: top1Hits,
      rate: top1Rate,
      randomBaseline: 10,
      empiricalModeBaseline: mode1Rate,
      deltaVsRandom: Number((top1Rate - 10).toFixed(2)),
    },
    rank2Exact: {
      hits: rank2ExactHits,
      rate: toPercent(rank2ExactHits, n),
      randomBaseline: 10,
    },
    rank3Exact: {
      hits: rank3ExactHits,
      rate: toPercent(rank3ExactHits, n),
      randomBaseline: 10,
    },
    top2: {
      hits: top2Hits,
      rate: top2Rate,
      randomBaseline: 20,
      empiricalModeBaseline: mode2Rate,
      deltaVsRandom: Number((top2Rate - 20).toFixed(2)),
    },
    top3: {
      hits: top3Hits,
      rate: top3Rate,
      randomBaseline: 30,
      empiricalModeBaseline: mode3Rate,
      deltaVsRandom: Number((top3Rate - 30).toFixed(2)),
    },
    colorClassification: {
      primaryHits: primaryColorHits,
      primaryRate: colorPrimaryRate,
      randomBaseline: 50,
      majorityBaseline: majorityColorRate,
      deltaVsRandom: Number((colorPrimaryRate - 50).toFixed(2)),
      exactSetHits: exactColorSetHits,
      exactSetRate: toPercent(exactColorSetHits, n),
      violetPredictedCount,
      violetExactHits,
      violetHitRateWhenPredicted: toPercent(violetExactHits, violetPredictedCount),
    },
    bigSmallClassification: {
      hits: bigSmallHits,
      rate: bigSmallRate,
      randomBaseline: 50,
      majorityBaseline: majoritySizeRate,
      deltaVsRandom: Number((bigSmallRate - 50).toFixed(2)),
    },
    numberRankingDistribution: digitRankStats.map((stat) => ({
      number: stat.number,
      rank1Count: stat.rank1Count,
      rank2Count: stat.rank2Count,
      rank3Count: stat.rank3Count,
      rank1Rate: toPercent(stat.rank1Count, n),
      rank1HitRate: toPercent(stat.rank1HitCount, stat.rank1Count),
      top3HitCount: stat.top3HitCount,
      averageRank: stat.appearances > 0 ? Number((stat.rankSum / stat.appearances).toFixed(2)) : null,
      averageDisplayedPercent: stat.appearances > 0 ? Number((stat.percentSum / stat.appearances).toFixed(2)) : null,
    })),
  };
}

/**
 * Runs complete snapshot ranking analytics and leak-free historical backtesting
 * over matched WinGo 30S issues across earliest, intermediate, and latest snapshot timings.
 *
 * @param {Array<Object>} matchedIssues
 * @returns {Object}
 */
export function runHistoricalBacktest(matchedIssues) {
  const safeMatched = Array.isArray(matchedIssues)
    ? [...matchedIssues].sort(compareIssueRecordsAsc)
    : [];

  const earliestEntries = [];
  const intermediateEntries = [];
  const latestEntries = [];
  const evaluatedRecords = [];

  let excludedIssuesCount = 0;
  let excludedSnapshotsCount = 0;
  let multiSnapshotRoundsCount = 0;
  let rank1ChangedAcrossRoundCount = 0;
  let winnerImprovedRankCount = 0;
  let winnerDeclinedRankCount = 0;
  const exclusionReasons = {};

  for (const match of safeMatched) {
    const snapshots = Array.isArray(match?.snapshots) ? match.snapshots : [];
    const result = match?.result;
    if (!result || typeof result !== 'object') {
      excludedIssuesCount += 1;
      exclusionReasons.missing_result = (exclusionReasons.missing_result || 0) + 1;
      continue;
    }

    const preResultSnapshots = [];
    for (const snap of snapshots) {
      const check = verifyPreResultSnapshot(snap, result);
      if (check.eligible) {
        preResultSnapshots.push({ snapshot: snap, capturedAtMs: check.capturedAtMs });
      } else {
        excludedSnapshotsCount += 1;
        exclusionReasons[check.reason] = (exclusionReasons[check.reason] || 0) + 1;
      }
    }

    if (preResultSnapshots.length === 0) {
      excludedIssuesCount += 1;
      continue;
    }

    preResultSnapshots.sort((a, b) => {
      const timeDiff = (a.capturedAtMs ?? 0) - (b.capturedAtMs ?? 0);
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return (Number(a.snapshot?.snapshot?.snapNo) || 0) - (Number(b.snapshot?.snapshot?.snapNo) || 0);
    });

    const earliestSnap = preResultSnapshots[0].snapshot;
    const latestSnap = preResultSnapshots[preResultSnapshots.length - 1].snapshot;
    const hasDistinctIntermediate = preResultSnapshots.length >= 3;
    const intermediateSnap = hasDistinctIntermediate
      ? preResultSnapshots[Math.floor((preResultSnapshots.length - 1) / 2)].snapshot
      : null;

    const earliestEval = evaluateSingleSnapshot(earliestSnap, result);
    const latestEval = evaluateSingleSnapshot(latestSnap, result);
    const intermediateEval = intermediateSnap ? evaluateSingleSnapshot(intermediateSnap, result) : null;

    earliestEntries.push({ evaluation: earliestEval, result });
    latestEntries.push({ evaluation: latestEval, result });
    if (intermediateEval) {
      intermediateEntries.push({ evaluation: intermediateEval, result });
    }

    let winnerRankShift = null;
    let rank1Changed = false;
    if (preResultSnapshots.length >= 2) {
      multiSnapshotRoundsCount += 1;
      if (earliestEval.top1?.number !== latestEval.top1?.number) {
        rank1Changed = true;
        rank1ChangedAcrossRoundCount += 1;
      }
      if (earliestEval.actualResultRank !== null && latestEval.actualResultRank !== null) {
        winnerRankShift = earliestEval.actualResultRank - latestEval.actualResultRank;
        if (winnerRankShift > 0) {
          winnerImprovedRankCount += 1;
        } else if (winnerRankShift < 0) {
          winnerDeclinedRankCount += 1;
        }
      }
    }

    const resultColor = resolveResultColorInfo(result);
    const resultSize = resolveResultSize(result);

    evaluatedRecords.push({
      issueNumber: String(match.issueNumber || result.issueNumber || ''),
      preResultSnapshotCount: preResultSnapshots.length,
      totalSnapshotCount: snapshots.length,
      excludedSnapshotCount: snapshots.length - preResultSnapshots.length,
      actualResult: {
        number: Number(result.number),
        color: resultColor.rawColor || resultColor.tokens.join(','),
        colorTokens: resultColor.tokens,
        size: resultSize,
        capturedAt: result.capturedAt || null,
      },
      earliest: {
        snapNo: earliestEval.snapNo,
        phase: earliestEval.phase,
        top1: earliestEval.top1,
        top2: earliestEval.top2,
        top3: earliestEval.top3,
        actualResultRank: earliestEval.actualResultRank,
        matchStatus: earliestEval.matchStatus,
        top1ExactHit: earliestEval.top1ExactHit,
        top2Hit: earliestEval.top2Hit,
        top3Hit: earliestEval.top3Hit,
        primaryColorHit: earliestEval.primaryColorHit,
        bigSmallHit: earliestEval.bigSmallHit,
        rankMovementTop3: earliestEval.rankMovementTop3,
      },
      intermediate: intermediateEval
        ? {
            snapNo: intermediateEval.snapNo,
            phase: intermediateEval.phase,
            top1: intermediateEval.top1,
            top2: intermediateEval.top2,
            top3: intermediateEval.top3,
            actualResultRank: intermediateEval.actualResultRank,
            matchStatus: intermediateEval.matchStatus,
            top1ExactHit: intermediateEval.top1ExactHit,
            top2Hit: intermediateEval.top2Hit,
            top3Hit: intermediateEval.top3Hit,
            primaryColorHit: intermediateEval.primaryColorHit,
            bigSmallHit: intermediateEval.bigSmallHit,
          }
        : null,
      latest: {
        snapNo: latestEval.snapNo,
        phase: latestEval.phase,
        top1: latestEval.top1,
        top2: latestEval.top2,
        top3: latestEval.top3,
        actualResultRank: latestEval.actualResultRank,
        matchStatus: latestEval.matchStatus,
        top1ExactHit: latestEval.top1ExactHit,
        top2Hit: latestEval.top2Hit,
        top3Hit: latestEval.top3Hit,
        primaryColorHit: latestEval.primaryColorHit,
        bigSmallHit: latestEval.bigSmallHit,
        rankMovementTop3: latestEval.rankMovementTop3,
      },
      winnerRankShift,
      rank1Changed,
      matchedAt: match.matchedAt || null,
    });
  }

  return {
    implemented: true,
    gameType: TARGET_GAME_CODE,
    computedAt: new Date().toISOString(),
    minRecommendedEvaluated: MIN_RECOMMENDED_EVALUATED,
    totalMatchedIssues: safeMatched.length,
    evaluatedRounds: evaluatedRecords.length,
    excludedIssuesCount,
    excludedSnapshotsCount,
    exclusionReasons,
    rankMovementSummary: {
      multiSnapshotRoundsCount,
      rank1ChangedAcrossRoundCount,
      rank1ChangedRate: toPercent(rank1ChangedAcrossRoundCount, multiSnapshotRoundsCount),
      winnerImprovedRankCount,
      winnerDeclinedRankCount,
    },
    timings: {
      earliest: aggregateTimingBucket('earliest', 'Earliest Pre-Result Snapshot', earliestEntries),
      intermediate: aggregateTimingBucket('intermediate', 'Intermediate Pre-Result Snapshot (>=3 snapshots)', intermediateEntries),
      latest: aggregateTimingBucket('latest', 'Latest Pre-Result Snapshot', latestEntries),
    },
    records: [...evaluatedRecords].reverse(),
  };
}
