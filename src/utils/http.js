/**
 * Shared HTTP & Forge API utilities for PRISM.
 * Handles timeouts, safe JSON/text parsing, rate-limit & permission errors,
 * and pagination without exposing credentials or tokens.
 */

export const DEFAULT_TIMEOUT_MS = 10000;

export class ApiError extends Error {
  constructor(message, { status = null, code = 'API_ERROR', service = 'unknown', retryable = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.service = service;
    this.retryable = retryable;
  }
}

/**
 * Classifies an HTTP status code into a normalized error code.
 */
export function classifyHttpStatus(status) {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'UPSTREAM_ERROR';
  return 'HTTP_ERROR';
}

/**
 * Executes a Forge API request with a timeout and normalized error handling.
 * @param {Function} requestFn - Function returning a Fetch-like Response promise
 * @param {object} options
 * @returns {Promise<{ ok: boolean, status: number, data: any, text: string, headers: any }>}
 */
export async function executeRequest(requestFn, {
  service = 'unknown',
  responseType = 'json',
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  let timeoutId;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new ApiError(`${service} request timed out after ${timeoutMs}ms`, {
          code: 'TIMEOUT',
          service,
          retryable: true,
        }));
      }, timeoutMs);
    });

    const response = await Promise.race([requestFn(), timeoutPromise]);
    clearTimeout(timeoutId);

    const status = response?.status ?? 0;
    const rawText = typeof response?.text === 'function' ? await response.text() : '';

    if (!response?.ok) {
      const code = classifyHttpStatus(status);
      throw new ApiError(`${service} API returned HTTP ${status}`, {
        status,
        code,
        service,
        retryable: status === 429 || status >= 500,
      });
    }

    let data = rawText;
    if (responseType === 'json') {
      if (!rawText) {
        data = null;
      } else {
        try {
          data = JSON.parse(rawText);
        } catch {
          throw new ApiError(`${service} API returned malformed JSON`, {
            status,
            code: 'MALFORMED_RESPONSE',
            service,
          });
        }
      }
    }

    return {
      ok: true,
      status,
      data,
      text: rawText,
      headers: response.headers || null,
    };
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof ApiError) throw err;
    throw new ApiError(err?.message || `${service} network failure`, {
      code: 'NETWORK_ERROR',
      service,
      retryable: true,
    });
  }
}

/**
 * Safely truncates a string to maxLen characters, appending a truncation marker.
 */
export function truncateText(text, maxLen = 4000) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n... [truncated ${text.length - maxLen} chars]`;
}
