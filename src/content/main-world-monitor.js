/**
 * MAIN-world passive API response observer for WinGo Analytics.
 *
 * Security & Read-Only Boundaries:
 * - Runs in page MAIN world strictly to observe fetch and XMLHttpRequest responses.
 * - Never modifies requests, request headers, request bodies, or returned responses.
 * - Never inspects or transmits Authorization headers, cookies, tokens, signatures,
 *   or account/wallet/betting endpoints.
 * - Filters strictly by verified WinGo 30S endpoint allowlist before reading bodies.
 */

(() => {
  const MONITOR_VERSION = 2;
  const INIT_FLAG = '__wingoMainWorldMonitorInitialized';
  const WRAPPER_FLAG = '__wingoMonitoredWrapperVersion';
  const MESSAGE_HANDLER_KEY = '__wingoMainWorldMessageHandler';
  const BRIDGE_MAIN_SOURCE = 'WINGO_ANALYTICS_MAIN_MONITOR';
  const BRIDGE_ISOLATED_SOURCE = 'WINGO_ANALYTICS_ISOLATED_BRIDGE';
  const EVENT_API_RESPONSE = 'WINGO_API_RESPONSE';
  const EVENT_BRIDGE_READY = 'WINGO_BRIDGE_READY';
  const EVENT_MAIN_READY = 'WINGO_MAIN_READY';
  const EVENT_MAIN_PING = 'WINGO_MAIN_PING';

  function logMainDiagnostic(event, details = {}) {
    console.log('[WinGo Analytics][main-world]', {
      event,
      hostname: window.location.hostname || null,
      ...details,
    });
  }

  const cachedStatus = window.__wingoMainWorldHookStatus;
  const currentFetchWrapped =
    typeof window.fetch === 'function' && window.fetch[WRAPPER_FLAG] === MONITOR_VERSION;
  const currentXhrWrapped =
    typeof window.XMLHttpRequest === 'function' &&
    window.XMLHttpRequest.prototype?.open?.[WRAPPER_FLAG] === MONITOR_VERSION &&
    window.XMLHttpRequest.prototype?.send?.[WRAPPER_FLAG] === MONITOR_VERSION;

  if (
    window[INIT_FLAG] &&
    cachedStatus &&
    cachedStatus.version === MONITOR_VERSION &&
    cachedStatus.listenerAttached &&
    currentFetchWrapped &&
    currentXhrWrapped
  ) {
    // Re-announce readiness in case the isolated bridge reloaded after initial MAIN-world injection.
    const statusPayload = {
      mainWorldInitialized: true,
      bridgeReady: Boolean(cachedStatus.bridgeReady),
      fetchHooked: true,
      xhrHooked: true,
      interceptionActive: true,
      hostname: window.location.hostname,
    };
    logMainDiagnostic('main_world_script_start', { state: 'already_active', ...statusPayload });
    window.postMessage(
      {
        source: BRIDGE_MAIN_SOURCE,
        type: EVENT_MAIN_READY,
        payload: statusPayload,
      },
      window.location.origin,
    );
    logMainDiagnostic('main_world_ready_posted', { reason: 'reannounce', ...statusPayload });
    return;
  }

  logMainDiagnostic('main_world_script_start', {
    state: window[INIT_FLAG] ? 'reinitializing' : 'fresh',
    previousVersion: cachedStatus?.version ?? null,
    currentFetchWrapped,
    currentXhrWrapped,
  });

  const MAX_BUFFER_SIZE = 20;
  const hookStatus = {
    version: MONITOR_VERSION,
    bridgeReady: Boolean(cachedStatus?.bridgeReady),
    listenerAttached: false,
    fetchHooked: false,
    xhrHooked: false,
  };
  window.__wingoMainWorldHookStatus = hookStatus;

  /**
   * Easy-to-update endpoint configuration verified against https://damansuperstar1.com/.
   */
  const MONITOR_CONFIG = {
    TARGET_GAME_CODE: 'WinGo_30S',
    DISALLOWED_GAME_PATTERN: /WinGo_(1M|3M|5M|10M)|TrxWinGo|K3|D5|5D/i,
    ALLOWED_API_HOSTS: new Set([
      'h5.ar-lottery06.com',
      'draw.ar-lottery06.com',
      'api.ar-lottery06.com',
      'api.ar-lottery01.com',
      'draw.ar-lottery01.com',
    ]),
    SNAPSHOT_PATHS: ['/api/Energy/GetPanel', '/Energy/GetPanel'],
    HISTORICAL_JSON_PATHS: ['/WinGo/WinGo_30S/GetHistoryIssuePage.json'],
    HISTORICAL_API_PATHS: [
      '/api/Lottery/GetHistoryIssuePage',
      '/Lottery/GetHistoryIssuePage',
      '/api/webapi/GetNoaverageEmerdList',
      '/GetNoaverageEmerdList',
    ],
  };

  const bufferedEvents = [];

  /**
   * Classifies a request URL against the strict WinGo 30S endpoint allowlist.
   * Returns null immediately for any non-matching or sensitive URL.
   *
   * @param {unknown} rawUrl
   * @returns {{ kind: 'snapshot' | 'historical', safeUrl: string, hostname: string, pathname: string, gameCode: string } | null}
   */
  function matchAllowlistedEndpoint(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) {
      return null;
    }

    let parsed;
    try {
      parsed = new URL(rawUrl, window.location.origin);
    } catch {
      return null;
    }

    if (parsed.protocol !== 'https:' || !MONITOR_CONFIG.ALLOWED_API_HOSTS.has(parsed.hostname)) {
      return null;
    }

    const pathname = parsed.pathname;
    if (MONITOR_CONFIG.DISALLOWED_GAME_PATTERN.test(pathname)) {
      return null;
    }

    const queryGameCode = parsed.searchParams.get('gameCode');
    if (queryGameCode && queryGameCode !== MONITOR_CONFIG.TARGET_GAME_CODE) {
      return null;
    }

    if (MONITOR_CONFIG.SNAPSHOT_PATHS.some((p) => pathname === p || pathname.endsWith(p))) {
      return {
        kind: 'snapshot',
        safeUrl: `${parsed.origin}${pathname}?gameCode=${MONITOR_CONFIG.TARGET_GAME_CODE}`,
        hostname: parsed.hostname,
        pathname,
        gameCode: queryGameCode || MONITOR_CONFIG.TARGET_GAME_CODE,
      };
    }

    if (MONITOR_CONFIG.HISTORICAL_JSON_PATHS.some((p) => pathname === p || pathname.endsWith(p))) {
      return {
        kind: 'historical',
        safeUrl: `${parsed.origin}${pathname}`,
        hostname: parsed.hostname,
        pathname,
        gameCode: MONITOR_CONFIG.TARGET_GAME_CODE,
      };
    }

    if (MONITOR_CONFIG.HISTORICAL_API_PATHS.some((p) => pathname === p || pathname.endsWith(p))) {
      return {
        kind: 'historical',
        safeUrl: `${parsed.origin}${pathname}?gameCode=${MONITOR_CONFIG.TARGET_GAME_CODE}`,
        hostname: parsed.hostname,
        pathname,
        gameCode: queryGameCode || MONITOR_CONFIG.TARGET_GAME_CODE,
      };
    }

    return null;
  }

  function postMainReadyStatus(reason = 'init') {
    const payload = {
      mainWorldInitialized: Boolean(hookStatus.fetchHooked && hookStatus.xhrHooked),
      bridgeReady: hookStatus.bridgeReady,
      fetchHooked: hookStatus.fetchHooked,
      xhrHooked: hookStatus.xhrHooked,
      interceptionActive: hookStatus.fetchHooked && hookStatus.xhrHooked,
      hostname: window.location.hostname,
    };
    try {
      window.postMessage(
        {
          source: BRIDGE_MAIN_SOURCE,
          type: EVENT_MAIN_READY,
          payload,
        },
        window.location.origin,
      );
      logMainDiagnostic('main_world_ready_posted', { reason, ...payload });
    } catch (error) {
      logMainDiagnostic('main_world_postmessage_error', {
        reason,
        error: error?.message || 'postMessage_failed',
      });
    }
  }

  function postOrBuffer(payload) {
    const envelope = {
      source: BRIDGE_MAIN_SOURCE,
      type: EVENT_API_RESPONSE,
      payload,
    };

    if (!hookStatus.bridgeReady) {
      if (bufferedEvents.length >= MAX_BUFFER_SIZE) {
        bufferedEvents.shift();
      }
      bufferedEvents.push(envelope);
      logMainDiagnostic('main_world_api_response_buffered', {
        kind: payload?.kind || null,
        pathname: payload?.pathname || null,
        bufferedCount: bufferedEvents.length,
      });
      return;
    }

    window.postMessage(envelope, window.location.origin);
    logMainDiagnostic('main_world_api_response_emitted', {
      kind: payload?.kind || null,
      pathname: payload?.pathname || null,
    });
  }

  function flushBufferedEvents() {
    while (bufferedEvents.length > 0) {
      const next = bufferedEvents.shift();
      window.postMessage(next, window.location.origin);
      logMainDiagnostic('main_world_api_response_emitted', {
        kind: next?.payload?.kind || null,
        pathname: next?.payload?.pathname || null,
        flushed: true,
      });
    }
  }

  const previousMessageHandler = window[MESSAGE_HANDLER_KEY];
  if (typeof previousMessageHandler === 'function') {
    window.removeEventListener('message', previousMessageHandler);
  }

  const messageHandler = (event) => {
    if (event.source !== window || event.origin !== window.location.origin) {
      return;
    }
    const data = event.data;
    if (!data || typeof data !== 'object' || data.source !== BRIDGE_ISOLATED_SOURCE) {
      return;
    }

    if (data.type === EVENT_BRIDGE_READY || data.type === EVENT_MAIN_PING) {
      hookStatus.bridgeReady = true;
      logMainDiagnostic('main_world_bridge_ready_received', {
        messageType: data.type,
        fetchHooked: hookStatus.fetchHooked,
        xhrHooked: hookStatus.xhrHooked,
      });
      postMainReadyStatus(data.type);
      flushBufferedEvents();
    }
  };

  window.addEventListener('message', messageHandler);
  window[MESSAGE_HANDLER_KEY] = messageHandler;
  hookStatus.listenerAttached = true;

  function emitCapturedBody(matchInfo, rawBody) {
    if (typeof rawBody !== 'string' || !rawBody.trim()) {
      return;
    }
    postOrBuffer({
      kind: matchInfo.kind,
      url: matchInfo.safeUrl,
      hostname: matchInfo.hostname,
      pathname: matchInfo.pathname,
      gameCode: matchInfo.gameCode,
      rawBody,
      capturedAt: new Date().toISOString(),
    });
  }

  /**
   * Idempotently wraps a host/prototype method without double-wrapping across upgrades,
   * falling back to Object.defineProperty if direct assignment is blocked on a configurable descriptor.
   */
  function installMethodHook(targetObj, propName, createWrapper) {
    try {
      const current = targetObj?.[propName];
      if (typeof current !== 'function') {
        return { hooked: false, reason: 'not_a_function' };
      }

      const original = current.__wingoOriginalFn || current;
      const wrapper = createWrapper(original);
      wrapper.__wingoOriginalFn = original;
      wrapper[WRAPPER_FLAG] = MONITOR_VERSION;

      try {
        targetObj[propName] = wrapper;
      } catch {
        // Retry below via Object.defineProperty if descriptor allows redefinition.
      }

      if (targetObj[propName] !== wrapper) {
        const descriptor = Object.getOwnPropertyDescriptor(targetObj, propName);
        if (descriptor && descriptor.configurable) {
          Object.defineProperty(targetObj, propName, {
            value: wrapper,
            writable: true,
            configurable: true,
            enumerable: Boolean(descriptor.enumerable),
          });
        }
      }

      return targetObj[propName] === wrapper
        ? { hooked: true, reason: 'installed' }
        : { hooked: false, reason: 'assignment_rejected' };
    } catch (error) {
      return { hooked: false, reason: error?.message || 'exception' };
    }
  }

  // Passive fetch observer (never modifies request or response).
  const fetchHookResult = installMethodHook(window, 'fetch', (originalFetch) => {
    return function monitoredFetch(input, _init) {
      let requestUrl = null;
      try {
        if (typeof input === 'string') {
          requestUrl = input;
        } else if (input instanceof URL) {
          requestUrl = input.href;
        } else if (input && typeof input.url === 'string') {
          requestUrl = input.url;
        }
      } catch {
        requestUrl = null;
      }

      const matchInfo = matchAllowlistedEndpoint(requestUrl);
      const fetchPromise = originalFetch.apply(this, arguments);

      if (matchInfo) {
        fetchPromise
          .then((response) => {
            if (!response || !response.ok || typeof response.clone !== 'function') {
              return null;
            }
            return response.clone().text();
          })
          .then((text) => {
            if (typeof text === 'string') {
              emitCapturedBody(matchInfo, text);
            }
          })
          .catch(() => {
            // Never interfere with page fetch promise chain.
          });
      }

      return fetchPromise;
    };
  });
  hookStatus.fetchHooked = fetchHookResult.hooked;
  logMainDiagnostic(
    fetchHookResult.hooked ? 'main_world_fetch_hooked' : 'main_world_fetch_hook_failed',
    { reason: fetchHookResult.reason },
  );

  // Passive XMLHttpRequest observer (used by Axios in damansuperstar1.com SPA).
  const XhrProto = window.XMLHttpRequest?.prototype;
  const trackedRequests = window.__wingoXhrTrackedRequests || new WeakMap();
  window.__wingoXhrTrackedRequests = trackedRequests;

  const xhrOpenResult = XhrProto
    ? installMethodHook(XhrProto, 'open', (originalOpen) => {
        return function monitoredOpen(_method, url) {
          try {
            const resolvedUrl = url instanceof URL ? url.href : String(url || '');
            const matchInfo = matchAllowlistedEndpoint(resolvedUrl);
            if (matchInfo) {
              trackedRequests.set(this, matchInfo);
            } else {
              trackedRequests.delete(this);
            }
          } catch {
            trackedRequests.delete(this);
          }
          return originalOpen.apply(this, arguments);
        };
      })
    : { hooked: false, reason: 'xhr_prototype_missing' };

  const xhrSendResult = XhrProto
    ? installMethodHook(XhrProto, 'send', (originalSend) => {
        return function monitoredSend() {
          const matchInfo = trackedRequests.get(this);
          if (matchInfo) {
            this.addEventListener(
              'load',
              () => {
                try {
                  if (this.status < 200 || this.status >= 300) {
                    return;
                  }
                  if (this.responseType === '' || this.responseType === 'text') {
                    emitCapturedBody(matchInfo, this.responseText);
                  } else if (this.responseType === 'json' && this.response && typeof this.response === 'object') {
                    emitCapturedBody(matchInfo, JSON.stringify(this.response));
                  }
                } catch {
                  // Ignore non-text or inaccessible XHR response safely.
                }
              },
              { once: true },
            );
          }
          return originalSend.apply(this, arguments);
        };
      })
    : { hooked: false, reason: 'xhr_prototype_missing' };

  hookStatus.xhrHooked = Boolean(xhrOpenResult.hooked && xhrSendResult.hooked);
  logMainDiagnostic(
    hookStatus.xhrHooked ? 'main_world_xhr_hooked' : 'main_world_xhr_hook_failed',
    { openReason: xhrOpenResult.reason, sendReason: xhrSendResult.reason },
  );

  window[INIT_FLAG] = Boolean(hookStatus.fetchHooked && hookStatus.xhrHooked);
  postMainReadyStatus('init');

  if (hookStatus.fetchHooked && hookStatus.xhrHooked) {
    console.log('[WinGo Monitor] MAIN-world hooks initialized');
  } else {
    console.error('[WinGo Analytics][main-world] Failed to initialize fetch/XHR hooks', {
      fetchHooked: hookStatus.fetchHooked,
      xhrHooked: hookStatus.xhrHooked,
    });
  }
})();
