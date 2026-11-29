import {
  ALLOWED_HOSTS,
  CONNECTION_STATES,
  TARGET_SITE_HOSTS,
} from '../shared/constants.js';
import { MESSAGE_TYPES } from '../shared/message-types.js';

const elements = {
  statusBadge: document.getElementById('status-badge'),
  connectionStatusText: document.getElementById('connection-status-text'),
  connectionDetail: document.getElementById('connection-detail'),
  snapshotCount: document.getElementById('snapshot-count'),
  resultCount: document.getElementById('result-count'),
  matchedCount: document.getElementById('matched-count'),
  monitoringStatus: document.getElementById('monitoring-status'),
  lastCaptureTime: document.getElementById('last-capture-time'),
  refreshBtn: document.getElementById('refresh-btn'),
  openDashboardBtn: document.getElementById('open-dashboard-btn'),
};

/**
 * Formats an ISO timestamp into a concise local date/time string.
 *
 * @param {string | null | undefined} isoTimestamp
 * @returns {string}
 */
function formatCaptureTime(isoTimestamp) {
  if (!isoTimestamp) {
    return 'No captures yet';
  }

  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return 'No captures yet';
  }

  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(parsed);
}

/**
 * Formats non-negative numeric counts safely for display.
 *
 * @param {unknown} value
 * @returns {string}
 */
function formatCount(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return '0';
  }
  return Math.floor(numeric).toLocaleString();
}

/**
 * Emits structured diagnostic logs for popup status handling.
 *
 * @param {Object} entry
 */
function logPopupDiagnostic({
  event,
  tabId = null,
  hostname = ALLOWED_HOSTS.SITE,
  messageType = MESSAGE_TYPES.GET_POPUP_SUMMARY,
  detectionMethod = 'popup',
  detectionResult = null,
}) {
  console.log('[WinGo Analytics][popup]', {
    event,
    tabId,
    hostname,
    messageType,
    detectionMethod,
    detectionResult,
  });
}

/**
 * Ensures targetHost is a valid allowlisted host, falling back to ALLOWED_HOSTS.SITE.
 *
 * @param {unknown} candidateHost
 * @returns {string}
 */
function resolveTargetHost(candidateHost) {
  if (typeof candidateHost !== 'string') {
    return ALLOWED_HOSTS.SITE;
  }
  const normalized = candidateHost.trim().toLowerCase();
  return TARGET_SITE_HOSTS.includes(normalized) ? normalized : ALLOWED_HOSTS.SITE;
}

/**
 * Resolves meaningful read-only monitoring status text for the popup.
 *
 * @param {string} connectionState
 * @param {Object | undefined} monitorModule
 * @param {Object | undefined} summary
 * @returns {string}
 */
function formatMonitoringStatus(connectionState, monitorModule, summary) {
  if (connectionState === CONNECTION_STATES.DISCONNECTED) {
    return 'Inactive — Service worker unreachable';
  }
  if (connectionState === CONNECTION_STATES.CONNECTED_IDLE) {
    return `Standby — Waiting for ${ALLOWED_HOSTS.SITE} tab`;
  }
  if (!monitorModule?.active) {
    return 'Inactive — Monitor stopped';
  }
  const hasData = (summary?.snapshotCount || 0) > 0 || (summary?.resultCount || 0) > 0;
  return hasData
    ? 'Active — Capturing WinGo 30S (Read-Only)'
    : 'Active — Listening for WinGo 30S data';
}

/**
 * Updates the connection status badge and descriptive caption.
 *
 * @param {string} connectionState
 * @param {string} [targetHost]
 * @param {string} [detectionMethod]
 * @param {number | null} [tabId]
 */
function renderConnectionStatus(
  connectionState,
  targetHost = ALLOWED_HOSTS.SITE,
  detectionMethod = 'render_connection_status',
  tabId = null,
) {
  const badge = elements.statusBadge;
  const displayHost = resolveTargetHost(targetHost);
  logPopupDiagnostic({
    event: 'popup_status_rendered',
    tabId,
    hostname: displayHost,
    detectionMethod,
    detectionResult: connectionState,
  });
  badge.classList.remove('status-loading', 'status-active', 'status-idle', 'status-error');

  if (connectionState === CONNECTION_STATES.CONNECTED_ACTIVE_SITE) {
    badge.classList.add('status-active');
    elements.connectionStatusText.textContent = 'Connected (Active Site)';
    elements.connectionDetail.textContent =
      `Active tab detected on ${displayHost}. Read-only WinGo 30S monitor is running.`;
    return;
  }

  if (connectionState === CONNECTION_STATES.CONNECTED_IDLE) {
    badge.classList.add('status-idle');
    elements.connectionStatusText.textContent = 'Connected (Idle)';
    elements.connectionDetail.textContent =
      `Extension ready. Waiting for an open ${displayHost} tab.`;
    return;
  }

  badge.classList.add('status-error');
  elements.connectionStatusText.textContent = 'Disconnected';
  elements.connectionDetail.textContent =
    'Unable to reach extension background service worker.';
}

/**
 * Applies status and metrics returned from the background service worker.
 *
 * @param {Object | undefined} response
 */
function renderPopupState(response) {
  if (!response || !response.ok) {
    renderConnectionStatus(
      CONNECTION_STATES.DISCONNECTED,
      response?.targetHost,
      response?.detectionMethod || 'popup_error_fallback',
      null,
    );
    elements.snapshotCount.textContent = '0';
    elements.resultCount.textContent = '0';
    elements.matchedCount.textContent = '0';
    elements.monitoringStatus.textContent = formatMonitoringStatus(
      CONNECTION_STATES.DISCONNECTED,
      undefined,
      undefined,
    );
    elements.lastCaptureTime.textContent = 'No captures yet';
    return;
  }

  renderConnectionStatus(
    response.connectionState,
    response.targetHost,
    response.detectionMethod || 'service_worker',
    response.activeTabId ?? null,
  );
  elements.snapshotCount.textContent = formatCount(response.summary?.snapshotCount);
  elements.resultCount.textContent = formatCount(response.summary?.resultCount);
  elements.matchedCount.textContent = formatCount(response.summary?.matchedCount);
  elements.monitoringStatus.textContent = formatMonitoringStatus(
    response.connectionState,
    response.modules?.apiMonitor,
    response.summary,
  );
  elements.lastCaptureTime.textContent = formatCaptureTime(response.summary?.lastCaptureAt);
}

/**
 * Requests current extension connection state and capture counts from the service worker.
 *
 * @returns {Promise<void>}
 */
async function loadPopupSummary() {
  elements.refreshBtn.disabled = true;
  elements.statusBadge.classList.remove('status-active', 'status-idle', 'status-error');
  elements.statusBadge.classList.add('status-loading');
  elements.connectionStatusText.textContent = 'Checking...';
  elements.connectionDetail.textContent = 'Checking service worker and target tab status...';
  elements.monitoringStatus.textContent = 'Checking...';

  try {
    const response = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.GET_POPUP_SUMMARY,
    });
    const monitorModule = response?.modules?.apiMonitor;
    logPopupDiagnostic({
      event: 'popup_summary_received',
      tabId: response?.activeTabId ?? null,
      hostname: resolveTargetHost(response?.targetHost),
      detectionMethod: response?.detectionMethod || 'runtime_send_message',
      detectionResult: `${response?.connectionState || CONNECTION_STATES.DISCONNECTED}|snapshots=${response?.summary?.snapshotCount ?? 0}|results=${response?.summary?.resultCount ?? 0}|matched=${response?.summary?.matchedCount ?? 0}|monitorActive=${Boolean(monitorModule?.active)}|main=${Boolean(monitorModule?.mainWorldInjected)}|bridge=${Boolean(monitorModule?.bridgeReady)}|fetch=${Boolean(monitorModule?.fetchHooked)}|xhr=${Boolean(monitorModule?.xhrHooked)}`,
    });
    renderPopupState(response);
  } catch (error) {
    logPopupDiagnostic({
      event: 'popup_summary_error',
      detectionMethod: 'runtime_send_message',
      detectionResult: error?.message || CONNECTION_STATES.DISCONNECTED,
    });
    renderPopupState(undefined);
  } finally {
    elements.refreshBtn.disabled = false;
  }
}

/**
 * Opens the full historical analytics and backtesting extension page in a browser tab.
 */
function openAnalyticsDashboard() {
  const dashboardUrl = chrome.runtime?.getURL
    ? chrome.runtime.getURL('src/dashboard/dashboard.html')
    : '../dashboard/dashboard.html';

  if (chrome.tabs?.create) {
    chrome.tabs.create({ url: dashboardUrl });
    return;
  }
  window.open(dashboardUrl, '_blank', 'noopener');
}

document.addEventListener('DOMContentLoaded', () => {
  elements.refreshBtn?.addEventListener('click', () => {
    void loadPopupSummary();
  });

  elements.openDashboardBtn?.addEventListener('click', () => {
    openAnalyticsDashboard();
  });

  void loadPopupSummary();
});
