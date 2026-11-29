/**
 * Isolated-World Content Script Bridge for Damaan Game (https://damansuperstar1.com/*).
 *
 * Security & Scope Note:
 * - Runs strictly in the ISOLATED content-script world.
 * - Holds chrome.runtime message listeners (WINGO_PING, WINGO_CHECK_MONITOR_BRIDGE)
 *   and forwards only validated window.postMessage payloads from MAIN world to service worker.
 * - Never collects authorization headers, cookies, tokens, signatures, or wallet data.
 */

(() => {
  const INIT_FLAG = '__wingoContentScriptInitialized';
  if (globalThis[INIT_FLAG]) {
    console.log('[WinGo Analytics] Content script already initialized; skipping duplicate setup.');
    return;
  }
  globalThis[INIT_FLAG] = true;

  const MESSAGE_PING = 'WINGO_PING';
  const MESSAGE_CONTENT_READY = 'WINGO_CONTENT_READY';
  const MESSAGE_CHECK_MONITOR_BRIDGE = 'WINGO_CHECK_MONITOR_BRIDGE';
  const MESSAGE_MONITOR_READY = 'WINGO_MONITOR_READY';
  const MESSAGE_API_RESPONSE_CAPTURED = 'WINGO_API_RESPONSE_CAPTURED';

  const BRIDGE_MAIN_SOURCE = 'WINGO_ANALYTICS_MAIN_MONITOR';
  const BRIDGE_ISOLATED_SOURCE = 'WINGO_ANALYTICS_ISOLATED_BRIDGE';
  const EVENT_API_RESPONSE = 'WINGO_API_RESPONSE';
  const EVENT_BRIDGE_READY = 'WINGO_BRIDGE_READY';
  const EVENT_MAIN_READY = 'WINGO_MAIN_READY';
  const EVENT_MAIN_PING = 'WINGO_MAIN_PING';

  const TARGET_ORIGIN = 'https://damansuperstar1.com';
  const RETRY_DELAY_MS = 500;
  const BRIDGE_PROBE_TIMEOUT_MS = 1200;

  let retryTimerId = null;
  let lastNotifiedHref = null;
  const pendingBridgeWaiters = [];

  const bridgeState = {
    mainWorldReady: false,
    bridgeReady: false,
    fetchHooked: false,
    xhrHooked: false,
    interceptionActive: false,
    reportedActiveToSw: false,
  };

  function formatBridgeStateSummary(state = bridgeState) {
    return `main=${Boolean(state.mainWorldReady)},bridge=${Boolean(state.bridgeReady)},fetch=${Boolean(state.fetchHooked)},xhr=${Boolean(state.xhrHooked)},intercept=${Boolean(state.interceptionActive)}`;
  }

  function logDiagnostic({
    event,
    tabId = null,
    hostname = window.location.hostname || null,
    messageType = null,
    detectionMethod = 'content_script',
    detectionResult = null,
  }) {
    console.log('[WinGo Analytics][content-script]', {
      event,
      tabId,
      hostname,
      messageType,
      detectionMethod,
      detectionResult,
    });
  }

  function postBridgeHandshake(type = EVENT_BRIDGE_READY) {
    try {
      window.postMessage(
        {
          source: BRIDGE_ISOLATED_SOURCE,
          type,
        },
        window.location.origin,
      );
      logDiagnostic({
        event: 'bridge_ready_sent',
        messageType: type,
        detectionMethod: 'window_postmessage_bridge',
        detectionResult: window.location.origin || null,
      });
    } catch (error) {
      logDiagnostic({
        event: 'bridge_ready_send_error',
        messageType: type,
        detectionMethod: 'window_postmessage_bridge',
        detectionResult: error?.message || 'postMessage_failed',
      });
    }
  }

  function flushBridgeWaiters() {
    while (pendingBridgeWaiters.length > 0) {
      const resolve = pendingBridgeWaiters.shift();
      resolve({ ...bridgeState });
    }
  }

  function reportMonitorReadyToWorker(reason = 'handshake') {
    if (!bridgeState.mainWorldReady || !bridgeState.bridgeReady || !bridgeState.interceptionActive) {
      return;
    }
    if (bridgeState.reportedActiveToSw && reason !== 'probe') {
      return;
    }

    logDiagnostic({
      event: 'monitor_ready_sending',
      messageType: MESSAGE_MONITOR_READY,
      detectionMethod: `bridge_${reason}`,
      detectionResult: formatBridgeStateSummary(),
    });

    try {
      chrome.runtime.sendMessage(
        {
          type: MESSAGE_MONITOR_READY,
          host: window.location.hostname,
          url: window.location.href,
          mainWorldReady: bridgeState.mainWorldReady,
          bridgeReady: bridgeState.bridgeReady,
          fetchHooked: bridgeState.fetchHooked,
          xhrHooked: bridgeState.xhrHooked,
          interceptionActive: bridgeState.interceptionActive,
        },
        (response) => {
          const runtimeError = chrome.runtime?.lastError;
          if (runtimeError) {
            bridgeState.reportedActiveToSw = false;
            logDiagnostic({
              event: 'monitor_ready_ack',
              messageType: MESSAGE_MONITOR_READY,
              detectionMethod: `bridge_${reason}`,
              detectionResult: `error:${runtimeError.message || 'unknown'}`,
            });
            return;
          }

          bridgeState.reportedActiveToSw = Boolean(response?.active);
          logDiagnostic({
            event: 'monitor_ready_ack',
            messageType: MESSAGE_MONITOR_READY,
            detectionMethod: `bridge_${reason}`,
            detectionResult: response?.active ? 'active' : 'inactive_or_rejected',
          });
        },
      );
    } catch (error) {
      bridgeState.reportedActiveToSw = false;
      logDiagnostic({
        event: 'monitor_ready_ack',
        messageType: MESSAGE_MONITOR_READY,
        detectionMethod: `bridge_${reason}`,
        detectionResult: `exception:${error?.message || 'send_failed'}`,
      });
    }
  }

  // Register extension runtime listeners immediately in ISOLATED world.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') {
      return false;
    }

    if (message.type === MESSAGE_PING) {
      const hostname = window.location.hostname || null;
      logDiagnostic({
        event: 'content_script_ping_received',
        hostname,
        messageType: MESSAGE_PING,
        detectionMethod: 'runtime_on_message',
        detectionResult: 'connected',
      });
      sendResponse({
        success: true,
        message: 'WinGo content script connected',
      });
      return false;
    }

    if (message.type === MESSAGE_CHECK_MONITOR_BRIDGE) {
      logDiagnostic({
        event: 'bridge_probe_received',
        messageType: MESSAGE_CHECK_MONITOR_BRIDGE,
        detectionMethod: 'runtime_on_message',
        detectionResult: formatBridgeStateSummary(),
      });

      if (bridgeState.mainWorldReady && bridgeState.bridgeReady && bridgeState.interceptionActive) {
        postBridgeHandshake(EVENT_MAIN_PING);
        reportMonitorReadyToWorker('probe');
        logDiagnostic({
          event: 'bridge_probe_resolved',
          messageType: MESSAGE_CHECK_MONITOR_BRIDGE,
          detectionMethod: 'cached_ready',
          detectionResult: formatBridgeStateSummary(),
        });
        sendResponse({ ...bridgeState });
        return false;
      }

      // Trigger handshake probe toward MAIN world and await bounded ack.
      let settled = false;
      const waiter = (stateSnapshot) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          logDiagnostic({
            event: 'bridge_probe_resolved',
            messageType: MESSAGE_CHECK_MONITOR_BRIDGE,
            detectionMethod: 'handshake_waiter',
            detectionResult: formatBridgeStateSummary(stateSnapshot),
          });
          sendResponse(stateSnapshot);
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          const idx = pendingBridgeWaiters.indexOf(waiter);
          if (idx !== -1) {
            pendingBridgeWaiters.splice(idx, 1);
          }
          logDiagnostic({
            event: 'bridge_probe_timeout',
            messageType: MESSAGE_CHECK_MONITOR_BRIDGE,
            detectionMethod: 'handshake_waiter',
            detectionResult: formatBridgeStateSummary(),
          });
          sendResponse({ ...bridgeState });
        }
      }, BRIDGE_PROBE_TIMEOUT_MS);

      pendingBridgeWaiters.push(waiter);
      postBridgeHandshake(EVENT_BRIDGE_READY);
      return true;
    }

    return false;
  });

  // Controlled window.postMessage bridge from MAIN-world observer to service worker.
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object' || data.source !== BRIDGE_MAIN_SOURCE) {
      return;
    }

    if (event.source !== window) {
      logDiagnostic({
        event: 'bridge_message_rejected',
        messageType: data.type || null,
        detectionMethod: 'window_postmessage_bridge',
        detectionResult: 'source_mismatch',
      });
      return;
    }
    if (event.origin !== window.location.origin || event.origin !== TARGET_ORIGIN) {
      logDiagnostic({
        event: 'bridge_message_rejected',
        messageType: data.type || null,
        detectionMethod: 'window_postmessage_bridge',
        detectionResult: `origin_mismatch:${event.origin}`,
      });
      return;
    }

    if (data.type === EVENT_MAIN_READY) {
      const status = data.payload;
      if (!status || typeof status !== 'object') {
        return;
      }

      bridgeState.mainWorldReady = Boolean(status.mainWorldInitialized);
      bridgeState.bridgeReady = Boolean(status.bridgeReady);
      bridgeState.fetchHooked = Boolean(status.fetchHooked);
      bridgeState.xhrHooked = Boolean(status.xhrHooked);
      bridgeState.interceptionActive = Boolean(status.interceptionActive);

      logDiagnostic({
        event: 'main_ready_received',
        messageType: EVENT_MAIN_READY,
        detectionMethod: 'window_postmessage_bridge',
        detectionResult: formatBridgeStateSummary(),
      });

      if (!bridgeState.bridgeReady) {
        // MAIN world announced readiness before seeing our BRIDGE_READY; acknowledge now.
        postBridgeHandshake(EVENT_BRIDGE_READY);
        return;
      }

      flushBridgeWaiters();
      reportMonitorReadyToWorker('handshake');
      return;
    }

    if (data.type !== EVENT_API_RESPONSE) {
      return;
    }

    const payload = data.payload;
    if (
      !payload ||
      typeof payload !== 'object' ||
      (payload.kind !== 'snapshot' && payload.kind !== 'historical') ||
      typeof payload.url !== 'string' ||
      typeof payload.rawBody !== 'string'
    ) {
      return;
    }

    try {
      chrome.runtime.sendMessage(
        {
          type: MESSAGE_API_RESPONSE_CAPTURED,
          payload: {
            kind: payload.kind,
            url: payload.url,
            hostname: typeof payload.hostname === 'string' ? payload.hostname : '',
            pathname: typeof payload.pathname === 'string' ? payload.pathname : '',
            gameCode: typeof payload.gameCode === 'string' ? payload.gameCode : '',
            rawBody: payload.rawBody,
            capturedAt: typeof payload.capturedAt === 'string' ? payload.capturedAt : new Date().toISOString(),
          },
        },
        () => {
          void chrome.runtime?.lastError;
        },
      );
    } catch {
      // Ignore transient errors if extension context is reloading.
    }
  });

  // Initiate BRIDGE_READY handshake toward MAIN-world monitor.
  postBridgeHandshake(EVENT_BRIDGE_READY);

  console.log('[WinGo Analytics] Content script injected successfully.');
  logDiagnostic({
    event: 'content_script_initialized',
    messageType: MESSAGE_CONTENT_READY,
    detectionMethod: 'isolated_bootstrap',
    detectionResult: window.location.origin || null,
  });

  function notifyTabReady(reason = 'init') {
    const currentHref = window.location.href;
    // Prevent redundant CONTENT_READY bursts from visibility/pageshow for unchanged URL once acknowledged.
    if ((reason === 'visibilitychange' || reason === 'pageshow') && lastNotifiedHref === currentHref) {
      return;
    }

    const hostname = window.location.hostname || null;
    logDiagnostic({
      event: 'content_script_notify_ready',
      hostname,
      messageType: MESSAGE_CONTENT_READY,
      detectionMethod: `content_script_${reason}`,
      detectionResult: 'sending',
    });

    try {
      chrome.runtime.sendMessage(
        {
          type: MESSAGE_CONTENT_READY,
          host: hostname,
          url: currentHref,
        },
        (response) => {
          const runtimeError = chrome.runtime?.lastError;
          if (runtimeError) {
            logDiagnostic({
              event: 'content_script_ready_ack',
              hostname,
              messageType: MESSAGE_CONTENT_READY,
              detectionMethod: `content_script_${reason}`,
              detectionResult: `error:${runtimeError.message || 'unknown'}`,
            });

            if (reason !== 'retry' && retryTimerId === null) {
              retryTimerId = setTimeout(() => {
                retryTimerId = null;
                notifyTabReady('retry');
              }, RETRY_DELAY_MS);
            }
            return;
          }

          if (response?.registered) {
            lastNotifiedHref = currentHref;
          }

          logDiagnostic({
            event: 'content_script_ready_ack',
            hostname,
            messageType: MESSAGE_CONTENT_READY,
            detectionMethod: `content_script_${reason}`,
            detectionResult: response?.registered ? 'registered' : 'unregistered',
          });
        },
      );
    } catch (error) {
      logDiagnostic({
        event: 'content_script_ready_exception',
        hostname,
        messageType: MESSAGE_CONTENT_READY,
        detectionMethod: `content_script_${reason}`,
        detectionResult: error?.message || 'exception',
      });
    }
  }

  notifyTabReady('init');
  window.addEventListener('pageshow', () => notifyTabReady('pageshow'));
  window.addEventListener('hashchange', () => notifyTabReady('hashchange'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      notifyTabReady('visibilitychange');
    }
  });
})();
