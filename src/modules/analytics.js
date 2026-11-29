/**
 * Historical Descriptive Analytics Module
 *
 * Computes read-only descriptive statistics over locally captured WinGo 30S
 * historical results and matched issues without mutating source records.
 * Never claims predictive guarantees or treats game telemetry as calibrated probabilities.
 */

import {
  ANALYTICS_WINDOWS,
  TARGET_GAME_CODE,
  WINGO_NUMBER_RULES,
} from '../shared/constants.js';

const MIN_RECOMMENDED_SAMPLE = 30;
const ALLOWED_COLOR_TOKENS = new Set(['green', 'red', 'violet']);

/**
 * Returns implementation readiness of the analytics engine.
 *
 * @returns {{ implemented: boolean }}
 */
export function getAnalyticsStatus() {
  return {
    implemented: true,
  };
}

/**
 * Rounds a ratio percentage cleanly to two decimal places.
 *
 * @param {number} count
 * @param {number} total
 * @returns {number}
 */
export function toPercent(count, total) {
  if (!Number.isFinite(count) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  return Number(((count / total) * 100).toFixed(2));
}

/**
 * Compares two records chronologically by exact issueNumber string/numeric order,
 * falling back to capturedAt timestamp without mutating records.
 *
 * @param {{ issueNumber?: unknown, capturedAt?: string }} a
 * @param {{ issueNumber?: unknown, capturedAt?: string }} b
 * @returns {number}
 */
export function compareIssueRecordsAsc(a, b) {
  const issueA = String(a?.issueNumber ?? '').trim();
  const issueB = String(b?.issueNumber ?? '').trim();
  if (issueA !== issueB) {
    if (/^\d+$/.test(issueA) && /^\d+$/.test(issueB)) {
      if (issueA.length !== issueB.length) {
        return issueA.length - issueB.length;
      }
      return issueA < issueB ? -1 : 1;
    }
    return issueA.localeCompare(issueB);
  }
  const tsA = Date.parse(a?.capturedAt || '') || 0;
  const tsB = Date.parse(b?.capturedAt || '') || 0;
  return tsA - tsB;
}

/**
 * Resolves stored result color values alongside verified WinGo 30S digit color rules.
 * Preserves actual stored tokens first and tracks whether they match verified rules.
 *
 * @param {{ number?: unknown, color?: unknown }} result
 * @returns {{ tokens: string[], primaryColor: 'green' | 'red', hasViolet: boolean, category: string, rawColor: string, matchesVerifiedRule: boolean }}
 */
export function resolveResultColorInfo(result) {
  const digit = Number(result?.number);
  const verifiedRule = Number.isInteger(digit) && digit >= 0 && digit <= 9
    ? WINGO_NUMBER_RULES[digit]
    : null;

  const rawColor = typeof result?.color === 'string' ? result.color.trim() : '';
  const parsedTokens = rawColor
    ? rawColor
        .toLowerCase()
        .split(/[^a-z]+/)
        .filter((token) => ALLOWED_COLOR_TOKENS.has(token))
    : [];

  const uniqueTokens = [...new Set(parsedTokens)];
  const tokens = uniqueTokens.length > 0
    ? uniqueTokens
    : verifiedRule
      ? [...verifiedRule.colors]
      : [];

  let primaryColor = tokens.includes('green')
    ? 'green'
    : tokens.includes('red')
      ? 'red'
      : verifiedRule?.primaryColor || 'green';

  const hasViolet = tokens.includes('violet') || (uniqueTokens.length === 0 && Boolean(verifiedRule?.hasViolet));
  const category = primaryColor === 'green'
    ? (hasViolet ? 'green_violet' : 'green_only')
    : (hasViolet ? 'red_violet' : 'red_only');

  let matchesVerifiedRule = false;
  if (verifiedRule && uniqueTokens.length > 0) {
    const expectedSet = new Set(verifiedRule.colors);
    matchesVerifiedRule =
      uniqueTokens.length === expectedSet.size &&
      uniqueTokens.every((token) => expectedSet.has(token));
  } else if (verifiedRule && uniqueTokens.length === 0) {
    matchesVerifiedRule = false;
  }

  return {
    tokens,
    primaryColor,
    hasViolet,
    category,
    rawColor,
    matchesVerifiedRule,
  };
}

/**
 * Resolves Big/Small outcome strictly from verified WinGo rules (0-4 Small, 5-9 Big).
 *
 * @param {{ number?: unknown }} result
 * @returns {'Big' | 'Small' | null}
 */
export function resolveResultSize(result) {
  const digit = Number(result?.number);
  if (!Number.isInteger(digit) || digit < 0 || digit > 9) {
    return null;
  }
  return WINGO_NUMBER_RULES[digit].size;
}

/**
 * Computes consecutive sequence statistics across an ordered list of binary/labeled values.
 *
 * @param {string[]} sequenceAsc
 * @param {string[]} labels
 * @returns {{ currentStreak: { label: string | null, length: number }, longestByLabel: Record<string, number>, totalRuns: number }}
 */
function computeStreakStats(sequenceAsc, labels) {
  const longestByLabel = Object.fromEntries(labels.map((label) => [label, 0]));
  if (sequenceAsc.length === 0) {
    return {
      currentStreak: { label: null, length: 0 },
      longestByLabel,
      totalStreaks: 0,
    };
  }

  let currentLabel = null;
  let currentLength = 0;
  let totalStreaks = 0;

  for (const value of sequenceAsc) {
    if (!Object.prototype.hasOwnProperty.call(longestByLabel, value)) {
      continue;
    }
    if (value === currentLabel) {
      currentLength += 1;
    } else {
      currentLabel = value;
      currentLength = 1;
      totalStreaks += 1;
    }
    if (currentLength > longestByLabel[value]) {
      longestByLabel[value] = currentLength;
    }
  }

  return {
    currentStreak: {
      label: currentLabel,
      length: currentLength,
    },
    longestByLabel,
    totalStreaks,
  };
}

/**
 * Computes digit 0-9 frequency metrics over an ordered slice of results.
 *
 * @param {Array<Object>} resultsAsc
 * @returns {{ total: number, counts: Record<string, number>, distribution: Array<{ number: number, count: number, percentage: number }>, mostFrequent: { count: number, percentage: number, numbers: number[] }, leastFrequent: { count: number, percentage: number, numbers: number[] }, baselinePercentage: number }}
 */
export function computeFrequencyDistribution(resultsAsc) {
  const safeResults = Array.isArray(resultsAsc) ? resultsAsc : [];
  const rawCounts = Array.from({ length: 10 }, () => 0);

  for (const item of safeResults) {
    const digit = Number(item?.number);
    if (Number.isInteger(digit) && digit >= 0 && digit <= 9) {
      rawCounts[digit] += 1;
    }
  }

  const total = rawCounts.reduce((acc, n) => acc + n, 0);
  const distribution = rawCounts.map((count, number) => ({
    number,
    count,
    percentage: toPercent(count, total),
  }));
  const counts = Object.fromEntries(distribution.map((d) => [String(d.number), d.count]));

  if (total === 0) {
    return {
      total: 0,
      counts,
      distribution,
      mostFrequent: { count: 0, percentage: 0, numbers: [] },
      leastFrequent: { count: 0, percentage: 0, numbers: [] },
      baselinePercentage: 10,
    };
  }

  const maxCount = Math.max(...rawCounts);
  const minCount = Math.min(...rawCounts);

  return {
    total,
    counts,
    distribution,
    mostFrequent: {
      count: maxCount,
      percentage: toPercent(maxCount, total),
      numbers: distribution.filter((d) => d.count === maxCount).map((d) => d.number),
    },
    leastFrequent: {
      count: minCount,
      percentage: toPercent(minCount, total),
      numbers: distribution.filter((d) => d.count === minCount).map((d) => d.number),
    },
    baselinePercentage: 10,
  };
}

/**
 * Computes color frequency, rule alignment, and sequence metrics across ordered results.
 *
 * @param {Array<Object>} resultsAsc
 */
export function computeColorAnalytics(resultsAsc) {
  const safeResults = Array.isArray(resultsAsc) ? resultsAsc : [];
  let total = 0;
  let greenCount = 0;
  let redCount = 0;
  let violetCount = 0;
  let greenOnlyCount = 0;
  let redOnlyCount = 0;
  let greenVioletCount = 0;
  let redVioletCount = 0;
  let ruleMatchedCount = 0;
  const mismatchSamples = [];
  const rawColorCounts = {};
  const primarySequence = [];
  let currentVioletGap = 0;
  let longestVioletGap = 0;
  let currentVioletStreak = 0;
  let longestVioletStreak = 0;

  for (const item of safeResults) {
    const info = resolveResultColorInfo(item);
    if (info.tokens.length === 0) {
      continue;
    }
    total += 1;
    if (info.rawColor) {
      rawColorCounts[info.rawColor] = (rawColorCounts[info.rawColor] || 0) + 1;
    }

    if (info.primaryColor === 'green') {
      greenCount += 1;
      if (info.hasViolet) {
        greenVioletCount += 1;
      } else {
        greenOnlyCount += 1;
      }
    } else {
      redCount += 1;
      if (info.hasViolet) {
        redVioletCount += 1;
      } else {
        redOnlyCount += 1;
      }
    }

    if (info.hasViolet) {
      violetCount += 1;
      currentVioletStreak += 1;
      if (currentVioletStreak > longestVioletStreak) {
        longestVioletStreak = currentVioletStreak;
      }
      currentVioletGap = 0;
    } else {
      currentVioletStreak = 0;
      currentVioletGap += 1;
      if (currentVioletGap > longestVioletGap) {
        longestVioletGap = currentVioletGap;
      }
    }

    if (info.matchesVerifiedRule) {
      ruleMatchedCount += 1;
    } else if (mismatchSamples.length < 10) {
      mismatchSamples.push({
        issueNumber: String(item?.issueNumber ?? ''),
        number: item?.number ?? null,
        storedColor: info.rawColor,
      });
    }

    primarySequence.push(info.primaryColor);
  }

  const streaks = computeStreakStats(primarySequence, ['green', 'red']);

  return {
    total,
    green: { count: greenCount, percentage: toPercent(greenCount, total), baselinePercentage: 50 },
    red: { count: redCount, percentage: toPercent(redCount, total), baselinePercentage: 50 },
    violet: { count: violetCount, percentage: toPercent(violetCount, total), baselinePercentage: 20 },
    exactCategories: {
      greenOnly: { count: greenOnlyCount, percentage: toPercent(greenOnlyCount, total) },
      redOnly: { count: redOnlyCount, percentage: toPercent(redOnlyCount, total) },
      greenViolet: { count: greenVioletCount, percentage: toPercent(greenVioletCount, total) },
      redViolet: { count: redVioletCount, percentage: toPercent(redVioletCount, total) },
    },
    streaks: {
      currentPrimary: streaks.currentStreak,
      longestGreen: streaks.longestByLabel.green,
      longestRed: streaks.longestByLabel.red,
      longestVioletStreak,
      currentNoVioletGap: currentVioletGap,
      longestNoVioletGap: longestVioletGap,
    },
    ruleVerification: {
      totalChecked: total,
      matchingVerifiedRule: ruleMatchedCount,
      mismatchCount: total - ruleMatchedCount,
      mismatchSamples,
      distinctStoredColorValues: Object.keys(rawColorCounts).sort(),
    },
  };
}

/**
 * Computes Big/Small distribution and consecutive streaks across ordered results.
 * Verified mapping: Small = 0-4, Big = 5-9.
 *
 * @param {Array<Object>} resultsAsc
 */
export function computeBigSmallAnalytics(resultsAsc) {
  const safeResults = Array.isArray(resultsAsc) ? resultsAsc : [];
  let bigCount = 0;
  let smallCount = 0;
  const sequence = [];

  for (const item of safeResults) {
    const size = resolveResultSize(item);
    if (!size) {
      continue;
    }
    if (size === 'Big') {
      bigCount += 1;
    } else {
      smallCount += 1;
    }
    sequence.push(size);
  }

  const total = bigCount + smallCount;
  const streaks = computeStreakStats(sequence, ['Big', 'Small']);
  const averageStreakLength = total > 0 && streaks.totalStreaks > 0
    ? Number((total / streaks.totalStreaks).toFixed(2))
    : 0;

  return {
    total,
    mappingRule: 'Small (0-4) / Big (5-9)',
    big: { count: bigCount, percentage: toPercent(bigCount, total), baselinePercentage: 50 },
    small: { count: smallCount, percentage: toPercent(smallCount, total), baselinePercentage: 50 },
    streaks: {
      current: streaks.currentStreak,
      longestBig: streaks.longestByLabel.Big,
      longestSmall: streaks.longestByLabel.Small,
      totalStreaks: streaks.totalStreaks,
      averageStreakLength,
    },
  };
}

/**
 * Builds descriptive stats for a given slice and window definition.
 *
 * @param {Array<Object>} resultsAsc
 * @param {number | null} windowSize
 */
function buildWindowReport(resultsAsc, windowSize) {
  const slice = windowSize === null ? resultsAsc : resultsAsc.slice(-windowSize);
  const sampleSize = slice.length;
  return {
    windowSize,
    label: windowSize === null ? 'All' : `Last ${windowSize}`,
    sampleSize,
    insufficientWindowData: windowSize !== null && sampleSize < windowSize,
    belowRecommendedSample: sampleSize < MIN_RECOMMENDED_SAMPLE,
    numbers: computeFrequencyDistribution(slice),
    colors: computeColorAnalytics(slice),
    bigSmall: computeBigSmallAnalytics(slice),
  };
}

/**
 * Builds complete descriptive analytics over both stored historical results
 * and matched issues (all + last 10, 25, 50, 100 windows).
 *
 * @param {{ results?: Array<Object>, matchedIssues?: Array<Object>, snapshots?: Array<Object> }} dataset
 */
export function computeAnalyticsSummary(dataset = {}) {
  const rawResults = Array.isArray(dataset)
    ? dataset
    : Array.isArray(dataset.results)
      ? dataset.results
      : [];
  const rawMatches = Array.isArray(dataset.matchedIssues) ? dataset.matchedIssues : [];
  const rawSnapshots = Array.isArray(dataset.snapshots) ? dataset.snapshots : [];

  const resultsAsc = [...rawResults].sort(compareIssueRecordsAsc);
  const matchedResultsAsc = [...rawMatches]
    .sort(compareIssueRecordsAsc)
    .map((match) => match?.result)
    .filter((res) => res && typeof res === 'object');

  const historicalWindows = {
    all: buildWindowReport(resultsAsc, null),
  };
  const matchedWindows = {
    all: buildWindowReport(matchedResultsAsc, null),
  };

  for (const size of ANALYTICS_WINDOWS) {
    historicalWindows[String(size)] = buildWindowReport(resultsAsc, size);
    matchedWindows[String(size)] = buildWindowReport(matchedResultsAsc, size);
  }

  return {
    implemented: true,
    gameType: TARGET_GAME_CODE,
    minRecommendedSample: MIN_RECOMMENDED_SAMPLE,
    totals: {
      snapshots: rawSnapshots.length,
      results: resultsAsc.length,
      matchedIssues: matchedResultsAsc.length,
    },
    historical: historicalWindows,
    matched: matchedWindows,
  };
}
