/**
 * Next Round Multi-Category Pattern & Transition Analysis Module
 *
 * Experimental read-only statistical research over locally captured WinGo 30S draws:
 * - Builds 10x10 Number, 3x3 Color (with consistent Violet overlay), and 2x2 Big/Small
 *   transition matrices across 25, 50, 100, and All transition windows.
 * - Compares 5 independent models (Historical Frequency, Previous-Result Transitions,
 *   Recent Window, Snapshot Ranking Telemetry, and Combined Statistical Ensemble).
 * - Validates models strictly out-of-sample via walk-forward evaluation (zero look-ahead bias).
 * - Never automates betting or claims guaranteed accuracy.
 */

import {
  NEXT_ROUND_CONTINUITY_SCHEMA_VERSION,
  TARGET_GAME_CODE,
  TRANSITION_WINDOWS,
  WINGO_NUMBER_RULES,
} from '../shared/constants.js';
import {
  compareIssueRecordsAsc,
  resolveResultColorInfo,
  resolveResultSize,
  toPercent,
} from './analytics.js';
import { parseTimestampMs, verifyPreResultSnapshot } from './backtest.js';

export { NEXT_ROUND_CONTINUITY_SCHEMA_VERSION };

const DEFAULT_OOS_WARMUP = 10;
const MIN_MATRIX_SAMPLE_NUMBER = 100;
const MIN_MATRIX_SAMPLE_BINARY = 30;
const WINGO_30S_ROUNDS_PER_DAY = 2880;
const COLOR_KEYS = Object.freeze(['green', 'red', 'violet']);
const SIZE_KEYS = Object.freeze(['Big', 'Small']);

/**
 * Parses an 8-digit YYYYMMDD date string into strict UTC midnight epoch ms, or null if invalid.
 *
 * @param {string} yyyymmdd
 * @returns {number | null}
 */
function parseUtcDateMs(yyyymmdd) {
  if (typeof yyyymmdd !== 'string' || !/^\d{8}$/.test(yyyymmdd)) {
    return null;
  }
  const year = Number(yyyymmdd.slice(0, 4));
  const month = Number(yyyymmdd.slice(4, 6));
  const day = Number(yyyymmdd.slice(6, 8));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

/**
 * Extracts structured WinGo date, game series, and intra-day 30s round index (0001..2880).
 *
 * @param {string} issueStr
 * @returns {{ dateStr: string, dateMs: number, series: string, round: number } | null}
 */
function parseWinGoStandardIssue(issueStr) {
  if (typeof issueStr !== 'string' || issueStr.length < 13 || !/^\d+$/.test(issueStr)) {
    return null;
  }
  const dateStr = issueStr.slice(0, 8);
  const dateMs = parseUtcDateMs(dateStr);
  if (dateMs === null) {
    return null;
  }
  const series = issueStr.slice(8, -4);
  const round = Number(issueStr.slice(-4));
  if (!series || !Number.isInteger(round) || round < 1 || round > WINGO_30S_ROUNDS_PER_DAY) {
    return null;
  }
  return { dateStr, dateMs, series, round };
}

/**
 * Evaluates exact WinGo issue-number continuity between two issues without assuming adjacent
 * stored records represent consecutive game rounds. Supports both exact UTC day rollover
 * (2880 -> 0001 on next UTC day for WinGo 30S) and strictly sequential integer series.
 *
 * @param {unknown} prevIssueRaw
 * @param {unknown} currIssueRaw
 * @returns {{ valid: boolean, prevIssue: string, currIssue: string, isConsecutive: boolean, isGap: boolean, isDuplicate: boolean, missingRounds: number | null, reason: string | null }}
 */
export function checkIssueContinuity(prevIssueRaw, currIssueRaw) {
  const prevIssue = String(prevIssueRaw ?? '').trim();
  const currIssue = String(currIssueRaw ?? '').trim();

  if (!prevIssue || !currIssue || !/^\d+$/.test(prevIssue) || !/^\d+$/.test(currIssue)) {
    return {
      valid: false,
      prevIssue,
      currIssue,
      isConsecutive: false,
      isGap: true,
      isDuplicate: false,
      missingRounds: null,
      reason: 'non_numeric_issue',
    };
  }

  if (prevIssue === currIssue) {
    return {
      valid: true,
      prevIssue,
      currIssue,
      isConsecutive: false,
      isGap: false,
      isDuplicate: true,
      missingRounds: 0,
      reason: 'duplicate_issue',
    };
  }

  const prevBig = BigInt(prevIssue);
  const currBig = BigInt(currIssue);
  if (currBig < prevBig) {
    return {
      valid: true,
      prevIssue,
      currIssue,
      isConsecutive: false,
      isGap: true,
      isDuplicate: false,
      missingRounds: null,
      reason: 'out_of_order_issue',
    };
  }

  const prevStd = parseWinGoStandardIssue(prevIssue);
  const currStd = parseWinGoStandardIssue(currIssue);
  if (
    prevStd &&
    currStd &&
    prevIssue.length === currIssue.length &&
    prevStd.series === currStd.series
  ) {
    const dayDiff = Math.round((currStd.dateMs - prevStd.dateMs) / 86400000);
    if (dayDiff === 0) {
      const roundDiff = currStd.round - prevStd.round;
      if (roundDiff === 1) {
        return {
          valid: true,
          prevIssue,
          currIssue,
          isConsecutive: true,
          isGap: false,
          isDuplicate: false,
          missingRounds: 0,
          reason: null,
        };
      }
      return {
        valid: true,
        prevIssue,
        currIssue,
        isConsecutive: false,
        isGap: true,
        isDuplicate: false,
        missingRounds: Math.max(1, roundDiff - 1),
        reason: 'missing_issue_gap',
      };
    }

    if (dayDiff === 1 && prevStd.round === WINGO_30S_ROUNDS_PER_DAY && currStd.round === 1) {
      return {
        valid: true,
        prevIssue,
        currIssue,
        isConsecutive: true,
        isGap: false,
        isDuplicate: false,
        missingRounds: 0,
        reason: null,
      };
    }

    const missed =
      (WINGO_30S_ROUNDS_PER_DAY - prevStd.round) +
      Math.max(0, dayDiff - 1) * WINGO_30S_ROUNDS_PER_DAY +
      (currStd.round - 1);
    return {
      valid: true,
      prevIssue,
      currIssue,
      isConsecutive: false,
      isGap: true,
      isDuplicate: false,
      missingRounds: Math.max(1, missed),
      reason: 'missing_issue_gap_across_day',
    };
  }

  const diff = currBig - prevBig;
  if (diff === 1n) {
    return {
      valid: true,
      prevIssue,
      currIssue,
      isConsecutive: true,
      isGap: false,
      isDuplicate: false,
      missingRounds: 0,
      reason: null,
    };
  }

  const missedBig = diff - 1n;
  const missingRounds =
    missedBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(missedBig) : null;
  return {
    valid: true,
    prevIssue,
    currIssue,
    isConsecutive: false,
    isGap: true,
    isDuplicate: false,
    missingRounds,
    reason: 'missing_issue_gap',
  };
}

/**
 * Computes the expected immediately consecutive WinGo issue number after prevIssueRaw,
 * accounting for 2880 -> 0001 UTC day rollover.
 *
 * @param {unknown} prevIssueRaw
 * @returns {string | null}
 */
export function computeExpectedNextWinGoIssue(prevIssueRaw) {
  const prevIssue = String(prevIssueRaw ?? '').trim();
  if (!prevIssue || !/^\d+$/.test(prevIssue)) {
    return null;
  }
  const std = parseWinGoStandardIssue(prevIssue);
  if (std) {
    if (std.round < WINGO_30S_ROUNDS_PER_DAY) {
      return `${std.dateStr}${std.series}${String(std.round + 1).padStart(4, '0')}`;
    }
    const nextDay = new Date(std.dateMs + 86400000);
    const y = String(nextDay.getUTCFullYear()).padStart(4, '0');
    const m = String(nextDay.getUTCMonth() + 1).padStart(2, '0');
    const d = String(nextDay.getUTCDate()).padStart(2, '0');
    return `${y}${m}${d}${std.series}0001`;
  }
  const nextBig = BigInt(prevIssue) + 1n;
  return String(nextBig).padStart(prevIssue.length, '0');
}

/**
 * Separates consecutive adjacent issue pairs from gap-crossing pairs without altering stored rows.
 *
 * @param {Array<Object>} orderedResults
 * @returns {{ validPairs: Array<{ prev: Object, next: Object, prevIndex: number, nextIndex: number }>, excludedGaps: Array<{ prevIssue: string, nextIssue: string, expectedNextIssue: string | null, missingRounds: number | null, reason: string | null, prevIndex: number, nextIndex: number }>, rawAdjacentPairsCount: number, validTransitionsCount: number, excludedGapCount: number, totalMissingIssuesEstimate: number }}
 */
export function buildValidatedTransitionPairs(orderedResults) {
  const safeResults = Array.isArray(orderedResults) ? orderedResults : [];
  const validPairs = [];
  const excludedGaps = [];
  let totalMissingIssuesEstimate = 0;

  for (let i = 1; i < safeResults.length; i += 1) {
    const prev = safeResults[i - 1];
    const next = safeResults[i];
    const cont = checkIssueContinuity(prev?.issueNumber, next?.issueNumber);
    if (cont.isConsecutive) {
      validPairs.push({
        prev,
        next,
        prevIndex: i - 1,
        nextIndex: i,
      });
    } else {
      excludedGaps.push({
        prevIssue: cont.prevIssue,
        nextIssue: cont.currIssue,
        expectedNextIssue: computeExpectedNextWinGoIssue(cont.prevIssue),
        missingRounds: cont.missingRounds,
        reason: cont.reason,
        prevIndex: i - 1,
        nextIndex: i,
      });
      if (Number.isFinite(cont.missingRounds) && cont.missingRounds > 0) {
        totalMissingIssuesEstimate += cont.missingRounds;
      }
    }
  }

  return {
    validPairs,
    excludedGaps,
    rawAdjacentPairsCount: Math.max(0, safeResults.length - 1),
    validTransitionsCount: validPairs.length,
    excludedGapCount: excludedGaps.length,
    totalMissingIssuesEstimate,
  };
}

/**
 * Normalizes and chronologically sorts stored historical results without mutating inputs,
 * deduplicating strictly by trimmed exact issueNumber and auditing issue continuity.
 *
 * @param {Array<Object>} rawResults
 * @returns {{ ordered: Array<Object>, duplicateCount: number, issueGapCount: number, validation: ReturnType<typeof buildValidatedTransitionPairs> }}
 */
export function normalizeChronologicalResults(rawResults) {
  if (!Array.isArray(rawResults) || rawResults.length === 0) {
    return {
      ordered: [],
      duplicateCount: 0,
      issueGapCount: 0,
      validation: buildValidatedTransitionPairs([]),
    };
  }

  const sortedRaw = [...rawResults].sort(compareIssueRecordsAsc);
  const seenIssues = new Set();
  const ordered = [];
  let duplicateCount = 0;

  for (const item of sortedRaw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const issueNumber = String(item.issueNumber ?? '').trim();
    const digit = Number(item.number);
    if (!issueNumber || !Number.isInteger(digit) || digit < 0 || digit > 9) {
      continue;
    }
    if (seenIssues.has(issueNumber)) {
      duplicateCount += 1;
      continue;
    }
    seenIssues.add(issueNumber);
    ordered.push(item);
  }

  const validation = buildValidatedTransitionPairs(ordered);

  return {
    ordered,
    duplicateCount,
    issueGapCount: validation.excludedGapCount,
    validation,
  };
}

/**
 * Computes 10x10 Number, 3x3 Color (primary Green/Red partition + independent Violet overlay),
 * and 2x2 Big/Small transition matrices over strictly valid consecutive issue pairs.
 *
 * @param {Array<{ prev: Object, next: Object }>} pairs
 * @param {{ prevalidated?: boolean, excludedGapTransitionsGlobal?: number, excludedGapTransitionsInSpan?: number }} [options]
 */
export function buildTransitionMatrices(pairs, options = {}) {
  const safePairs = Array.isArray(pairs) ? pairs : [];
  const validPairs = [];
  let inlineExcludedGaps = 0;

  if (options.prevalidated) {
    for (const pair of safePairs) {
      if (pair?.prev && pair?.next) {
        validPairs.push(pair);
      }
    }
  } else {
    for (const pair of safePairs) {
      if (!pair?.prev || !pair?.next) {
        continue;
      }
      const hasPrevIssue = pair.prev.issueNumber !== undefined && pair.prev.issueNumber !== null;
      const hasNextIssue = pair.next.issueNumber !== undefined && pair.next.issueNumber !== null;
      if (hasPrevIssue && hasNextIssue) {
        const cont = checkIssueContinuity(pair.prev.issueNumber, pair.next.issueNumber);
        if (!cont.isConsecutive) {
          inlineExcludedGaps += 1;
          continue;
        }
      }
      validPairs.push(pair);
    }
  }

  const totalTransitions = validPairs.length;

  // 10x10 Number Transition Matrix
  const numberCounts = Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => 0));
  const numberRowTotals = Array.from({ length: 10 }, () => 0);

  // 3x3 Color Transition Matrix:
  // Primary colors (Green vs Red) strictly partition 100% of draws.
  // Violet (0 & 5) is tracked strictly as a non-exclusive overlay on both source & target draws.
  const colorCounts = {
    green: { green: 0, red: 0, violet: 0 },
    red: { green: 0, red: 0, violet: 0 },
    violet: { green: 0, red: 0, violet: 0 },
  };
  const colorRowTotals = { green: 0, red: 0, violet: 0 };

  // 2x2 Big/Small Transition Matrix
  const sizeCounts = {
    Big: { Big: 0, Small: 0 },
    Small: { Big: 0, Small: 0 },
  };
  const sizeRowTotals = { Big: 0, Small: 0 };

  for (const { prev, next } of validPairs) {
    const prevDigit = Number(prev?.number);
    const nextDigit = Number(next?.number);
    if (
      Number.isInteger(prevDigit) &&
      prevDigit >= 0 &&
      prevDigit <= 9 &&
      Number.isInteger(nextDigit) &&
      nextDigit >= 0 &&
      nextDigit <= 9
    ) {
      numberCounts[prevDigit][nextDigit] += 1;
      numberRowTotals[prevDigit] += 1;
    }

    const prevColor = resolveResultColorInfo(prev);
    const nextColor = resolveResultColorInfo(next);
    const prevPrimary = prevColor.primaryColor === 'red' ? 'red' : 'green';
    const nextPrimary = nextColor.primaryColor === 'red' ? 'red' : 'green';

    colorRowTotals[prevPrimary] += 1;
    colorCounts[prevPrimary][nextPrimary] += 1;
    if (nextColor.hasViolet) {
      colorCounts[prevPrimary].violet += 1;
    }

    if (prevColor.hasViolet) {
      colorRowTotals.violet += 1;
      colorCounts.violet[nextPrimary] += 1;
      if (nextColor.hasViolet) {
        colorCounts.violet.violet += 1;
      }
    }

    const prevSize = resolveResultSize(prev);
    const nextSize = resolveResultSize(next);
    if (prevSize && nextSize) {
      sizeCounts[prevSize][nextSize] += 1;
      sizeRowTotals[prevSize] += 1;
    }
  }

  const numberRows = numberCounts.map((row, prevDigit) => {
    const rowTotal = numberRowTotals[prevDigit];
    return {
      prevNumber: prevDigit,
      rowTotal,
      cells: row.map((count, nextDigit) => ({
        nextNumber: nextDigit,
        count,
        pct: toPercent(count, rowTotal),
      })),
    };
  });

  const colorRows = Object.fromEntries(
    COLOR_KEYS.map((fromKey) => {
      const rowTotal = colorRowTotals[fromKey];
      return [
        fromKey,
        {
          fromColor: fromKey,
          rowType: fromKey === 'violet' ? 'overlay' : 'primary',
          rowTotal,
          toGreenCount: colorCounts[fromKey].green,
          toRedCount: colorCounts[fromKey].red,
          toVioletCount: colorCounts[fromKey].violet,
          toGreenPct: toPercent(colorCounts[fromKey].green, rowTotal),
          toRedPct: toPercent(colorCounts[fromKey].red, rowTotal),
          toVioletPct: toPercent(colorCounts[fromKey].violet, rowTotal),
        },
      ];
    }),
  );

  const primaryTotal = colorRowTotals.green + colorRowTotals.red;
  const targetVioletTotal = colorCounts.green.violet + colorCounts.red.violet;

  const sizeRows = Object.fromEntries(
    SIZE_KEYS.map((fromSize) => {
      const rowTotal = sizeRowTotals[fromSize];
      return [
        fromSize,
        {
          fromSize,
          rowTotal,
          toBigCount: sizeCounts[fromSize].Big,
          toSmallCount: sizeCounts[fromSize].Small,
          toBigPct: toPercent(sizeCounts[fromSize].Big, rowTotal),
          toSmallPct: toPercent(sizeCounts[fromSize].Small, rowTotal),
        },
      ];
    }),
  );

  return {
    totalTransitions,
    validTransitionsCount: totalTransitions,
    excludedGapTransitionsInSpan:
      options.excludedGapTransitionsInSpan ?? inlineExcludedGaps,
    excludedGapTransitionsGlobal:
      options.excludedGapTransitionsGlobal ?? inlineExcludedGaps,
    insufficientNumberMatrix: totalTransitions < MIN_MATRIX_SAMPLE_NUMBER,
    insufficientCategoryMatrix: totalTransitions < MIN_MATRIX_SAMPLE_BINARY,
    numberMatrix: {
      counts: numberCounts,
      rowTotals: numberRowTotals,
      rows: numberRows,
    },
    colorMatrix: {
      counts: colorCounts,
      rowTotals: colorRowTotals,
      rows: colorRows,
      primarySummary: {
        totalPrimaryTransitions: primaryTotal,
        greenSourceCount: colorRowTotals.green,
        redSourceCount: colorRowTotals.red,
        partitionComplete: primaryTotal === totalTransitions,
      },
      violetOverlaySummary: {
        sourceVioletCount: colorRowTotals.violet,
        sourceVioletRatePct: toPercent(colorRowTotals.violet, totalTransitions),
        targetVioletCount: targetVioletTotal,
        targetVioletRatePct: toPercent(targetVioletTotal, totalTransitions),
        violetToVioletCount: colorCounts.violet.violet,
        violetToVioletRatePct: toPercent(colorCounts.violet.violet, colorRowTotals.violet),
      },
    },
    bigSmallMatrix: {
      counts: sizeCounts,
      rowTotals: sizeRowTotals,
      rows: sizeRows,
    },
  };
}

/**
 * Computes windowed transition matrices across 25, 50, 100, and All valid consecutive transitions.
 * Never allows gap-crossing pairs into any window or matrix.
 *
 * @param {Array<Object>} orderedResults
 * @param {ReturnType<typeof buildValidatedTransitionPairs>} [precomputedValidation]
 */
export function buildAllTransitionWindows(orderedResults, precomputedValidation = null) {
  const validation = precomputedValidation || buildValidatedTransitionPairs(orderedResults);
  const allValidPairs = validation.validPairs;

  const windows = {
    all: {
      windowKey: 'all',
      label: 'All Valid Transitions',
      requestedTransitions: null,
      ...buildTransitionMatrices(allValidPairs, {
        prevalidated: true,
        excludedGapTransitionsInSpan: validation.excludedGapCount,
        excludedGapTransitionsGlobal: validation.excludedGapCount,
      }),
    },
  };

  for (const size of TRANSITION_WINDOWS) {
    const slice = allValidPairs.slice(-size);
    let excludedInSpan = 0;
    if (slice.length > 0) {
      const firstIdx = slice[0].prevIndex;
      const lastIdx = slice[slice.length - 1].nextIndex;
      excludedInSpan = validation.excludedGaps.filter(
        (g) => g.prevIndex >= firstIdx && g.nextIndex <= lastIdx,
      ).length;
    } else if (validation.excludedGapCount > 0) {
      excludedInSpan = validation.excludedGapCount;
    }

    windows[String(size)] = {
      windowKey: String(size),
      label: `Last ${size} Valid Transitions`,
      requestedTransitions: size,
      insufficientWindowData: slice.length < size,
      ...buildTransitionMatrices(slice, {
        prevalidated: true,
        excludedGapTransitionsInSpan: excludedInSpan,
        excludedGapTransitionsGlobal: validation.excludedGapCount,
      }),
    };
  }

  return windows;
}

/**
 * Selects argmax deterministically (higher weight wins, lower index breaks ties).
 *
 * @param {number[]} weights
 * @returns {number}
 */
function argmaxIndex(weights) {
  let bestIdx = 0;
  let bestVal = -Infinity;
  for (let i = 0; i < weights.length; i += 1) {
    if (weights[i] > bestVal) {
      bestVal = weights[i];
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Normalizes raw non-negative 0..9 scores to strict unit probabilities summing to 1.
 *
 * @param {number[]} rawScores
 * @returns {number[]}
 */
function normalizeUnitDistribution10(rawScores) {
  const safe = rawScores.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const sum = safe.reduce((acc, v) => acc + v, 0);
  if (sum <= 0) {
    return Array.from({ length: 10 }, () => 0.1);
  }
  return safe.map((v) => v / sum);
}

/**
 * Computes normalized frequency distribution with mild Bayesian/Laplace prior
 * matching uniform baseline (0.1 per digit, 0.5 primary color / size, 0.2 violet).
 *
 * @param {Array<Object>} slice
 */
function estimateFromFrequencySlice(slice) {
  const n = slice.length;
  const digitCounts = Array.from({ length: 10 }, () => 0);
  let greenCount = 0;
  let violetCount = 0;
  let bigCount = 0;

  for (const item of slice) {
    const d = Number(item?.number);
    if (Number.isInteger(d) && d >= 0 && d <= 9) {
      digitCounts[d] += 1;
    }
    const c = resolveResultColorInfo(item);
    if (c.primaryColor === 'green') greenCount += 1;
    if (c.hasViolet) violetCount += 1;
    if (resolveResultSize(item) === 'Big') bigCount += 1;
  }

  const numberProbs = digitCounts.map((cnt) => (cnt + 0.1) / (n + 1));
  const greenProb = (greenCount + 0.5) / (n + 1);
  const redProb = 1 - greenProb;
  const violetProb = (violetCount + 0.2) / (n + 1);
  const bigProb = (bigCount + 0.5) / (n + 1);
  const smallProb = 1 - bigProb;

  return {
    available: n > 0,
    sampleSize: n,
    numberProbs: normalizeUnitDistribution10(numberProbs),
    colorProbs: { green: greenProb, red: redProb, violet: violetProb },
    sizeProbs: { Big: bigProb, Small: smallProb },
  };
}

/**
 * Formats a unit model output vector cleanly for API/UI consumption and evaluation.
 *
 * @param {string} modelId
 * @param {string} label
 * @param {{ available: boolean, sampleSize: number, numberProbs: number[], colorProbs: { green: number, red: number, violet: number }, sizeProbs: { Big: number, Small: number }, reason?: string }} raw
 */
function formatModelEstimate(modelId, label, raw) {
  const numberProbs = normalizeUnitDistribution10(raw.numberProbs);
  const numberDistribution = numberProbs.map((p, digit) => ({
    number: digit,
    pct: Number((p * 100).toFixed(2)),
    rule: WINGO_NUMBER_RULES[digit],
  }));

  const rankedNumbers = [...numberDistribution]
    .sort((a, b) => (b.pct !== a.pct ? b.pct - a.pct : a.number - b.number))
    .map((d) => d.number);

  const greenPct = Number((raw.colorProbs.green * 100).toFixed(2));
  const redPct = Number((100 - greenPct).toFixed(2));
  const violetPct = Number((raw.colorProbs.violet * 100).toFixed(2));

  const bigPct = Number((raw.sizeProbs.Big * 100).toFixed(2));
  const smallPct = Number((100 - bigPct).toFixed(2));

  return {
    modelId,
    label,
    available: Boolean(raw.available),
    sampleSize: raw.sampleSize,
    reason: raw.reason || null,
    numberProbs,
    numberDistribution,
    topNumber: rankedNumbers[0],
    top3Numbers: rankedNumbers.slice(0, 3),
    colorProbs: raw.colorProbs,
    colorDistribution: {
      green: greenPct,
      red: redPct,
      violet: violetPct,
    },
    topPrimaryColor: greenPct >= redPct ? 'green' : 'red',
    sizeProbs: raw.sizeProbs,
    bigSmallDistribution: {
      Big: bigPct,
      Small: smallPct,
    },
    topSize: bigPct >= smallPct ? 'Big' : 'Small',
  };
}

/**
 * Estimates the next outcome strictly from prior history [0..t-1] and optional
 * verified pre-result snapshot telemetry for target round t.
 * Enforces issue continuity: if targetIssueNumber is known and does NOT immediately
 * follow causalHistory[n-1], transition_frequency is disabled (never treats a
 * non-adjacent record as the immediate previous round).
 *
 * @param {Array<Object>} causalHistory
 * @param {Object | null} targetPreResultSnapshot
 * @param {number | null} recentWindowSize
 * @param {Object | null} prebuiltAllMatrices
 * @param {{ targetIssueNumber?: string | null }} [continuityOptions]
 */
export function computeAllModelEstimates(
  causalHistory,
  targetPreResultSnapshot = null,
  recentWindowSize = 25,
  prebuiltAllMatrices = null,
  continuityOptions = {},
) {
  const safeHistory = Array.isArray(causalHistory) ? causalHistory : [];
  const n = safeHistory.length;
  const recentSlice = recentWindowSize && recentWindowSize > 0
    ? safeHistory.slice(-recentWindowSize)
    : safeHistory;

  let matrices = prebuiltAllMatrices;
  if (!matrices) {
    const causalValidation = buildValidatedTransitionPairs(safeHistory);
    matrices = buildTransitionMatrices(causalValidation.validPairs, {
      prevalidated: true,
      excludedGapTransitionsInSpan: causalValidation.excludedGapCount,
      excludedGapTransitionsGlobal: causalValidation.excludedGapCount,
    });
  }
  const prevResult = n > 0 ? safeHistory[n - 1] : null;
  const targetIssueNumber = continuityOptions?.targetIssueNumber ?? null;
  const immediateCheck =
    prevResult && targetIssueNumber
      ? checkIssueContinuity(prevResult.issueNumber, targetIssueNumber)
      : null;
  const hasValidImmediatePrev = prevResult
    ? targetIssueNumber
      ? Boolean(immediateCheck?.isConsecutive)
      : true
    : false;

  // 1. Historical frequency
  const histEst = formatModelEstimate(
    'historical_frequency',
    'Historical Frequency',
    estimateFromFrequencySlice(safeHistory),
  );

  // 2. Previous-result transition frequency
  let transitionRaw;
  let transitionSkipReason = null;
  if (!prevResult) {
    transitionSkipReason = 'missing_previous_result';
    transitionRaw = {
      available: false,
      sampleSize: 0,
      numberProbs: Array.from({ length: 10 }, () => 0.1),
      colorProbs: { green: 0.5, red: 0.5, violet: 0.2 },
      sizeProbs: { Big: 0.5, Small: 0.5 },
      reason: 'No previous result available',
    };
  } else if (!hasValidImmediatePrev) {
    transitionSkipReason = 'missingImmediatePrev';
    transitionRaw = {
      available: false,
      sampleSize: matrices.totalTransitions,
      numberProbs: Array.from({ length: 10 }, () => 0.1),
      colorProbs: { green: 0.5, red: 0.5, violet: 0.2 },
      sizeProbs: { Big: 0.5, Small: 0.5 },
      reason: `Missing immediately preceding issue before ${targetIssueNumber} (timeline gap)`,
    };
  } else if (matrices.totalTransitions <= 0) {
    transitionSkipReason = 'insufficientValidTransitions';
    transitionRaw = {
      available: false,
      sampleSize: 0,
      numberProbs: Array.from({ length: 10 }, () => 0.1),
      colorProbs: { green: 0.5, red: 0.5, violet: 0.2 },
      sizeProbs: { Big: 0.5, Small: 0.5 },
      reason: 'No valid consecutive transitions in causal history',
    };
  } else {
    const prevDigit = Number(prevResult.number);
    const numRow = matrices.numberMatrix.rows[prevDigit];
    const numRowTotal = numRow?.rowTotal || 0;
    const numberProbs = numRow
      ? numRow.cells.map((c) => (c.count + 0.1) / (numRowTotal + 1))
      : Array.from({ length: 10 }, () => 0.1);

    const prevColor = resolveResultColorInfo(prevResult);
    const colorRow =
      prevColor.hasViolet && matrices.colorMatrix.rows.violet.rowTotal > 0
        ? matrices.colorMatrix.rows.violet
        : matrices.colorMatrix.rows[prevColor.primaryColor];
    const colTotal = colorRow?.rowTotal || 0;
    const greenProb = (Number(colorRow?.toGreenCount || 0) + 0.5) / (colTotal + 1);
    const violetProb = (Number(colorRow?.toVioletCount || 0) + 0.2) / (colTotal + 1);

    const prevSize = resolveResultSize(prevResult);
    const sizeRow = prevSize ? matrices.bigSmallMatrix.rows[prevSize] : null;
    const sizeTotal = sizeRow?.rowTotal || 0;
    const bigProb = (Number(sizeRow?.toBigCount || 0) + 0.5) / (sizeTotal + 1);

    transitionRaw = {
      available: true,
      sampleSize: matrices.totalTransitions,
      numberProbs: normalizeUnitDistribution10(numberProbs),
      colorProbs: { green: greenProb, red: 1 - greenProb, violet: violetProb },
      sizeProbs: { Big: bigProb, Small: 1 - bigProb },
      reason: numRowTotal === 0 ? 'Sparse digit transition row; smoothed fallback applied' : null,
    };
  }
  const transEst = formatModelEstimate(
    'transition_frequency',
    'Previous-Result Transitions',
    transitionRaw,
  );
  transEst.skipReasonKey = transitionSkipReason;
  transEst.hasValidImmediatePrev = hasValidImmediatePrev;

  // 3. Recent-window frequency
  const recentEst = formatModelEstimate(
    'recent_window_frequency',
    `Recent Window (${recentWindowSize || 'All'})`,
    estimateFromFrequencySlice(recentSlice),
  );

  // 4. Snapshot ranking telemetry model
  let snapRaw;
  const snapList = Array.isArray(targetPreResultSnapshot?.snapshot?.list)
    ? targetPreResultSnapshot.snapshot.list
    : [];
  if (snapList.length > 0) {
    const rawWeights = Array.from({ length: 10 }, () => 0);
    let positivePctSum = 0;
    for (const item of snapList) {
      const digit = Number(item?.number);
      const pct = Number(item?.percent);
      if (Number.isInteger(digit) && digit >= 0 && digit <= 9 && Number.isFinite(pct) && pct > 0) {
        rawWeights[digit] = pct;
        positivePctSum += pct;
      }
    }
    if (positivePctSum <= 0) {
      for (const item of snapList) {
        const digit = Number(item?.number);
        const rank = Number(item?.rank);
        if (Number.isInteger(digit) && digit >= 0 && digit <= 9 && Number.isFinite(rank) && rank > 0) {
          rawWeights[digit] = 1 / rank;
        }
      }
    }
    const numberProbs = normalizeUnitDistribution10(rawWeights);
    let greenProb = 0;
    let redProb = 0;
    let violetProb = 0;
    let bigProb = 0;
    let smallProb = 0;

    for (let d = 0; d <= 9; d += 1) {
      const w = numberProbs[d];
      const rule = WINGO_NUMBER_RULES[d];
      if (rule.primaryColor === 'green') greenProb += w;
      else redProb += w;
      if (rule.hasViolet) violetProb += w;
      if (rule.size === 'Big') bigProb += w;
      else smallProb += w;
    }

    snapRaw = {
      available: true,
      sampleSize: 1,
      numberProbs,
      colorProbs: { green: greenProb, red: redProb, violet: violetProb },
      sizeProbs: { Big: bigProb, Small: smallProb },
    };
  } else {
    snapRaw = {
      available: false,
      sampleSize: 0,
      numberProbs: Array.from({ length: 10 }, () => 0.1),
      colorProbs: { green: 0.5, red: 0.5, violet: 0.2 },
      sizeProbs: { Big: 0.5, Small: 0.5 },
      reason: 'No verified pre-result snapshot for target round',
    };
  }
  const snapEst = formatModelEstimate(
    'snapshot_ranking',
    'Snapshot Ranking Telemetry',
    snapRaw,
  );

  // 5. Combined statistical ensemble (averages active normalized distributions cleanly)
  const activeModels = [histEst, transEst, recentEst].filter((m) => m.available);
  if (snapEst.available) {
    activeModels.push(snapEst);
  }

  let combinedRaw;
  if (activeModels.length === 0) {
    combinedRaw = {
      available: false,
      sampleSize: 0,
      numberProbs: Array.from({ length: 10 }, () => 0.1),
      colorProbs: { green: 0.5, red: 0.5, violet: 0.2 },
      sizeProbs: { Big: 0.5, Small: 0.5 },
      reason: 'Insufficient data across all models',
    };
  } else {
    const k = activeModels.length;
    const numberProbs = Array.from({ length: 10 }, (_, d) =>
      activeModels.reduce((acc, m) => acc + m.numberProbs[d], 0) / k,
    );
    const greenProb = activeModels.reduce((acc, m) => acc + m.colorProbs.green, 0) / k;
    const violetProb = activeModels.reduce((acc, m) => acc + m.colorProbs.violet, 0) / k;
    const bigProb = activeModels.reduce((acc, m) => acc + m.sizeProbs.Big, 0) / k;

    const activeNames = [
      histEst.available ? 'Historical' : null,
      transEst.available ? 'Transition' : null,
      recentEst.available ? 'Recent' : null,
      snapEst.available ? 'Snapshot' : null,
    ].filter(Boolean);

    combinedRaw = {
      available: true,
      sampleSize: n,
      numberProbs: normalizeUnitDistribution10(numberProbs),
      colorProbs: { green: greenProb, red: 1 - greenProb, violet: violetProb },
      sizeProbs: { Big: bigProb, Small: 1 - bigProb },
      reason: transEst.available
        ? `Equal blend: ${activeNames.join(' + ')}`
        : `Equal blend: ${activeNames.join(' + ')} (transitions excluded: ${transEst.reason || 'gap'})`,
    };
  }
  const combinedEst = formatModelEstimate(
    'combined_model',
    'Combined Statistical Model',
    combinedRaw,
  );
  combinedEst.transitionIncluded = transEst.available;
  combinedEst.activeComponentModels = activeModels.map((m) => m.modelId);

  return {
    historical_frequency: histEst,
    transition_frequency: transEst,
    recent_window_frequency: recentEst,
    snapshot_ranking: snapEst,
    combined_model: combinedEst,
  };
}

/**
 * Computes accuracy, standard error uncertainty, and baseline delta cleanly.
 *
 * @param {number} hits
 * @param {number} evaluatedRounds
 * @param {number} baselinePct
 */
function buildCategoryAccuracyMetric(hits, evaluatedRounds, baselinePct) {
  if (evaluatedRounds <= 0) {
    return {
      hits: 0,
      evaluatedRounds: 0,
      accuracyPct: 0,
      standardErrorPct: 0,
      baselinePct,
      deltaVsBaselinePct: 0,
    };
  }
  const p = hits / evaluatedRounds;
  const accuracyPct = Number((p * 100).toFixed(2));
  const sePct = Number((Math.sqrt((p * (1 - p)) / evaluatedRounds) * 100).toFixed(2));
  return {
    hits,
    evaluatedRounds,
    accuracyPct,
    standardErrorPct: sePct,
    baselinePct,
    deltaVsBaselinePct: Number((accuracyPct - baselinePct).toFixed(2)),
  };
}

/**
 * Runs strict walk-forward out-of-sample backtesting across all 5 models without look-ahead bias
 * and without creating artificial transitions across missing issue numbers.
 * Every round t >= warmup is evaluated using ONLY valid causal history [0 .. t-1] and
 * pre-result snapshots of t, requiring a valid immediately preceding issue for transition scoring.
 *
 * @param {Array<Object>} orderedResults
 * @param {Array<Object>} matchedIssues
 * @param {{ windowSize?: number | null, warmupRounds?: number, alreadyNormalized?: boolean }} [options]
 */
export function runWalkForwardOutOfSampleBacktest(
  orderedResults,
  matchedIssues = [],
  { windowSize = 25, warmupRounds = DEFAULT_OOS_WARMUP, alreadyNormalized = false } = {},
) {
  const safeResults = alreadyNormalized && Array.isArray(orderedResults)
    ? orderedResults
    : normalizeChronologicalResults(orderedResults).ordered;
  const matchesByIssue = new Map();
  if (Array.isArray(matchedIssues)) {
    for (const match of matchedIssues) {
      const issue = String(match?.issueNumber ?? '').trim();
      if (issue) {
        matchesByIssue.set(issue, match);
      }
    }
  }

  const modelKeys = [
    'historical_frequency',
    'transition_frequency',
    'recent_window_frequency',
    'snapshot_ranking',
    'combined_model',
  ];
  const modelLabels = {
    historical_frequency: 'Historical Frequency',
    transition_frequency: 'Previous-Result Transitions',
    recent_window_frequency: `Recent Window (${windowSize || 'All'})`,
    snapshot_ranking: 'Snapshot Ranking Telemetry',
    combined_model: 'Combined Statistical Model',
  };
  const modelEligibilityRules = {
    historical_frequency: 'Causal draws [0..t-1] >= 1',
    transition_frequency: 'Requires consecutive t-1 -> t issue & valid pairs',
    recent_window_frequency: `Last ${windowSize || 'All'} causal draws >= 1`,
    snapshot_ranking: 'Requires eligible pre-result snapshot',
    combined_model: 'Blend of active valid estimators (transitions gated by gaps)',
  };

  const stats = Object.fromEntries(
    modelKeys.map((key) => [
      key,
      {
        evaluatedRounds: 0,
        skippedRounds: 0,
        skipReasons: {
          missingImmediatePrev: 0,
          insufficientValidTransitions: 0,
          noPreResultSnapshot: 0,
          insufficientData: 0,
        },
        transitionExcludedRounds: 0,
        numberTop1Hits: 0,
        numberTop3Hits: 0,
        colorPrimaryHits: 0,
        violetBrierSum: 0,
        sizeHits: 0,
      },
    ]),
  );

  const effectiveWarmup = Math.max(2, warmupRounds);
  if (safeResults.length <= effectiveWarmup) {
    return {
      warmupRounds: effectiveWarmup,
      totalCandidateRounds: 0,
      evaluatedRounds: 0,
      skippedRounds: 0,
      transitionEvaluatedRounds: 0,
      transitionSkippedRounds: 0,
      gapSkippedTransitionRounds: 0,
      combinedTransitionExcludedRounds: 0,
      insufficientHistory: true,
      snapshotExcludedLookAheadCount: 0,
      models: modelKeys.map((key) => ({
        modelId: key,
        label: modelLabels[key],
        eligibilityRule: modelEligibilityRules[key],
        eligibleCandidateRounds: 0,
        evaluatedRounds: 0,
        skippedRounds: 0,
        skipReasons: {
          missingImmediatePrev: 0,
          insufficientValidTransitions: 0,
          noPreResultSnapshot: 0,
          insufficientData: 0,
        },
        transitionExcludedRounds: 0,
        insufficientSample: true,
        numberTop1: buildCategoryAccuracyMetric(0, 0, 10),
        numberTop3: buildCategoryAccuracyMetric(0, 0, 30),
        colorPrimary: buildCategoryAccuracyMetric(0, 0, 50),
        bigSmall: buildCategoryAccuracyMetric(0, 0, 50),
        violetBrierScore: null,
        violetBaselineBrier: 0.16,
      })),
    };
  }

  let snapshotExcludedLookAheadCount = 0;
  const totalCandidateRounds = safeResults.length - effectiveWarmup;

  // Seed strictly causal gap-free transitions inside [0 .. effectiveWarmup - 1].
  const causalValidPairs = [];
  for (let k = 1; k < effectiveWarmup; k += 1) {
    const pairCont = checkIssueContinuity(
      safeResults[k - 1]?.issueNumber,
      safeResults[k]?.issueNumber,
    );
    if (pairCont.isConsecutive) {
      causalValidPairs.push({ prev: safeResults[k - 1], next: safeResults[k] });
    }
  }

  for (let t = effectiveWarmup; t < safeResults.length; t += 1) {
    const targetResult = safeResults[t];
    const causalHistory = safeResults.slice(0, t);
    const immediatePrev = causalHistory[causalHistory.length - 1];
    const immediateCont = checkIssueContinuity(
      immediatePrev?.issueNumber,
      targetResult?.issueNumber,
    );

    let preResultSnapshot = null;
    const match = matchesByIssue.get(String(targetResult.issueNumber).trim());
    if (match && Array.isArray(match.snapshots)) {
      const eligible = [];
      for (const snap of match.snapshots) {
        const check = verifyPreResultSnapshot(snap, targetResult);
        if (check.eligible) {
          eligible.push({ snap, ms: check.capturedAtMs ?? 0 });
        } else {
          snapshotExcludedLookAheadCount += 1;
        }
      }
      if (eligible.length > 0) {
        eligible.sort((a, b) => a.ms - b.ms || (Number(a.snap?.snapshot?.snapNo) || 0) - (Number(b.snap?.snapshot?.snapNo) || 0));
        preResultSnapshot = eligible[eligible.length - 1].snap;
      }
    }

    const causalMatrices = buildTransitionMatrices(causalValidPairs, { prevalidated: true });
    const estimates = computeAllModelEstimates(
      causalHistory,
      preResultSnapshot,
      windowSize,
      causalMatrices,
      { targetIssueNumber: String(targetResult.issueNumber).trim() },
    );
    const actualDigit = Number(targetResult.number);
    const actualColor = resolveResultColorInfo(targetResult);
    const actualSize = resolveResultSize(targetResult);
    const actualVioletBinary = actualColor.hasViolet ? 1 : 0;

    for (const key of modelKeys) {
      const est = estimates[key];
      const bucket = stats[key];
      if (!est.available) {
        bucket.skippedRounds += 1;
        if (key === 'transition_frequency') {
          if (est.skipReasonKey === 'missingImmediatePrev') {
            bucket.skipReasons.missingImmediatePrev += 1;
          } else {
            bucket.skipReasons.insufficientValidTransitions += 1;
          }
        } else if (key === 'snapshot_ranking') {
          bucket.skipReasons.noPreResultSnapshot += 1;
        } else {
          bucket.skipReasons.insufficientData += 1;
        }
        continue;
      }

      bucket.evaluatedRounds += 1;
      if (key === 'combined_model' && !est.transitionIncluded) {
        bucket.transitionExcludedRounds += 1;
      }
      if (est.topNumber === actualDigit) bucket.numberTop1Hits += 1;
      if (est.top3Numbers.includes(actualDigit)) bucket.numberTop3Hits += 1;
      if (est.topPrimaryColor === actualColor.primaryColor) bucket.colorPrimaryHits += 1;
      if (actualSize && est.topSize === actualSize) bucket.sizeHits += 1;
      const vErr = (est.colorProbs.violet || 0.2) - actualVioletBinary;
      bucket.violetBrierSum += vErr * vErr;
    }

    // Only append to future causal transitions AFTER round t is scored and ONLY if consecutive.
    if (immediateCont.isConsecutive) {
      causalValidPairs.push({ prev: immediatePrev, next: targetResult });
    }
  }

  const models = modelKeys.map((key) => {
    const b = stats[key];
    return {
      modelId: key,
      label: modelLabels[key],
      eligibilityRule: modelEligibilityRules[key],
      eligibleCandidateRounds: totalCandidateRounds,
      evaluatedRounds: b.evaluatedRounds,
      skippedRounds: b.skippedRounds,
      skipReasons: { ...b.skipReasons },
      transitionExcludedRounds: b.transitionExcludedRounds,
      insufficientSample: b.evaluatedRounds < 30,
      numberTop1: buildCategoryAccuracyMetric(b.numberTop1Hits, b.evaluatedRounds, 10),
      numberTop3: buildCategoryAccuracyMetric(b.numberTop3Hits, b.evaluatedRounds, 30),
      colorPrimary: buildCategoryAccuracyMetric(b.colorPrimaryHits, b.evaluatedRounds, 50),
      bigSmall: buildCategoryAccuracyMetric(b.sizeHits, b.evaluatedRounds, 50),
      violetBrierScore: b.evaluatedRounds > 0
        ? Number((b.violetBrierSum / b.evaluatedRounds).toFixed(4))
        : null,
      violetBaselineBrier: 0.16,
    };
  });

  const combinedStats = stats.combined_model;
  const transitionStats = stats.transition_frequency;

  return {
    warmupRounds: effectiveWarmup,
    totalCandidateRounds,
    evaluatedRounds: combinedStats.evaluatedRounds,
    skippedRounds: combinedStats.skippedRounds,
    transitionEvaluatedRounds: transitionStats.evaluatedRounds,
    transitionSkippedRounds: transitionStats.skippedRounds,
    gapSkippedTransitionRounds: transitionStats.skipReasons.missingImmediatePrev,
    combinedTransitionExcludedRounds: combinedStats.transitionExcludedRounds,
    insufficientHistory: combinedStats.evaluatedRounds < 30,
    snapshotExcludedLookAheadCount,
    models,
  };
}

/**
 * Identifies the upcoming pending issue strictly using exact issueNumber ordering after
 * latestResult, returning eligible pre-result snapshot telemetry if available.
 *
 * @param {Array<Object>} snapshots
 * @param {Object | null} latestResult
 * @returns {{ pendingIssueNumber: string | null, totalSnapshotsForPending: number, eligibleCount: number, latestEligibleSnapshot: Object | null, rejectedCount: number }}
 */
function findPendingNextRoundSnapshot(snapshots, latestResult) {
  if (!Array.isArray(snapshots) || snapshots.length === 0 || !latestResult) {
    return {
      pendingIssueNumber: null,
      totalSnapshotsForPending: 0,
      eligibleCount: 0,
      latestEligibleSnapshot: null,
      rejectedCount: 0,
    };
  }

  const latestIssue = String(latestResult.issueNumber ?? '').trim();
  const upcoming = snapshots.filter((snap) => {
    if (!snap || typeof snap !== 'object') {
      return false;
    }
    const snapIssue = String(snap.issueNumber ?? '').trim();
    return Boolean(snapIssue) && snapIssue !== latestIssue && compareIssueRecordsAsc(snap, latestResult) > 0;
  });

  if (upcoming.length === 0) {
    return {
      pendingIssueNumber: null,
      totalSnapshotsForPending: 0,
      eligibleCount: 0,
      latestEligibleSnapshot: null,
      rejectedCount: 0,
    };
  }

  // Group strictly by the exact earliest pending issueNumber after latestResult.
  upcoming.sort(compareIssueRecordsAsc);
  const pendingIssueNumber = String(upcoming[0].issueNumber).trim();
  const sameIssueSnaps = upcoming.filter((s) => String(s.issueNumber).trim() === pendingIssueNumber);

  const eligibleSnaps = [];
  let rejectedCount = 0;
  for (const snap of sameIssueSnaps) {
    const validList = Array.isArray(snap.snapshot?.list) && snap.snapshot.list.length > 0;
    if (!validList) {
      rejectedCount += 1;
      continue;
    }
    const serverMs = parseTimestampMs(snap.serverTime, true);
    const endMs = parseTimestampMs(snap.endTime, true);
    if (serverMs !== null && endMs !== null && serverMs >= endMs) {
      rejectedCount += 1;
      continue;
    }
    const explicitEndMs = parseTimestampMs(snap.endTime, false);
    const snapCapMs = parseTimestampMs(snap.capturedAt, false);
    if (explicitEndMs !== null && snapCapMs !== null && snapCapMs >= explicitEndMs) {
      rejectedCount += 1;
      continue;
    }
    eligibleSnaps.push(snap);
  }

  eligibleSnaps.sort((a, b) => {
    const tsDiff = (Date.parse(a.capturedAt || '') || 0) - (Date.parse(b.capturedAt || '') || 0);
    if (tsDiff !== 0) return tsDiff;
    return (Number(a.snapshot?.snapNo) || 0) - (Number(b.snapshot?.snapNo) || 0);
  });

  return {
    pendingIssueNumber,
    totalSnapshotsForPending: sameIssueSnaps.length,
    eligibleCount: eligibleSnaps.length,
    latestEligibleSnapshot: eligibleSnaps.length > 0 ? eligibleSnaps[eligibleSnaps.length - 1] : null,
    rejectedCount,
  };
}

/**
 * Computes complete Next Round Multi-Category Pattern Analysis (10x10 / 3x3 / 2x2 matrices,
 * current estimates across all 5 models, and out-of-sample walk-forward validation).
 *
 * @param {{ results?: Array<Object>, snapshots?: Array<Object>, matchedIssues?: Array<Object> }} dataset
 * @param {{ recentWindowSize?: number | null, warmupRounds?: number }} [options]
 */
export function computeNextRoundAnalysis(dataset = {}, options = {}) {
  const rawResults = Array.isArray(dataset.results) ? dataset.results : [];
  const rawSnapshots = Array.isArray(dataset.snapshots) ? dataset.snapshots : [];
  const rawMatches = Array.isArray(dataset.matchedIssues) ? dataset.matchedIssues : [];

  const { ordered, duplicateCount, issueGapCount, validation } = normalizeChronologicalResults(rawResults);
  const transitionWindows = buildAllTransitionWindows(ordered, validation);
  const latestResult = ordered.length > 0 ? ordered[ordered.length - 1] : null;
  const pendingCheck = findPendingNextRoundSnapshot(rawSnapshots, latestResult);
  const pendingSnapshot = pendingCheck.latestEligibleSnapshot;

  const requestedWindow = options.recentWindowSize === undefined ? 25 : options.recentWindowSize;
  const estimatesByModel = computeAllModelEstimates(
    ordered,
    pendingSnapshot,
    requestedWindow,
    transitionWindows.all,
    { targetIssueNumber: pendingCheck.pendingIssueNumber },
  );

  const outOfSample = runWalkForwardOutOfSampleBacktest(ordered, rawMatches, {
    windowSize: requestedWindow,
    warmupRounds: options.warmupRounds ?? DEFAULT_OOS_WARMUP,
    alreadyNormalized: true,
  });

  const oosSnapshotRounds =
    outOfSample.models.find((m) => m.modelId === 'snapshot_ranking')?.evaluatedRounds || 0;
  let snapshotStatus = 'waiting_for_upcoming_snapshot';
  if (pendingSnapshot) {
    snapshotStatus = 'available';
  } else if (
    pendingCheck.totalSnapshotsForPending > 0 ||
    (rawSnapshots.length > 0 && oosSnapshotRounds === 0 && rawMatches.length > 0)
  ) {
    snapshotStatus = 'no_eligible_pre_result_snapshot';
  }

  const pendingContinuity =
    latestResult && pendingCheck.pendingIssueNumber
      ? checkIssueContinuity(latestResult.issueNumber, pendingCheck.pendingIssueNumber)
      : null;

  const previousResultView = latestResult
    ? (() => {
        const c = resolveResultColorInfo(latestResult);
        return {
          issueNumber: String(latestResult.issueNumber).trim(),
          number: Number(latestResult.number),
          color: c.rawColor || c.tokens.join(','),
          primaryColor: c.primaryColor,
          hasViolet: c.hasViolet,
          size: resolveResultSize(latestResult),
          capturedAt: latestResult.capturedAt || null,
        };
      })()
    : null;

  return {
    implemented: true,
    continuitySchemaVersion: NEXT_ROUND_CONTINUITY_SCHEMA_VERSION,
    experimentalNotice:
      'Experimental statistical research only. Transition rates and out-of-sample scores describe historical sample telemetry and do not guarantee future outcomes.',
    gameType: TARGET_GAME_CODE,
    computedAt: new Date().toISOString(),
    selectedWindowSize: requestedWindow,
    latestCompletedIssueNumber: previousResultView?.issueNumber || null,
    pendingIssueNumber: pendingCheck.pendingIssueNumber,
    hasValidImmediatePreviousForPending: pendingContinuity ? pendingContinuity.isConsecutive : Boolean(latestResult),
    snapshotStatus,
    sample: {
      totalStoredResults: rawResults.length,
      uniqueResults: ordered.length,
      duplicateResultsIgnored: duplicateCount,
      rawAdjacentPairs: validation.rawAdjacentPairsCount,
      totalTransitions: validation.validTransitionsCount,
      totalValidTransitions: validation.validTransitionsCount,
      issueGapCount,
      excludedGapTransitionsCount: validation.excludedGapCount,
      continuityInvariantOk:
        validation.rawAdjacentPairsCount ===
        validation.validTransitionsCount + validation.excludedGapCount,
      totalMissingIssuesEstimate: validation.totalMissingIssuesEstimate,
      excludedGaps: validation.excludedGaps,
      excludedGapsSample: validation.excludedGaps.slice(-10),
      matchedIssuesCount: rawMatches.length,
      totalStoredSnapshots: rawSnapshots.length,
      pendingSnapshotsEligible: pendingCheck.eligibleCount,
      pendingSnapshotsRejected: pendingCheck.rejectedCount,
      insufficientHistory: ordered.length < 30,
      insufficientTransitionsFor10x10: validation.validTransitionsCount < MIN_MATRIX_SAMPLE_NUMBER,
    },
    previousResult: previousResultView,
    pendingSnapshot: pendingSnapshot
      ? {
          issueNumber: String(pendingSnapshot.issueNumber).trim(),
          snapNo: pendingSnapshot.snapshot?.snapNo ?? null,
          phase: pendingSnapshot.phase ?? null,
          capturedAt: pendingSnapshot.capturedAt || null,
        }
      : null,
    transitionWindows,
    estimates: estimatesByModel,
    outOfSampleBacktest: outOfSample,
  };
}
