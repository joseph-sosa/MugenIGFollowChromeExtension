/**
 * Code.js — Web App entry points.
 *
 * Request (POST body, JSON sent as text/plain to avoid a CORS preflight):
 *   { action, operatorId, token, requestId?, payload? }
 * Response:
 *   { ok: true,  data, requestId, apiVersion }
 *   { ok: false, error: { code, message }, requestId, apiVersion }
 */

function actions_() {
  return {
    ping: apiPing_,
    registerOperator: apiRegisterOperator_,
    registerAccount: apiRegisterAccount_,
    updateAccount: apiUpdateAccount_,
    claimNext: apiClaimNext_,
    updateStatus: apiUpdateStatus_,
    heartbeat: apiHeartbeat_,
    releaseClaim: apiReleaseClaim_,
    syncActivity: apiSyncActivity_,
    getState: apiGetState_,
    listActivity: apiListActivity_,
    sync: apiSync_,
  };
}

function doPost(e) {
  let requestId = '';
  startTiming_();
  try {
    const body = e && e.postData && e.postData.contents;
    if (!body) throw new ApiError('BAD_REQUEST', 'Empty request.');
    if (body.length > MAX_REQUEST_BYTES) throw new ApiError('BAD_REQUEST', 'Request is too large.');
    let req;
    try {
      req = JSON.parse(body);
    } catch (_) {
      throw new ApiError('BAD_REQUEST', 'Request body is not valid JSON.');
    }
    if (!req || typeof req !== 'object' || Array.isArray(req)) throw new ApiError('BAD_REQUEST', 'Request must be a JSON object.');
    requestId = typeof req.requestId === 'string' ? req.requestId.slice(0, 64) : '';
    const data = handleRequest_(req);
    return jsonOutput_({ ok: true, data, requestId, apiVersion: API_VERSION, timing: timingSummary_() });
  } catch (err) {
    const known = err instanceof ApiError;
    if (!known) console.error(err && err.stack ? err.stack : err);
    return jsonOutput_({
      ok: false,
      error: {
        code: known ? err.code : 'INTERNAL',
        message: known ? err.message : 'Unexpected server error. Please try again shortly.',
      },
      requestId,
      apiVersion: API_VERSION,
      timing: timingSummary_(),
    });
  }
}

/** Health check only. Returns no data. */
function doGet() {
  return jsonOutput_({ ok: true, data: { service: 'mugen-ig-follow', apiVersion: API_VERSION } });
}

function handleRequest_(req) {
  const table = actions_();
  const action = req.action;
  if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(table, action)) {
    throw new ApiError('BAD_REQUEST', 'Unknown action.');
  }
  const operator = authenticate_(req);
  ensureSchema_(); // upgrades the tabs once after a deploy that changed the layout
  const payload = req.payload && typeof req.payload === 'object' && !Array.isArray(req.payload) ? req.payload : {};
  return table[action](operator, payload);
}

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
