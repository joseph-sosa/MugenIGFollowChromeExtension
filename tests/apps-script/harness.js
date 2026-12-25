// Loads the Apps Script sources into a Node vm context with in-memory fakes of
// SpreadsheetApp, LockService, PropertiesService, Utilities, etc.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../../apps-script/src');

class FakeRange {
  constructor(sheet, row, col, nr, nc) {
    Object.assign(this, { sheet, row, col, nr, nc });
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.nr; r++) {
      const line = this.sheet.data[this.row - 1 + r] || [];
      const vals = [];
      for (let c = 0; c < this.nc; c++) {
        const v = line[this.col - 1 + c];
        vals.push(v === undefined ? '' : v);
      }
      out.push(vals);
    }
    return out;
  }
  setValues(matrix) {
    if (matrix.length !== this.nr || matrix.some((r) => r.length !== this.nc)) {
      throw new Error(`setValues size mismatch: range ${this.nr}x${this.nc}`);
    }
    matrix.forEach((vals, r) => {
      const idx = this.row - 1 + r;
      while (this.sheet.data.length <= idx) this.sheet.data.push([]);
      vals.forEach((v, c) => { this.sheet.data[idx][this.col - 1 + c] = v; });
    });
    this.sheet.writes++;
    return this;
  }
  clearContent() { return this.setValues(Array.from({ length: this.nr }, () => new Array(this.nc).fill(''))); }
  /** Sorts whole rows; a tab with a filter hiding rows leaves them alone. */
  sort(col) {
    if (this.sheet.filtered) return this;
    const from = this.row - 1;
    const rows = this.sheet.data.slice(from, from + this.nr).sort((a, b) => a[col - 1] - b[col - 1]);
    this.sheet.data.splice(from, this.nr, ...rows);
    return this;
  }
  setFontWeights(m) {
    if (m.length !== this.nr || m.some((r) => r.length !== this.nc)) throw new Error('setFontWeights size mismatch');
    return this;
  }
  getA1Notation() { return String.fromCharCode(64 + this.col) + this.row; }
  getSheet() { return this.sheet; }
  setNumberFormat(f) { this.sheet.formats[`${this.row},${this.col}`] = f; return this; }
  setFontWeight() { return this; }
  setFontSize() { return this; }
  setFontColor() { return this; }
  setHorizontalAlignment() { return this; }
  setDataValidation(rule) { this.sheet.validations[`${this.row},${this.col}`] = rule; return this; }
}

class FakeSheet {
  constructor(name) {
    this.name = name;
    this.data = [];
    this.writes = 0;
    this.hidden = new Set();
    this.formats = {};
    this.validations = {};
  }
  getLastRow() {
    for (let i = this.data.length - 1; i >= 0; i--) {
      if ((this.data[i] || []).some((v) => v !== '' && v !== undefined)) return i + 1;
    }
    return 0;
  }
  getLastColumn() {
    return this.data.reduce((m, r) => {
      let last = 0;
      (r || []).forEach((v, i) => { if (v !== '' && v !== undefined) last = i + 1; });
      return Math.max(m, last);
    }, 0);
  }
  getMaxColumns() { return 26; }
  getMaxRows() { return Math.max(1000, this.data.length); }
  getRange(row, col, nr = 1, nc = 1) {
    if (typeof row === 'string') { // A1 notation, single cell
      const m = row.match(/^([A-Z])(\d+)$/);
      return new FakeRange(this, Number(m[2]), m[1].charCodeAt(0) - 64, 1, 1);
    }
    if (row < 1 || col < 1 || nr < 1 || nc < 1) throw new Error('bad range');
    return new FakeRange(this, row, col, nr, nc);
  }
  getName() { return this.name; }
  insertRowsAfter(row, n) {
    this.data.splice(row, 0, ...Array.from({ length: n }, () => []));
    const shift = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => {
      const [r, c] = k.split(',').map(Number);
      return [`${r > row ? r + n : r},${c}`, v];
    }));
    this.formats = shift(this.formats);
    this.validations = shift(this.validations);
  }
  setFrozenRows() {}
  setColumnWidth() {}
  hideColumns(col) { this.hidden.add(col); }
  showColumns(col) { this.hidden.delete(col); }
  /** Header names of hidden columns (for tests). */
  hiddenHeaders() { return [...this.hidden].sort((a, b) => a - b).map((c) => this.data[0][c - 1]); }
}

class FakeSpreadsheet {
  constructor() { this.sheets = new Map(); }
  getSheetByName(n) { return this.sheets.get(n) || null; }
  getSpreadsheetTimeZone() { return 'America/Chicago'; }
  insertSheet(n) { const s = new FakeSheet(n); this.sheets.set(n, s); return s; }
}

export function createHarness({ start = '2026-12-16T15:00:00.000Z' } = {}) {
  const spreadsheet = new FakeSpreadsheet();
  const props = new Map();
  const triggers = { list: [], denied: false };
  const clock = { now: Date.parse(start) };
  const lockState = { held: false, acquired: 0, released: 0, failNext: false };

  const context = {
    console: { log() {}, error() {} },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      openById: () => spreadsheet,
      flush: () => { lockState.flushedWhileHeld = lockState.held; },
      newDataValidation: () => {
        const rule = {};
        const b = {
          requireFormulaSatisfied(f) { rule.formula = f; return b; },
          requireValueInList(list, show) { rule.list = [...list]; rule.showDropdown = show; return b; },
          setAllowInvalid(v) { rule.allowInvalid = v; return b; },
          setHelpText(t) { rule.help = t; return b; },
          build() { return rule; },
        };
        return b;
      },
    },
    ScriptApp: {
      getProjectTriggers: () => {
        if (triggers.denied) throw new Error('no permission');
        return triggers.list.map((t) => ({ getHandlerFunction: () => t.handler }));
      },
      newTrigger: (handler) => ({ timeBased: () => ({ everyMinutes: (minutes) => ({ create: () => { triggers.list.push({ handler, minutes }); } }) }) }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => { props.set(k, String(v)); },
        deleteProperty: (k) => { props.delete(k); },
      }),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (lockState.failNext) { lockState.failNext = false; return false; }
          if (lockState.held) throw new Error('re-entrant lock in test');
          lockState.held = true;
          lockState.acquired++;
          return true;
        },
        releaseLock: () => { lockState.held = false; lockState.released++; },
      }),
    },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, str) => Array.from(crypto.createHash(alg).update(str, 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b)),
      formatDate: (d, tz, f) => (f === 'h:mm a'
        ? new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(d).replace(/\u202f/g, ' ')
        : new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)),
    },
    Session: { getScriptTimeZone: () => 'America/Chicago' },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (s) => ({ content: s, setMimeType() { return this; } }),
    },
  };
  vm.createContext(context);
  const code = fs.readdirSync(SRC).filter((f) => f.endsWith('.js')).sort()
    .map((f) => fs.readFileSync(path.join(SRC, f), 'utf8')).join('\n;\n');
  vm.runInContext(code + '\n;now_ = function () { return new Date(__clock.now); };', Object.assign(context, { __clock: clock }));

  const g = context;
  const api = {
    g, spreadsheet, props, clock, lockState, triggers,
    advanceMinutes(m) { clock.now += m * 60000; },
    sheet(name) { return spreadsheet.getSheetByName(name); },
    /** Rows of a tab as objects keyed by header. */
    rows(name) {
      const s = spreadsheet.getSheetByName(name);
      const [header, ...rest] = s.data;
      return rest.filter((r) => r && r.some((v) => v !== '')).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
    },
    addTargets(usernames) {
      const s = spreadsheet.getSheetByName('Targets');
      const header = s.data[0];
      usernames.forEach((u) => {
        const row = new Array(header.length).fill('');
        row[header.indexOf('username')] = u;
        s.data.push(row);
      });
    },
    /** Calls doPost like the Web App would and returns the parsed envelope. */
    post(body) {
      const out = g.doPost({ postData: { contents: typeof body === 'string' ? body : JSON.stringify(body) } });
      return JSON.parse(out.content);
    },
    client(op) {
      return (action, payload) => api.post({ action, operatorId: op.operator_id, token: op.token, payload });
    },
  };
  return api;
}
