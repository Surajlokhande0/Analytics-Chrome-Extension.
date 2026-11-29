/**
 * Data Parsing Module
 *
 * Security & Read-Only Boundaries:
 * - Parses only publicly visible WinGo 30S game snapshots and historical draw results.
 * - Supports direct JSON and hex-encoded JSON payloads.
 * - Strictly rejects non-30S games, error envelopes, and incomplete/unrelated responses.
 * - Strips/ignores sensitive keys (tokens, cookies, signatures, account/wallet data).
 */

import {
  DISALLOWED_GAME_CODES,
  SENSITIVE_FIELD_NAMES,
  TARGET_GAME_CODE,
} from '../shared/constants.js';

/**
 * @typedef {Object} SnapshotListItem
 * @property {number} number
 * @property {number} percent
 * @property {number} rank
 * @property {string | number | boolean | null} medal
 * @property {number | null} prevRank
 */

/**
 * @typedef {Object} PublicSnapshot
 * @property {string} gameType
 * @property {string} issueNumber
 * @property {string} currentIssueNumber
 * @property {string} phase
 * @property {string | number | null} serverTime
 * @property {string | number | null} startTime
 * @property {string | number | null} endTime
 * @property {{ snapNo: number, list: SnapshotListItem[] }} snapshot
 * @property {string} capturedAt
 * @property {string} sourceEndpoint
 */

/**
 * @typedef {Object} PublicGameResult
 * @property {string} gameType
 * @property {string} issueNumber
 * @property {number} number
 * @property {string} color
 * @property {string} premium
 * @property {number} sum
 * @property {string} capturedAt
 * @property {string} sourceEndpoint
 */

const SENSITIVE_KEY_SET = new Set(SENSITIVE_FIELD_NAMES);
const DISALLOWED_GAME_SET = new Set(DISALLOWED_GAME_CODES.map((c) => c.toLowerCase()));
const HEX_PATTERN = /^(?:0x)?([0-9a-fA-F]+)$/;

/**
 * Checks whether a field name is restricted under extension security policy.
 *
 * @param {string} fieldName
 * @returns {boolean}
 */
export function isSensitiveFieldName(fieldName) {
  if (typeof fieldName !== 'string') {
    return false;
  }
  return SENSITIVE_KEY_SET.has(fieldName.trim().toLowerCase());
}

/**
 * Returns implementation readiness of the parser module.
 *
 * @returns {{ implemented: boolean }}
 */
export function getParserStatus() {
  return {
    implemented: true,
  };
}

/**
 * Decodes a hex-encoded UTF-8 JSON string into text, returning null if invalid.
 *
 * @param {string} rawText
 * @returns {string | null}
 */
export function decodeHexString(rawText) {
  if (typeof rawText !== 'string') {
    return null;
  }
  const trimmed = rawText.trim();
  const match = HEX_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const hex = match[1];
  if (hex.length < 4 || hex.length % 2 !== 0) {
    return null;
  }

  try {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Decodes direct JSON objects/strings or hex-encoded JSON payloads.
 *
 * @param {unknown} rawPayload
 * @returns {Record<string, any> | any[] | null}
 */
export function decodeResponsePayload(rawPayload) {
  if (rawPayload && typeof rawPayload === 'object') {
    return rawPayload;
  }
  if (typeof rawPayload !== 'string') {
    return null;
  }

  let trimmed = rawPayload.trim();
  if (!trimmed) {
    return null;
  }

  // Strip surrounding quotes if a hex string itself was JSON-serialized as a string.
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const inner = JSON.parse(trimmed);
      if (typeof inner === 'string') {
        trimmed = inner.trim();
      }
    } catch {
      return null;
    }
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  const hexDecoded = decodeHexString(trimmed);
  if (!hexDecoded) {
    return null;
  }

  const normalized = hexDecoded.trim();
  if (!normalized.startsWith('{') && !normalized.startsWith('[')) {
    return null;
  }

  try {
    const parsed = JSON.parse(normalized);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Validates that a gameCode / URL metadata strictly targets WinGo_30S.
 *
 * @param {unknown} gameCode
 * @param {string} [sourceEndpoint]
 * @returns {boolean}
 */
function isWinGo30SContext(gameCode, sourceEndpoint = '') {
  if (typeof sourceEndpoint === 'string' && sourceEndpoint) {
    const lowerUrl = sourceEndpoint.toLowerCase();
    for (const disallowed of DISALLOWED_GAME_SET) {
      if (lowerUrl.includes(disallowed)) {
        return false;
      }
    }
  }

  if (gameCode == null || gameCode === '') {
    return true;
  }
  if (typeof gameCode !== 'string') {
    return false;
  }
  return gameCode.trim() === TARGET_GAME_CODE;
}

/**
 * Unwraps standard Damaan / ar-lottery API response envelopes safely.
 *
 * @param {Record<string, any> | any[] | null} decoded
 * @returns {{ root: Record<string, any>, data: Record<string, any> | any[] } | null}
 */
function unwrapEnvelope(decoded) {
  if (!decoded || typeof decoded !== 'object') {
    return null;
  }

  if (Array.isArray(decoded)) {
    return { root: {}, data: decoded };
  }

  // Reject error envelopes when explicit code/result status indicates failure.
  if (decoded.code !== undefined && Number(decoded.code) !== 0) {
    return null;
  }
  if (decoded.result === false) {
    return null;
  }

  if (decoded.data !== undefined) {
    if (typeof decoded.data === 'string') {
      const innerDecoded = decodeResponsePayload(decoded.data);
      if (!innerDecoded || typeof innerDecoded !== 'object') {
        return null;
      }
      return { root: decoded, data: innerDecoded };
    }
    if (!decoded.data || typeof decoded.data !== 'object') {
      return null;
    }
    return { root: decoded, data: decoded.data };
  }

  return { root: decoded, data: decoded };
}

/**
 * Normalizes a single snapshot list entry while preserving only permitted telemetry fields.
 *
 * @param {unknown} item
 * @returns {SnapshotListItem | null}
 */
function normalizeSnapshotItem(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }

  const number = Number(item.number);
  const percent = Number(item.percent);
  const rank = Number(item.rank);

  if (!Number.isInteger(number) || number < 0 || number > 9) {
    return null;
  }
  if (!Number.isFinite(percent) || !Number.isFinite(rank)) {
    return null;
  }

  let prevRank = null;
  if (item.prevRank !== null && item.prevRank !== undefined && item.prevRank !== '') {
    const parsedPrev = Number(item.prevRank);
    if (!Number.isFinite(parsedPrev)) {
      return null;
    }
    prevRank = parsedPrev;
  }

  let medal = null;
  if (
    typeof item.medal === 'string' ||
    typeof item.medal === 'number' ||
    typeof item.medal === 'boolean'
  ) {
    medal = item.medal;
  }

  return {
    number,
    percent,
    rank,
    medal,
    prevRank,
  };
}

/**
 * Parses a raw public WinGo 30S live snapshot payload into a non-sensitive model.
 * Explicitly omits account/wallet/auth properties even if present in API response.
 *
 * @param {unknown} rawPayload
 * @param {{ capturedAt?: string, sourceEndpoint?: string, gameCode?: string }} [meta]
 * @returns {PublicSnapshot | null}
 */
export function parseGameSnapshot(rawPayload, meta = {}) {
  const decoded = decodeResponsePayload(rawPayload);
  const unwrapped = unwrapEnvelope(decoded);
  if (!unwrapped || Array.isArray(unwrapped.data)) {
    return null;
  }

  const { root, data } = unwrapped;
  const sourceEndpoint = typeof meta.sourceEndpoint === 'string' ? meta.sourceEndpoint : '';
  const detectedGameCode = data.gameCode ?? root.gameCode ?? meta.gameCode;

  if (!isWinGo30SContext(detectedGameCode, sourceEndpoint)) {
    return null;
  }

  const rawIssue = data.issueNumber ?? data.currentIssueNumber;
  const issueNumber = typeof rawIssue === 'string' || typeof rawIssue === 'number'
    ? String(rawIssue).trim()
    : '';
  if (!issueNumber) {
    return null;
  }

  const rawCurrentIssue = data.currentIssueNumber ?? issueNumber;
  const currentIssueNumber = String(rawCurrentIssue).trim() || issueNumber;

  if (typeof data.phase !== 'string' || !data.phase.trim()) {
    return null;
  }

  const snapshotObj = data.snapshot;
  if (!snapshotObj || typeof snapshotObj !== 'object' || !Array.isArray(snapshotObj.list)) {
    return null;
  }

  const snapNo = Number(snapshotObj.snapNo);
  if (!Number.isFinite(snapNo) || snapNo < 0) {
    return null;
  }

  const normalizedList = [];
  for (const item of snapshotObj.list) {
    const normalized = normalizeSnapshotItem(item);
    if (!normalized) {
      return null;
    }
    normalizedList.push(normalized);
  }

  if (normalizedList.length === 0) {
    return null;
  }

  const serverTime = data.serverTime ?? root.serviceTime ?? null;
  const startTime = data.startTime ?? null;
  const endTime = data.endTime ?? null;

  return {
    gameType: TARGET_GAME_CODE,
    issueNumber,
    currentIssueNumber,
    phase: data.phase.trim(),
    serverTime,
    startTime,
    endTime,
    snapshot: {
      snapNo,
      list: normalizedList,
    },
    capturedAt: typeof meta.capturedAt === 'string' && meta.capturedAt
      ? meta.capturedAt
      : new Date().toISOString(),
    sourceEndpoint,
  };
}

/**
 * Validates and normalizes a single completed WinGo 30S draw result entry.
 *
 * @param {unknown} item
 * @param {string} capturedAt
 * @param {string} sourceEndpoint
 * @returns {PublicGameResult | null}
 */
function normalizeHistoricalResultItem(item, capturedAt, sourceEndpoint) {
  if (!item || typeof item !== 'object') {
    return null;
  }

  if (item.gameCode && String(item.gameCode).trim() !== TARGET_GAME_CODE) {
    return null;
  }

  const issueNumber = typeof item.issueNumber === 'string' || typeof item.issueNumber === 'number'
    ? String(item.issueNumber).trim()
    : '';
  if (!issueNumber) {
    return null;
  }

  const number = Number(item.number);
  if (!Number.isInteger(number) || number < 0 || number > 9) {
    return null;
  }

  if (typeof item.color !== 'string' || !item.color.trim()) {
    return null;
  }

  const premium = item.premium !== null && item.premium !== undefined
    ? String(item.premium).trim()
    : '';
  if (!premium) {
    return null;
  }

  if (item.sum === null || item.sum === undefined || item.sum === '') {
    return null;
  }
  const sum = Number(item.sum);
  if (!Number.isFinite(sum)) {
    return null;
  }

  return {
    gameType: TARGET_GAME_CODE,
    issueNumber,
    number,
    color: item.color.trim(),
    premium,
    sum,
    capturedAt,
    sourceEndpoint,
  };
}

/**
 * Parses raw historical WinGo 30S draw responses into normalized public results.
 * Supports direct JSON and hex-encoded JSON payloads.
 *
 * @param {unknown} rawPayload
 * @param {{ capturedAt?: string, sourceEndpoint?: string, gameCode?: string }} [meta]
 * @returns {PublicGameResult[]}
 */
export function parseHistoricalResults(rawPayload, meta = {}) {
  const decoded = decodeResponsePayload(rawPayload);
  const unwrapped = unwrapEnvelope(decoded);
  if (!unwrapped) {
    return [];
  }

  const { root, data } = unwrapped;
  const sourceEndpoint = typeof meta.sourceEndpoint === 'string' ? meta.sourceEndpoint : '';
  const detectedGameCode = (!Array.isArray(data) ? data.gameCode : undefined) ?? root.gameCode ?? meta.gameCode;

  if (!isWinGo30SContext(detectedGameCode, sourceEndpoint)) {
    return [];
  }

  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data.list)
      ? data.list
      : Array.isArray(root.list)
        ? root.list
        : null;

  if (!rawList || rawList.length === 0) {
    return [];
  }

  const capturedAt = typeof meta.capturedAt === 'string' && meta.capturedAt
    ? meta.capturedAt
    : new Date().toISOString();

  const parsedResults = [];
  for (const item of rawList) {
    const normalized = normalizeHistoricalResultItem(item, capturedAt, sourceEndpoint);
    if (normalized) {
      parsedResults.push(normalized);
    }
  }

  return parsedResults;
}
