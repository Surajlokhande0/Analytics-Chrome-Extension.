import { MESSAGE_TYPES } from '../shared/message-types.js';
import {
  NEXT_ROUND_CONTINUITY_SCHEMA_VERSION,
  STORAGE_KEYS,
  TARGET_GAME_CODE,
  WINGO_NUMBER_RULES,
} from '../shared/constants.js';
import { computeNextRoundAnalysis } from '../modules/next-round-analysis.js';

const uiState = {
  payload: null,
  datasetScope: 'historical',
  windowKey: 'all',
  timingKey: 'latest',
  backtestFilter: 'all',
  nextRoundWindowKey: '25',
  nextRoundModelKey: 'combined_model',
  nextRoundStatus: 'loading',
  nextRoundError: null,
  nextRoundWorkerStale: false,
  paperHistoryFilter: 'all',
  paperModelVersionFilter: 'all',
};

const el = {
  generatedAtLabel: document.getElementById('generated-at-label'),
  recalculateBtn: document.getElementById('recalculate-btn'),
  sampleWarningPill: document.getElementById('sample-warning-pill'),
  overviewStatusPill: document.getElementById('overview-status-pill'),
  kpiMatchedIssues: document.getElementById('kpi-matched-issues'),
  kpiTotalResults: document.getElementById('kpi-total-results'),
  kpiTotalSnapshots: document.getElementById('kpi-total-snapshots'),
  kpiEvaluatedRounds: document.getElementById('kpi-evaluated-rounds'),
  kpiEvaluatedSub: document.getElementById('kpi-evaluated-sub'),
  datasetToggle: document.getElementById('dataset-toggle'),
  windowToggle: document.getElementById('window-toggle'),
  windowSampleSummary: document.getElementById('window-sample-summary'),
  numberExtremesBadges: document.getElementById('number-extremes-badges'),
  numberFrequencyChart: document.getElementById('number-frequency-chart'),
  colorRuleBadge: document.getElementById('color-rule-badge'),
  colorDistributionChart: document.getElementById('color-distribution-chart'),
  colorStreaksGrid: document.getElementById('color-streaks-grid'),
  bigSmallChart: document.getElementById('big-small-chart'),
  bigSmallStreaksGrid: document.getElementById('big-small-streaks-grid'),
  timingToggle: document.getElementById('timing-toggle'),
  rankingKpiGrid: document.getElementById('ranking-kpi-grid'),
  timingComparisonTbody: document.getElementById('timing-comparison-tbody'),
  rankMovementSummary: document.getElementById('rank-movement-summary'),
  selectedTimingLabel: document.getElementById('selected-timing-label'),
  numberRankDistTbody: document.getElementById('number-rank-dist-tbody'),
  backtestFilterToggle: document.getElementById('backtest-filter-toggle'),
  backtestRowsTbody: document.getElementById('backtest-rows-tbody'),
  recentHistoryCount: document.getElementById('recent-history-count'),
  recentHistoryTbody: document.getElementById('recent-history-tbody'),
  nextRoundSampleWarning: document.getElementById('next-round-sample-warning'),
  nextRoundLiveBadge: document.getElementById('next-round-live-badge'),
  nextRoundWindowToggle: document.getElementById('next-round-window-toggle'),
  nextRoundModelToggle: document.getElementById('next-round-model-toggle'),
  nextRoundContextGrid: document.getElementById('next-round-context-grid'),
  nextRoundContinuityGrid: document.getElementById('next-round-continuity-grid'),
  nextRoundModelLabel: document.getElementById('next-round-model-label'),
  nextRoundNumberChart: document.getElementById('next-round-number-chart'),
  nextRoundColorBars: document.getElementById('next-round-color-bars'),
  nextRoundSizeBars: document.getElementById('next-round-size-bars'),
  nextRoundOosTbody: document.getElementById('next-round-oos-tbody'),
  colorMatrixWindowLabel: document.getElementById('color-matrix-window-label'),
  sizeMatrixWindowLabel: document.getElementById('size-matrix-window-label'),
  numberMatrixWindowLabel: document.getElementById('number-matrix-window-label'),
  colorTransitionTbody: document.getElementById('color-transition-tbody'),
  colorMatrixSummary: document.getElementById('color-matrix-summary'),
  sizeTransitionTbody: document.getElementById('size-transition-tbody'),
  numberTransitionTbody: document.getElementById('number-transition-tbody'),
  archiveDbVersionBadge: document.getElementById('archive-db-version-badge'),
  archiveStatusBadge: document.getElementById('archive-status-badge'),
  archiveBackfillBtn: document.getElementById('archive-backfill-btn'),
  archiveWarningBanner: document.getElementById('archive-warning-banner'),
  archiveHealthPrimaryGrid: document.getElementById('archive-health-primary-grid'),
  archiveHealthSecondaryGrid: document.getElementById('archive-health-secondary-grid'),
  paperModelVersionBadge: document.getElementById('paper-model-version-badge'),
  paperPolicyVersionBadge: document.getElementById('paper-policy-version-badge'),
  paperLiveStatusBadge: document.getElementById('paper-live-status-badge'),
  paperReliabilityBanner: document.getElementById('paper-reliability-banner'),
  paperOverviewGrid: document.getElementById('paper-overview-grid'),
  paperPendingEmpty: document.getElementById('paper-pending-empty'),
  paperPendingBody: document.getElementById('paper-pending-body'),
  paperPendingMetaGrid: document.getElementById('paper-pending-meta-grid'),
  paperPendingNumberChart: document.getElementById('paper-pending-number-chart'),
  paperPendingColorBars: document.getElementById('paper-pending-color-bars'),
  paperPendingSizeBars: document.getElementById('paper-pending-size-bars'),
  paperPendingEstimatorsTbody: document.getElementById('paper-pending-estimators-tbody'),
  paperModelComparisonTbody: document.getElementById('paper-model-comparison-tbody'),
  paperHistoryStatusFilter: document.getElementById('paper-history-status-filter'),
  paperModelVersionSelect: document.getElementById('paper-model-version-select'),
  paperHistoryTbody: document.getElementById('paper-history-tbody'),
  paperReliabilityGrid: document.getElementById('paper-reliability-grid'),
  paperPeriodSplitsTbody: document.getElementById('paper-period-splits-tbody'),
};

function createNode(tag, className, textContent) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (textContent !== undefined && textContent !== null) {
    node.textContent = String(textContent);
  }
  return node;
}

function clearNode(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function formatCount(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n).toLocaleString() : '0';
}

function formatPct(val) {
  const n = Number(val);
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : '0.0%';
}

function formatDelta(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0.0%';
  const prefix = n > 0 ? '+' : '';
  return `${prefix}${n.toFixed(1)}%`;
}

function formatTime(iso) {
  if (!iso) return 'N/A';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return 'N/A';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(parsed);
}

function setSegmentedActive(container, dataAttr, activeVal) {
  if (!container) return;
  for (const btn of container.querySelectorAll('button')) {
    const isActive = btn.dataset[dataAttr] === activeVal;
    btn.classList.toggle('active', isActive);
  }
}

function getActiveWindowReport() {
  const analytics = uiState.payload?.analytics;
  const scopeBucket = uiState.datasetScope === 'matched' ? analytics?.matched : analytics?.historical;
  return scopeBucket?.[uiState.windowKey] || scopeBucket?.all || null;
}

function renderOverviewAndWarnings() {
  const payload = uiState.payload;
  const totals = payload?.analytics?.totals || {};
  const backtest = payload?.backtest || {};
  const minSample = payload?.analytics?.minRecommendedSample || 30;

  el.generatedAtLabel.textContent = payload?.generatedAt
    ? `Updated ${formatTime(payload.generatedAt)}`
    : 'Unavailable';
  el.kpiMatchedIssues.textContent = formatCount(totals.matchedIssues);
  el.kpiTotalResults.textContent = formatCount(totals.results);
  el.kpiTotalSnapshots.textContent = formatCount(totals.snapshots);
  el.kpiEvaluatedRounds.textContent = formatCount(backtest.evaluatedRounds);

  const totalMatched = Number(backtest.totalMatchedIssues ?? totals.matchedIssues ?? 0);
  const evaluated = Number(backtest.evaluatedRounds || 0);
  const excludedSnaps = Number(backtest.excludedSnapshotsCount || 0);
  el.kpiEvaluatedSub.textContent = excludedSnaps > 0
    ? `${formatCount(evaluated)}/${formatCount(totalMatched)} matched issues have eligible pre-result snapshots (${formatCount(excludedSnaps)} snapshots excluded)`
    : `${formatCount(evaluated)}/${formatCount(totalMatched)} matched issues have eligible pre-result snapshots`;

  if ((totals.results || 0) === 0) {
    el.overviewStatusPill.textContent = 'No stored results yet';
    el.overviewStatusPill.className = 'chip chip-warn';
  } else if ((totals.matchedIssues || 0) === 0) {
    el.overviewStatusPill.textContent = 'Results captured • Waiting for settled snapshot match';
    el.overviewStatusPill.className = 'chip chip-blue';
  } else {
    el.overviewStatusPill.textContent = `${formatCount(totals.matchedIssues)} matched rounds verified`;
    el.overviewStatusPill.className = 'chip chip-ok';
  }

  const warnings = [];
  if ((totals.results || 0) === 0) {
    warnings.push('Empty dataset: keep WinGo 30S open to capture draws');
  } else if ((backtest.evaluatedRounds || 0) < minSample) {
    warnings.push(`Small backtest sample (${backtest.evaluatedRounds || 0} < ${minSample} recommended rounds)`);
  }
  const activeWin = getActiveWindowReport();
  if (activeWin && activeWin.insufficientWindowData) {
    warnings.push(`Window has ${activeWin.sampleSize} / ${activeWin.windowSize} rounds`);
  }

  if (warnings.length > 0) {
    el.sampleWarningPill.textContent = warnings.join(' • ');
    el.sampleWarningPill.classList.remove('hidden');
  } else {
    el.sampleWarningPill.classList.add('hidden');
  }
}

function getBarColorClass(digit) {
  const rule = WINGO_NUMBER_RULES[digit];
  if (!rule) return 'bar-fill-green';
  if (rule.hasViolet) {
    return rule.primaryColor === 'green' ? 'bar-fill-violet-green' : 'bar-fill-violet-red';
  }
  return rule.primaryColor === 'green' ? 'bar-fill-green' : 'bar-fill-red';
}

function renderNumberSection() {
  const report = getActiveWindowReport();
  clearNode(el.numberExtremesBadges);
  clearNode(el.numberFrequencyChart);

  const numbers = report?.numbers;
  if (!report || !numbers || numbers.total === 0) {
    el.windowSampleSummary.textContent = 'Sample: 0 rounds';
    el.numberExtremesBadges.appendChild(createNode('span', 'chip chip-warn', 'No data in selected window'));
    el.numberFrequencyChart.appendChild(
      createNode('div', 'empty-cell', 'No historical results available for this filter yet.'),
    );
    return;
  }

  const scopeText = uiState.datasetScope === 'matched' ? 'matched rounds' : 'stored historical results';
  el.windowSampleSummary.textContent = `Sample: ${numbers.total} ${scopeText} (${report.label})`;

  const mostText = numbers.mostFrequent.numbers.length > 0
    ? `Most Frequent: ${numbers.mostFrequent.numbers.join(', ')} (${numbers.mostFrequent.count} / ${formatPct(numbers.mostFrequent.percentage)})`
    : 'Most Frequent: N/A';
  const leastText = numbers.leastFrequent.numbers.length > 0
    ? `Least Frequent: ${numbers.leastFrequent.numbers.join(', ')} (${numbers.leastFrequent.count} / ${formatPct(numbers.leastFrequent.percentage)})`
    : 'Least Frequent: N/A';

  el.numberExtremesBadges.appendChild(createNode('span', 'chip chip-ok', mostText));
  el.numberExtremesBadges.appendChild(createNode('span', 'chip chip-blue', leastText));
  if (report.belowRecommendedSample) {
    el.numberExtremesBadges.appendChild(
      createNode('span', 'chip chip-warn', `Low sample (n=${numbers.total})`),
    );
  }

  const maxPct = Math.max(15, ...numbers.distribution.map((d) => d.percentage));
  for (const item of numbers.distribution) {
    const col = createNode('div', 'bar-col');
    col.appendChild(createNode('span', 'bar-pct', formatPct(item.percentage)));

    const track = createNode('div', 'bar-track');
    const fill = createNode('div', `bar-fill ${getBarColorClass(item.number)}`);
    const heightPct = numbers.total > 0 ? Math.max(2, Math.round((item.percentage / maxPct) * 100)) : 0;
    fill.style.height = `${item.count === 0 ? 0 : heightPct}%`;
    track.appendChild(fill);
    col.appendChild(track);

    col.appendChild(createNode('span', 'bar-digit', String(item.number)));
    col.appendChild(createNode('span', 'bar-count', `n=${item.count}`));
    el.numberFrequencyChart.appendChild(col);
  }
}

function appendHorizontalBar(container, label, count, pct, baselinePct, fillClass) {
  const row = createNode('div', 'h-bar-row');
  const meta = createNode('div', 'h-bar-meta');
  meta.appendChild(createNode('strong', null, label));
  meta.appendChild(
    createNode('span', null, `${formatCount(count)} (${formatPct(pct)} vs ${baselinePct}% baseline)`),
  );
  row.appendChild(meta);

  const track = createNode('div', 'h-bar-track');
  const fill = createNode('div', `h-bar-fill ${fillClass}`);
  fill.style.width = `${Math.min(100, Math.max(0, Number(pct) || 0))}%`;
  track.appendChild(fill);
  row.appendChild(track);

  container.appendChild(row);
}

function appendMiniStat(container, label, value) {
  const card = createNode('div', 'mini-stat');
  card.appendChild(createNode('span', 'mini-stat-label', label));
  card.appendChild(createNode('strong', 'mini-stat-val', value));
  container.appendChild(card);
}

function renderColorAndSizeSections() {
  const report = getActiveWindowReport();
  const colors = report?.colors;
  const bigSmall = report?.bigSmall;

  clearNode(el.colorDistributionChart);
  clearNode(el.colorStreaksGrid);
  clearNode(el.bigSmallChart);
  clearNode(el.bigSmallStreaksGrid);

  if (!colors || colors.total === 0) {
    el.colorRuleBadge.textContent = 'No color data';
    el.colorRuleBadge.className = 'chip';
    el.colorDistributionChart.appendChild(createNode('div', 'empty-cell', 'No color records available.'));
    el.bigSmallChart.appendChild(createNode('div', 'empty-cell', 'No size records available.'));
    return;
  }

  appendHorizontalBar(el.colorDistributionChart, 'Green (incl. 5)', colors.green.count, colors.green.percentage, 50, 'fill-green');
  appendHorizontalBar(el.colorDistributionChart, 'Red (incl. 0)', colors.red.count, colors.red.percentage, 50, 'fill-red');
  appendHorizontalBar(el.colorDistributionChart, 'Violet Overlay (0 & 5)', colors.violet.count, colors.violet.percentage, 20, 'fill-violet');

  const rv = colors.ruleVerification;
  if (rv.mismatchCount === 0) {
    el.colorRuleBadge.textContent = `Stored colors match rules (${rv.matchingVerifiedRule}/${rv.totalChecked})`;
    el.colorRuleBadge.className = 'chip chip-ok';
  } else {
    el.colorRuleBadge.textContent = `Color mismatches: ${rv.mismatchCount}/${rv.totalChecked}`;
    el.colorRuleBadge.className = 'chip chip-warn';
  }

  const cs = colors.streaks;
  appendMiniStat(
    el.colorStreaksGrid,
    'Current Streak',
    cs.currentPrimary.label ? `${cs.currentPrimary.label.toUpperCase()} x${cs.currentPrimary.length}` : 'None',
  );
  appendMiniStat(el.colorStreaksGrid, 'Longest Green', `${cs.longestGreen} rounds`);
  appendMiniStat(el.colorStreaksGrid, 'Longest Red', `${cs.longestRed} rounds`);
  appendMiniStat(el.colorStreaksGrid, 'No-Violet Gap (Curr/Max)', `${cs.currentNoVioletGap} / ${cs.longestNoVioletGap}`);

  if (bigSmall && bigSmall.total > 0) {
    appendHorizontalBar(el.bigSmallChart, 'Big (5–9)', bigSmall.big.count, bigSmall.big.percentage, 50, 'fill-big');
    appendHorizontalBar(el.bigSmallChart, 'Small (0–4)', bigSmall.small.count, bigSmall.small.percentage, 50, 'fill-small');

    appendMiniStat(
      el.bigSmallStreaksGrid,
      'Current Streak',
      bigSmall.streaks.current.label ? `${bigSmall.streaks.current.label} x${bigSmall.streaks.current.length}` : 'None',
    );
    appendMiniStat(el.bigSmallStreaksGrid, 'Longest Big', `${bigSmall.streaks.longestBig} rounds`);
    appendMiniStat(el.bigSmallStreaksGrid, 'Longest Small', `${bigSmall.streaks.longestSmall} rounds`);
    appendMiniStat(
      el.bigSmallStreaksGrid,
      'Total Streaks',
      `${formatCount(bigSmall.streaks.totalStreaks)} (${bigSmall.total} rounds)`,
    );
  }
}

function appendRankingKpiCard(title, value, detail) {
  const card = createNode('article', 'kpi-card');
  card.appendChild(createNode('span', 'kpi-label', title));
  card.appendChild(createNode('strong', 'kpi-value', value));
  card.appendChild(createNode('span', 'kpi-sub', detail));
  el.rankingKpiGrid.appendChild(card);
}

function renderRankingAndBacktest() {
  const backtest = uiState.payload?.backtest;
  const timings = backtest?.timings || {};
  const bucket = timings[uiState.timingKey] || timings.latest;

  clearNode(el.rankingKpiGrid);
  clearNode(el.timingComparisonTbody);
  clearNode(el.rankMovementSummary);
  clearNode(el.numberRankDistTbody);
  clearNode(el.backtestRowsTbody);
  clearNode(el.recentHistoryTbody);

  el.selectedTimingLabel.textContent = bucket?.label || 'Latest';

  if (!bucket || bucket.evaluatedRounds === 0) {
    appendRankingKpiCard('Top 1 Exact Hit', '0.0%', '0 / 0 (Baseline: 10%)');
    appendRankingKpiCard('Top 2 Cumulative', '0.0%', '0 / 0 (Baseline: 20%)');
    appendRankingKpiCard('Top 3 Cumulative', '0.0%', '0 / 0 (Baseline: 30%)');
    appendRankingKpiCard('Rank 1 Color (Primary)', '0.0%', '0 / 0 (Baseline: 50%)');
    appendRankingKpiCard('Rank 1 Big / Small', '0.0%', '0 / 0 (Baseline: 50%)');
  } else {
    const n = bucket.evaluatedRounds;
    appendRankingKpiCard(
      'Top 1 Exact Hit Rate',
      formatPct(bucket.top1.rate),
      `${bucket.top1.hits}/${n} • vs 10% random (${formatDelta(bucket.top1.deltaVsRandom)})`,
    );
    appendRankingKpiCard(
      'Top 2 Hit Rate',
      formatPct(bucket.top2.rate),
      `${bucket.top2.hits}/${n} (Rank 2 only: ${formatPct(bucket.rank2Exact.rate)}) • vs 20%`,
    );
    appendRankingKpiCard(
      'Top 3 Hit Rate',
      formatPct(bucket.top3.rate),
      `${bucket.top3.hits}/${n} (Rank 3 only: ${formatPct(bucket.rank3Exact.rate)}) • vs 30%`,
    );
    appendRankingKpiCard(
      'Color Match (Rank 1)',
      formatPct(bucket.colorClassification.primaryRate),
      `${bucket.colorClassification.primaryHits}/${n} • vs 50% (${formatDelta(bucket.colorClassification.deltaVsRandom)})`,
    );
    appendRankingKpiCard(
      'Big / Small (Rank 1)',
      formatPct(bucket.bigSmallClassification.rate),
      `${bucket.bigSmallClassification.hits}/${n} • vs 50% (${formatDelta(bucket.bigSmallClassification.deltaVsRandom)})`,
    );
  }

  for (const key of ['earliest', 'intermediate', 'latest']) {
    const b = timings[key];
    if (!b) continue;
    const tr = createNode('tr');
    tr.appendChild(createNode('td', null, b.label));
    tr.appendChild(createNode('td', 'mono', formatCount(b.evaluatedRounds)));
    tr.appendChild(createNode('td', 'mono', `${formatPct(b.top1.rate)} (${b.top1.hits})`));
    tr.appendChild(createNode('td', 'mono', `${formatPct(b.rank2Exact.rate)} (${b.rank2Exact.hits})`));
    tr.appendChild(createNode('td', 'mono', `${formatPct(b.rank3Exact.rate)} (${b.rank3Exact.hits})`));
    tr.appendChild(createNode('td', 'mono', `${formatPct(b.top2.rate)} (${b.top2.hits})`));
    tr.appendChild(createNode('td', 'mono', `${formatPct(b.top3.rate)} (${b.top3.hits})`));
    tr.appendChild(createNode('td', 'mono', `${formatPct(b.colorClassification.primaryRate)} (${b.colorClassification.primaryHits})`));
    tr.appendChild(createNode('td', 'mono', `${formatPct(b.bigSmallClassification.rate)} (${b.bigSmallClassification.hits})`));
    el.timingComparisonTbody.appendChild(tr);
  }

  const rm = backtest?.rankMovementSummary || {};
  appendMiniStat(el.rankMovementSummary, 'Multi-Snapshot Rounds', formatCount(rm.multiSnapshotRoundsCount));
  appendMiniStat(el.rankMovementSummary, 'Rank 1 Shifts (Early → Late)', `${rm.rank1ChangedAcrossRoundCount || 0} (${formatPct(rm.rank1ChangedRate)})`);
  appendMiniStat(el.rankMovementSummary, 'Winner Rank Rose', formatCount(rm.winnerImprovedRankCount));
  appendMiniStat(el.rankMovementSummary, 'Winner Rank Dropped', formatCount(rm.winnerDeclinedRankCount));

  if (!bucket || bucket.evaluatedRounds === 0) {
    const emptyRow = createNode('tr');
    const td = createNode('td', 'empty-cell', 'No evaluated snapshots for this timing bucket yet.');
    td.colSpan = 7;
    emptyRow.appendChild(td);
    el.numberRankDistTbody.appendChild(emptyRow);
  } else {
    for (const row of bucket.numberRankingDistribution) {
      const tr = createNode('tr');
      tr.appendChild(createNode('td', 'mono', String(row.number)));
      tr.appendChild(createNode('td', 'mono', formatCount(row.rank1Count)));
      tr.appendChild(createNode('td', 'mono', formatCount(row.rank2Count)));
      tr.appendChild(createNode('td', 'mono', formatCount(row.rank3Count)));
      tr.appendChild(createNode('td', 'mono', row.rank1Count > 0 ? formatPct(row.rank1HitRate) : '—'));
      tr.appendChild(createNode('td', 'mono', row.averageRank !== null ? row.averageRank.toFixed(2) : '—'));
      tr.appendChild(createNode('td', 'mono', row.averageDisplayedPercent !== null ? `${row.averageDisplayedPercent.toFixed(1)}%` : '—'));
      el.numberRankDistTbody.appendChild(tr);
    }
  }

  const allRecords = Array.isArray(backtest?.records) ? backtest.records : [];
  const filtered = allRecords.filter((rec) => {
    const view = rec[uiState.timingKey] || rec.latest;
    if (!view) return false;
    if (uiState.backtestFilter === 'top1') return view.top1ExactHit;
    if (uiState.backtestFilter === 'top3') return view.top3Hit;
    if (uiState.backtestFilter === 'miss') return !view.top3Hit;
    return true;
  });

  if (filtered.length === 0) {
    const tr = createNode('tr');
    const td = createNode('td', 'empty-cell', 'No evaluated rounds match the active timing/status filter.');
    td.colSpan = 7;
    tr.appendChild(td);
    el.backtestRowsTbody.appendChild(tr);
  } else {
    for (const rec of filtered.slice(0, 150)) {
      const view = rec[uiState.timingKey];
      if (!view) continue;
      const tr = createNode('tr');
      tr.appendChild(createNode('td', 'mono', rec.issueNumber));
      tr.appendChild(createNode('td', 'mono', `#${view.snapNo ?? '?'} (${view.phase || 'unknown'})`));

      const picksText = [view.top1, view.top2, view.top3]
        .filter(Boolean)
        .map((p, idx) => {
          const prevLabel = p.prevRank !== null ? `${p.prevRank}→${p.rank}` : `r${p.rank}`;
          return `#${idx + 1}: ${p.number} (${p.percent}% | ${prevLabel})`;
        })
        .join(' • ');
      tr.appendChild(createNode('td', null, picksText || '—'));

      tr.appendChild(
        createNode(
          'td',
          'mono',
          `${rec.actualResult.number} (${rec.actualResult.color}, ${rec.actualResult.size || '?'})`,
        ),
      );
      tr.appendChild(
        createNode(
          'td',
          'mono',
          view.actualResultRank !== null ? `Rank ${view.actualResultRank}` : 'Unranked',
        ),
      );

      const statusTd = createNode('td');
      const statusClass = view.top1ExactHit
        ? 'chip chip-ok'
        : view.top3Hit
          ? 'chip chip-blue'
          : 'chip chip-miss';
      statusTd.appendChild(createNode('span', statusClass, view.matchStatus));
      tr.appendChild(statusTd);

      tr.appendChild(
        createNode(
          'td',
          null,
          `${view.primaryColorHit ? 'Color ✓' : 'Color ✗'} | ${view.bigSmallHit ? 'Size ✓' : 'Size ✗'}`,
        ),
      );
      el.backtestRowsTbody.appendChild(tr);
    }
  }

  const recentRows = Array.isArray(uiState.payload?.recentHistory)
    ? uiState.payload.recentHistory
    : allRecords.map((rec) => ({
        issueNumber: rec.issueNumber,
        number: rec.actualResult.number,
        color: rec.actualResult.color,
        size: rec.actualResult.size,
        totalSnapshotCount: rec.totalSnapshotCount,
        preResultSnapshotCount: rec.preResultSnapshotCount,
        capturedAt: rec.actualResult.capturedAt,
      }));

  el.recentHistoryCount.textContent = `${formatCount(recentRows.length)} matched issues`;
  if (recentRows.length === 0) {
    const tr = createNode('tr');
    const td = createNode('td', 'empty-cell', 'No matched WinGo 30S issues recorded yet.');
    td.colSpan = 7;
    tr.appendChild(td);
    el.recentHistoryTbody.appendChild(tr);
  } else {
    for (const rec of recentRows.slice(0, 100)) {
      const tr = createNode('tr');
      tr.appendChild(createNode('td', 'mono', rec.issueNumber));
      tr.appendChild(createNode('td', 'mono', String(rec.number)));
      tr.appendChild(createNode('td', null, rec.color || 'unknown'));
      tr.appendChild(createNode('td', null, rec.size || '—'));
      tr.appendChild(createNode('td', 'mono', String(rec.totalSnapshotCount)));
      tr.appendChild(createNode('td', 'mono', String(rec.preResultSnapshotCount)));
      tr.appendChild(createNode('td', null, formatTime(rec.capturedAt)));
      el.recentHistoryTbody.appendChild(tr);
    }
  }
}

function renderNextRoundSection() {
  if (!el.nextRoundContextGrid || !el.nextRoundNumberChart) {
    return;
  }

  const nr = uiState.payload?.nextRound;
  clearNode(el.nextRoundContextGrid);
  clearNode(el.nextRoundContinuityGrid);
  clearNode(el.nextRoundNumberChart);
  clearNode(el.nextRoundColorBars);
  clearNode(el.nextRoundSizeBars);
  clearNode(el.nextRoundOosTbody);
  clearNode(el.colorTransitionTbody);
  clearNode(el.sizeTransitionTbody);
  clearNode(el.numberTransitionTbody);
  if (el.colorMatrixSummary) {
    el.colorMatrixSummary.textContent = '';
  }

  if (uiState.nextRoundStatus === 'loading' && !nr) {
    if (el.nextRoundLiveBadge) {
      el.nextRoundLiveBadge.textContent = 'Loading analysis...';
      el.nextRoundLiveBadge.className = 'chip chip-blue';
    }
    el.nextRoundContextGrid.appendChild(
      createNode('div', 'kpi-card', 'Loading analysis...'),
    );
    return;
  }

  if (!nr || typeof nr !== 'object') {
    const specificReason =
      uiState.nextRoundError ||
      'No nextRound payload returned by background service worker (reload extension on chrome://extensions).';
    if (el.nextRoundLiveBadge) {
      el.nextRoundLiveBadge.textContent = 'Analysis unavailable due to error';
      el.nextRoundLiveBadge.className = 'chip chip-miss';
    }
    if (el.nextRoundSampleWarning) {
      el.nextRoundSampleWarning.textContent = specificReason;
      el.nextRoundSampleWarning.classList.remove('hidden');
    }
    el.nextRoundContextGrid.appendChild(
      createNode('div', 'kpi-card', `Analysis unavailable due to error: ${specificReason}`),
    );
    return;
  }

  const sample = nr.sample || {};
  const prev = nr.previousResult;
  const pending = nr.pendingSnapshot;
  const oos = nr.outOfSampleBacktest || {};
  const transWin =
    nr.transitionWindows?.[uiState.nextRoundWindowKey] || nr.transitionWindows?.all;
  const model =
    nr.estimates?.[uiState.nextRoundModelKey] || nr.estimates?.combined_model;

  // Explicit status state resolution (never collapsing conditions into generic unavailable)
  const warnings = [];
  let primaryStatusText = 'Analysis available.';
  let statusBadgeClass = 'chip chip-ok';

  if ((sample.uniqueResults || 0) === 0 || sample.insufficientHistory) {
    primaryStatusText = 'Insufficient historical data.';
    statusBadgeClass = 'chip chip-warn';
    warnings.push(
      (sample.uniqueResults || 0) === 0
        ? 'Insufficient historical data (0 stored results).'
        : `Insufficient historical data (n=${sample.uniqueResults} < 30 recommended draws).`,
    );
  } else if (transWin?.insufficientNumberMatrix) {
    warnings.push(`Sparse 10×10 window (${transWin.totalTransitions} < 100 transitions)`);
  }

  if (nr.snapshotStatus === 'no_eligible_pre_result_snapshot') {
    if (primaryStatusText === 'Analysis available.') {
      primaryStatusText = 'Analysis available. • No eligible pre-result snapshot available.';
      statusBadgeClass = 'chip chip-blue';
    }
    warnings.push('No eligible pre-result snapshot available.');
  } else if (nr.snapshotStatus === 'waiting_for_upcoming_snapshot') {
    if (primaryStatusText === 'Analysis available.') {
      primaryStatusText = 'Analysis available. • Waiting for upcoming issue snapshot.';
      statusBadgeClass = 'chip chip-blue';
    }
    warnings.push('Waiting for upcoming issue snapshot.');
  }

  if ((sample.issueGapCount || 0) > 0 || (sample.excludedGapTransitionsCount || 0) > 0) {
    const gapCount = sample.issueGapCount || 0;
    const exclCount = sample.excludedGapTransitionsCount ?? gapCount;
    warnings.push(`${gapCount} issue gap(s) detected (${exclCount} gap-crossing transition(s) excluded)`);
  }
  if (nr.pendingIssueNumber && nr.hasValidImmediatePreviousForPending === false) {
    warnings.push(`Gap before pending issue ${nr.pendingIssueNumber} (transition model paused)`);
  }
  if (uiState.nextRoundWorkerStale) {
    warnings.push(
      'Background worker cache outdated; Section H recomputed from read-only storage (reload extension on chrome://extensions)',
    );
  }

  if (el.nextRoundSampleWarning) {
    if (warnings.length > 0) {
      el.nextRoundSampleWarning.textContent = warnings.join(' • ');
      el.nextRoundSampleWarning.classList.remove('hidden');
    } else {
      el.nextRoundSampleWarning.classList.add('hidden');
    }
  }

  if (el.nextRoundLiveBadge) {
    el.nextRoundLiveBadge.textContent = `${primaryStatusText} (${formatTime(nr.computedAt)})`;
    el.nextRoundLiveBadge.className = statusBadgeClass;
  }

  // Context 4-card strip
  const appendContextCard = (label, value, sub) => {
    const card = createNode('article', 'kpi-card');
    card.appendChild(createNode('span', 'kpi-label', label));
    card.appendChild(createNode('strong', 'kpi-value', value));
    card.appendChild(createNode('span', 'kpi-sub', sub));
    el.nextRoundContextGrid.appendChild(card);
  };

  if (prev) {
    appendContextCard(
      'Previous Actual Result',
      `${prev.number} (${prev.size})`,
      `Issue ${prev.issueNumber} • Color: ${prev.color}`,
    );
  } else {
    appendContextCard('Previous Actual Result', 'None', 'No stored historical draw yet');
  }

  appendContextCard(
    'Pending Target Context',
    pending ? `Snap #${pending.snapNo ?? '?'}` : 'No pending snap',
    pending
      ? `Target Issue ${pending.issueNumber} (${pending.phase || 'open'})`
      : 'Waiting for next round GetPanel feed',
  );

  const transWinValid = typeof transWin?.totalTransitions === 'number' ? transWin.totalTransitions : null;
  appendContextCard(
    'Transition Window Sample',
    transWinValid !== null ? `${formatCount(transWinValid)} valid` : 'Unavailable',
    `${transWin?.label || 'All Valid Transitions'}${
      (transWin?.excludedGapTransitionsInSpan || 0) > 0
        ? ` • ${transWin.excludedGapTransitionsInSpan} gap-crossing excluded`
        : ''
    }`,
  );

  const oosCandCount = typeof oos.totalCandidateRounds === 'number' ? oos.totalCandidateRounds : null;
  const oosEvalCount = typeof oos.evaluatedRounds === 'number' ? oos.evaluatedRounds : null;
  const oosSkipCount = typeof oos.skippedRounds === 'number' ? oos.skippedRounds : null;
  const oosTransEval = typeof oos.transitionEvaluatedRounds === 'number' ? oos.transitionEvaluatedRounds : null;
  const oosTransSkip = typeof oos.transitionSkippedRounds === 'number' ? oos.transitionSkippedRounds : null;

  appendContextCard(
    'Out-of-Sample Candidates',
    oosCandCount !== null ? formatCount(oosCandCount) : 'Unavailable',
    oosCandCount !== null && oosCandCount > 0
      ? `Warmup ${oos.warmupRounds} • Combined: ${formatCount(oosEvalCount)} eval, ${formatCount(oosSkipCount)} skipped${
          oosTransEval !== null ? ` • Transitions: ${formatCount(oosTransEval)} eval, ${formatCount(oosTransSkip)} skipped` : ''
        }`
      : `Needs > ${oos.warmupRounds || 10} draws for OOS validation`,
  );

  if (el.nextRoundContinuityGrid) {
    const appendContinuityCard = (label, value, sub) => {
      const card = createNode('article', 'kpi-card');
      card.appendChild(createNode('span', 'kpi-label', label));
      card.appendChild(createNode('strong', 'kpi-value', value));
      card.appendChild(createNode('span', 'kpi-sub', sub));
      el.nextRoundContinuityGrid.appendChild(card);
    };

    const schemaValid = hasValidContinuitySchema(nr);
    const snapStats = (oos.models || []).find((m) => m.modelId === 'snapshot_ranking');

    appendContinuityCard(
      'Unique Historical Draws',
      formatCount(sample.uniqueResults ?? 0),
      `${formatCount(sample.duplicateResultsIgnored ?? 0)} duplicates ignored • raw counts unchanged`,
    );
    appendContinuityCard(
      'Valid Consecutive Transitions',
      schemaValid ? formatCount(sample.totalValidTransitions) : 'Reload SW',
      schemaValid
        ? `of ${formatCount(sample.rawAdjacentPairs)} raw adjacent pairs (${formatCount(sample.excludedGapTransitionsCount)} gap-crossing excluded)`
        : 'Continuity schema missing from worker payload',
    );
    appendContinuityCard(
      'Detected Gaps / Excluded',
      schemaValid
        ? `${formatCount(sample.issueGapCount)} / ${formatCount(sample.excludedGapTransitionsCount)}`
        : formatCount(sample.issueGapCount ?? 0),
      schemaValid
        ? `${formatCount(sample.totalMissingIssuesEstimate ?? 0)} missing draw(s) spanned across timeline`
        : 'Reload extension worker to verify excluded pair count',
    );
    appendContinuityCard(
      'Per-Model OOS Eligibility',
      schemaValid ? `${formatCount(oosCandCount)} cand.` : 'Reload SW',
      schemaValid
        ? `Transitions: ${formatCount(oosTransEval)} eval, ${formatCount(oosTransSkip)} skipped (${formatCount(oos.gapSkippedTransitionRounds ?? 0)} gap) • Snaps: ${formatCount(snapStats?.evaluatedRounds ?? 0)} eval, ${formatCount(snapStats?.skippedRounds ?? 0)} no snap`
        : 'Per-model evaluated/skipped counts require schema v2',
    );
  }

  // Selected estimator model distributions
  if (el.nextRoundModelLabel) {
    el.nextRoundModelLabel.textContent = model?.label || 'Combined';
  }

  if (!model || !model.available) {
    el.nextRoundNumberChart.appendChild(
      createNode(
        'div',
        'empty-cell',
        model?.reason || 'Not enough data to compute estimates for this model.',
      ),
    );
    el.nextRoundColorBars.appendChild(
      createNode('div', 'empty-cell', model?.reason || 'No color estimates available yet.'),
    );
    el.nextRoundSizeBars.appendChild(
      createNode('div', 'empty-cell', model?.reason || 'No Big/Small estimates available yet.'),
    );
  } else {
    const maxPct = Math.max(15, ...model.numberDistribution.map((d) => d.pct));
    for (const item of model.numberDistribution) {
      const col = createNode('div', 'bar-col');
      const isTop1 = item.number === model.topNumber;
      const pctNode = createNode('span', 'bar-pct', `${item.pct.toFixed(1)}%`);
      if (isTop1) {
        pctNode.style.color = '#7dd3fc';
      }
      col.appendChild(pctNode);

      const track = createNode('div', 'bar-track');
      const fill = createNode('div', `bar-fill ${getBarColorClass(item.number)}`);
      fill.style.height = `${Math.max(2, Math.round((item.pct / maxPct) * 100))}%`;
      track.appendChild(fill);
      col.appendChild(track);

      col.appendChild(
        createNode('span', 'bar-digit', isTop1 ? `${item.number}*` : String(item.number)),
      );
      col.appendChild(
        createNode(
          'span',
          'bar-count',
          model.top3Numbers.includes(item.number) ? `Top ${model.top3Numbers.indexOf(item.number) + 1}` : 'vs 10%',
        ),
      );
      el.nextRoundNumberChart.appendChild(col);
    }

    appendHorizontalBar(
      el.nextRoundColorBars,
      'Green (1,3,5,7,9)',
      Math.round(model.colorDistribution.green),
      model.colorDistribution.green,
      50,
      'fill-green',
    );
    appendHorizontalBar(
      el.nextRoundColorBars,
      'Red (0,2,4,6,8)',
      Math.round(model.colorDistribution.red),
      model.colorDistribution.red,
      50,
      'fill-red',
    );
    appendHorizontalBar(
      el.nextRoundColorBars,
      'Violet Overlay (0 & 5)',
      Math.round(model.colorDistribution.violet),
      model.colorDistribution.violet,
      20,
      'fill-violet',
    );

    appendHorizontalBar(
      el.nextRoundSizeBars,
      'Big (5–9)',
      Math.round(model.bigSmallDistribution.Big),
      model.bigSmallDistribution.Big,
      50,
      'fill-big',
    );
    appendHorizontalBar(
      el.nextRoundSizeBars,
      'Small (0–4)',
      Math.round(model.bigSmallDistribution.Small),
      model.bigSmallDistribution.Small,
      50,
      'fill-small',
    );
  }

  // Walk-forward out-of-sample model comparison table
  const formatAccCell = (metric) => {
    if (!metric || metric.evaluatedRounds === 0) return '— (n=0)';
    return `${metric.accuracyPct.toFixed(1)}% ±${metric.standardErrorPct.toFixed(1)}% (${metric.hits}/${metric.evaluatedRounds})`;
  };

  const formatSkippedCell = (modelStats) => {
    if (typeof modelStats?.skippedRounds !== 'number') {
      return '—';
    }
    const skipped = modelStats.skippedRounds;
    if (skipped > 0) {
      const sr = modelStats.skipReasons || {};
      const parts = [];
      if (sr.missingImmediatePrev > 0) parts.push(`${sr.missingImmediatePrev} gap`);
      if (sr.insufficientValidTransitions > 0) parts.push(`${sr.insufficientValidTransitions} no trans`);
      if (sr.noPreResultSnapshot > 0) parts.push(`${sr.noPreResultSnapshot} no snap`);
      if (sr.insufficientData > 0) parts.push(`${sr.insufficientData} insuff`);
      return parts.length > 0
        ? `${formatCount(skipped)} (${parts.join(', ')})`
        : formatCount(skipped);
    }
    if (
      modelStats?.modelId === 'combined_model' &&
      (modelStats.transitionExcludedRounds || 0) > 0
    ) {
      return `0 (${formatCount(modelStats.transitionExcludedRounds)} w/o trans)`;
    }
    return '0';
  };

  for (const m of oos.models || []) {
    const tr = createNode('tr');
    if (m.modelId === uiState.nextRoundModelKey) {
      tr.className = 'row-highlight';
    }
    const modelCell = createNode('td');
    modelCell.appendChild(createNode('div', null, m.label));
    if (m.eligibilityRule) {
      modelCell.appendChild(createNode('div', 'kpi-sub', m.eligibilityRule));
    }
    tr.appendChild(modelCell);
    const eligibleVal =
      typeof m.eligibleCandidateRounds === 'number'
        ? formatCount(m.eligibleCandidateRounds)
        : typeof oos.totalCandidateRounds === 'number'
          ? formatCount(oos.totalCandidateRounds)
          : '—';
    tr.appendChild(createNode('td', 'mono', eligibleVal));
    tr.appendChild(createNode('td', 'mono', formatCount(m.evaluatedRounds)));
    tr.appendChild(createNode('td', 'mono', formatSkippedCell(m)));
    tr.appendChild(createNode('td', 'mono', formatAccCell(m.numberTop1)));
    tr.appendChild(createNode('td', 'mono', formatAccCell(m.numberTop3)));
    tr.appendChild(createNode('td', 'mono', formatAccCell(m.colorPrimary)));
    tr.appendChild(createNode('td', 'mono', formatAccCell(m.bigSmall)));
    tr.appendChild(
      createNode('td', 'mono', m.violetBrierScore !== null ? m.violetBrierScore.toFixed(4) : '—'),
    );
    el.nextRoundOosTbody.appendChild(tr);
  }

  // Transition window labels
  const winLabel = transWin?.label || 'All Valid Transitions';
  if (el.colorMatrixWindowLabel) el.colorMatrixWindowLabel.textContent = winLabel;
  if (el.sizeMatrixWindowLabel) el.sizeMatrixWindowLabel.textContent = winLabel;
  if (el.numberMatrixWindowLabel) el.numberMatrixWindowLabel.textContent = winLabel;

  // Color Transition Matrix (Primary Green/Red partition + distinct Violet Overlay row)
  const colorRowLabels = {
    green: 'GREEN Primary (1,3,5,7,9)',
    red: 'RED Primary (0,2,4,6,8)',
    violet: 'VIOLET Overlay (0 & 5 subset)',
  };
  for (const cKey of ['green', 'red', 'violet']) {
    const row = transWin?.colorMatrix?.rows?.[cKey];
    if (!row) continue;
    const tr = createNode('tr');
    const isHighlighted =
      prev &&
      ((cKey === prev.primaryColor) || (cKey === 'violet' && prev.hasViolet));
    const classes = [];
    if (isHighlighted) classes.push('row-highlight');
    if (cKey === 'violet') classes.push('row-overlay-separator');
    if (classes.length > 0) {
      tr.className = classes.join(' ');
    }
    tr.appendChild(createNode('td', null, colorRowLabels[cKey] || cKey.toUpperCase()));
    tr.appendChild(createNode('td', 'mono', String(row.rowTotal)));
    tr.appendChild(createNode('td', 'mono', `${row.toGreenCount} (${row.toGreenPct.toFixed(1)}%)`));
    tr.appendChild(createNode('td', 'mono', `${row.toRedCount} (${row.toRedPct.toFixed(1)}%)`));
    tr.appendChild(createNode('td', 'mono', `${row.toVioletCount} (${row.toVioletPct.toFixed(1)}%)`));
    el.colorTransitionTbody.appendChild(tr);
  }

  if (el.colorMatrixSummary && transWin?.colorMatrix) {
    const ps = transWin.colorMatrix.primarySummary;
    const vs = transWin.colorMatrix.violetOverlaySummary;
    if (ps && vs) {
      el.colorMatrixSummary.textContent =
        `Primary partition: Green (${ps.greenSourceCount}) + Red (${ps.redSourceCount}) = ${ps.totalPrimaryTransitions} valid transitions (100% exclusive) • ` +
        `Violet overlay (0 & 5): ${vs.sourceVioletCount} source (${vs.sourceVioletRatePct.toFixed(1)}%), ${vs.targetVioletCount} next (${vs.targetVioletRatePct.toFixed(1)}%), tracked non-exclusively.`;
    }
  }

  // 2x2 Big/Small Transition Matrix
  for (const sKey of ['Big', 'Small']) {
    const row = transWin?.bigSmallMatrix?.rows?.[sKey];
    if (!row) continue;
    const tr = createNode('tr');
    if (prev && prev.size === sKey) {
      tr.className = 'row-highlight';
    }
    tr.appendChild(createNode('td', null, sKey));
    tr.appendChild(createNode('td', 'mono', String(row.rowTotal)));
    tr.appendChild(createNode('td', 'mono', `${row.toBigCount} (${row.toBigPct.toFixed(1)}%)`));
    tr.appendChild(createNode('td', 'mono', `${row.toSmallCount} (${row.toSmallPct.toFixed(1)}%)`));
    el.sizeTransitionTbody.appendChild(tr);
  }

  // 10x10 Number Transition Matrix
  for (const row of transWin?.numberMatrix?.rows || []) {
    const tr = createNode('tr');
    if (prev && prev.number === row.prevNumber) {
      tr.className = 'row-highlight';
    }
    tr.appendChild(createNode('td', 'mono', `Prev ${row.prevNumber}`));
    tr.appendChild(createNode('td', 'mono', String(row.rowTotal)));
    for (const cell of row.cells) {
      const text = cell.count > 0 ? `${cell.count} (${Math.round(cell.pct)}%)` : '0';
      tr.appendChild(
        createNode('td', `mono ${cell.count > 0 ? 'cell-nonzero' : 'cell-zero'}`, text),
      );
    }
    el.numberTransitionTbody.appendChild(tr);
  }
}

function renderArchiveSection() {
  if (!el.archiveHealthPrimaryGrid || !el.archiveHealthSecondaryGrid) {
    return;
  }

  clearNode(el.archiveHealthPrimaryGrid);
  clearNode(el.archiveHealthSecondaryGrid);

  const arch = uiState.payload?.archiveStatus;
  if (!arch || typeof arch !== 'object') {
    if (el.archiveStatusBadge) {
      el.archiveStatusBadge.textContent = uiState.nextRoundWorkerStale
        ? 'Archive Sync Pending (reload extension)'
        : 'Archive Initializing';
      el.archiveStatusBadge.className = 'chip chip-warn';
    }
    if (el.archiveDbVersionBadge) {
      el.archiveDbVersionBadge.textContent = 'DB v1';
    }
    if (el.archiveWarningBanner) {
      el.archiveWarningBanner.textContent = uiState.nextRoundWorkerStale
        ? 'Archive status unavailable from outdated background service worker. Reload WinGo Analytics on chrome://extensions to enable IndexedDB archival.'
        : 'Waiting for archive health telemetry from background worker.';
      el.archiveWarningBanner.classList.remove('hidden');
    }
    return;
  }

  if (el.archiveDbVersionBadge) {
    el.archiveDbVersionBadge.textContent = `${arch.databaseName || 'wingo_analytics_archive'} v${arch.databaseVersion || 1}`;
  }
  if (el.archiveStatusBadge) {
    el.archiveStatusBadge.textContent = arch.status || 'Archive Initializing';
    const toneClass =
      arch.statusTone === 'ok'
        ? 'chip-ok'
        : arch.statusTone === 'warn'
          ? 'chip-warn'
          : arch.statusTone === 'miss'
            ? 'chip-miss'
            : 'chip-blue';
    el.archiveStatusBadge.className = `chip ${toneClass}`;
  }

  const warnings = [];
  if (!arch.available) {
    warnings.push(
      `IndexedDB archive unavailable (${arch.lastError?.message || 'storage restricted'}). Existing local capture continues within the 500-snapshot limit.`,
    );
  }
  if (arch.lastError?.message && arch.available) {
    warnings.push(
      arch.isQuotaError
        ? `IndexedDB quota limit reached: ${arch.lastError.message}`
        : `Archival error (${arch.lastError.stage || 'archive'}): ${arch.lastError.message}`,
    );
  }
  if (arch.recoverableNote) {
    warnings.push(arch.recoverableNote);
  }

  if (el.archiveWarningBanner) {
    if (warnings.length > 0) {
      el.archiveWarningBanner.textContent = warnings.join(' • ');
      el.archiveWarningBanner.classList.remove('hidden');
    } else {
      el.archiveWarningBanner.classList.add('hidden');
    }
  }

  const appendArchiveCard = (container, label, value, sub) => {
    const card = createNode('article', 'kpi-card');
    card.appendChild(createNode('span', 'kpi-label', label));
    card.appendChild(createNode('strong', 'kpi-value', value));
    card.appendChild(createNode('span', 'kpi-sub', sub));
    container.appendChild(card);
  };

  appendArchiveCard(
    el.archiveHealthPrimaryGrid,
    'Raw Snapshots / Capacity',
    `${formatCount(arch.rawSnapshotsStored)} / ${formatCount(arch.rawSnapshotCapacity || 500)}`,
    'Operational chrome.storage.local cap (prunes oldest after archival)',
  );
  appendArchiveCard(
    el.archiveHealthPrimaryGrid,
    'Total Historical Results',
    formatCount(arch.uniqueHistoricalDrawsCount),
    `Operational raw count: ${formatCount(arch.rawCapturedResultsCount)} • unique deduplicated draws`,
  );
  appendArchiveCard(
    el.archiveHealthPrimaryGrid,
    'Total Unique Archived Rounds',
    formatCount(arch.totalUniqueArchivedRounds),
    `${formatCount(arch.fullyArchivedRounds)} complete + ${formatCount(arch.incompleteRounds)} incomplete`,
  );
  appendArchiveCard(
    el.archiveHealthPrimaryGrid,
    'Archived Eligible Snapshots',
    formatCount(arch.totalArchivedEligibleSnapshots),
    'Pre-result verified snapshots preserved in IndexedDB',
  );

  const reasonEntries = Object.entries(arch.incompleteReasonCounts || {});
  const reasonText =
    reasonEntries.length > 0
      ? reasonEntries.map(([r, c]) => `${r.replace(/^incomplete_/, '')}: ${c}`).join(', ')
      : 'All archived rounds have eligible pre-result snapshots';

  appendArchiveCard(
    el.archiveHealthSecondaryGrid,
    'Fully Archived Rounds',
    formatCount(arch.fullyArchivedRounds),
    `Live 500-cap window matches: ${formatCount(arch.rawMatchedIssuesCount)} (archive retains evicted issues)`,
  );
  appendArchiveCard(
    el.archiveHealthSecondaryGrid,
    'Incomplete Rounds',
    formatCount(arch.incompleteRounds),
    reasonText,
  );
  appendArchiveCard(
    el.archiveHealthSecondaryGrid,
    'Duplicates / Rejected Audited',
    `${formatCount(arch.duplicateRecordsIgnored)} / ${formatCount(arch.rejectedSnapshotsCount)}`,
    `Duplicates ignored • ineligible/post-result snapshots rejected`,
  );
  appendArchiveCard(
    el.archiveHealthSecondaryGrid,
    'Last Successful Archival',
    arch.lastSuccessfulArchivalAt ? formatTime(arch.lastSuccessfulArchivalAt) : 'Not run yet',
    `Migration: ${arch.migrationStatus || 'not_started'} • Archive DB v${arch.schemaVersion || 1}`,
  );
}

function appendPaperCard(container, label, value, sub) {
  if (!container) return;
  const card = createNode('article', 'kpi-card');
  card.appendChild(createNode('span', 'kpi-label', label));
  card.appendChild(createNode('strong', 'kpi-value', value));
  card.appendChild(createNode('span', 'kpi-sub', sub));
  container.appendChild(card);
}

function formatPaperMetricRate(metric) {
  if (!metric || !Number.isFinite(metric.pct)) return '—';
  const sign = metric.deltaPct > 0 ? '+' : '';
  return `${metric.pct.toFixed(1)}% (${sign}${metric.deltaPct.toFixed(1)}%)`;
}

function formatPaperScore(val, decimals = 3) {
  return Number.isFinite(Number(val)) ? Number(val).toFixed(decimals) : '—';
}

function syncPaperModelVersionOptions(availableVersions = []) {
  if (!el.paperModelVersionSelect) return;
  const previous = uiState.paperModelVersionFilter || 'all';
  clearNode(el.paperModelVersionSelect);
  const allOpt = createNode('option', null, 'All Versions');
  allOpt.value = 'all';
  el.paperModelVersionSelect.appendChild(allOpt);
  for (const ver of availableVersions) {
    if (!ver) continue;
    const opt = createNode('option', null, ver);
    opt.value = ver;
    el.paperModelVersionSelect.appendChild(opt);
  }
  const hasPrev =
    previous === 'all' || (Array.isArray(availableVersions) && availableVersions.includes(previous));
  uiState.paperModelVersionFilter = hasPrev ? previous : 'all';
  el.paperModelVersionSelect.value = uiState.paperModelVersionFilter;
}

function renderPaperPendingBlock(pending) {
  if (!el.paperPendingBody || !el.paperPendingEmpty) return;
  clearNode(el.paperPendingMetaGrid);
  clearNode(el.paperPendingNumberChart);
  clearNode(el.paperPendingColorBars);
  clearNode(el.paperPendingSizeBars);
  clearNode(el.paperPendingEstimatorsTbody);

  if (!pending) {
    el.paperPendingEmpty.classList.remove('hidden');
    el.paperPendingBody.classList.add('hidden');
    return;
  }

  el.paperPendingEmpty.classList.add('hidden');
  el.paperPendingBody.classList.remove('hidden');

  const causal = pending.causalWindowSummary || {};
  appendPaperCard(
    el.paperPendingMetaGrid,
    'Target Issue',
    pending.targetIssueNumber || 'N/A',
    `Policy: ${pending.predictionPolicyVersion || 'N/A'} • Version: ${pending.modelVersion || 'N/A'}`,
  );
  appendPaperCard(
    el.paperPendingMetaGrid,
    'Snapshot / Generated At',
    formatTime(pending.predictionGeneratedAt),
    `Snapshot: ${formatTime(pending.snapshotCapturedAt)}${pending.snapshotEndTime ? ` • Ends ${pending.snapshotEndTime}` : ''}`,
  );
  appendPaperCard(
    el.paperPendingMetaGrid,
    'Causal History Slice',
    `${formatCount(causal.totalHistoricalResultsUsed)} draws`,
    causal.latestCausalIssueNumber
      ? `Latest causal #${causal.latestCausalIssueNumber} (${causal.latestCausalNumber})`
      : 'No prior settled draws',
  );
  appendPaperCard(
    el.paperPendingMetaGrid,
    'Transition Continuity',
    causal.transitionContinuityExact ? 'Exact Consecutive' : 'Gap Excluded',
    causal.issueGapReason || `${formatCount(causal.validTransitionsCount)} valid transition pairs`,
  );

  const estMap = pending.estimators || {};
  const headline = estMap.combined_model || estMap.snapshot_ranking || estMap.historical_frequency;
  if (headline && Array.isArray(headline.numberProbs) && headline.numberProbs.length === 10) {
    const pcts = headline.numberProbs.map((p) => Number(p) * 100);
    const maxPct = Math.max(10, ...pcts);
    for (let digit = 0; digit < 10; digit += 1) {
      const pct = pcts[digit];
      const isTop1 = headline.topNumber === digit;
      const top3Idx = Array.isArray(headline.top3Numbers) ? headline.top3Numbers.indexOf(digit) : -1;
      const col = createNode('div', 'bar-col');
      col.appendChild(createNode('span', 'bar-pct', `${pct.toFixed(1)}%`));
      const track = createNode('div', 'bar-track');
      const fill = createNode('div', `bar-fill ${getBarColorClass(digit)}`);
      fill.style.height = `${Math.max(2, Math.round((pct / maxPct) * 100))}%`;
      track.appendChild(fill);
      col.appendChild(track);
      col.appendChild(createNode('span', 'bar-digit', isTop1 ? `${digit}*` : String(digit)));
      col.appendChild(createNode('span', 'bar-count', top3Idx >= 0 ? `Top ${top3Idx + 1}` : 'vs 10%'));
      el.paperPendingNumberChart.appendChild(col);
    }

    const cp = headline.colorProbs || {};
    const greenPct = (Number(cp.green) || 0) * 100;
    const redPct = (Number(cp.red) || 0) * 100;
    const violetPct = (Number(cp.violet) || 0) * 100;
    appendHorizontalBar(el.paperPendingColorBars, 'Green (1,3,5,7,9)', Math.round(greenPct), greenPct, 50, 'fill-green');
    appendHorizontalBar(el.paperPendingColorBars, 'Red (0,2,4,6,8)', Math.round(redPct), redPct, 50, 'fill-red');
    appendHorizontalBar(el.paperPendingColorBars, 'Violet Overlay (0 & 5)', Math.round(violetPct), violetPct, 20, 'fill-violet');

    const sp = headline.sizeProbs || {};
    const bigPct = (Number(sp.Big) || 0) * 100;
    const smallPct = (Number(sp.Small) || 0) * 100;
    appendHorizontalBar(el.paperPendingSizeBars, 'Big (5–9)', Math.round(bigPct), bigPct, 50, 'fill-big');
    appendHorizontalBar(el.paperPendingSizeBars, 'Small (0–4)', Math.round(smallPct), smallPct, 50, 'fill-small');
  }

  for (const modelKey of Object.keys(estMap)) {
    const est = estMap[modelKey];
    if (!est) continue;
    const tr = createNode('tr', modelKey === 'combined_model' ? 'row-highlight' : null);
    tr.appendChild(createNode('td', null, est.label || modelKey));
    const statusChip = createNode(
      'span',
      `chip ${est.available ? 'chip-ok' : 'chip-warn'}`,
      est.available ? 'Active' : `Skipped (${est.reason || 'unavailable'})`,
    );
    const tdStatus = createNode('td');
    tdStatus.appendChild(statusChip);
    tr.appendChild(tdStatus);
    tr.appendChild(createNode('td', 'mono', est.available && est.topNumber !== null ? String(est.topNumber) : '—'));
    tr.appendChild(
      createNode('td', 'mono', est.available && Array.isArray(est.top3Numbers) ? est.top3Numbers.join(', ') : '—'),
    );
    tr.appendChild(
      createNode(
        'td',
        null,
        est.available && est.colorProbs
          ? `${est.topPrimaryColor} (${(Math.max(est.colorProbs.green, est.colorProbs.red) * 100).toFixed(1)}%)`
          : '—',
      ),
    );
    tr.appendChild(
      createNode('td', 'mono', est.available && est.colorProbs ? `${(est.colorProbs.violet * 100).toFixed(1)}%` : '—'),
    );
    tr.appendChild(
      createNode(
        'td',
        null,
        est.available && est.sizeProbs
          ? `${est.topSize} (${(Math.max(est.sizeProbs.Big, est.sizeProbs.Small) * 100).toFixed(1)}%)`
          : '—',
      ),
    );
    el.paperPendingEstimatorsTbody.appendChild(tr);
  }
}

function renderPaperTestingHistory(paper) {
  if (!el.paperHistoryTbody) return;
  clearNode(el.paperHistoryTbody);

  const rows = Array.isArray(paper?.history) ? paper.history : [];
  const statusFilter = uiState.paperHistoryFilter || 'all';
  const versionFilter = uiState.paperModelVersionFilter || 'all';

  const filtered = rows.filter((row) => {
    if (statusFilter !== 'all' && row.filterGroup !== statusFilter) {
      return false;
    }
    if (versionFilter !== 'all' && row.modelVersion !== versionFilter) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    const tr = createNode('tr');
    const td = createNode('td', 'empty-cell', 'No prediction history entries match the active filter.');
    td.colSpan = 7;
    tr.appendChild(td);
    el.paperHistoryTbody.appendChild(tr);
    return;
  }

  for (const row of filtered) {
    const tr = createNode('tr', row.status === 'pending' ? 'row-highlight' : null);
    tr.appendChild(createNode('td', 'mono', row.issueNumber || 'N/A'));

    const tdStatus = createNode('td');
    const statusChipClass =
      row.status === 'evaluated'
        ? 'chip-ok'
        : row.status === 'pending'
          ? 'chip-blue'
          : row.status === 'invalid_prediction'
            ? 'chip-miss'
            : 'chip-warn';
    const chip = createNode('span', `chip ${statusChipClass}`, row.status);
    chip.title = row.statusReason || '';
    tdStatus.appendChild(chip);
    tr.appendChild(tdStatus);

    tr.appendChild(
      createNode(
        'td',
        'mono',
        row.predicted
          ? `${row.predicted.topNumber ?? '—'} / [${(row.predicted.top3Numbers || []).join(', ')}]`
          : '—',
      ),
    );
    tr.appendChild(
      createNode(
        'td',
        null,
        row.predicted
          ? `${row.predicted.topPrimaryColor || '—'} (V ${row.predicted.violetPct ?? 0}%) • ${row.predicted.topSize || '—'}`
          : '—',
      ),
    );
    tr.appendChild(
      createNode(
        'td',
        null,
        row.actual
          ? `${row.actual.number} (${row.actual.colorText}, ${row.actual.size})`
          : 'Awaiting draw',
      ),
    );

    const out = row.outcomes;
    tr.appendChild(
      createNode(
        'td',
        'mono',
        out
          ? `${out.numberTop1Hit ? 'T1:Y' : 'T1:N'} ${out.numberTop3Hit ? 'T3:Y' : 'T3:N'} ${out.colorPrimaryHit ? 'C:Y' : 'C:N'} ${out.bigSmallHit ? 'BS:Y' : 'BS:N'}`
          : '—',
      ),
    );
    tr.appendChild(
      createNode(
        'td',
        null,
        `${row.modelVersion || '—'} • ${formatTime(row.predictionGeneratedAt || row.evaluatedAt || row.resultCapturedAt)}`,
      ),
    );
    el.paperHistoryTbody.appendChild(tr);
  }
}

function renderPaperTestingSection() {
  const paper = uiState.payload?.paperTesting;
  if (!el.paperOverviewGrid) return;

  clearNode(el.paperOverviewGrid);
  clearNode(el.paperModelComparisonTbody);
  clearNode(el.paperReliabilityGrid);
  clearNode(el.paperPeriodSplitsTbody);

  if (!paper || !paper.available) {
    renderPaperPendingBlock(null);
    syncPaperModelVersionOptions([]);
    renderPaperTestingHistory(null);
    if (el.paperLiveStatusBadge) {
      el.paperLiveStatusBadge.textContent = 'Unavailable';
      el.paperLiveStatusBadge.className = 'chip chip-warn';
    }
    return;
  }

  const ov = paper.overview || {};
  const rel = paper.reliability || {};

  if (el.paperModelVersionBadge) {
    el.paperModelVersionBadge.textContent = ov.modelVersion || 'wingo-paper-v1';
  }
  if (el.paperPolicyVersionBadge) {
    el.paperPolicyVersionBadge.textContent = ov.predictionPolicyVersion || 'first-eligible-snapshot-v1';
  }
  if (el.paperLiveStatusBadge) {
    if (paper.pendingPrediction) {
      el.paperLiveStatusBadge.textContent = `Pending #${paper.pendingPrediction.targetIssueNumber}`;
      el.paperLiveStatusBadge.className = 'chip chip-ok';
    } else if (paper.monitoringActive) {
      el.paperLiveStatusBadge.textContent = 'Monitoring Live';
      el.paperLiveStatusBadge.className = 'chip chip-blue';
    } else {
      el.paperLiveStatusBadge.textContent = 'Standby';
      el.paperLiveStatusBadge.className = 'chip';
    }
  }

  if (el.paperReliabilityBanner) {
    if (rel.warningMessage || rel.overfittingDisclaimer) {
      el.paperReliabilityBanner.textContent = `${rel.warningMessage || ''} ${rel.overfittingDisclaimer || ''}`.trim();
      el.paperReliabilityBanner.classList.remove('hidden');
      el.paperReliabilityBanner.className = rel.smallSampleWarning
        ? 'integrity-banner warning'
        : 'integrity-banner';
    } else {
      el.paperReliabilityBanner.classList.add('hidden');
    }
  }

  // B. Paper Test Overview KPIs
  appendPaperCard(
    el.paperOverviewGrid,
    'Predictions Generated',
    formatCount(ov.totalPredictionsGenerated),
    ov.firstPredictionAt
      ? `First: ${formatTime(ov.firstPredictionAt)} • Latest: ${formatTime(ov.latestPredictionAt)}`
      : 'Waiting for first eligible pre-result snapshot',
  );
  appendPaperCard(
    el.paperOverviewGrid,
    'Total Evaluated',
    formatCount(ov.totalEvaluated),
    `${formatCount(ov.totalSettledIssues)} settled live issues • Last eval: ${formatTime(ov.lastEvaluationAt)}`,
  );
  appendPaperCard(
    el.paperOverviewGrid,
    'Total Pending',
    formatCount(ov.totalPending),
    paper.pendingPrediction
      ? `Locked issue #${paper.pendingPrediction.targetIssueNumber}`
      : 'No open pending issue',
  );
  appendPaperCard(
    el.paperOverviewGrid,
    'Missed / Coverage',
    `${formatCount(ov.totalMissed)} / ${formatPct(ov.coveragePct)}`,
    `No-pred: ${formatCount(ov.totalNoPrediction)} • No-snap: ${formatCount(ov.totalWithoutEligibleSnapshot)} • Invalid: ${formatCount(ov.totalInvalid)}`,
  );

  // A. Pending prediction
  renderPaperPendingBlock(paper.pendingPrediction);

  // C. Model comparison table
  const models = Array.isArray(paper.modelPerformance) ? paper.modelPerformance : [];
  if (models.length === 0) {
    const tr = createNode('tr');
    const td = createNode('td', 'empty-cell', 'No model statistics recorded yet.');
    td.colSpan = 11;
    tr.appendChild(td);
    el.paperModelComparisonTbody.appendChild(tr);
  } else {
    for (const m of models) {
      const tr = createNode('tr', m.modelId === 'combined_model' ? 'row-highlight' : null);
      tr.appendChild(createNode('td', null, m.label || m.modelId));
      tr.appendChild(createNode('td', 'mono', formatCount(m.predictionsGenerated)));
      tr.appendChild(createNode('td', 'mono', formatCount(m.evaluatedRounds)));
      tr.appendChild(createNode('td', 'mono', formatCount(m.skippedRounds)));
      tr.appendChild(createNode('td', 'mono', formatPaperMetricRate(m.numberTop1)));
      tr.appendChild(createNode('td', 'mono', formatPaperMetricRate(m.numberTop3)));
      tr.appendChild(createNode('td', 'mono', formatPaperMetricRate(m.colorPrimary)));
      tr.appendChild(createNode('td', 'mono', formatPaperMetricRate(m.bigSmall)));
      tr.appendChild(createNode('td', 'mono', formatPaperScore(m.meanNumberBrier, 3)));
      tr.appendChild(createNode('td', 'mono', formatPaperScore(m.meanNumberLogLoss, 3)));
      tr.appendChild(createNode('td', 'mono', formatPaperScore(m.meanVioletBrier, 3)));
      el.paperModelComparisonTbody.appendChild(tr);
    }
  }

  // D. Prediction History
  syncPaperModelVersionOptions(paper.availableModelVersions || []);
  renderPaperTestingHistory(paper);

  // E. Reliability cards & chronological split table
  const cs = rel.combinedStats || {};
  const t1 = cs.numberTop1 || {};
  const t3 = cs.numberTop3 || {};
  appendPaperCard(
    el.paperReliabilityGrid,
    'Combined Top-1 & 95% CI',
    Number.isFinite(t1.pct) ? `${t1.pct.toFixed(1)}%` : '—',
    Number.isFinite(t1.ci95LowerPct)
      ? `95% CI [${t1.ci95LowerPct.toFixed(1)}%, ${t1.ci95UpperPct.toFixed(1)}%] • SE ±${t1.sePct.toFixed(1)}%`
      : 'Requires >= 1 evaluated live prediction',
  );
  appendPaperCard(
    el.paperReliabilityGrid,
    'Combined Top-3 & 95% CI',
    Number.isFinite(t3.pct) ? `${t3.pct.toFixed(1)}%` : '—',
    Number.isFinite(t3.ci95LowerPct)
      ? `95% CI [${t3.ci95LowerPct.toFixed(1)}%, ${t3.ci95UpperPct.toFixed(1)}%] • SE ±${t3.sePct.toFixed(1)}%`
      : 'Requires >= 1 evaluated live prediction',
  );
  appendPaperCard(
    el.paperReliabilityGrid,
    'Probabilistic Loss (Num)',
    cs.meanNumberBrier !== null && cs.meanNumberBrier !== undefined
      ? `${formatPaperScore(cs.meanNumberBrier, 3)} / ${formatPaperScore(cs.meanNumberLogLoss, 3)}`
      : '—',
    'Brier (uniform 0.900) / Log Loss (uniform 2.303)',
  );
  appendPaperCard(
    el.paperReliabilityGrid,
    'Sample Reliability Tier',
    String(rel.reliabilityLevel || 'insufficient').toUpperCase(),
    `${formatCount(rel.totalEvaluated)} evaluated • ${formatPct(rel.coveragePct)} live coverage${ov.lastError ? ` • Err: ${ov.lastError}` : ''}`,
  );

  const splits = Array.isArray(rel.chronologicalSplits) ? rel.chronologicalSplits : [];
  if (splits.length === 0) {
    const tr = createNode('tr');
    const td = createNode('td', 'empty-cell', 'Chronological stability breakdown activates once >= 4 live predictions are evaluated.');
    td.colSpan = 9;
    tr.appendChild(td);
    el.paperPeriodSplitsTbody.appendChild(tr);
  } else {
    for (const s of splits) {
      const tr = createNode('tr');
      tr.appendChild(createNode('td', null, s.label));
      tr.appendChild(createNode('td', 'mono', `${s.issueStart || '—'} → ${s.issueEnd || '—'}`));
      tr.appendChild(createNode('td', 'mono', formatCount(s.evaluatedCount)));
      tr.appendChild(createNode('td', 'mono', Number.isFinite(s.combinedTop1Pct) ? `${s.combinedTop1Pct.toFixed(1)}%` : '—'));
      tr.appendChild(createNode('td', 'mono', Number.isFinite(s.combinedTop3Pct) ? `${s.combinedTop3Pct.toFixed(1)}%` : '—'));
      tr.appendChild(createNode('td', 'mono', Number.isFinite(s.combinedColorPct) ? `${s.combinedColorPct.toFixed(1)}%` : '—'));
      tr.appendChild(createNode('td', 'mono', Number.isFinite(s.combinedBigSmallPct) ? `${s.combinedBigSmallPct.toFixed(1)}%` : '—'));
      tr.appendChild(createNode('td', 'mono', formatPaperScore(s.combinedNumberBrier, 3)));
      tr.appendChild(createNode('td', 'mono', formatPaperScore(s.combinedNumberLogLoss, 3)));
      el.paperPeriodSplitsTbody.appendChild(tr);
    }
  }
}

function renderAll() {
  renderOverviewAndWarnings();
  renderNumberSection();
  renderColorAndSizeSections();
  renderRankingAndBacktest();
  renderNextRoundSection();
  renderArchiveSection();
  renderPaperTestingSection();
}

function hasValidContinuitySchema(nr) {
  if (!nr || typeof nr !== 'object') {
    return false;
  }
  if (nr.continuitySchemaVersion !== NEXT_ROUND_CONTINUITY_SCHEMA_VERSION) {
    return false;
  }
  const s = nr.sample;
  const oos = nr.outOfSampleBacktest;
  if (!s || !oos) {
    return false;
  }
  if (
    typeof s.rawAdjacentPairs !== 'number' ||
    typeof s.totalValidTransitions !== 'number' ||
    typeof s.excludedGapTransitionsCount !== 'number' ||
    typeof oos.totalCandidateRounds !== 'number' ||
    typeof oos.transitionEvaluatedRounds !== 'number' ||
    typeof oos.transitionSkippedRounds !== 'number' ||
    !Array.isArray(oos.models) ||
    !oos.models.every(
      (m) => typeof m.skippedRounds === 'number' && typeof m.eligibleCandidateRounds === 'number',
    )
  ) {
    return false;
  }
  return true;
}

async function computeNextRoundDirectFromStorage(windowSize) {
  if (!globalThis.chrome?.storage?.local?.get) {
    return null;
  }
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.RESULTS,
    STORAGE_KEYS.SNAPSHOTS,
    STORAGE_KEYS.MATCHES,
  ]);
  const results = Array.isArray(stored?.[STORAGE_KEYS.RESULTS]?.[TARGET_GAME_CODE])
    ? stored[STORAGE_KEYS.RESULTS][TARGET_GAME_CODE]
    : [];
  const snapshots = Array.isArray(stored?.[STORAGE_KEYS.SNAPSHOTS]?.[TARGET_GAME_CODE])
    ? stored[STORAGE_KEYS.SNAPSHOTS][TARGET_GAME_CODE]
    : [];
  const matchedIssues = Array.isArray(stored?.[STORAGE_KEYS.MATCHES]?.[TARGET_GAME_CODE])
    ? stored[STORAGE_KEYS.MATCHES][TARGET_GAME_CODE]
    : [];
  if (results.length === 0 && snapshots.length === 0 && matchedIssues.length === 0) {
    return null;
  }
  return computeNextRoundAnalysis(
    { results, snapshots, matchedIssues },
    { recentWindowSize: windowSize },
  );
}

/**
 * Validates the Next Round payload against continuity schema v2. If the dashboard payload omits
 * nextRound, queries GET_NEXT_ROUND_ANALYSIS. If Chrome's SW cache still returns an outdated schema,
 * safely recomputes read-only from chrome.storage.local and flags nextRoundWorkerStale.
 */
async function resolveValidNextRoundPayload(
  candidateNextRound,
  windowSize,
  forceRecalculate,
  alreadyQueriedDedicatedHandler = false,
) {
  if (hasValidContinuitySchema(candidateNextRound)) {
    return { ok: true, nextRound: candidateNextRound, staleWorker: false };
  }

  let workerNextRound =
    candidateNextRound && typeof candidateNextRound === 'object' ? candidateNextRound : null;
  let workerError = null;

  if (!alreadyQueriedDedicatedHandler) {
    try {
      const nrResponse = await chrome.runtime.sendMessage({
        type: forceRecalculate
          ? MESSAGE_TYPES.RECALCULATE_NEXT_ROUND_ANALYSIS
          : MESSAGE_TYPES.GET_NEXT_ROUND_ANALYSIS,
        windowSize,
      });
      if (nrResponse?.ok && hasValidContinuitySchema(nrResponse.nextRound)) {
        return { ok: true, nextRound: nrResponse.nextRound, staleWorker: false };
      }
      if (nrResponse?.ok && nrResponse.nextRound) {
        workerNextRound = nrResponse.nextRound;
      } else {
        workerError =
          nrResponse?.error ||
          'Service worker did not handle GET_NEXT_ROUND_ANALYSIS (reload extension on chrome://extensions).';
        console.error('[WinGo Analytics][dashboard] Next Round fetch failed:', nrResponse);
      }
    } catch (nrError) {
      workerError = nrError?.message || 'Next Round message request failed.';
      console.error('[WinGo Analytics][dashboard] GET_NEXT_ROUND_ANALYSIS error:', nrError);
    }
  }

  // Only perform direct read-only storage fallback if a reachable worker returned a legacy schema.
  if (workerNextRound) {
    try {
      const directNr = await computeNextRoundDirectFromStorage(windowSize);
      if (hasValidContinuitySchema(directNr)) {
        console.warn(
          '[WinGo Analytics][dashboard] Outdated background worker schema detected; using read-only storage fallback until extension reload.',
        );
        return { ok: true, nextRound: directNr, staleWorker: true };
      }
    } catch (storageErr) {
      console.error('[WinGo Analytics][dashboard] Direct storage fallback error:', storageErr);
    }
    return {
      ok: false,
      error:
        'Background worker returned legacy continuity schema; click Reload on WinGo Analytics in chrome://extensions.',
    };
  }

  return {
    ok: false,
    error:
      workerError ||
      'Service worker did not return a valid nextRound payload (reload extension on chrome://extensions).',
  };
}

let liveStorageRefreshTimer = null;
let isDashboardFetchInFlight = false;
let queuedDashboardForce = null;

async function fetchDashboardData(forceRecalculate = false) {
  if (isDashboardFetchInFlight) {
    queuedDashboardForce = Boolean(queuedDashboardForce || forceRecalculate);
    return;
  }
  if (forceRecalculate && liveStorageRefreshTimer !== null) {
    clearTimeout(liveStorageRefreshTimer);
    liveStorageRefreshTimer = null;
  }

  isDashboardFetchInFlight = true;
  el.recalculateBtn.disabled = true;
  el.overviewStatusPill.textContent = forceRecalculate ? 'Recalculating...' : 'Loading analytics...';
  uiState.nextRoundStatus = 'loading';
  uiState.nextRoundError = null;
  uiState.nextRoundWorkerStale = false;
  if (el.nextRoundLiveBadge) {
    el.nextRoundLiveBadge.textContent = 'Loading analysis...';
    el.nextRoundLiveBadge.className = 'chip chip-blue';
  }

  const windowSize =
    uiState.nextRoundWindowKey === 'all' ? null : Number(uiState.nextRoundWindowKey);
  try {
    const response = await chrome.runtime.sendMessage({
      type: forceRecalculate ? MESSAGE_TYPES.RECALCULATE_ANALYTICS : MESSAGE_TYPES.GET_ANALYTICS_DASHBOARD,
      windowSize,
    });
    if (!response || !response.ok) {
      const errMsg = response?.error || 'Failed to load analytics from service worker.';
      console.error('[WinGo Analytics][dashboard] GET_ANALYTICS_DASHBOARD failed:', response);
      el.overviewStatusPill.textContent = errMsg;
      el.overviewStatusPill.className = 'chip chip-miss';
      uiState.nextRoundStatus = 'error';
      uiState.nextRoundError = errMsg;
      renderNextRoundSection();
      return;
    }

    uiState.payload = response;

    const resolved = await resolveValidNextRoundPayload(
      response.nextRound,
      windowSize,
      forceRecalculate,
      false,
    );
    if (resolved.ok) {
      uiState.payload.nextRound = resolved.nextRound;
      uiState.nextRoundStatus = 'ready';
      uiState.nextRoundError = null;
      uiState.nextRoundWorkerStale = Boolean(resolved.staleWorker);
    } else {
      delete uiState.payload.nextRound;
      uiState.nextRoundStatus = 'error';
      uiState.nextRoundError = resolved.error;
      uiState.nextRoundWorkerStale = false;
    }

    renderAll();
  } catch (error) {
    const errMsg = error?.message || 'Service worker unreachable';
    console.error('[WinGo Analytics][dashboard] Runtime messaging error:', error);
    el.overviewStatusPill.textContent = errMsg;
    el.overviewStatusPill.className = 'chip chip-miss';
    uiState.nextRoundStatus = 'error';
    uiState.nextRoundError = errMsg;
    renderNextRoundSection();
  } finally {
    isDashboardFetchInFlight = false;
    el.recalculateBtn.disabled = false;
    if (queuedDashboardForce !== null) {
      const nextForce = queuedDashboardForce;
      queuedDashboardForce = null;
      void fetchDashboardData(nextForce);
    }
  }
}

async function refreshNextRoundOnly(forceRecalculate = false) {
  const windowSize =
    uiState.nextRoundWindowKey === 'all' ? null : Number(uiState.nextRoundWindowKey);
  uiState.nextRoundStatus = 'loading';
  uiState.nextRoundError = null;
  uiState.nextRoundWorkerStale = false;
  if (el.nextRoundLiveBadge) {
    el.nextRoundLiveBadge.textContent = 'Loading analysis...';
    el.nextRoundLiveBadge.className = 'chip chip-blue';
  }
  try {
    const response = await chrome.runtime.sendMessage({
      type: forceRecalculate
        ? MESSAGE_TYPES.RECALCULATE_NEXT_ROUND_ANALYSIS
        : MESSAGE_TYPES.GET_NEXT_ROUND_ANALYSIS,
      windowSize,
    });
    const resolved = await resolveValidNextRoundPayload(
      response?.ok ? response.nextRound : null,
      windowSize,
      forceRecalculate,
      true,
    );
    if (resolved.ok) {
      if (!uiState.payload) {
        uiState.payload = { ok: true };
      }
      uiState.payload.nextRound = resolved.nextRound;
      uiState.nextRoundStatus = 'ready';
      uiState.nextRoundError = null;
      uiState.nextRoundWorkerStale = Boolean(resolved.staleWorker);
      renderNextRoundSection();
      return;
    }
    if (uiState.payload) {
      delete uiState.payload.nextRound;
    }
    uiState.nextRoundStatus = 'error';
    uiState.nextRoundError = response?.error || resolved.error;
    console.error('[WinGo Analytics][dashboard] refreshNextRoundOnly error response:', response);
    renderNextRoundSection();
  } catch (error) {
    if (uiState.payload) {
      delete uiState.payload.nextRound;
    }
    uiState.nextRoundStatus = 'error';
    uiState.nextRoundError = error?.message || 'Service worker unreachable for Next Round request.';
    console.error('[WinGo Analytics][dashboard] refreshNextRoundOnly exception:', error);
    renderNextRoundSection();
  }
}

function wireControls() {
  el.recalculateBtn?.addEventListener('click', () => {
    void fetchDashboardData(true);
  });

  el.datasetToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-dataset]');
    if (!btn) return;
    uiState.datasetScope = btn.dataset.dataset;
    setSegmentedActive(el.datasetToggle, 'dataset', uiState.datasetScope);
    renderAll();
  });

  el.windowToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-window]');
    if (!btn) return;
    uiState.windowKey = btn.dataset.window;
    setSegmentedActive(el.windowToggle, 'window', uiState.windowKey);
    renderAll();
  });

  el.timingToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-timing]');
    if (!btn) return;
    uiState.timingKey = btn.dataset.timing;
    setSegmentedActive(el.timingToggle, 'timing', uiState.timingKey);
    renderRankingAndBacktest();
  });

  el.backtestFilterToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-filter]');
    if (!btn) return;
    uiState.backtestFilter = btn.dataset.filter;
    setSegmentedActive(el.backtestFilterToggle, 'filter', uiState.backtestFilter);
    renderRankingAndBacktest();
  });

  el.nextRoundWindowToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-nrwindow]');
    if (!btn) return;
    uiState.nextRoundWindowKey = btn.dataset.nrwindow;
    setSegmentedActive(el.nextRoundWindowToggle, 'nrwindow', uiState.nextRoundWindowKey);
    renderNextRoundSection();
    void refreshNextRoundOnly(false);
  });

  el.nextRoundModelToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-nrmodel]');
    if (!btn) return;
    uiState.nextRoundModelKey = btn.dataset.nrmodel;
    setSegmentedActive(el.nextRoundModelToggle, 'nrmodel', uiState.nextRoundModelKey);
    renderNextRoundSection();
  });

  el.archiveBackfillBtn?.addEventListener('click', async () => {
    el.archiveBackfillBtn.disabled = true;
    if (el.archiveStatusBadge) {
      el.archiveStatusBadge.textContent = 'Backfill Running';
      el.archiveStatusBadge.className = 'chip chip-blue';
    }
    try {
      const resp = await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.RUN_ARCHIVE_BACKFILL,
      });
      if (resp?.archiveStatus && uiState.payload) {
        uiState.payload.archiveStatus = resp.archiveStatus;
        renderArchiveSection();
      }
      await fetchDashboardData(false);
    } catch (error) {
      console.error('[WinGo Analytics][dashboard] Manual backfill error:', error);
    } finally {
      el.archiveBackfillBtn.disabled = false;
    }
  });

  el.paperHistoryStatusFilter?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-paperfilter]');
    if (!btn) return;
    uiState.paperHistoryFilter = btn.dataset.paperfilter;
    setSegmentedActive(el.paperHistoryStatusFilter, 'paperfilter', uiState.paperHistoryFilter);
    renderPaperTestingHistory(uiState.payload?.paperTesting);
  });

  el.paperModelVersionSelect?.addEventListener('change', (event) => {
    uiState.paperModelVersionFilter = event.target?.value || 'all';
    renderPaperTestingHistory(uiState.payload?.paperTesting);
  });
}

globalThis.chrome?.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes) {
    return;
  }
  if (!changes.wingo_results && !changes.wingo_snapshots && !changes.wingo_matches) {
    return;
  }
  if (liveStorageRefreshTimer !== null) {
    clearTimeout(liveStorageRefreshTimer);
  }
  liveStorageRefreshTimer = setTimeout(() => {
    liveStorageRefreshTimer = null;
    void fetchDashboardData(false);
  }, 150);
});

document.addEventListener('DOMContentLoaded', () => {
  wireControls();
  void fetchDashboardData(false);
});
