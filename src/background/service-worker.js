/**
 * Manifest V3 Background Service Worker for WinGo Analytics.
 * Coordinates local storage initialization, target tab detection, MAIN-world monitor
 * handshake verification, and popup status reporting.
 */

import {
  compareIssueRecordsAsc,
  computeAnalyticsSummary,
  getAnalyticsStatus,
  resolveResultColorInfo,
  resolveResultSize,
} from '../modules/analytics.js';
import {
  getMonitorStatus,
  processMonitoredApiResponse,
  reconcileStoredRecordsNow,
  startApiMonitoring,
  stopApiMonitoring,
} from '../modules/api-monitor.js';
import {
  runHistoricalBacktest,
  verifyPreResultSnapshot,
} from '../modules/backtest.js';
import {
  buildArchiveHealthStatus,
  openArchiveDatabase,
  readAllArchivedRecords,
} from '../modules/archive-db.js';
import { getParserStatus } from '../modules/data-parser.js';
import {
  getAllAnalyticsInputs,
  getCaptureSummary,
  initializeLocalStorage,
  runStorageArchiveBackfill,
  saveDerivedBacktestMetrics,
  saveDerivedNextRoundCache,
} from '../modules/local-storage.js';
import { computeNextRoundAnalysis } from '../modules/next-round-analysis.js';
import { getPaperTestingDashboardSummary } from '../modules/paper-testing.js';
import { getMatcherStatus } from '../modules/result-matcher.js';
import {
  ALLOWED_HOSTS,
  CONNECTION_STATES,
  MAX_OPERATIONAL_RECORDS_PER_GAME,
  TARGET_GAME_CODE,
  TARGET_SITE_HOSTS,
  TARGET_SITE_MATCH_PATTERNS,
} from '../shared/constants.js';
import { MESSAGE_TYPES } from '../shared/message-types.js';

const TAB_PING_TIMEOUT_MS = 1000;
const BRIDGE_PROBE_TIMEOUT_MS = 1800;
const SESSION_TABS_KEY = 'wingo_active_content_tabs';
const MAIN_WORLD_SCRIPT_FILES = ['src/content/main-world-monitor.js'];
const CONTENT_SCRIPT_FILES = ['src/content/content-script.js'];

/**
 * In-memory cache of tab IDs that reported an active passive content script.
 * Mirrored to chrome.storage.session (when supported) to survive MV3 worker restarts.
 *
 * @type {Map<number, string>}
 */
const activeContentTabs = new Map();

/**
 * Tracks tabs whose MAIN-world monitor, bridge handshake, and fetch/XHR hooks are verified active.
 *
 * @type {Map<number, { hostname: string, mainWorldReady: boolean, bridgeReady: boolean, fetchHooked: boolean, xhrHooked: boolean, interceptionActive: boolean }>}
 */
const verifiedMonitorTabs = new Map();

/**
 * Deduplicates concurrent initialization calls for the same tabId.
 *
 * @type {Map<number, Promise<boolean>>}
 */
const pendingTabInits = new Map();

/**
 * Emits structured diagnostic logs for service-worker tab detection and monitoring lifecycle.
 *
 * @param {Object} entry
 */
function logDiagnostic({
  event,
  tabId = null,
  hostname = null,
  messageType = null,
  detectionMethod = null,
  detectionResult = null,
}) {
  console.log('[WinGo Analytics][service-worker]', {
    event,
    tabId,
    hostname,
    messageType,
    detectionMethod,
    detectionResult,
  });
}

/**
 * Checks whether a hostname matches an allowlisted Damaan Game site hostname.
 *
 * @param {unknown} hostname
 * @returns {boolean}
 */
function isTargetSiteHostname(hostname) {
  if (typeof hostname !== 'string' || !hostname) {
    return false;
  }
  return TARGET_SITE_HOSTS.includes(hostname.trim().toLowerCase());
}

/**
 * Extracts a matching Damaan Game hostname from an HTTPS URL, or returns null.
 *
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
function parseTargetSiteHostname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    const normalizedHost = parsed.hostname.toLowerCase();
    return isTargetSiteHostname(normalizedHost) ? normalizedHost : null;
  } catch {
    return null;
  }
}

/**
 * Ensures any returned targetHost is a valid allowlisted host, falling back to ALLOWED_HOSTS.SITE.
 *
 * @param {unknown} candidateHost
 * @returns {string}
 */
function resolveSafeTargetHost(candidateHost) {
  if (typeof candidateHost !== 'string') {
    return ALLOWED_HOSTS.SITE;
  }
  const normalized = candidateHost.trim().toLowerCase();
  return isTargetSiteHostname(normalized) ? normalized : ALLOWED_HOSTS.SITE;
}

/**
 * Synchronizes api-monitor active status strictly from verified MAIN-world monitor tabs.
 */
function syncMonitorStateFromTabs() {
  if (verifiedMonitorTabs.size === 0) {
    stopApiMonitoring('No verified MAIN-world monitor tabs');
    return;
  }

  const activeTabIds = [...verifiedMonitorTabs.keys()];
  const firstEntry = verifiedMonitorTabs.values().next().value;
  startApiMonitoring({
    mainWorldReady: Boolean(firstEntry?.mainWorldReady),
    bridgeReady: Boolean(firstEntry?.bridgeReady),
    fetchHooked: Boolean(firstEntry?.fetchHooked),
    xhrHooked: Boolean(firstEntry?.xhrHooked),
    activeTabIds,
  });
}

/**
 * Persists known active content-script tabs into chrome.storage.session if available.
 *
 * @returns {Promise<void>}
 */
async function persistSessionTabs() {
  try {
    if (!chrome.storage?.session) {
      return;
    }
    const serialized = Object.fromEntries(activeContentTabs.entries());
    await chrome.storage.session.set({ [SESSION_TABS_KEY]: serialized });
  } catch {
    // Ignore if session storage is unavailable.
  }
}

/**
 * Hydrates activeContentTabs from chrome.storage.session after service worker wake-up.
 *
 * @returns {Promise<void>}
 */
async function hydrateSessionTabs() {
  try {
    if (!chrome.storage?.session) {
      return;
    }
    const result = await chrome.storage.session.get(SESSION_TABS_KEY);
    const stored = result?.[SESSION_TABS_KEY];
    if (!stored || typeof stored !== 'object') {
      return;
    }
    for (const [rawTabId, rawHost] of Object.entries(stored)) {
      const tabId = Number(rawTabId);
      if (Number.isInteger(tabId) && isTargetSiteHostname(rawHost) && !activeContentTabs.has(tabId)) {
        activeContentTabs.set(tabId, rawHost.trim().toLowerCase());
      }
    }
  } catch {
    // Ignore if session storage is unavailable.
  }
}

/**
 * Picks the best representative tab from matched tabs (preferring an active tab).
 *
 * @param {chrome.tabs.Tab[]} tabs
 * @returns {chrome.tabs.Tab | null}
 */
function selectPreferredTab(tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) {
    return null;
  }
  return tabs.find((tab) => tab.active) || tabs[0];
}

/**
 * Extracts a matching hostname from a tab object.
 *
 * @param {chrome.tabs.Tab | null} tab
 * @returns {string | null}
 */
function extractTabHostname(tab) {
  if (!tab) {
    return null;
  }
  return (
    parseTargetSiteHostname(tab.url) ||
    parseTargetSiteHostname(tab.pendingUrl) ||
    null
  );
}

/**
 * Pings a single tab's isolated content script with a bounded timeout.
 *
 * @param {number} tabId
 * @param {string} [fallbackHost]
 * @returns {Promise<{ host: string | null, reason: string }>}
 */
function pingTabContentScript(tabId, fallbackHost = ALLOWED_HOSTS.SITE) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ host: null, reason: 'timeout' });
      }
    }, TAB_PING_TIMEOUT_MS);

    try {
      chrome.tabs.sendMessage(tabId, { type: MESSAGE_TYPES.PING }, (response) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);

        const lastError = chrome.runtime?.lastError;
        if (lastError) {
          resolve({ host: null, reason: `runtime_error:${lastError.message || 'unknown'}` });
          return;
        }

        const isConnected =
          response?.success === true || Boolean(response?.ok && response?.ready);
        if (!isConnected) {
          resolve({ host: null, reason: 'invalid_response' });
          return;
        }

        const matchedHost =
          (isTargetSiteHostname(response.host) && response.host.trim().toLowerCase()) ||
          parseTargetSiteHostname(response.url) ||
          (isTargetSiteHostname(fallbackHost) ? fallbackHost.trim().toLowerCase() : null);

        resolve({
          host: matchedHost || null,
          reason: matchedHost ? 'matched' : 'non_target_host',
        });
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ host: null, reason: error?.message || 'exception' });
      }
    }
  });
}

/**
 * Probes isolated content script in tabId for MAIN-world monitor and bridge handshake status.
 *
 * @param {number} tabId
 * @param {string} [expectedHost]
 * @returns {Promise<{ mainWorldReady: boolean, bridgeReady: boolean, fetchHooked: boolean, xhrHooked: boolean, interceptionActive: boolean } | null>}
 */
function probeTabBridgeStatus(tabId, expectedHost = ALLOWED_HOSTS.SITE) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        logDiagnostic({
          event: 'bridge_probe_result',
          tabId,
          hostname: expectedHost,
          messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
          detectionMethod: 'tab_bridge_probe',
          detectionResult: 'timeout',
        });
        resolve(null);
      }
    }, BRIDGE_PROBE_TIMEOUT_MS);

    try {
      chrome.tabs.sendMessage(tabId, { type: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE }, (response) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);

        const lastError = chrome.runtime?.lastError;
        if (lastError) {
          logDiagnostic({
            event: 'bridge_probe_result',
            tabId,
            hostname: expectedHost,
            messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
            detectionMethod: 'tab_bridge_probe',
            detectionResult: `runtime_error:${lastError.message || 'unknown'}`,
          });
          resolve(null);
          return;
        }

        if (!response || typeof response !== 'object') {
          logDiagnostic({
            event: 'bridge_probe_result',
            tabId,
            hostname: expectedHost,
            messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
            detectionMethod: 'tab_bridge_probe',
            detectionResult: 'invalid_response',
          });
          resolve(null);
          return;
        }

        const normalized = {
          mainWorldReady: Boolean(response.mainWorldReady),
          bridgeReady: Boolean(response.bridgeReady),
          fetchHooked: Boolean(response.fetchHooked),
          xhrHooked: Boolean(response.xhrHooked),
          interceptionActive: Boolean(response.interceptionActive),
        };
        logDiagnostic({
          event: 'bridge_probe_result',
          tabId,
          hostname: expectedHost,
          messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
          detectionMethod: 'tab_bridge_probe',
          detectionResult: `main=${normalized.mainWorldReady},bridge=${normalized.bridgeReady},fetch=${normalized.fetchHooked},xhr=${normalized.xhrHooked},intercept=${normalized.interceptionActive}`,
        });
        resolve(normalized);
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        logDiagnostic({
          event: 'bridge_probe_result',
          tabId,
          hostname: expectedHost,
          messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
          detectionMethod: 'tab_bridge_probe',
          detectionResult: `exception:${error?.message || 'exception'}`,
        });
        resolve(null);
      }
    }
  });
}

/**
 * Checks host permission availability for diagnostic visibility.
 *
 * @returns {Promise<boolean | null>}
 */
async function checkHostPermissionsGranted() {
  try {
    if (!chrome.permissions?.contains) {
      return null;
    }
    return await chrome.permissions.contains({ origins: TARGET_SITE_MATCH_PATTERNS });
  } catch {
    return null;
  }
}

/**
 * Idempotently ensures isolated content script, MAIN-world monitor, and bridge handshake
 * are all active on a verified target tab. Never marks monitoring active until verified.
 *
 * @param {number} tabId
 * @param {string} [expectedHost]
 * @returns {Promise<boolean>}
 */
async function initializeTabMonitoring(tabId, expectedHost = ALLOWED_HOSTS.SITE) {
  if (typeof tabId !== 'number') {
    return false;
  }

  if (pendingTabInits.has(tabId)) {
    return pendingTabInits.get(tabId);
  }

  const initPromise = (async () => {
    const safeHost = resolveSafeTargetHost(expectedHost);
    logDiagnostic({
      event: 'monitor_start_requested',
      tabId,
      hostname: safeHost,
      messageType: MESSAGE_TYPES.CONTENT_READY,
      detectionMethod: 'initialize_tab_monitoring',
      detectionResult: 'starting',
    });

    try {
      // 1. Ensure isolated content script is injected and responding to WINGO_PING.
      let pingResult = await pingTabContentScript(tabId, safeHost);
      if (!pingResult.host) {
        if (!chrome.scripting?.executeScript) {
          logDiagnostic({
            event: 'monitor_start_failed',
            tabId,
            hostname: safeHost,
            messageType: MESSAGE_TYPES.PING,
            detectionMethod: 'scripting_execute_script',
            detectionResult: 'scripting_api_unavailable',
          });
          verifiedMonitorTabs.delete(tabId);
          syncMonitorStateFromTabs();
          return false;
        }

        try {
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: false },
            files: CONTENT_SCRIPT_FILES,
            world: 'ISOLATED',
          });
          logDiagnostic({
            event: 'isolated_script_injection_success',
            tabId,
            hostname: safeHost,
            messageType: MESSAGE_TYPES.PING,
            detectionMethod: 'scripting_execute_script_isolated',
            detectionResult: 'injected',
          });
        } catch (injectionError) {
          logDiagnostic({
            event: 'monitor_start_failed',
            tabId,
            hostname: safeHost,
            messageType: MESSAGE_TYPES.PING,
            detectionMethod: 'scripting_execute_script_isolated',
            detectionResult: `error:${injectionError?.message || 'injection_failed'}`,
          });
          verifiedMonitorTabs.delete(tabId);
          syncMonitorStateFromTabs();
          return false;
        }

        pingResult = await pingTabContentScript(tabId, safeHost);
        if (!pingResult.host) {
          logDiagnostic({
            event: 'monitor_start_failed',
            tabId,
            hostname: safeHost,
            messageType: MESSAGE_TYPES.PING,
            detectionMethod: 'isolated_ping_after_inject',
            detectionResult: pingResult.reason,
          });
          verifiedMonitorTabs.delete(tabId);
          syncMonitorStateFromTabs();
          return false;
        }
      }

      activeContentTabs.set(tabId, pingResult.host);
      await persistSessionTabs();

      // 2. Check if MAIN-world monitor and bridge handshake are already live.
      let bridgeStatus = await probeTabBridgeStatus(tabId, safeHost);

      // 3. Inject/refresh MAIN-world monitor if hooks or bridge handshake are not active yet, then re-verify.
      if (
        !bridgeStatus?.mainWorldReady ||
        !bridgeStatus?.bridgeReady ||
        !bridgeStatus?.interceptionActive
      ) {
        if (!chrome.scripting?.executeScript) {
          logDiagnostic({
            event: 'monitor_start_failed',
            tabId,
            hostname: safeHost,
            messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
            detectionMethod: 'scripting_execute_script_main',
            detectionResult: 'scripting_api_unavailable',
          });
          verifiedMonitorTabs.delete(tabId);
          syncMonitorStateFromTabs();
          return false;
        }

        try {
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: false },
            files: MAIN_WORLD_SCRIPT_FILES,
            world: 'MAIN',
          });
        } catch (injectionError) {
          logDiagnostic({
            event: 'monitor_start_failed',
            tabId,
            hostname: safeHost,
            messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
            detectionMethod: 'scripting_execute_script_main',
            detectionResult: `error:${injectionError?.message || 'main_injection_failed'}`,
          });
          verifiedMonitorTabs.delete(tabId);
          syncMonitorStateFromTabs();
          return false;
        }

        logDiagnostic({
          event: 'main_world_injection_success',
          tabId,
          hostname: safeHost,
          messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
          detectionMethod: 'scripting_execute_script_main',
          detectionResult: 'injected',
        });

        bridgeStatus = await probeTabBridgeStatus(tabId, safeHost);
      } else {
        logDiagnostic({
          event: 'main_world_injection_success',
          tabId,
          hostname: safeHost,
          messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
          detectionMethod: 'probe_existing_main_world',
          detectionResult: 'already_present',
        });
      }

      if (bridgeStatus?.bridgeReady) {
        logDiagnostic({
          event: 'bridge_ready_received',
          tabId,
          hostname: safeHost,
          messageType: MESSAGE_TYPES.MONITOR_READY,
          detectionMethod: 'postmessage_bridge_handshake',
          detectionResult: 'ready',
        });
      }

      if (
        bridgeStatus?.mainWorldReady &&
        bridgeStatus?.bridgeReady &&
        bridgeStatus?.interceptionActive
      ) {
        verifiedMonitorTabs.set(tabId, {
          hostname: safeHost,
          ...bridgeStatus,
        });
        syncMonitorStateFromTabs();

        logDiagnostic({
          event: 'api_interception_active',
          tabId,
          hostname: safeHost,
          messageType: MESSAGE_TYPES.MONITOR_READY,
          detectionMethod: 'main_world_fetch_xhr',
          detectionResult: `fetch=${bridgeStatus.fetchHooked},xhr=${bridgeStatus.xhrHooked}`,
        });
        return true;
      }

      verifiedMonitorTabs.delete(tabId);
      syncMonitorStateFromTabs();
      logDiagnostic({
        event: 'monitor_start_failed',
        tabId,
        hostname: safeHost,
        messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
        detectionMethod: 'bridge_handshake_verify',
        detectionResult: bridgeStatus
          ? `incomplete:main=${bridgeStatus.mainWorldReady},bridge=${bridgeStatus.bridgeReady},intercept=${bridgeStatus.interceptionActive}`
          : 'bridge_probe_no_response',
      });
      return false;
    } catch (error) {
      verifiedMonitorTabs.delete(tabId);
      syncMonitorStateFromTabs();
      logDiagnostic({
        event: 'monitor_start_failed',
        tabId,
        hostname: safeHost,
        messageType: MESSAGE_TYPES.CHECK_MONITOR_BRIDGE,
        detectionMethod: 'initialize_tab_monitoring',
        detectionResult: `error:${error?.message || 'exception'}`,
      });
      return false;
    }
  })().finally(() => {
    pendingTabInits.delete(tabId);
  });

  pendingTabInits.set(tabId, initPromise);
  return initPromise;
}

/**
 * Ensures monitoring is initialized on any already-open tabs matching TARGET_SITE_MATCH_PATTERNS.
 *
 * @returns {Promise<void>}
 */
async function injectIntoExistingTargetTabs() {
  try {
    const [patternTabs, allTabs] = await Promise.all([
      chrome.tabs.query({ url: TARGET_SITE_MATCH_PATTERNS }).catch(() => []),
      chrome.tabs.query({}).catch(() => []),
    ]);

    const candidateById = new Map();
    for (const tab of patternTabs) {
      if (typeof tab?.id === 'number') {
        candidateById.set(tab.id, tab);
      }
    }
    for (const tab of allTabs) {
      if (typeof tab?.id === 'number' && !candidateById.has(tab.id) && extractTabHostname(tab)) {
        candidateById.set(tab.id, tab);
      }
    }

    for (const tab of candidateById.values()) {
      const host = extractTabHostname(tab) || ALLOWED_HOSTS.SITE;
      if (tab.discarded) {
        logDiagnostic({
          event: 'monitor_start_failed',
          tabId: tab.id,
          hostname: host,
          messageType: MESSAGE_TYPES.PING,
          detectionMethod: 'inject_existing_tabs',
          detectionResult: 'skipped_discarded_tab',
        });
        continue;
      }
      await initializeTabMonitoring(tab.id, host);
    }
  } catch (error) {
    console.error('[WinGo Analytics][service-worker] Error scanning existing tabs for injection:', error);
    logDiagnostic({
      event: 'monitor_start_failed',
      hostname: ALLOWED_HOSTS.SITE,
      messageType: MESSAGE_TYPES.PING,
      detectionMethod: 'inject_existing_tabs',
      detectionResult: error?.message || 'query_failed',
    });
  }
}

/**
 * Detects whether any open Chrome tab is on the allowlisted Damaan Game site.
 * Runs sequential, logged detection strategies without requiring broad "tabs" permission.
 *
 * @returns {Promise<{ open: boolean, matchedHost: string | null, matchedTabCount: number, detectionMethod: string, tabId: number | null }>}
 */
async function detectTargetSiteTabs() {
  await hydrateSessionTabs();

  const hostPermissionGranted = await checkHostPermissionsGranted();
  logDiagnostic({
    event: 'host_permission_check',
    hostname: ALLOWED_HOSTS.SITE,
    messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
    detectionMethod: 'permissions_contains',
    detectionResult: hostPermissionGranted === null ? 'unavailable' : String(hostPermissionGranted),
  });

  try {
    // Method 1: Direct URL pattern query backed by host_permissions.
    let patternMatches = [];
    try {
      patternMatches = await chrome.tabs.query({ url: TARGET_SITE_MATCH_PATTERNS });
    } catch (error) {
      logDiagnostic({
        event: 'tab_detection_probe',
        hostname: ALLOWED_HOSTS.SITE,
        messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
        detectionMethod: 'tabs_query_url_pattern',
        detectionResult: `error:${error?.message || 'query_failed'}`,
      });
      patternMatches = [];
    }

    if (Array.isArray(patternMatches) && patternMatches.length > 0) {
      const preferred = selectPreferredTab(patternMatches);
      const matchedHost = extractTabHostname(preferred) || ALLOWED_HOSTS.SITE;
      if (typeof preferred?.id === 'number' && !verifiedMonitorTabs.has(preferred.id)) {
        await initializeTabMonitoring(preferred.id, matchedHost);
      }
      logDiagnostic({
        event: 'tab_detection_probe',
        tabId: preferred?.id ?? null,
        hostname: matchedHost,
        messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
        detectionMethod: 'tabs_query_url_pattern',
        detectionResult: `matched:${patternMatches.length}`,
      });
      return {
        open: true,
        matchedHost,
        matchedTabCount: patternMatches.length,
        detectionMethod: 'tabs_query_url_pattern',
        tabId: preferred?.id ?? null,
      };
    }

    logDiagnostic({
      event: 'tab_detection_probe',
      hostname: ALLOWED_HOSTS.SITE,
      messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
      detectionMethod: 'tabs_query_url_pattern',
      detectionResult: 'no_match',
    });

    // Method 2: Active tab in last focused window (leverages activeTab when popup opens).
    let activeTabs = [];
    try {
      activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    } catch {
      activeTabs = [];
    }

    const activeTab = activeTabs[0] || null;
    const activeHost = extractTabHostname(activeTab);
    logDiagnostic({
      event: 'tab_detection_probe',
      tabId: activeTab?.id ?? null,
      hostname: activeHost,
      messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
      detectionMethod: 'tabs_query_active_last_focused',
      detectionResult: activeHost
        ? 'matched'
        : activeTab && !activeTab.url && !activeTab.pendingUrl
          ? 'url_unavailable'
          : 'no_match',
    });

    if (activeHost) {
      if (typeof activeTab?.id === 'number' && !verifiedMonitorTabs.has(activeTab.id)) {
        await initializeTabMonitoring(activeTab.id, activeHost);
      }
      return {
        open: true,
        matchedHost: activeHost,
        matchedTabCount: 1,
        detectionMethod: 'tabs_query_active_last_focused',
        tabId: activeTab?.id ?? null,
      };
    }

    // Method 3: Inspect all open tabs for url or pendingUrl.
    const allTabs = await chrome.tabs.query({});
    const urlMatches = allTabs.filter((tab) => Boolean(extractTabHostname(tab)));

    if (urlMatches.length > 0) {
      const preferred = selectPreferredTab(urlMatches);
      const matchedHost = extractTabHostname(preferred) || ALLOWED_HOSTS.SITE;
      if (typeof preferred?.id === 'number' && !verifiedMonitorTabs.has(preferred.id)) {
        await initializeTabMonitoring(preferred.id, matchedHost);
      }
      logDiagnostic({
        event: 'tab_detection_probe',
        tabId: preferred?.id ?? null,
        hostname: matchedHost,
        messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
        detectionMethod: 'tabs_query_all_url_scan',
        detectionResult: `matched:${urlMatches.length}`,
      });
      return {
        open: true,
        matchedHost,
        matchedTabCount: urlMatches.length,
        detectionMethod: 'tabs_query_all_url_scan',
        tabId: preferred?.id ?? null,
      };
    }

    logDiagnostic({
      event: 'tab_detection_probe',
      tabId: activeTab?.id ?? null,
      hostname: null,
      messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
      detectionMethod: 'tabs_query_all_url_scan',
      detectionResult: `no_match:total_tabs=${allTabs.length}`,
    });

    // Method 4: Ping content script directly on open tabs (active & previously registered first).
    const candidateTabs = allTabs.filter((tab) => typeof tab.id === 'number');
    if (candidateTabs.length === 0) {
      activeContentTabs.clear();
      verifiedMonitorTabs.clear();
      syncMonitorStateFromTabs();
      await persistSessionTabs();
      return {
        open: false,
        matchedHost: null,
        matchedTabCount: 0,
        detectionMethod: 'none',
        tabId: null,
      };
    }

    const activeTabId = activeTab?.id;
    const orderedTabs = [
      ...candidateTabs.filter((tab) => tab.id === activeTabId || activeContentTabs.has(tab.id)),
      ...candidateTabs.filter((tab) => tab.id !== activeTabId && !activeContentTabs.has(tab.id)),
    ];

    const pingResults = await Promise.all(
      orderedTabs.map(async (tab) => ({
        tab,
        ...(await pingTabContentScript(tab.id, extractTabHostname(tab) || ALLOWED_HOSTS.SITE)),
      })),
    );

    const liveMatches = pingResults.filter((entry) => Boolean(entry.host));
    let cacheUpdated = false;
    for (const entry of pingResults) {
      if (entry.host) {
        if (activeContentTabs.get(entry.tab.id) !== entry.host) {
          activeContentTabs.set(entry.tab.id, entry.host);
          cacheUpdated = true;
        }
      } else if (entry.reason !== 'timeout') {
        if (activeContentTabs.delete(entry.tab.id)) {
          cacheUpdated = true;
        }
        verifiedMonitorTabs.delete(entry.tab.id);
      }
    }
    if (cacheUpdated) {
      await persistSessionTabs();
    }

    if (liveMatches.length > 0) {
      const preferred = liveMatches.find((entry) => entry.tab.active) || liveMatches[0];
      if (!verifiedMonitorTabs.has(preferred.tab.id)) {
        await initializeTabMonitoring(preferred.tab.id, preferred.host);
      }
      logDiagnostic({
        event: 'tab_detection_probe',
        tabId: preferred.tab.id,
        hostname: preferred.host,
        messageType: MESSAGE_TYPES.PING,
        detectionMethod: 'content_script_ping_fallback',
        detectionResult: `matched:${liveMatches.length}`,
      });
      return {
        open: true,
        matchedHost: preferred.host,
        matchedTabCount: liveMatches.length,
        detectionMethod: 'content_script_ping_fallback',
        tabId: preferred.tab.id,
      };
    }

    logDiagnostic({
      event: 'tab_detection_probe',
      tabId: activeTab?.id ?? null,
      hostname: null,
      messageType: MESSAGE_TYPES.PING,
      detectionMethod: 'content_script_ping_fallback',
      detectionResult: 'no_match',
    });

    // Method 5: Verify any tab registered via CONTENT_READY if ping timed out under heavy page load.
    const openTabMap = new Map(candidateTabs.map((tab) => [tab.id, tab]));
    const timedOutKnownTabs = pingResults
      .filter((entry) => entry.reason === 'timeout' && activeContentTabs.has(entry.tab.id))
      .map((entry) => ({
        tab: openTabMap.get(entry.tab.id),
        host: activeContentTabs.get(entry.tab.id),
      }))
      .filter((entry) => Boolean(entry.tab && entry.host));

    if (timedOutKnownTabs.length > 0) {
      const preferred = timedOutKnownTabs.find((entry) => entry.tab.active) || timedOutKnownTabs[0];
      if (!verifiedMonitorTabs.has(preferred.tab.id)) {
        await initializeTabMonitoring(preferred.tab.id, preferred.host);
      }
      logDiagnostic({
        event: 'tab_detection_probe',
        tabId: preferred.tab.id,
        hostname: preferred.host,
        messageType: MESSAGE_TYPES.CONTENT_READY,
        detectionMethod: 'session_content_ready_verified',
        detectionResult: `matched:${timedOutKnownTabs.length}`,
      });
      return {
        open: true,
        matchedHost: preferred.host,
        matchedTabCount: timedOutKnownTabs.length,
        detectionMethod: 'session_content_ready_verified',
        tabId: preferred.tab.id,
      };
    }

    syncMonitorStateFromTabs();
    return {
      open: false,
      matchedHost: null,
      matchedTabCount: 0,
      detectionMethod: 'none',
      tabId: null,
    };
  } catch (error) {
    syncMonitorStateFromTabs();
    logDiagnostic({
      event: 'tab_detection_exception',
      messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
      detectionMethod: 'detectTargetSiteTabs',
      detectionResult: error?.message || 'exception',
    });
    return {
      open: false,
      matchedHost: null,
      matchedTabCount: 0,
      detectionMethod: 'error',
      tabId: null,
    };
  }
}

/**
 * Builds the non-sensitive status and capture summary payload for the popup UI.
 *
 * @returns {Promise<Object>}
 */
async function buildPopupSummary() {
  await reconcileStoredRecordsNow('popup_summary');
  const [summary, tabDetection] = await Promise.all([
    getCaptureSummary(),
    detectTargetSiteTabs(),
  ]);

  const connectionState = tabDetection.open
    ? CONNECTION_STATES.CONNECTED_ACTIVE_SITE
    : CONNECTION_STATES.CONNECTED_IDLE;
  const resolvedTargetHost = resolveSafeTargetHost(tabDetection.matchedHost);

  logDiagnostic({
    event: 'popup_summary_built',
    tabId: tabDetection.tabId,
    hostname: resolvedTargetHost,
    messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
    detectionMethod: tabDetection.detectionMethod,
    detectionResult: connectionState,
  });

  return {
    ok: true,
    connectionState,
    targetSiteOpen: tabDetection.open,
    targetHost: resolvedTargetHost,
    matchedTabCount: tabDetection.matchedTabCount,
    activeTabId: tabDetection.tabId,
    detectionMethod: tabDetection.detectionMethod,
    summary,
    modules: {
      apiMonitor: getMonitorStatus(),
      dataParser: getParserStatus(),
      resultMatcher: getMatcherStatus(),
      analytics: getAnalyticsStatus(),
    },
  };
}

chrome.runtime.onInstalled.addListener(() => {
  initializeLocalStorage()
    .then(() => reconcileStoredRecordsNow('worker_installed'))
    .then(() => ensureArchiveBackfilled(false))
    .catch((error) => {
      console.error('[WinGo Analytics] Failed to initialize local storage:', error);
    });
  void injectIntoExistingTargetTabs();
});

chrome.runtime.onStartup?.addListener(() => {
  void reconcileStoredRecordsNow('worker_startup')
    .then(() => ensureArchiveBackfilled(false))
    .catch((error) => {
      console.error('[WinGo Analytics] Startup backfill failed:', error);
    });
  void injectIntoExistingTargetTabs();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeContentTabs.delete(tabId)) {
    void persistSessionTabs();
  }
  if (verifiedMonitorTabs.delete(tabId)) {
    syncMonitorStateFromTabs();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    if (verifiedMonitorTabs.delete(tabId)) {
      logDiagnostic({
        event: 'tab_updated_loading_cleared',
        tabId,
        hostname: parseTargetSiteHostname(tab?.url || changeInfo.url),
        detectionMethod: 'tabs_on_updated',
        detectionResult: 'cleared_for_navigation',
      });
      syncMonitorStateFromTabs();
    }
  }

  if (typeof changeInfo.url === 'string' && !parseTargetSiteHostname(changeInfo.url)) {
    if (activeContentTabs.delete(tabId)) {
      void persistSessionTabs();
    }
    if (verifiedMonitorTabs.delete(tabId)) {
      syncMonitorStateFromTabs();
    }
    return;
  }

  if (changeInfo.status === 'complete') {
    const matchedHost = parseTargetSiteHostname(tab?.url || changeInfo.url);
    if (matchedHost && !verifiedMonitorTabs.has(tabId)) {
      void initializeTabMonitoring(tabId, matchedHost);
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') {
    return false;
  }

  if (message.type === MESSAGE_TYPES.PING) {
    sendResponse({ ok: true, alive: true });
    return false;
  }

  if (message.type === MESSAGE_TYPES.CONTENT_READY) {
    const tabId = sender?.tab?.id;
    const matchedHost =
      (isTargetSiteHostname(message.host) && message.host.trim().toLowerCase()) ||
      parseTargetSiteHostname(message.url) ||
      parseTargetSiteHostname(sender?.tab?.url);

    logDiagnostic({
      event: 'content_ready_received',
      tabId: typeof tabId === 'number' ? tabId : null,
      hostname: matchedHost || message.host || null,
      messageType: MESSAGE_TYPES.CONTENT_READY,
      detectionMethod: 'runtime_on_message',
      detectionResult: matchedHost ? 'registered' : 'ignored_non_target',
    });

    if (typeof tabId === 'number' && matchedHost) {
      activeContentTabs.set(tabId, matchedHost);
      void persistSessionTabs();
      if (!verifiedMonitorTabs.has(tabId)) {
        void initializeTabMonitoring(tabId, matchedHost);
      }
    }
    sendResponse({ ok: true, registered: Boolean(matchedHost) });
    return false;
  }

  if (message.type === MESSAGE_TYPES.MONITOR_READY) {
    const tabId = sender?.tab?.id;
    const matchedHost =
      (isTargetSiteHostname(message.host) && message.host.trim().toLowerCase()) ||
      parseTargetSiteHostname(message.url) ||
      parseTargetSiteHostname(sender?.tab?.url);

    if (typeof tabId !== 'number' || !matchedHost) {
      logDiagnostic({
        event: 'monitor_start_failed',
        tabId: typeof tabId === 'number' ? tabId : null,
        hostname: message.host || null,
        messageType: MESSAGE_TYPES.MONITOR_READY,
        detectionMethod: 'runtime_on_message',
        detectionResult: 'unauthorized_sender',
      });
      sendResponse({ ok: false, active: false });
      return false;
    }

    const mainWorldReady = Boolean(message.mainWorldReady);
    const bridgeReady = Boolean(message.bridgeReady);
    const fetchHooked = Boolean(message.fetchHooked);
    const xhrHooked = Boolean(message.xhrHooked);
    const interceptionActive = Boolean(message.interceptionActive && fetchHooked && xhrHooked);

    logDiagnostic({
      event: 'monitor_ready_received',
      tabId,
      hostname: matchedHost,
      messageType: MESSAGE_TYPES.MONITOR_READY,
      detectionMethod: 'runtime_on_message',
      detectionResult: `main=${mainWorldReady},bridge=${bridgeReady},fetch=${fetchHooked},xhr=${xhrHooked},intercept=${interceptionActive}`,
    });

    if (bridgeReady) {
      logDiagnostic({
        event: 'bridge_ready_received',
        tabId,
        hostname: matchedHost,
        messageType: MESSAGE_TYPES.MONITOR_READY,
        detectionMethod: 'postmessage_bridge_handshake',
        detectionResult: 'ready',
      });
    }

    if (mainWorldReady && bridgeReady && interceptionActive) {
      verifiedMonitorTabs.set(tabId, {
        hostname: matchedHost,
        mainWorldReady,
        bridgeReady,
        fetchHooked,
        xhrHooked,
        interceptionActive,
      });
      syncMonitorStateFromTabs();
      logDiagnostic({
        event: 'api_interception_active',
        tabId,
        hostname: matchedHost,
        messageType: MESSAGE_TYPES.MONITOR_READY,
        detectionMethod: 'main_world_fetch_xhr',
        detectionResult: `fetch=${fetchHooked},xhr=${xhrHooked}`,
      });
      sendResponse({ ok: true, active: true });
      return false;
    }

    verifiedMonitorTabs.delete(tabId);
    syncMonitorStateFromTabs();
    logDiagnostic({
      event: 'monitor_start_failed',
      tabId,
      hostname: matchedHost,
      messageType: MESSAGE_TYPES.MONITOR_READY,
      detectionMethod: 'runtime_on_message',
      detectionResult: `incomplete:main=${mainWorldReady},bridge=${bridgeReady},intercept=${interceptionActive}`,
    });
    sendResponse({ ok: false, active: false });
    return false;
  }

  if (message.type === MESSAGE_TYPES.API_RESPONSE_CAPTURED) {
    const senderUrl = sender?.url || sender?.tab?.url || '';
    const senderHost = parseTargetSiteHostname(senderUrl);
    const tabId = sender?.tab?.id ?? null;

    if (!sender?.tab || !senderHost) {
      console.log('[WinGo Monitor] Invalid response ignored', { reason: 'unauthorized_sender' });
      sendResponse({ ok: false, ignored: true });
      return false;
    }

    logDiagnostic({
      event: 'api_response_received',
      tabId,
      hostname: senderHost,
      messageType: MESSAGE_TYPES.API_RESPONSE_CAPTURED,
      detectionMethod: 'isolated_to_worker_bridge',
      detectionResult: message.payload?.kind || 'unknown',
    });

    if (typeof tabId === 'number' && !verifiedMonitorTabs.has(tabId)) {
      verifiedMonitorTabs.set(tabId, {
        hostname: senderHost,
        mainWorldReady: true,
        bridgeReady: true,
        fetchHooked: true,
        xhrHooked: true,
        interceptionActive: true,
      });
      syncMonitorStateFromTabs();
    }

    processMonitoredApiResponse(message.payload)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error('[WinGo Monitor] Storage error', error);
        sendResponse({ ok: false, error: error?.message || 'Processing error' });
      });
    return true;
  }

  if (message.type === MESSAGE_TYPES.GET_POPUP_SUMMARY) {
    buildPopupSummary()
      .then((payload) => {
        logDiagnostic({
          event: 'popup_summary_sent',
          tabId: payload.activeTabId ?? null,
          hostname: payload.targetHost,
          messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
          detectionMethod: payload.detectionMethod,
          detectionResult: payload.connectionState,
        });
        sendResponse(payload);
      })
      .catch((error) => {
        const errorPayload = {
          ok: false,
          connectionState: CONNECTION_STATES.DISCONNECTED,
          targetHost: ALLOWED_HOSTS.SITE,
          detectionMethod: 'error',
          error: error?.message || 'Failed to read extension status.',
        };
        logDiagnostic({
          event: 'popup_summary_error',
          hostname: ALLOWED_HOSTS.SITE,
          messageType: MESSAGE_TYPES.GET_POPUP_SUMMARY,
          detectionMethod: 'buildPopupSummary',
          detectionResult: error?.message || 'error',
        });
        sendResponse(errorPayload);
      });
    return true;
  }

function parseWindowSizeArg(rawWindowSize) {
  if (rawWindowSize === null || rawWindowSize === 'all') {
    return null;
  }
  const numeric = Number(rawWindowSize);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 25;
}

  if (
    message.type === MESSAGE_TYPES.GET_ANALYTICS_DASHBOARD ||
    message.type === MESSAGE_TYPES.RECALCULATE_ANALYTICS
  ) {
    const forceRecalculate = message.type === MESSAGE_TYPES.RECALCULATE_ANALYTICS;
    const recentWindowSize = parseWindowSizeArg(message.windowSize);
    buildAnalyticsDashboardPayload({ forceRecalculate, recentWindowSize })
      .then((payload) => sendResponse(payload))
      .catch((error) => {
        console.error('[WinGo Analytics][service-worker] Dashboard computation error:', error);
        sendResponse({
          ok: false,
          error: error?.message || 'Failed to compute analytics dashboard.',
        });
      });
    return true;
  }

  if (
    message.type === MESSAGE_TYPES.GET_NEXT_ROUND_ANALYSIS ||
    message.type === MESSAGE_TYPES.RECALCULATE_NEXT_ROUND_ANALYSIS
  ) {
    const forceRecalculate = message.type === MESSAGE_TYPES.RECALCULATE_NEXT_ROUND_ANALYSIS;
    const recentWindowSize = parseWindowSizeArg(message.windowSize);

    logDiagnostic({
      event: 'next_round_request_received',
      hostname: ALLOWED_HOSTS.SITE,
      messageType: message.type,
      detectionMethod: forceRecalculate ? 'recalculate' : 'fetch',
      detectionResult: `window=${recentWindowSize ?? 'all'}`,
    });

    buildNextRoundPayload({ forceRecalculate, recentWindowSize })
      .then((payload) => sendResponse(payload))
      .catch((error) => {
        console.error('[WinGo Analytics][service-worker] Next-round analysis error:', error);
        logDiagnostic({
          event: 'next_round_analysis_error',
          hostname: ALLOWED_HOSTS.SITE,
          messageType: message.type,
          detectionMethod: 'buildNextRoundPayload',
          detectionResult: error?.message || 'error',
        });
        sendResponse({
          ok: false,
          error: error?.message || 'Failed to compute next-round analysis.',
        });
      });
    return true;
  }

  if (message.type === MESSAGE_TYPES.GET_ARCHIVE_STATUS) {
    buildArchiveStatusResponse()
      .then((payload) => sendResponse(payload))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error?.message || 'Failed to read historical archive status.',
        });
      });
    return true;
  }

  if (message.type === MESSAGE_TYPES.RUN_ARCHIVE_BACKFILL) {
    runStorageArchiveBackfill({
      gameType: TARGET_GAME_CODE,
      batchSize: 25,
      resumeFromCursor: true,
    })
      .then(async (backfillResult) => {
        const statusResp = await buildArchiveStatusResponse();
        sendResponse({
          ok: Boolean(backfillResult?.ok),
          backfillResult,
          archiveStatus: statusResp.archiveStatus,
          error: backfillResult?.error || null,
        });
      })
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error?.message || 'Failed to run archive backfill.',
        });
      });
    return true;
  }

  if (message.type === MESSAGE_TYPES.GET_PAPER_TEST_SUMMARY) {
    getAllAnalyticsInputs(TARGET_GAME_CODE)
      .then(async ({ results }) => {
        const paperTesting = await getPaperTestingDashboardSummary({
          gameType: TARGET_GAME_CODE,
          results,
          monitorActive: Boolean(getMonitorStatus()?.active),
        });
        sendResponse({
          ok: true,
          gameType: TARGET_GAME_CODE,
          paperTesting,
        });
      })
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error?.message || 'Failed to build paper testing summary.',
        });
      });
    return true;
  }

  return false;
});

let liveRecomputeTimerId = null;
chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes) {
    return;
  }
  if (!changes.wingo_results && !changes.wingo_snapshots && !changes.wingo_matches) {
    return;
  }
  if (liveRecomputeTimerId !== null) {
    clearTimeout(liveRecomputeTimerId);
  }
  liveRecomputeTimerId = setTimeout(() => {
    liveRecomputeTimerId = null;
    void refreshNextRoundCacheFromStorage('storage_on_changed');
  }, 150);
});

/**
 * Recomputes and caches derived Next Round statistics on read/storage changes
 * without altering original captured snapshots, results, or matches.
 *
 * @param {string} [trigger]
 * @param {number | null} [recentWindowSize]
 */
async function persistDerivedNextRoundSummary(nextRound) {
  return saveDerivedNextRoundCache({
    gameType: TARGET_GAME_CODE,
    continuitySchemaVersion: nextRound.continuitySchemaVersion,
    computedAt: nextRound.computedAt,
    selectedWindowSize: nextRound.selectedWindowSize,
    latestCompletedIssueNumber: nextRound.latestCompletedIssueNumber,
    pendingIssueNumber: nextRound.pendingIssueNumber,
    hasValidImmediatePreviousForPending: nextRound.hasValidImmediatePreviousForPending,
    snapshotStatus: nextRound.snapshotStatus,
    sample: nextRound.sample,
    previousResult: nextRound.previousResult,
    pendingSnapshot: nextRound.pendingSnapshot,
    estimates: nextRound.estimates,
    outOfSampleBacktest: nextRound.outOfSampleBacktest,
  });
}

async function refreshNextRoundCacheFromStorage(trigger = 'live_update', recentWindowSize = 25) {
  const { snapshots, results, matchedIssues } = await getAllAnalyticsInputs(TARGET_GAME_CODE);
  const nextRound = computeNextRoundAnalysis({ results, snapshots, matchedIssues }, { recentWindowSize });
  await persistDerivedNextRoundSummary(nextRound);
  logDiagnostic({
    event: 'next_round_analysis_updated',
    hostname: ALLOWED_HOSTS.SITE,
    messageType: MESSAGE_TYPES.GET_NEXT_ROUND_ANALYSIS,
    detectionMethod: trigger,
    detectionResult: `results=${nextRound.sample.uniqueResults},transitions=${nextRound.sample.totalTransitions},latest=${nextRound.latestCompletedIssueNumber ?? 'none'},pending=${nextRound.pendingIssueNumber ?? 'none'},snapStatus=${nextRound.snapshotStatus},oosRounds=${nextRound.outOfSampleBacktest.evaluatedRounds}`,
  });
  return nextRound;
}

let pendingInitialBackfillPromise = null;

/**
 * Ensures initial or interrupted backfill from chrome.storage.local into IndexedDB
 * completes cleanly without delaying capture handlers when already synced.
 *
 * @param {boolean} [forceSync]
 */
async function ensureArchiveBackfilled(forceSync = false) {
  if (pendingInitialBackfillPromise && !forceSync) {
    return pendingInitialBackfillPromise;
  }
  const run = (async () => {
    try {
      const db = await openArchiveDatabase();
      if (!db) {
        return { ok: false, available: false };
      }
      const [archiveData, summary] = await Promise.all([
        readAllArchivedRecords(TARGET_GAME_CODE),
        getCaptureSummary(),
      ]);
      if (!archiveData?.available) {
        return { ok: false, available: false };
      }
      const meta = archiveData.metadata || {};
      const needsBackfill =
        forceSync ||
        meta.migrationStatus === 'not_started' ||
        meta.migrationStatus === 'interrupted' ||
        (summary.resultCount > 0 && meta.totalUniqueArchivedRounds < summary.resultCount);

      if (!needsBackfill) {
        return { ok: true, skipped: true, metadata: meta };
      }

      const result = await runStorageArchiveBackfill({
        gameType: TARGET_GAME_CODE,
        batchSize: 25,
        resumeFromCursor: meta.migrationStatus === 'interrupted',
      });
      logDiagnostic({
        event: result?.ok ? 'archive_backfill_completed' : 'archive_backfill_error',
        hostname: ALLOWED_HOSTS.SITE,
        messageType: MESSAGE_TYPES.RUN_ARCHIVE_BACKFILL,
        detectionMethod: forceSync ? 'force_backfill' : 'auto_backfill',
        detectionResult: result?.ok
          ? `complete=${result.metadata?.fullyArchivedRounds},incomplete=${result.metadata?.incompleteRounds},snaps=${result.metadata?.totalArchivedSnapshots}`
          : result?.error || 'failed',
      });
      return result;
    } catch (error) {
      console.warn('[WinGo Archive] Auto backfill check warning:', error);
      return { ok: false, error: error?.message || 'Backfill failed' };
    } finally {
      pendingInitialBackfillPromise = null;
    }
  })();

  if (!forceSync) {
    pendingInitialBackfillPromise = run;
  }
  return run;
}

async function buildArchiveStatusResponse() {
  const { results, summary, archiveData, rawResultsCount } =
    await getAllAnalyticsInputs(TARGET_GAME_CODE);
  const archiveStatus = buildArchiveHealthStatus({
    rawSnapshotCount: summary.snapshotCount,
    rawMaxCapacity: MAX_OPERATIONAL_RECORDS_PER_GAME,
    rawResultCount: rawResultsCount || summary.resultCount,
    uniqueHistoricalDrawsCount: results.length,
    rawMatchedCount: summary.matchedCount,
    archiveReadResult: archiveData,
    liveMonitorActive: Boolean(getMonitorStatus()?.active),
  });
  return {
    ok: true,
    archiveStatus,
  };
}

/**
 * Builds standalone Next Round Multi-Category Analysis response.
 *
 * @param {{ forceRecalculate?: boolean, recentWindowSize?: number | null }} [options]
 * @returns {Promise<Object>}
 */
async function buildNextRoundPayload({ forceRecalculate = false, recentWindowSize = 25 } = {}) {
  const trigger = forceRecalculate ? 'next_round_recalculate' : 'next_round_request';
  await reconcileStoredRecordsNow(trigger);
  await ensureArchiveBackfilled(forceRecalculate);
  const nextRound = await refreshNextRoundCacheFromStorage(trigger, recentWindowSize);
  return {
    ok: true,
    gameType: TARGET_GAME_CODE,
    generatedAt: new Date().toISOString(),
    nextRound,
  };
}

/**
 * Computes live descriptive analytics and leak-free backtesting metrics directly from
 * unified Chrome storage + IndexedDB archive records without modifying original snapshots or results.
 *
 * @param {{ forceRecalculate?: boolean, recentWindowSize?: number | null }} [options]
 * @returns {Promise<Object>}
 */
async function buildAnalyticsDashboardPayload({ forceRecalculate = false, recentWindowSize = 25 } = {}) {
  const trigger = forceRecalculate ? 'analytics_recalculate' : 'analytics_dashboard';
  await reconcileStoredRecordsNow(trigger);
  await ensureArchiveBackfilled(forceRecalculate);

  const { snapshots, results, matchedIssues, summary, archiveData, rawResultsCount } =
    await getAllAnalyticsInputs(TARGET_GAME_CODE);
  const analytics = computeAnalyticsSummary({ snapshots, results, matchedIssues });
  const backtest = runHistoricalBacktest(matchedIssues);
  const nextRound = computeNextRoundAnalysis({ results, snapshots, matchedIssues }, { recentWindowSize });
  const archiveStatus = buildArchiveHealthStatus({
    rawSnapshotCount: summary.snapshotCount,
    rawMaxCapacity: MAX_OPERATIONAL_RECORDS_PER_GAME,
    rawResultCount: rawResultsCount || summary.resultCount,
    uniqueHistoricalDrawsCount: nextRound.sample.uniqueResults,
    rawMatchedCount: summary.matchedCount,
    archiveReadResult: archiveData,
    liveMonitorActive: Boolean(getMonitorStatus()?.active),
  });

  const derivedMetricsSummary = {
    gameType: TARGET_GAME_CODE,
    computedAt: backtest.computedAt,
    totalMatchedIssues: backtest.totalMatchedIssues,
    evaluatedRounds: backtest.evaluatedRounds,
    excludedIssuesCount: backtest.excludedIssuesCount,
    excludedSnapshotsCount: backtest.excludedSnapshotsCount,
    exclusionReasons: backtest.exclusionReasons,
    rankMovementSummary: backtest.rankMovementSummary,
    timings: {
      earliest: backtest.timings.earliest,
      intermediate: backtest.timings.intermediate,
      latest: backtest.timings.latest,
    },
  };
  await Promise.all([
    saveDerivedBacktestMetrics(derivedMetricsSummary),
    persistDerivedNextRoundSummary(nextRound),
  ]);

  logDiagnostic({
    event: 'analytics_dashboard_built',
    hostname: ALLOWED_HOSTS.SITE,
    messageType: forceRecalculate
      ? MESSAGE_TYPES.RECALCULATE_ANALYTICS
      : MESSAGE_TYPES.GET_ANALYTICS_DASHBOARD,
    detectionMethod: trigger,
    detectionResult: `snapshots=${snapshots.length},results=${results.length},matched=${matchedIssues.length},evaluated=${backtest.evaluatedRounds}`,
  });

  const recentHistory = [...matchedIssues]
    .sort(compareIssueRecordsAsc)
    .reverse()
    .slice(0, 100)
    .map((match) => {
      const snaps = Array.isArray(match?.snapshots) ? match.snapshots : [];
      const result = match?.result || {};
      const colorInfo = resolveResultColorInfo(result);
      const preResultCount = snaps.filter((snap) => verifyPreResultSnapshot(snap, result).eligible).length;
      return {
        issueNumber: String(match?.issueNumber || result?.issueNumber || ''),
        number: Number(result?.number),
        color: colorInfo.rawColor || colorInfo.tokens.join(','),
        size: resolveResultSize(result),
        totalSnapshotCount: snaps.length,
        preResultSnapshotCount: preResultCount,
        capturedAt: result?.capturedAt || null,
      };
    });

  const paperTesting = await getPaperTestingDashboardSummary({
    gameType: TARGET_GAME_CODE,
    results,
    monitorActive: Boolean(getMonitorStatus()?.active),
  });

  return {
    ok: true,
    gameType: TARGET_GAME_CODE,
    generatedAt: new Date().toISOString(),
    summary,
    monitorStatus: getMonitorStatus(),
    analytics,
    backtest,
    nextRound,
    archiveStatus,
    paperTesting,
    recentHistory,
  };
}
