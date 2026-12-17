// Talks to the Google Apps Script Web App.

import { DEFAULTS } from './constants.js';

export class ApiRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = code;
  }
}

/** Errors where the request may not have reached the server, or should simply be retried later. */
export function isTransient(err) {
  return ['NETWORK', 'TIMEOUT', 'SERVER_UNAVAILABLE', 'BUSY', 'INTERNAL', 'CONFIG_ERROR'].includes(err && err.code);
}

/**
 * Sends one API call.
 *   - JSON is sent as text/plain so Apps Script needs no CORS preflight.
 *   - credentials: 'omit' — no Google (or any other) cookies are sent.
 *   - The access key goes in the request body, never in the URL.
 */
export async function callApi({ fetchImpl, config, action, payload, timeoutMs = DEFAULTS.requestTimeoutMs, requestId }) {
  if (!config || !config.apiUrl || !config.operatorId || !config.token) {
    throw new ApiRequestError('NOT_CONFIGURED', 'This extension is not set up yet. Open Settings.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(config.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, operatorId: config.operatorId, token: config.token, requestId, payload: payload || {} }),
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new ApiRequestError('TIMEOUT', 'The server took too long to respond.');
    throw new ApiRequestError('NETWORK', 'Could not reach the server. Check your internet connection.');
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    if (res.status >= 500 || res.status === 429) {
      throw new ApiRequestError('SERVER_UNAVAILABLE', 'Google Apps Script is unavailable right now.');
    }
    throw new ApiRequestError(`HTTP_${res.status}`, res.status === 404
      ? 'The Web App URL was not found. Ask the project owner for the current URL.'
      : `The server refused the request (HTTP ${res.status}). Ask the project owner to check the deployment.`);
  }

  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body.ok !== 'boolean') {
    throw new ApiRequestError('DEPLOYMENT_ACCESS', 'The Web App returned a web page instead of data. Ask the project owner to set the deployment access to "Anyone".');
  }
  if (!body.ok) {
    const e = body.error || {};
    throw new ApiRequestError(String(e.code || 'INTERNAL'), String(e.message || 'The server reported an error.'));
  }
  return body.data;
}
