/**
 * Sheets.js — a small table layer over the spreadsheet tabs.
 *
 * Columns are located by header name, so the owner can reorder columns or add
 * extra ones (for their own notes) without breaking the API. Extra columns are
 * preserved on every write.
 */

// --------------------------------------------------------------- timing
// Per-request timings returned to the extension, so a slow "Update now" can
// say where the time went (waiting for the lock, reading a tab, upgrading).
let TIMING_ = null;

function startTiming_() {
  TIMING_ = { startedAt: Date.now(), lockWaitMs: 0, readMs: {}, upgradeMs: 0 };
}

function noteTiming_(key, ms) {
  if (!TIMING_) return;
  if (key === 'lock') TIMING_.lockWaitMs += ms;
  else if (key === 'upgrade') TIMING_.upgradeMs += ms;
  else TIMING_.readMs[key] = (TIMING_.readMs[key] || 0) + ms;
}

function timingSummary_() {
  if (!TIMING_) return null;
  return { serverMs: Date.now() - TIMING_.startedAt, lockWaitMs: TIMING_.lockWaitMs, upgradeMs: TIMING_.upgradeMs, readMs: TIMING_.readMs };
}

/** One Table per tab per request, so a batch reads each tab only once. */
function tableFrom_(ctx, name) {
  ctx.tables = ctx.tables || {};
  if (!ctx.tables[name]) ctx.tables[name] = new Table(name);
  return ctx.tables[name];
}

function getSpreadsheet_() {
  const id = getConfig_().spreadsheetId;
  let ss = null;
  try {
    ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  } catch (err) {
    throw new ApiError('CONFIG_ERROR', 'The shared spreadsheet could not be opened. Ask the project owner to check the Apps Script setup.');
  }
  if (!ss) {
    throw new ApiError('CONFIG_ERROR', 'No spreadsheet is linked to the Apps Script project. Ask the project owner to check the setup.');
  }
  return ss;
}

class Table {
  constructor(name) {
    const sheet = getSpreadsheet_().getSheetByName(name);
    if (!sheet) {
      throw new ApiError('CONFIG_ERROR', `The "${name}" tab is missing from the spreadsheet. The owner can fix this with Mugen IG Follow > Set up sheets.`);
    }
    const width = sheet.getLastColumn();
    if (width < 1) {
      throw new ApiError('CONFIG_ERROR', `The "${name}" tab has no header row. The owner can fix this with Mugen IG Follow > Set up sheets.`);
    }
    const header = sheet.getRange(1, 1, 1, width).getValues()[0].map((h) => String(h).trim());
    const cols = {};
    HEADERS[name].forEach((h) => {
      const i = header.indexOf(h);
      if (i === -1) {
        throw new ApiError('CONFIG_ERROR', `The "${name}" tab is missing the "${h}" column.`);
      }
      cols[h] = i;
    });
    this.name = name;
    this.sheet = sheet;
    this.cols = cols;
    this.width = width;
    this.rows_ = null;
  }

  /** All data rows as plain objects (cached for the life of this Table). */
  rows() {
    if (this.rows_) return this.rows_;
    const t0 = Date.now();
    const last = this.sheet.getLastRow();
    const values = last < 2 ? [] : this.sheet.getRange(2, 1, last - 1, this.width).getValues();
    noteTiming_(this.name, Date.now() - t0);
    this.rows_ = values.map((vals, i) => this.toObject_(vals, i + 2));
    return this.rows_;
  }

  find(pred) {
    return this.rows().find(pred) || null;
  }

  filter(pred) {
    return this.rows().filter(pred);
  }

  /** Writes the given fields to an existing row, keeping every other cell. */
  update(row, changes) {
    const vals = row._raw.slice();
    Object.keys(changes).forEach((k) => {
      if (!(k in this.cols)) throw new Error(`Unknown column ${k} in ${this.name}`);
      vals[this.cols[k]] = changes[k];
      row[k] = changes[k] === null || changes[k] === undefined ? '' : String(changes[k]);
    });
    row._raw = vals;
    this.sheet.getRange(row._row, 1, 1, this.width).setValues([vals]);
    return row;
  }

  /**
   * One column's values for every data row, in a single read. Much cheaper
   * than rows() on a big tab (used for duplicate checks on ActivityLog).
   */
  columnValues(header) {
    this.colCache_ = this.colCache_ || {};
    if (this.colCache_[header]) return this.colCache_[header];
    if (this.rows_) return (this.colCache_[header] = this.rows_.map((r) => r[header]));
    const t0 = Date.now();
    const last = this.sheet.getLastRow();
    const c = this.cols[header];
    const vals = last < 2 ? [] : this.sheet.getRange(2, c + 1, last - 1, 1).getValues()
      .map((r) => (r[0] instanceof Date ? r[0].toISOString() : r[0] === null || r[0] === undefined ? '' : String(r[0]).trim()));
    noteTiming_(`${this.name}.${header}`, Date.now() - t0);
    this.colCache_[header] = vals;
    return vals;
  }

  /**
   * Visits rows newest-first (bottom up), reading `chunk` rows at a time.
   * Return false from fn to stop. Lets "today" queries skip old history.
   */
  eachFromBottom(fn, chunk) {
    if (this.rows_) {
      for (let i = this.rows_.length - 1; i >= 0; i--) if (fn(this.rows_[i]) === false) return;
      return;
    }
    const size = chunk || 400;
    let end = this.sheet.getLastRow();
    while (end >= 2) {
      const start = Math.max(2, end - size + 1);
      const t0 = Date.now();
      const vals = this.sheet.getRange(start, 1, end - start + 1, this.width).getValues();
      noteTiming_(this.name, Date.now() - t0);
      for (let i = vals.length - 1; i >= 0; i--) {
        if (fn(this.toObject_(vals[i], start + i)) === false) return;
      }
      end = start - 1;
    }
  }

  /** Changes fields on a cached row without writing; follow with writeColumns(). */
  setFields(row, changes) {
    Object.keys(changes).forEach((k) => {
      if (!(k in this.cols)) throw new Error(`Unknown column ${k} in ${this.name}`);
      const v = changes[k] === null || changes[k] === undefined ? '' : changes[k];
      row._raw[this.cols[k]] = v;
      row[k] = String(v);
    });
  }

  /**
   * Writes whole columns from the cached rows — one call per column, so bulk
   * changes (renames, rebalancing) stay fast. Skips columns that didn't change.
   */
  writeColumns(headers, changed) {
    const rows = this.rows();
    if (!rows.length) return;
    headers.forEach((h) => {
      if (changed && !changed[h]) return;
      const c = this.cols[h];
      this.sheet.getRange(2, c + 1, rows.length, 1).setValues(rows.map((r) => [r._raw[c]]));
    });
  }

  append(fields) {
    return this.appendMany([fields])[0];
  }

  /** Appends rows in one write. Must be called while holding the script lock. */
  appendMany(list) {
    if (!list.length) return [];
    const first = Math.max(this.sheet.getLastRow(), 1) + 1;
    const matrix = list.map((fields) => {
      const vals = new Array(this.width).fill('');
      Object.keys(fields).forEach((k) => {
        if (!(k in this.cols)) throw new Error(`Unknown column ${k} in ${this.name}`);
        vals[this.cols[k]] = fields[k];
      });
      return vals;
    });
    this.sheet.getRange(first, 1, matrix.length, this.width).setValues(matrix);
    const objs = matrix.map((vals, i) => this.toObject_(vals, first + i));
    if (this.rows_) Array.prototype.push.apply(this.rows_, objs);
    if (this.colCache_) Object.keys(this.colCache_).forEach((h) => objs.forEach((o) => this.colCache_[h].push(o[h])));
    return objs;
  }

  toObject_(vals, rowNum) {
    const o = { _row: rowNum, _raw: vals };
    Object.keys(this.cols).forEach((h) => {
      const v = vals[this.cols[h]];
      if (v instanceof Date) o[h] = isNaN(v.getTime()) ? '' : v.toISOString();
      else o[h] = v === null || v === undefined ? '' : String(v).trim();
    });
    return o;
  }
}

/**
 * Runs fn while holding the script-wide lock, so writes never interleave.
 * Apps Script buffers sheet writes, so they're flushed before the lock opens:
 * otherwise a buffered write could land after someone else has already read
 * the old rows, or after a sort has moved them.
 */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  const t0 = Date.now();
  const got = lock.tryLock(LOCK_WAIT_MS);
  noteTiming_('lock', Date.now() - t0);
  if (!got) {
    throw new ApiError('BUSY', 'The shared sheet is busy right now. Please try again in a moment.');
  }
  try {
    return fn();
  } finally {
    try {
      SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }
  }
}
