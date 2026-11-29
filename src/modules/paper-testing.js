import {
  ARCHIVE_STORES,
  PAPER_BASELINES,
  PAPER_EVALUATION_STATUSES,
  PAPER_MODEL_VERSION,
  PAPER_POLICY_VERSION,
  TARGET_GAME_CODE,
  WINGO_NUMBER_RULES,
} from '../shared/constants.js';
import {
  buildArchiveRoundKey,
  compactSnapshot,
  containsSensitiveKeys,
  logArchivalFailure,
  normalizeGameCode,
  normalizeIssueKey,
  openArchiveDatabase,
  reqToPromise,
  serializeArchiveTask,
  txDonePromise,
} from './archive-db.js';
import {
  compareIssueRecordsAsc,
  resolveResultColorInfo,
  resolveResultSize,
} from './analytics.js';
import { parseTimestampMs, verifyPreResultSnapshot } from './backtest.js';
import {
  buildAllTransitionWindows,
  checkIssueContinuity,
  computeAllModelEstimates,
  normalizeChronologicalResults,
} from './next-round-analysis.js';

export const PAPER_ESTIMATOR_IDS = Object.freeze([
  'historical_frequency',
  'transition_frequency',
  'recent_window_frequency',
  'snapshot_ranking',
  'combined_model',
]);

export const PAPER_LOG_LOSS_EPSILON = 1e-6;
export const PAPER_SMALL_SAMPLE_THRESHOLD = 50;

function roundTo(value, decimals = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function clamp01(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(1, Math.max(0, num));
}

function clipLogLossProb(value) {
  const p = clamp01(value);
  return Math.min(1 - PAPER_LOG_LOSS_EPSILON, Math.max(PAPER_LOG_LOSS_EPSILON, p));
}

function compareIssueStringsAsc(a, b) {
  return compareIssueRecordsAsc({ issueNumber: String(a || '') }, { issueNumber: String(b || '') });
}

function parseIssueNumberSafe(raw) {
  const normalized = normalizeIssueKey(raw);
  return /^\d+$/.test(normalized) ? normalized : null;
}

function createDefaultPaperMetadata(gameCode = TARGET_GAME_CODE) {
  return {
    metaKey: `paper_meta::${gameCode}`,
    gameCode,
    totalPredictions: 0,
    totalSettledIssues: 0,
    totalEvaluatedPredictions: 0,
    totalMissedPredictions: 0,
    totalNoPrediction: 0,
    totalWithoutEligibleSnapshot: 0,
    totalInvalidPredictions: 0,
    modelVersion: PAPER_MODEL_VERSION,
    predictionPolicyVersion: PAPER_POLICY_VERSION,
    firstPredictionAt: null,
    latestPredictionAt: null,
    lastEvaluationAt: null,
    lastError: null,
    updatedAt: null,
  };
}

function sanitizeEstimatorPayload(est) {
  if (!est || typeof est !== 'object') {
    return null;
  }
  const numberProbs = Array.isArray(est.numberProbs) && est.numberProbs.length === 10
    ? est.numberProbs.map((p) => clamp01(p))
    : null;
  return {
    modelId: String(est.modelId || ''),
    label: String(est.label || ''),
    available: Boolean(est.available),
    sampleSize: Number(est.sampleSize) || 0,
    reason: est.reason || null,
    numberProbs,
    topNumber: Number.isInteger(Number(est.topNumber)) ? Number(est.topNumber) : null,
    top3Numbers: Array.isArray(est.top3Numbers) ? est.top3Numbers.map(Number) : [],
    colorProbs: est.colorProbs
      ? {
          green: clamp01(est.colorProbs.green),
          red: clamp01(est.colorProbs.red),
          violet: clamp01(est.colorProbs.violet),
        }
      : null,
    topPrimaryColor: est.topPrimaryColor || null,
    sizeProbs: est.sizeProbs
      ? {
          Big: clamp01(est.sizeProbs.Big),
          Small: clamp01(est.sizeProbs.Small),
        }
      : null,
    topSize: est.topSize || null,
    transitionIncluded: typeof est.transitionIncluded === 'boolean' ? est.transitionIncluded : null,
    activeComponentModels: Array.isArray(est.activeComponentModels)
      ? [...est.activeComponentModels]
      : null,
  };
}

function buildSnapshotFingerprintSimple(snapshot) {
  const issue = normalizeIssueKey(snapshot?.issueNumber || snapshot?.currentIssueNumber);
  const game = normalizeGameCode(snapshot?.gameType || snapshot?.gameCode, TARGET_GAME_CODE);
  const capturedAt = String(snapshot?.capturedAt || '');
  const list = Array.isArray(snapshot?.snapshot?.list) ? snapshot.snapshot.list : [];
  const head = list
    .slice(0, 10)
    .map((entry) => `${entry?.number ?? ''}:${entry?.percent ?? entry?.rate ?? ''}`)
    .join(',');
  return `${game}|${issue}|${capturedAt}|${head}`;
}

function hasUsableRankedSnapshotList(snapshot) {
  const list = snapshot?.snapshot?.list;
  if (!Array.isArray(list) || list.length === 0) {
    return false;
  }
  return list.some((entry) => {
    const digit = Number(entry?.number ?? entry?.num);
    return Number.isInteger(digit) && digit >= 0 && digit <= 9;
  });
}

/**
 * Validate whether an incoming snapshot is eligible to trigger an official
 * pre-result paper prediction for its upcoming issue.
 */
export function validatePendingSnapshotForPaperPrediction(
  snapshot,
  settledResults = [],
  options = {},
) {
  const targetGameCode = normalizeGameCode(options.gameType || TARGET_GAME_CODE, TARGET_GAME_CODE);
  if (!snapshot || typeof snapshot !== 'object') {
    return { eligible: false, reason: 'missing_snapshot' };
  }
  if (containsSensitiveKeys(snapshot)) {
    return { eligible: false, reason: 'sensitive_fields_detected' };
  }

  const snapGameCode = normalizeGameCode(snapshot.gameType || snapshot.gameCode, '');
  if (snapGameCode !== targetGameCode) {
    return { eligible: false, reason: 'non_target_game_type' };
  }

  const targetIssueNumber = parseIssueNumberSafe(snapshot.issueNumber || snapshot.currentIssueNumber);
  if (!targetIssueNumber) {
    return { eligible: false, reason: 'invalid_issue_number' };
  }

  if (!hasUsableRankedSnapshotList(snapshot)) {
    return { eligible: false, reason: 'missing_snapshot_ranking_list' };
  }

  const snapCapturedMs = parseTimestampMs(snapshot.capturedAt, false);
  if (snapCapturedMs === null) {
    return { eligible: false, reason: 'invalid_snapshot_captured_at' };
  }

  // Reuse backtest pre-result validator with a virtual future result sentinel to enforce
  // capturedAt < explicit endTime and serverTime < endTime consistently.
  const sentinelFuture = { capturedAt: new Date(snapCapturedMs + 1000).toISOString() };
  const preCheck = verifyPreResultSnapshot(snapshot, sentinelFuture);
  if (!preCheck.eligible) {
    return { eligible: false, reason: preCheck.reason || 'snapshot_not_pre_result' };
  }

  // If serverTime or endTime exists but fails to parse when both are provided, fail safely.
  if (snapshot.serverTime && snapshot.endTime) {
    const serverMs = parseTimestampMs(snapshot.serverTime, true);
    const endMs = parseTimestampMs(snapshot.endTime, true);
    if (serverMs === null || endMs === null || serverMs >= endMs) {
      return { eligible: false, reason: 'server_time_after_round_end' };
    }
  }

  const sameGameResults = (Array.isArray(settledResults) ? settledResults : []).filter(
    (res) =>
      res &&
      normalizeGameCode(res.gameCode || res.gameType, targetGameCode) === targetGameCode &&
      parseIssueNumberSafe(res.issueNumber) !== null,
  );

  let latestSettled = null;
  for (const res of sameGameResults) {
    const resIssue = parseIssueNumberSafe(res.issueNumber);
    if (resIssue === targetIssueNumber) {
      return { eligible: false, reason: 'issue_already_settled' };
    }
    if (!latestSettled || compareIssueStringsAsc(resIssue, latestSettled.issueNumber) > 0) {
      latestSettled = { ...res, issueNumber: resIssue };
    }
  }

  if (latestSettled && compareIssueStringsAsc(targetIssueNumber, latestSettled.issueNumber) <= 0) {
    return { eligible: false, reason: 'target_issue_not_future' };
  }

  return {
    eligible: true,
    reason: 'eligible_pending_snapshot',
    gameCode: targetGameCode,
    targetIssueNumber,
    snapCapturedMs,
  };
}

/**
 * Filter historical results strictly prior to targetIssueNumber AND snapshot capture timestamp.
 * Prevents future-result and same-issue label leakage.
 */
export function buildCausalHistoryForTargetIssue(
  rawResults = [],
  { targetIssueNumber, snapCapturedMs, gameType = TARGET_GAME_CODE } = {},
) {
  const targetGameCode = normalizeGameCode(gameType, TARGET_GAME_CODE);
  const targetIssue = parseIssueNumberSafe(targetIssueNumber);
  if (!targetIssue) {
    return {
      ordered: [],
      validation: null,
      transitionWindows: null,
      latestCausalResult: null,
      continuityToTarget: null,
      excludedFutureIssueCount: 0,
      excludedTimestampLeakageCount: 0,
    };
  }

  let excludedFutureIssueCount = 0;
  let excludedTimestampLeakageCount = 0;
  const causalRaw = [];

  for (const item of Array.isArray(rawResults) ? rawResults : []) {
    if (!item || typeof item !== 'object') continue;
    const itemGame = normalizeGameCode(item.gameCode || item.gameType, targetGameCode);
    if (itemGame !== targetGameCode) continue;

    const itemIssue = parseIssueNumberSafe(item.issueNumber);
    if (!itemIssue) continue;

    if (compareIssueStringsAsc(itemIssue, targetIssue) >= 0) {
      excludedFutureIssueCount += 1;
      continue;
    }

    if (Number.isFinite(snapCapturedMs)) {
      const resCapturedMs = parseTimestampMs(item.capturedAt, false);
      if (resCapturedMs !== null && resCapturedMs >= snapCapturedMs) {
        excludedTimestampLeakageCount += 1;
        continue;
      }
    }

    causalRaw.push({ ...item, issueNumber: itemIssue, gameCode: targetGameCode });
  }

  const normalized = normalizeChronologicalResults(causalRaw);
  const transitionWindows = buildAllTransitionWindows(normalized.ordered, normalized.validation);
  const latestCausalResult =
    normalized.ordered.length > 0 ? normalized.ordered[normalized.ordered.length - 1] : null;
  const continuityToTarget = latestCausalResult
    ? checkIssueContinuity(latestCausalResult.issueNumber, targetIssue)
    : null;

  return {
    ordered: normalized.ordered,
    validation: normalized.validation,
    transitionWindows,
    latestCausalResult,
    continuityToTarget,
    excludedFutureIssueCount,
    excludedTimestampLeakageCount,
  };
}

/**
 * Pure prediction payload builder (no DB side effects).
 */
export function buildOfficialPaperPredictionRecord({
  snapshot,
  historicalResults = [],
  gameType = TARGET_GAME_CODE,
  modelVersion = PAPER_MODEL_VERSION,
  predictionPolicyVersion = PAPER_POLICY_VERSION,
  nowIso = null,
} = {}) {
  const eligibility = validatePendingSnapshotForPaperPrediction(snapshot, historicalResults, {
    gameType,
  });
  if (!eligibility.eligible) {
    return { eligible: false, reason: eligibility.reason, prediction: null };
  }

  const generatedIso = nowIso && parseTimestampMs(nowIso, false) !== null
    ? new Date(nowIso).toISOString()
    : new Date().toISOString();
  const generatedMs = parseTimestampMs(generatedIso, false);

  const compacted = compactSnapshot({
    ...snapshot,
    gameType: eligibility.gameCode,
    issueNumber: eligibility.targetIssueNumber,
  });

  if (containsSensitiveKeys(compacted)) {
    return { eligible: false, reason: 'sensitive_fields_after_compaction', prediction: null };
  }

  const causal = buildCausalHistoryForTargetIssue(historicalResults, {
    targetIssueNumber: eligibility.targetIssueNumber,
    snapCapturedMs: eligibility.snapCapturedMs,
    gameType: eligibility.gameCode,
  });

  const rawEstimates = computeAllModelEstimates(
    causal.ordered,
    compacted,
    25,
    causal.transitionWindows?.all || null,
    { targetIssueNumber: eligibility.targetIssueNumber },
  );

  const estimators = {};
  for (const modelId of PAPER_ESTIMATOR_IDS) {
    estimators[modelId] = sanitizeEstimatorPayload(rawEstimates?.[modelId]);
  }

  const predictionKey = buildArchiveRoundKey(eligibility.gameCode, eligibility.targetIssueNumber);
  const transitionEst = estimators.transition_frequency;

  const prediction = {
    predictionKey,
    gameCode: eligibility.gameCode,
    targetIssueNumber: eligibility.targetIssueNumber,
    sourceSnapshotIssueNumber: parseIssueNumberSafe(compacted.issueNumber) || eligibility.targetIssueNumber,
    modelVersion,
    predictionPolicyVersion,
    predictionGeneratedAt: generatedIso,
    predictionGeneratedAtMs: generatedMs,
    snapshotCapturedAt: compacted.capturedAt || snapshot.capturedAt,
    snapshotCapturedAtMs: eligibility.snapCapturedMs,
    snapshotServerTime: compacted.serverTime || null,
    snapshotEndTime: compacted.endTime || null,
    snapshotFingerprint: buildSnapshotFingerprintSimple(compacted),
    causalWindowSummary: {
      totalHistoricalResultsUsed: causal.ordered.length,
      latestCausalIssueNumber: causal.latestCausalResult?.issueNumber || null,
      latestCausalNumber:
        causal.latestCausalResult && Number.isInteger(causal.latestCausalResult.number)
          ? causal.latestCausalResult.number
          : null,
      transitionContinuityExact: Boolean(causal.continuityToTarget?.isConsecutive),
      issueGapReason: transitionEst?.available ? null : transitionEst?.reason || null,
      totalGapCountInHistory: causal.validation?.totalGapCount || 0,
      validTransitionsCount: causal.transitionWindows?.all?.validTransitionsCount || 0,
      excludedFutureIssueCount: causal.excludedFutureIssueCount,
      excludedTimestampLeakageCount: causal.excludedTimestampLeakageCount,
    },
    estimators,
  };

  return { eligible: true, reason: 'prediction_built', prediction };
}

/**
 * Reconcile paper_test_metadata inside an active readwrite transaction containing
 * PAPER_PREDICTIONS, PAPER_EVALUATIONS, and PAPER_METADATA.
 */
async function reconcilePaperMetadataInTx(tx, gameCode = TARGET_GAME_CODE, errorNote = null) {
  const predStore = tx.objectStore(ARCHIVE_STORES.PAPER_PREDICTIONS);
  const evalStore = tx.objectStore(ARCHIVE_STORES.PAPER_EVALUATIONS);
  const metaStore = tx.objectStore(ARCHIVE_STORES.PAPER_METADATA);
  const metaKey = `paper_meta::${gameCode}`;

  const [existingMeta, allPreds, allEvals] = await Promise.all([
    reqToPromise(metaStore.get(metaKey)),
    reqToPromise(predStore.getAll()),
    reqToPromise(evalStore.getAll()),
  ]);

  const gamePreds = (allPreds || []).filter((p) => p?.gameCode === gameCode);
  const gameEvals = (allEvals || []).filter((e) => e?.gameCode === gameCode);

  let firstPredictionAt = null;
  let latestPredictionAt = null;
  for (const p of gamePreds) {
    const ts = p?.predictionGeneratedAt;
    if (!ts) continue;
    if (!firstPredictionAt || Date.parse(ts) < Date.parse(firstPredictionAt)) {
      firstPredictionAt = ts;
    }
    if (!latestPredictionAt || Date.parse(ts) > Date.parse(latestPredictionAt)) {
      latestPredictionAt = ts;
    }
  }

  let totalEvaluatedPredictions = 0;
  let totalNoPrediction = 0;
  let totalWithoutEligibleSnapshot = 0;
  let totalInvalidPredictions = 0;
  let lastEvaluationAt = null;

  for (const ev of gameEvals) {
    const status = ev?.evaluationStatus;
    if (status === PAPER_EVALUATION_STATUSES.EVALUATED) {
      totalEvaluatedPredictions += 1;
    } else if (status === PAPER_EVALUATION_STATUSES.NO_PREDICTION) {
      totalNoPrediction += 1;
    } else if (status === PAPER_EVALUATION_STATUSES.RESULT_WITHOUT_ELIGIBLE_SNAPSHOT) {
      totalWithoutEligibleSnapshot += 1;
    } else if (status === PAPER_EVALUATION_STATUSES.INVALID_PREDICTION) {
      totalInvalidPredictions += 1;
    }
    if (ev?.evaluatedAt && (!lastEvaluationAt || Date.parse(ev.evaluatedAt) > Date.parse(lastEvaluationAt))) {
      lastEvaluationAt = ev.evaluatedAt;
    }
  }

  const nextMeta = {
    ...(existingMeta || createDefaultPaperMetadata(gameCode)),
    metaKey,
    gameCode,
    totalPredictions: gamePreds.length,
    totalSettledIssues: gameEvals.length,
    totalEvaluatedPredictions,
    totalMissedPredictions: totalNoPrediction + totalWithoutEligibleSnapshot,
    totalNoPrediction,
    totalWithoutEligibleSnapshot,
    totalInvalidPredictions,
    modelVersion: PAPER_MODEL_VERSION,
    predictionPolicyVersion: PAPER_POLICY_VERSION,
    firstPredictionAt,
    latestPredictionAt,
    lastEvaluationAt,
    lastError: errorNote !== null ? errorNote : (existingMeta?.lastError || null),
    updatedAt: new Date().toISOString(),
  };

  await reqToPromise(metaStore.put(nextMeta));
  return nextMeta;
}

/**
 * Generate and atomically store ONE immutable official prediction for a pending snapshot.
 * If a prediction already exists for (gameCode, targetIssueNumber), returns immediately
 * with immutablePreserved=true and never mutates the existing prediction.
 */
export async function generateOfficialPaperPrediction({
  snapshot,
  historicalResults = [],
  gameType = TARGET_GAME_CODE,
  modelVersion = PAPER_MODEL_VERSION,
  predictionPolicyVersion = PAPER_POLICY_VERSION,
  nowIso = null,
} = {}) {
  const eligibility = validatePendingSnapshotForPaperPrediction(snapshot, historicalResults, {
    gameType,
  });
  if (!eligibility.eligible) {
    return {
      created: false,
      immutablePreserved: false,
      skippedReason: eligibility.reason,
      predictionKey: null,
      prediction: null,
    };
  }

  const predictionKey = buildArchiveRoundKey(eligibility.gameCode, eligibility.targetIssueNumber);

  return serializeArchiveTask(async () => {
    let builtPrediction = null;
    try {
      const db = await openArchiveDatabase();

      // Fast immutable check before building estimates.
      const readTx = db.transaction([ARCHIVE_STORES.PAPER_PREDICTIONS], 'readonly');
      const existingPre = await reqToPromise(
        readTx.objectStore(ARCHIVE_STORES.PAPER_PREDICTIONS).get(predictionKey),
      );
      await txDonePromise(readTx);
      if (existingPre) {
        return {
          created: false,
          immutablePreserved: true,
          skippedReason: 'prediction_already_exists',
          predictionKey,
          prediction: existingPre,
        };
      }

      const built = buildOfficialPaperPredictionRecord({
        snapshot,
        historicalResults,
        gameType: eligibility.gameCode,
        modelVersion,
        predictionPolicyVersion,
        nowIso,
      });
      if (!built.eligible || !built.prediction) {
        return {
          created: false,
          immutablePreserved: false,
          skippedReason: built.reason || 'prediction_not_eligible',
          predictionKey,
          prediction: null,
        };
      }
      builtPrediction = built.prediction;

      const writeTx = db.transaction(
        [
          ARCHIVE_STORES.PAPER_PREDICTIONS,
          ARCHIVE_STORES.PAPER_EVALUATIONS,
          ARCHIVE_STORES.PAPER_METADATA,
        ],
        'readwrite',
      );
      const predStore = writeTx.objectStore(ARCHIVE_STORES.PAPER_PREDICTIONS);
      const existingInsideTx = await reqToPromise(predStore.get(predictionKey));
      if (existingInsideTx) {
        await txDonePromise(writeTx);
        return {
          created: false,
          immutablePreserved: true,
          skippedReason: 'prediction_already_exists',
          predictionKey,
          prediction: existingInsideTx,
        };
      }

      await reqToPromise(predStore.add(builtPrediction));
      const metadata = await reconcilePaperMetadataInTx(writeTx, eligibility.gameCode, null);
      await txDonePromise(writeTx);

      return {
        created: true,
        immutablePreserved: false,
        skippedReason: null,
        predictionKey,
        prediction: builtPrediction,
        metadata,
      };
    } catch (error) {
      await logArchivalFailure(error, 'paper_prediction_generation', {
        predictionKey,
        targetIssueNumber: eligibility.targetIssueNumber,
        gameCode: eligibility.gameCode,
      });
      return {
        created: false,
        immutablePreserved: false,
        skippedReason: 'storage_error',
        error: error?.message || String(error),
        predictionKey,
        prediction: null,
      };
    }
  });
}

/**
 * Score a single estimator's frozen pre-result distribution against a settled draw result.
 */
export function scoreEstimatorOutcome(estimator, actualResult) {
  const actualDigit = Number(actualResult?.number);
  if (!Number.isInteger(actualDigit) || actualDigit < 0 || actualDigit > 9) {
    return {
      modelId: estimator?.modelId || '',
      available: false,
      evaluated: false,
      skippedReason: 'invalid_actual_number',
    };
  }

  if (
    !estimator ||
    !estimator.available ||
    !Array.isArray(estimator.numberProbs) ||
    estimator.numberProbs.length !== 10
  ) {
    return {
      modelId: estimator?.modelId || '',
      available: false,
      evaluated: false,
      skippedReason: estimator?.reason || 'estimator_unavailable',
    };
  }

  const colorInfo = resolveResultColorInfo(actualResult);
  const actualSize = resolveResultSize(actualResult);

  // Normalize number probabilities safely to guarantee unit sum for proper Brier scoring.
  const rawProbs = estimator.numberProbs.map((p) => clamp01(p));
  const probSum = rawProbs.reduce((acc, v) => acc + v, 0);
  const probs = probSum > 0 ? rawProbs.map((v) => v / probSum) : new Array(10).fill(0.1);

  const actualNumberProb = probs[actualDigit];
  const numberTop1Hit = Number(estimator.topNumber) === actualDigit;
  const top3 = Array.isArray(estimator.top3Numbers) ? estimator.top3Numbers.map(Number) : [];
  const numberTop3Hit = top3.includes(actualDigit);

  let numberBrierScore = 0;
  for (let digit = 0; digit < 10; digit += 1) {
    const target = digit === actualDigit ? 1 : 0;
    numberBrierScore += (probs[digit] - target) ** 2;
  }
  const numberLogLoss = -Math.log(clipLogLossProb(actualNumberProb));

  // Primary Color (green vs red exclusive binary partition).
  const rawGreen = clamp01(estimator.colorProbs?.green);
  const rawRed = clamp01(estimator.colorProbs?.red);
  const primarySum = rawGreen + rawRed;
  const pGreen = primarySum > 0 ? rawGreen / primarySum : 0.5;
  const pRed = primarySum > 0 ? rawRed / primarySum : 0.5;
  const yGreen = colorInfo.primaryColor === 'green' ? 1 : 0;
  const colorPrimaryHit = estimator.topPrimaryColor === colorInfo.primaryColor;
  const actualPrimaryColorProb = colorInfo.primaryColor === 'green' ? pGreen : pRed;
  const colorPrimaryBrierScore = (pGreen - yGreen) ** 2;
  const colorPrimaryLogLoss = -Math.log(clipLogLossProb(actualPrimaryColorProb));

  // Violet overlay (binary event: number 0 or 5).
  const pViolet = clamp01(estimator.colorProbs?.violet);
  const yViolet = colorInfo.hasViolet ? 1 : 0;
  const violetBrierScore = (pViolet - yViolet) ** 2;
  const violetLogLoss = -(
    yViolet === 1 ? Math.log(clipLogLossProb(pViolet)) : Math.log(clipLogLossProb(1 - pViolet))
  );

  // Big / Small exclusive binary partition.
  const rawBig = clamp01(estimator.sizeProbs?.Big);
  const rawSmall = clamp01(estimator.sizeProbs?.Small);
  const sizeSum = rawBig + rawSmall;
  const pBig = sizeSum > 0 ? rawBig / sizeSum : 0.5;
  const pSmall = sizeSum > 0 ? rawSmall / sizeSum : 0.5;
  const yBig = actualSize === 'Big' ? 1 : 0;
  const bigSmallHit = estimator.topSize === actualSize;
  const actualBigSmallProb = actualSize === 'Big' ? pBig : pSmall;
  const bigSmallBrierScore = (pBig - yBig) ** 2;
  const bigSmallLogLoss = -Math.log(clipLogLossProb(actualBigSmallProb));

  return {
    modelId: String(estimator.modelId || ''),
    available: true,
    evaluated: true,
    skippedReason: null,
    actualDigit,
    actualPrimaryColor: colorInfo.primaryColor,
    actualHasViolet: colorInfo.hasViolet,
    actualSize,
    numberTop1Hit,
    numberTop3Hit,
    actualNumberProb: roundTo(actualNumberProb, 6),
    numberBrierScore: roundTo(numberBrierScore, 6),
    numberLogLoss: roundTo(numberLogLoss, 6),
    colorPrimaryHit,
    actualPrimaryColorProb: roundTo(actualPrimaryColorProb, 6),
    colorPrimaryBrierScore: roundTo(colorPrimaryBrierScore, 6),
    colorPrimaryLogLoss: roundTo(colorPrimaryLogLoss, 6),
    pViolet: roundTo(pViolet, 6),
    violetBrierScore: roundTo(violetBrierScore, 6),
    violetLogLoss: roundTo(violetLogLoss, 6),
    bigSmallHit,
    actualBigSmallProb: roundTo(actualBigSmallProb, 6),
    bigSmallBrierScore: roundTo(bigSmallBrierScore, 6),
    bigSmallLogLoss: roundTo(bigSmallLogLoss, 6),
  };
}

function hasAnyPreResultSnapshotForIssue(issueNumber, gameCode, snapshots = [], matches = []) {
  for (const m of Array.isArray(matches) ? matches : []) {
    if (!m) continue;
    const mGame = normalizeGameCode(m.gameCode || m.gameType, gameCode);
    const mIssue = parseIssueNumberSafe(m.issueNumber);
    if (mGame === gameCode && mIssue === issueNumber) {
      if (Array.isArray(m.snapshots) && m.snapshots.some((s) => hasUsableRankedSnapshotList(s))) {
        return true;
      }
    }
  }
  for (const s of Array.isArray(snapshots) ? snapshots : []) {
    if (!s) continue;
    const sGame = normalizeGameCode(s.gameType || s.gameCode, gameCode);
    const sIssue = parseIssueNumberSafe(s.issueNumber || s.currentIssueNumber);
    if (sGame === gameCode && sIssue === issueNumber && hasUsableRankedSnapshotList(s)) {
      return true;
    }
  }
  return false;
}

function buildEvaluationRecord(
  result,
  prediction,
  { snapshots = [], matches = [], evaluatedAtIso = null } = {},
) {
  const gameCode = normalizeGameCode(result.gameCode || result.gameType, TARGET_GAME_CODE);
  const issueNumber = parseIssueNumberSafe(result.issueNumber);
  const actualDigit = Number(result.number);
  const rule = WINGO_NUMBER_RULES[actualDigit] || null;
  const colorInfo = resolveResultColorInfo(result);
  const actualSize = resolveResultSize(result);
  const resCapturedMs = parseTimestampMs(result.capturedAt, false);
  const evaluationKey = buildArchiveRoundKey(gameCode, issueNumber);
  const evaluatedAt = evaluatedAtIso && parseTimestampMs(evaluatedAtIso, false) !== null
    ? new Date(evaluatedAtIso).toISOString()
    : new Date().toISOString();

  const actualOutcome = {
    issueNumber,
    actualNumber: actualDigit,
    actualPrimaryColor: colorInfo.primaryColor,
    actualHasViolet: colorInfo.hasViolet,
    actualSize,
    actualColorText: rule ? rule.colors.join('+') : colorInfo.primaryColor,
    resultCapturedAt: result.capturedAt || null,
    resultCapturedAtMs: resCapturedMs,
  };

  if (!prediction) {
    const hadSnapshot = hasAnyPreResultSnapshotForIssue(issueNumber, gameCode, snapshots, matches);
    const status = hadSnapshot
      ? PAPER_EVALUATION_STATUSES.NO_PREDICTION
      : PAPER_EVALUATION_STATUSES.RESULT_WITHOUT_ELIGIBLE_SNAPSHOT;
    return {
      evaluationKey,
      gameCode,
      targetIssueNumber: issueNumber,
      evaluationStatus: status,
      statusReason: hadSnapshot
        ? 'No pre-result official prediction was recorded despite snapshot presence'
        : 'Result settled without an eligible pre-result snapshot',
      modelVersion: null,
      predictionPolicyVersion: null,
      predictionKey: null,
      predictionGeneratedAt: null,
      snapshotCapturedAt: null,
      evaluatedAt,
      actualOutcome,
      scoresByModel: null,
    };
  }

  // Strictly enforce pre-result integrity against the actual settled result.
  const exactIssueMatch =
    prediction.targetIssueNumber === issueNumber && prediction.gameCode === gameCode;
  const snapMs = Number(prediction.snapshotCapturedAtMs);
  const genMs = Number(prediction.predictionGeneratedAtMs);
  const snapBeforeResult = Number.isFinite(snapMs) && resCapturedMs !== null && snapMs < resCapturedMs;
  const genBeforeOrAtResult =
    Number.isFinite(genMs) && resCapturedMs !== null && genMs <= resCapturedMs;

  if (!exactIssueMatch || !snapBeforeResult || !genBeforeOrAtResult) {
    const reasonParts = [];
    if (!exactIssueMatch) reasonParts.push('issue_or_game_mismatch');
    if (!snapBeforeResult) reasonParts.push('snapshot_not_before_result');
    if (!genBeforeOrAtResult) reasonParts.push('prediction_generated_after_result');
    return {
      evaluationKey,
      gameCode,
      targetIssueNumber: issueNumber,
      evaluationStatus: PAPER_EVALUATION_STATUSES.INVALID_PREDICTION,
      statusReason: `Excluded invalid late or mismatched prediction (${reasonParts.join(', ')})`,
      modelVersion: prediction.modelVersion || PAPER_MODEL_VERSION,
      predictionPolicyVersion: prediction.predictionPolicyVersion || PAPER_POLICY_VERSION,
      predictionKey: prediction.predictionKey,
      predictionGeneratedAt: prediction.predictionGeneratedAt || null,
      snapshotCapturedAt: prediction.snapshotCapturedAt || null,
      evaluatedAt,
      actualOutcome,
      scoresByModel: null,
    };
  }

  const scoresByModel = {};
  for (const modelId of PAPER_ESTIMATOR_IDS) {
    const est = prediction.estimators?.[modelId] || null;
    scoresByModel[modelId] = scoreEstimatorOutcome(est, result);
  }

  return {
    evaluationKey,
    gameCode,
    targetIssueNumber: issueNumber,
    evaluationStatus: PAPER_EVALUATION_STATUSES.EVALUATED,
    statusReason: 'Evaluated against immutable pre-result official prediction',
    modelVersion: prediction.modelVersion || PAPER_MODEL_VERSION,
    predictionPolicyVersion: prediction.predictionPolicyVersion || PAPER_POLICY_VERSION,
    predictionKey: prediction.predictionKey,
    predictionGeneratedAt: prediction.predictionGeneratedAt,
    snapshotCapturedAt: prediction.snapshotCapturedAt,
    evaluatedAt,
    actualOutcome,
    scoresByModel,
  };
}

/**
 * Evaluate one or more settled results automatically against saved pre-result predictions.
 * Idempotent: settled issues already present in paper_prediction_evaluations are skipped.
 * Never invents retrospective fake predictions and never mutates paper_predictions.
 */
export async function evaluateSettledResultsForPaperTest({
  results = [],
  snapshots = [],
  matches = [],
  gameType = TARGET_GAME_CODE,
  evaluatedAtIso = null,
} = {}) {
  const targetGameCode = normalizeGameCode(gameType, TARGET_GAME_CODE);
  const validResults = [];
  const seenKeys = new Set();

  for (const r of Array.isArray(results) ? results : []) {
    if (!r || typeof r !== 'object') continue;
    const rGame = normalizeGameCode(r.gameCode || r.gameType, targetGameCode);
    if (rGame !== targetGameCode) continue;
    const issueNumber = parseIssueNumberSafe(r.issueNumber);
    const digit = Number(r.number);
    if (!issueNumber || !Number.isInteger(digit) || digit < 0 || digit > 9) continue;

    const evalKey = buildArchiveRoundKey(rGame, issueNumber);
    if (seenKeys.has(evalKey)) continue;
    seenKeys.add(evalKey);
    validResults.push({ ...r, gameCode: rGame, issueNumber, number: digit });
  }

  if (validResults.length === 0) {
    return {
      evaluatedCount: 0,
      missedCount: 0,
      invalidCount: 0,
      skippedAlreadyEvaluatedCount: 0,
      evaluations: [],
    };
  }

  validResults.sort((a, b) => compareIssueStringsAsc(a.issueNumber, b.issueNumber));

  return serializeArchiveTask(async () => {
    try {
      const db = await openArchiveDatabase();
      const tx = db.transaction(
        [
          ARCHIVE_STORES.PAPER_PREDICTIONS,
          ARCHIVE_STORES.PAPER_EVALUATIONS,
          ARCHIVE_STORES.PAPER_METADATA,
        ],
        'readwrite',
      );
      const predStore = tx.objectStore(ARCHIVE_STORES.PAPER_PREDICTIONS);
      const evalStore = tx.objectStore(ARCHIVE_STORES.PAPER_EVALUATIONS);

      let evaluatedCount = 0;
      let missedCount = 0;
      let invalidCount = 0;
      let skippedAlreadyEvaluatedCount = 0;
      const inserted = [];

      for (const res of validResults) {
        const evalKey = buildArchiveRoundKey(res.gameCode, res.issueNumber);
        const existingEval = await reqToPromise(evalStore.get(evalKey));
        if (existingEval) {
          skippedAlreadyEvaluatedCount += 1;
          continue;
        }

        const pred = await reqToPromise(predStore.get(evalKey));
        const evalRecord = buildEvaluationRecord(res, pred || null, {
          snapshots,
          matches,
          evaluatedAtIso,
        });

        await reqToPromise(evalStore.add(evalRecord));
        inserted.push(evalRecord);

        if (evalRecord.evaluationStatus === PAPER_EVALUATION_STATUSES.EVALUATED) {
          evaluatedCount += 1;
        } else if (evalRecord.evaluationStatus === PAPER_EVALUATION_STATUSES.INVALID_PREDICTION) {
          invalidCount += 1;
        } else {
          missedCount += 1;
        }
      }

      const metadata = inserted.length > 0
        ? await reconcilePaperMetadataInTx(tx, targetGameCode, null)
        : null;
      await txDonePromise(tx);

      return {
        evaluatedCount,
        missedCount,
        invalidCount,
        skippedAlreadyEvaluatedCount,
        evaluations: inserted,
        metadata,
      };
    } catch (error) {
      await logArchivalFailure(error, 'paper_prediction_evaluation', {
        gameCode: targetGameCode,
        candidateCount: validResults.length,
      });
      return {
        evaluatedCount: 0,
        missedCount: 0,
        invalidCount: 0,
        skippedAlreadyEvaluatedCount: 0,
        evaluations: [],
        error: error?.message || String(error),
      };
    }
  });
}

function computeRateWithIntervals(hits, total, baselinePct) {
  if (!total || total <= 0) {
    return {
      hits: 0,
      pct: null,
      baselinePct,
      deltaPct: null,
      sePct: null,
      ci95LowerPct: null,
      ci95UpperPct: null,
    };
  }
  const p = hits / total;
  const pct = p * 100;
  const se = Math.sqrt((p * (1 - p)) / total) * 100;
  const margin = 1.96 * se;
  return {
    hits,
    pct: roundTo(pct, 2),
    baselinePct,
    deltaPct: roundTo(pct - baselinePct, 2),
    sePct: roundTo(se, 2),
    ci95LowerPct: roundTo(Math.max(0, pct - margin), 2),
    ci95UpperPct: roundTo(Math.min(100, pct + margin), 2),
  };
}

function aggregateModelMetricsFromEvaluations(evaluatedRecords, predictions, modelId) {
  const labelMap = {
    historical_frequency: 'Historical Frequency',
    transition_frequency: 'Previous-Result Transitions',
    recent_window_frequency: 'Recent Window (25)',
    snapshot_ranking: 'Snapshot Ranking Telemetry',
    combined_model: 'Combined Statistical Model',
  };

  let predictionsGenerated = 0;
  for (const pred of predictions) {
    if (pred?.estimators?.[modelId]?.available) {
      predictionsGenerated += 1;
    }
  }

  let evaluatedRounds = 0;
  let skippedRounds = 0;
  let top1Hits = 0;
  let top3Hits = 0;
  let colorHits = 0;
  let sizeHits = 0;
  let sumNumBrier = 0;
  let sumNumLogLoss = 0;
  let sumColorBrier = 0;
  let sumColorLogLoss = 0;
  let sumVioletBrier = 0;
  let sumVioletLogLoss = 0;
  let sumSizeBrier = 0;
  let sumSizeLogLoss = 0;

  for (const ev of evaluatedRecords) {
    const score = ev?.scoresByModel?.[modelId];
    if (!score || !score.evaluated) {
      skippedRounds += 1;
      continue;
    }
    evaluatedRounds += 1;
    if (score.numberTop1Hit) top1Hits += 1;
    if (score.numberTop3Hit) top3Hits += 1;
    if (score.colorPrimaryHit) colorHits += 1;
    if (score.bigSmallHit) sizeHits += 1;

    sumNumBrier += Number(score.numberBrierScore) || 0;
    sumNumLogLoss += Number(score.numberLogLoss) || 0;
    sumColorBrier += Number(score.colorPrimaryBrierScore) || 0;
    sumColorLogLoss += Number(score.colorPrimaryLogLoss) || 0;
    sumVioletBrier += Number(score.violetBrierScore) || 0;
    sumVioletLogLoss += Number(score.violetLogLoss) || 0;
    sumSizeBrier += Number(score.bigSmallBrierScore) || 0;
    sumSizeLogLoss += Number(score.bigSmallLogLoss) || 0;
  }

  const numberTop1 = computeRateWithIntervals(top1Hits, evaluatedRounds, 10);
  const numberTop3 = computeRateWithIntervals(top3Hits, evaluatedRounds, 30);
  const colorPrimary = computeRateWithIntervals(colorHits, evaluatedRounds, 50);
  const bigSmall = computeRateWithIntervals(sizeHits, evaluatedRounds, 50);

  const meanNumBrier = evaluatedRounds > 0 ? roundTo(sumNumBrier / evaluatedRounds, 4) : null;
  const meanNumLogLoss = evaluatedRounds > 0 ? roundTo(sumNumLogLoss / evaluatedRounds, 4) : null;
  const meanColorBrier = evaluatedRounds > 0 ? roundTo(sumColorBrier / evaluatedRounds, 4) : null;
  const meanColorLogLoss = evaluatedRounds > 0 ? roundTo(sumColorLogLoss / evaluatedRounds, 4) : null;
  const meanVioletBrier = evaluatedRounds > 0 ? roundTo(sumVioletBrier / evaluatedRounds, 4) : null;
  const meanVioletLogLoss = evaluatedRounds > 0 ? roundTo(sumVioletLogLoss / evaluatedRounds, 4) : null;
  const meanSizeBrier = evaluatedRounds > 0 ? roundTo(sumSizeBrier / evaluatedRounds, 4) : null;
  const meanSizeLogLoss = evaluatedRounds > 0 ? roundTo(sumSizeLogLoss / evaluatedRounds, 4) : null;

  return {
    modelId,
    label: labelMap[modelId] || modelId,
    predictionsGenerated,
    predictionsTotal: predictions.length,
    evaluatedRounds,
    skippedRounds,
    numberTop1,
    numberTop3,
    colorPrimary,
    bigSmall,
    meanNumberBrier: meanNumBrier,
    numberBrierBaseline: PAPER_BASELINES.NUMBER_BRIER,
    numberBrierDelta:
      meanNumBrier !== null ? roundTo(meanNumBrier - PAPER_BASELINES.NUMBER_BRIER, 4) : null,
    meanNumberLogLoss: meanNumLogLoss,
    numberLogLossBaseline: roundTo(PAPER_BASELINES.NUMBER_LOG_LOSS, 4),
    numberLogLossDelta:
      meanNumLogLoss !== null ? roundTo(meanNumLogLoss - PAPER_BASELINES.NUMBER_LOG_LOSS, 4) : null,
    meanColorPrimaryBrier: meanColorBrier,
    colorPrimaryBrierBaseline: PAPER_BASELINES.BINARY_BRIER,
    meanColorPrimaryLogLoss: meanColorLogLoss,
    colorPrimaryLogLossBaseline: roundTo(PAPER_BASELINES.BINARY_LOG_LOSS, 4),
    meanVioletBrier,
    violetBrierBaseline: PAPER_BASELINES.VIOLET_BRIER,
    violetBrierDelta:
      meanVioletBrier !== null ? roundTo(meanVioletBrier - PAPER_BASELINES.VIOLET_BRIER, 4) : null,
    meanVioletLogLoss,
    meanBigSmallBrier: meanSizeBrier,
    bigSmallBrierBaseline: PAPER_BASELINES.BINARY_BRIER,
    meanBigSmallLogLoss: meanSizeLogLoss,
    bigSmallLogLossBaseline: roundTo(PAPER_BASELINES.BINARY_LOG_LOSS, 4),
  };
}

function buildChronologicalPeriodSplits(evaluatedAsc) {
  const n = evaluatedAsc.length;
  if (n < 4) {
    return [];
  }

  const buildBucket = (bucketId, label, slice) => {
    const combined = aggregateModelMetricsFromEvaluations(slice, [], 'combined_model');
    const historical = aggregateModelMetricsFromEvaluations(slice, [], 'historical_frequency');
    const snapshot = aggregateModelMetricsFromEvaluations(slice, [], 'snapshot_ranking');
    return {
      bucketId,
      label,
      issueStart: slice[0]?.targetIssueNumber || null,
      issueEnd: slice[slice.length - 1]?.targetIssueNumber || null,
      evaluatedCount: slice.length,
      combinedTop1Pct: combined.numberTop1.pct,
      combinedTop3Pct: combined.numberTop3.pct,
      combinedColorPct: combined.colorPrimary.pct,
      combinedBigSmallPct: combined.bigSmall.pct,
      combinedNumberBrier: combined.meanNumberBrier,
      combinedNumberLogLoss: combined.meanNumberLogLoss,
      historicalTop1Pct: historical.numberTop1.pct,
      snapshotTop1Pct: snapshot.numberTop1.pct,
    };
  };

  const mid = Math.floor(n / 2);
  const splits = [
    buildBucket('early_half', 'Early Half', evaluatedAsc.slice(0, mid)),
    buildBucket('recent_half', 'Recent Half', evaluatedAsc.slice(mid)),
  ];

  if (n >= 12) {
    const qSize = Math.floor(n / 4);
    splits.push(buildBucket('q1', 'Period Q1 (Earliest)', evaluatedAsc.slice(0, qSize)));
    splits.push(buildBucket('q2', 'Period Q2', evaluatedAsc.slice(qSize, qSize * 2)));
    splits.push(buildBucket('q3', 'Period Q3', evaluatedAsc.slice(qSize * 2, qSize * 3)));
    splits.push(buildBucket('q4', 'Period Q4 (Latest)', evaluatedAsc.slice(qSize * 3)));
  }

  return splits;
}

function buildHistoryItem(issueNumber, prediction, evaluation) {
  const status = evaluation
    ? evaluation.evaluationStatus
    : 'pending';
  const filterGroup = status === 'pending'
    ? 'Pending'
    : status === PAPER_EVALUATION_STATUSES.EVALUATED
      ? 'Evaluated'
      : 'Missed';

  const combinedEst = prediction?.estimators?.combined_model || null;
  const combinedScore = evaluation?.scoresByModel?.combined_model || null;
  const modelOutcomes = {};
  if (evaluation?.scoresByModel) {
    for (const modelId of PAPER_ESTIMATOR_IDS) {
      const s = evaluation.scoresByModel[modelId];
      if (!s) continue;
      modelOutcomes[modelId] = {
        evaluated: Boolean(s.evaluated),
        skippedReason: s.skippedReason || null,
        numberTop1Hit: Boolean(s.numberTop1Hit),
        numberTop3Hit: Boolean(s.numberTop3Hit),
        colorPrimaryHit: Boolean(s.colorPrimaryHit),
        bigSmallHit: Boolean(s.bigSmallHit),
        numberBrierScore: s.numberBrierScore ?? null,
        numberLogLoss: s.numberLogLoss ?? null,
      };
    }
  }

  return {
    issueNumber,
    gameCode: prediction?.gameCode || evaluation?.gameCode || TARGET_GAME_CODE,
    status,
    filterGroup,
    statusReason: evaluation?.statusReason || 'Awaiting settled draw result',
    modelVersion: prediction?.modelVersion || evaluation?.modelVersion || null,
    predictionPolicyVersion:
      prediction?.predictionPolicyVersion || evaluation?.predictionPolicyVersion || null,
    predictionGeneratedAt: prediction?.predictionGeneratedAt || evaluation?.predictionGeneratedAt || null,
    snapshotCapturedAt: prediction?.snapshotCapturedAt || evaluation?.snapshotCapturedAt || null,
    snapshotEndTime: prediction?.snapshotEndTime || null,
    evaluatedAt: evaluation?.evaluatedAt || null,
    resultCapturedAt: evaluation?.actualOutcome?.resultCapturedAt || null,
    predicted: combinedEst
      ? {
          topNumber: combinedEst.topNumber,
          top3Numbers: combinedEst.top3Numbers || [],
          topPrimaryColor: combinedEst.topPrimaryColor,
          violetPct: combinedEst.colorProbs ? roundTo(combinedEst.colorProbs.violet * 100, 1) : null,
          topSize: combinedEst.topSize,
          available: Boolean(combinedEst.available),
          transitionIncluded: Boolean(combinedEst.transitionIncluded),
        }
      : null,
    actual: evaluation?.actualOutcome
      ? {
          number: evaluation.actualOutcome.actualNumber,
          primaryColor: evaluation.actualOutcome.actualPrimaryColor,
          hasViolet: Boolean(evaluation.actualOutcome.actualHasViolet),
          size: evaluation.actualOutcome.actualSize,
          colorText: evaluation.actualOutcome.actualColorText,
        }
      : null,
    outcomes: combinedScore && combinedScore.evaluated
      ? {
          numberTop1Hit: Boolean(combinedScore.numberTop1Hit),
          numberTop3Hit: Boolean(combinedScore.numberTop3Hit),
          colorPrimaryHit: Boolean(combinedScore.colorPrimaryHit),
          bigSmallHit: Boolean(combinedScore.bigSmallHit),
          numberBrierScore: combinedScore.numberBrierScore,
          numberLogLoss: combinedScore.numberLogLoss,
        }
      : null,
    modelOutcomes,
  };
}

/**
 * Compute full Paper Testing dashboard payload directly from IndexedDB paper-test stores.
 */
export async function getPaperTestingDashboardSummary({
  gameType = TARGET_GAME_CODE,
  results = [],
  monitorActive = null,
} = {}) {
  const targetGameCode = normalizeGameCode(gameType, TARGET_GAME_CODE);

  return serializeArchiveTask(async () => {
    try {
      const db = await openArchiveDatabase();
      const tx = db.transaction(
        [
          ARCHIVE_STORES.PAPER_PREDICTIONS,
          ARCHIVE_STORES.PAPER_EVALUATIONS,
          ARCHIVE_STORES.PAPER_METADATA,
          ARCHIVE_STORES.ARCHIVAL_ERRORS,
        ],
        'readonly',
      );
      const [allPreds, allEvals, metaRecord, allErrors] = await Promise.all([
        reqToPromise(tx.objectStore(ARCHIVE_STORES.PAPER_PREDICTIONS).getAll()),
        reqToPromise(tx.objectStore(ARCHIVE_STORES.PAPER_EVALUATIONS).getAll()),
        reqToPromise(
          tx.objectStore(ARCHIVE_STORES.PAPER_METADATA).get(`paper_meta::${targetGameCode}`),
        ),
        reqToPromise(tx.objectStore(ARCHIVE_STORES.ARCHIVAL_ERRORS).getAll()),
      ]);
      await txDonePromise(tx);

      const gamePreds = (allPreds || [])
        .filter((p) => p?.gameCode === targetGameCode)
        .sort((a, b) => compareIssueStringsAsc(a.targetIssueNumber, b.targetIssueNumber));
      const gameEvals = (allEvals || [])
        .filter((e) => e?.gameCode === targetGameCode)
        .sort((a, b) => compareIssueStringsAsc(a.targetIssueNumber, b.targetIssueNumber));

      const predByIssue = new Map();
      const modelVersions = new Set([PAPER_MODEL_VERSION]);
      for (const p of gamePreds) {
        predByIssue.set(p.targetIssueNumber, p);
        if (p.modelVersion) modelVersions.add(p.modelVersion);
      }

      const evalByIssue = new Map();
      for (const ev of gameEvals) {
        evalByIssue.set(ev.targetIssueNumber, ev);
        if (ev.modelVersion) modelVersions.add(ev.modelVersion);
      }

      const settledIssuesSet = new Set();
      let latestSettledIssue = null;
      for (const r of Array.isArray(results) ? results : []) {
        const issue = parseIssueNumberSafe(r?.issueNumber);
        const gCode = normalizeGameCode(r?.gameCode || r?.gameType, targetGameCode);
        if (issue && gCode === targetGameCode) {
          settledIssuesSet.add(issue);
          if (!latestSettledIssue || compareIssueStringsAsc(issue, latestSettledIssue) > 0) {
            latestSettledIssue = issue;
          }
        }
      }
      for (const ev of gameEvals) {
        settledIssuesSet.add(ev.targetIssueNumber);
        if (!latestSettledIssue || compareIssueStringsAsc(ev.targetIssueNumber, latestSettledIssue) > 0) {
          latestSettledIssue = ev.targetIssueNumber;
        }
      }

      // Pending predictions: generated official predictions not yet evaluated (and issue not in results).
      const pendingCandidates = gamePreds.filter(
        (p) => !evalByIssue.has(p.targetIssueNumber) && !settledIssuesSet.has(p.targetIssueNumber),
      );
      const currentPending =
        pendingCandidates.length > 0
          ? pendingCandidates[pendingCandidates.length - 1]
          : null;

      const evaluatedAsc = gameEvals.filter(
        (e) => e.evaluationStatus === PAPER_EVALUATION_STATUSES.EVALUATED,
      );
      const noPredCount = gameEvals.filter(
        (e) => e.evaluationStatus === PAPER_EVALUATION_STATUSES.NO_PREDICTION,
      ).length;
      const withoutSnapCount = gameEvals.filter(
        (e) => e.evaluationStatus === PAPER_EVALUATION_STATUSES.RESULT_WITHOUT_ELIGIBLE_SNAPSHOT,
      ).length;
      const invalidCount = gameEvals.filter(
        (e) => e.evaluationStatus === PAPER_EVALUATION_STATUSES.INVALID_PREDICTION,
      ).length;

      const totalSettledIssues = gameEvals.length;
      const totalEvaluated = evaluatedAsc.length;
      const totalMissed = noPredCount + withoutSnapCount;
      const coveragePct =
        totalSettledIssues > 0 ? roundTo((totalEvaluated / totalSettledIssues) * 100, 2) : 0;

      const modelPerformance = PAPER_ESTIMATOR_IDS.map((modelId) =>
        aggregateModelMetricsFromEvaluations(evaluatedAsc, gamePreds, modelId),
      );
      const combinedStats = modelPerformance.find((m) => m.modelId === 'combined_model') || null;

      // Chronological history merged across predictions and evaluations (newest first).
      const allIssues = new Set([...predByIssue.keys(), ...evalByIssue.keys()]);
      const historyAsc = [...allIssues]
        .sort(compareIssueStringsAsc)
        .map((issue) =>
          buildHistoryItem(issue, predByIssue.get(issue) || null, evalByIssue.get(issue) || null),
        );
      const historyDesc = [...historyAsc].reverse();

      const paperErrors = (allErrors || []).filter(
        (err) => typeof err?.stage === 'string' && err.stage.startsWith('paper_'),
      );
      const latestPaperError =
        paperErrors.length > 0 ? paperErrors[paperErrors.length - 1] : null;

      const reliabilityLevel =
        totalEvaluated < 10
          ? 'insufficient'
          : totalEvaluated < PAPER_SMALL_SAMPLE_THRESHOLD
            ? 'low'
            : totalEvaluated < 200
              ? 'moderate'
              : 'good';

      return {
        available: true,
        gameCode: targetGameCode,
        monitoringActive: typeof monitorActive === 'boolean' ? monitorActive : null,
        pendingPrediction: currentPending
          ? {
              predictionKey: currentPending.predictionKey,
              targetIssueNumber: currentPending.targetIssueNumber,
              sourceSnapshotIssueNumber: currentPending.sourceSnapshotIssueNumber,
              modelVersion: currentPending.modelVersion,
              predictionPolicyVersion: currentPending.predictionPolicyVersion,
              predictionGeneratedAt: currentPending.predictionGeneratedAt,
              snapshotCapturedAt: currentPending.snapshotCapturedAt,
              snapshotServerTime: currentPending.snapshotServerTime,
              snapshotEndTime: currentPending.snapshotEndTime,
              causalWindowSummary: currentPending.causalWindowSummary,
              estimators: currentPending.estimators,
              totalPendingCount: pendingCandidates.length,
            }
          : null,
        overview: {
          totalPredictionsGenerated: gamePreds.length,
          totalSettledIssues,
          totalEvaluated,
          totalMissed,
          totalNoPrediction: noPredCount,
          totalWithoutEligibleSnapshot: withoutSnapCount,
          totalInvalid: invalidCount,
          totalPending: pendingCandidates.length,
          coveragePct,
          modelVersion: metaRecord?.modelVersion || PAPER_MODEL_VERSION,
          predictionPolicyVersion: metaRecord?.predictionPolicyVersion || PAPER_POLICY_VERSION,
          firstPredictionAt: metaRecord?.firstPredictionAt || gamePreds[0]?.predictionGeneratedAt || null,
          latestPredictionAt:
            metaRecord?.latestPredictionAt ||
            (gamePreds.length > 0 ? gamePreds[gamePreds.length - 1].predictionGeneratedAt : null),
          lastEvaluationAt:
            metaRecord?.lastEvaluationAt ||
            (gameEvals.length > 0 ? gameEvals[gameEvals.length - 1].evaluatedAt : null),
          lastError: latestPaperError?.message || metaRecord?.lastError || null,
          paperErrorCount: paperErrors.length,
        },
        modelPerformance,
        availableModelVersions: [...modelVersions],
        history: historyDesc,
        reliability: {
          totalEvaluated,
          smallSampleThreshold: PAPER_SMALL_SAMPLE_THRESHOLD,
          smallSampleWarning: totalEvaluated < PAPER_SMALL_SAMPLE_THRESHOLD,
          reliabilityLevel,
          warningMessage:
            totalEvaluated === 0
              ? 'No settled pre-result paper predictions have been evaluated yet. Live predictions lock on the first eligible pre-result snapshot for each new round.'
              : totalEvaluated < PAPER_SMALL_SAMPLE_THRESHOLD
                ? `Low sample size (${totalEvaluated} / ${PAPER_SMALL_SAMPLE_THRESHOLD} evaluated live rounds). Short-run accuracy can deviate substantially from true long-run expectation.`
                : `Sample size (${totalEvaluated} evaluated live rounds) provides moderate precision; continue monitoring chronological drift and Brier/log-loss stability.`,
          coveragePct,
          combinedStats,
          chronologicalSplits: buildChronologicalPeriodSplits(evaluatedAsc),
          overfittingDisclaimer:
            'Research & paper testing only. Evaluates strictly pre-result predictions out-of-sample on sequential WinGo 30S draws; never places bets or implies positive expected return.',
        },
      };
    } catch (error) {
      await logArchivalFailure(error, 'paper_testing_summary_read', { gameCode: targetGameCode });
      return {
        available: false,
        gameCode: targetGameCode,
        error: error?.message || String(error),
        pendingPrediction: null,
        overview: {
          totalPredictionsGenerated: 0,
          totalSettledIssues: 0,
          totalEvaluated: 0,
          totalMissed: 0,
          totalNoPrediction: 0,
          totalWithoutEligibleSnapshot: 0,
          totalInvalid: 0,
          totalPending: 0,
          coveragePct: 0,
          modelVersion: PAPER_MODEL_VERSION,
          predictionPolicyVersion: PAPER_POLICY_VERSION,
          lastError: error?.message || String(error),
        },
        modelPerformance: [],
        availableModelVersions: [PAPER_MODEL_VERSION],
        history: [],
        reliability: {
          totalEvaluated: 0,
          smallSampleThreshold: PAPER_SMALL_SAMPLE_THRESHOLD,
          smallSampleWarning: true,
          reliabilityLevel: 'insufficient',
          warningMessage: 'Paper testing summary unavailable due to archive read error.',
          coveragePct: 0,
          combinedStats: null,
          chronologicalSplits: [],
          overfittingDisclaimer:
            'Research & paper testing only. Evaluates strictly pre-result predictions out-of-sample.',
        },
      };
    }
  });
}
