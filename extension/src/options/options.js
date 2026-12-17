import { h, clear, send } from '../ui/dom.js';
import { parseConfigFile, validateConfig } from '../lib/validation.js';

const $ = (id) => document.getElementById(id);
const form = $('form');
let hasSavedToken = false;

function showStatus(kind, text) {
  const el = clear($('status'));
  if (text) el.append(h('div', { class: `banner ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, h('div', { class: 'grow', text })));
}

function showFieldErrors(errors = {}) {
  document.querySelectorAll('.err').forEach((el) => { el.textContent = errors[el.dataset.for] || ''; });
}

function fill(settings) {
  if (!settings) return;
  ['apiUrl', 'operatorId', 'dailyGoal', 'syncIntervalMinutes'].forEach((k) => {
    if (settings[k] !== undefined && settings[k] !== null && settings[k] !== '') $(k).value = settings[k];
  });
  if (settings.token) $('token').value = settings.token;
}

function readForm() {
  return {
    apiUrl: $('apiUrl').value,
    operatorId: $('operatorId').value,
    token: $('token').value,
    operatorName: $('operatorName').value.trim(),
    dailyGoal: $('dailyGoal').value,
    syncIntervalMinutes: $('syncIntervalMinutes').value,
  };
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = readForm();
  const { errors } = validateConfig(input, hasSavedToken ? { token: 'x'.repeat(32) } : null);
  showFieldErrors(errors);
  if (Object.keys(errors).length) {
    showStatus('error', 'Please fix the highlighted fields.');
    return;
  }
  $('save').disabled = true;
  showStatus('info', 'Checking the connection…');
  const res = await send('saveSettings', { settings: input });
  $('save').disabled = false;
  if (!res.ok) {
    showFieldErrors(res.error.fields || {});
    showStatus('error', `Not saved: ${res.error.message}`);
    return;
  }
  $('token').value = '';
  hasSavedToken = true;
  $('token').placeholder = 'Saved — leave blank to keep it';
  showStatus('success', `${res.view.notice ? res.view.notice.text : 'Saved.'} You can close this tab and open the extension from the toolbar.`);
});

$('import').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (!file) return;
  try {
    fill(parseConfigFile(await file.text()));
    showStatus('info', 'Settings loaded from the file. Check them, then press "Test connection and save".');
  } catch (err) {
    showStatus('error', err.message);
  }
});

(async () => {
  const res = await send('getView');
  const v = res.view;
  if (v && v.settings) {
    fill(v.settings);
    hasSavedToken = v.settings.hasToken;
    if (hasSavedToken) $('token').placeholder = 'Saved — leave blank to keep it';
    if (v.operator) showStatus('success', `Connected as ${v.operator.operator_name}.`);
  } else {
    showStatus('info', 'Welcome! Enter the details from the project owner to connect this Chrome profile.');
  }
})();
