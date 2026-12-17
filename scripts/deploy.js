// npm run deploy — test, upload the Apps Script code, and publish it as a new
// version of the existing Web App deployment (same /exec URL).
//
// One-time setup (see README → "Deploying Apps Script changes"):
//   1. Turn on the Apps Script API: https://script.google.com/home/usersettings
//   2. npx clasp login
//   3. apps-script/.clasp.json      { "scriptId": "...", "rootDir": "src" }
//      apps-script/.deployment.json { "deploymentId": "..." }
//   Both files are git-ignored. `npm run deploy -- --setup` helps create them.
//
// Options:
//   --skip-tests   don't run npm test first
//   --push-only    upload the code but don't publish a new version
//   --setup        show this project's deployments and write the config files

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appsDir = path.join(root, 'apps-script');
const claspFile = path.join(appsDir, '.clasp.json');
const deploymentFile = path.join(appsDir, '.deployment.json');
const args = new Set(process.argv.slice(2));

function fail(message) {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

function step(message) {
  console.log(`\n▸ ${message}`);
}

/** Runs the locally installed clasp with node directly (no shell, works on Windows). */
function clasp(claspArgs, { capture = false } = {}) {
  // Read clasp's package.json from node_modules directly: clasp 3 doesn't
  // export it, so require.resolve('@google/clasp/package.json') fails.
  const pkgPath = path.join(root, 'node_modules', '@google', 'clasp', 'package.json');
  const pkg = readJson(pkgPath);
  if (!pkg || !pkg.bin) fail('clasp is not installed. Run "npm install" first.');
  const bin = path.join(path.dirname(pkgPath), typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.clasp);
  if (!fs.existsSync(bin)) fail('clasp looks incomplete. Run "npm install" again.');
  const res = spawnSync(process.execPath, [bin, ...claspArgs], {
    cwd: appsDir,
    encoding: 'utf8',
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.status !== 0) {
    if (capture) process.stderr.write(res.stderr || res.stdout || '');
    fail(`clasp ${claspArgs.find((a) => !a.startsWith('-'))} failed. If it mentions authorization, run "npx clasp login"; if it mentions the Apps Script API, turn it on at https://script.google.com/home/usersettings.`);
  }
  return res.stdout || '';
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function requireScriptId() {
  const cfg = readJson(claspFile);
  if (!cfg || !cfg.scriptId || /PASTE/.test(cfg.scriptId)) {
    fail(`Missing ${path.relative(root, claspFile)}. Copy apps-script/.clasp.json.example to apps-script/.clasp.json and paste your Script ID (Apps Script → Project Settings → IDs).`);
  }
  if (cfg.rootDir !== 'src') fail('apps-script/.clasp.json must have "rootDir": "src".');
  return cfg.scriptId;
}

function listDeployments() {
  const out = clasp(['--json', 'list-deployments'], { capture: true });
  let list;
  try {
    list = JSON.parse(out.slice(out.indexOf('[')));
  } catch {
    fail('Could not read the list of deployments from clasp.');
  }
  return list.map((d) => ({ id: d.deploymentId, version: d.versionNumber ? String(d.versionNumber) : 'HEAD', description: d.description || '' }));
}

function gitShortSha() {
  const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : 'local';
}

// ------------------------------------------------------------------ setup

if (args.has('--setup')) {
  requireScriptId();
  step('Deployments of this Apps Script project:');
  const deployments = listDeployments().filter((d) => d.version !== 'HEAD');
  if (!deployments.length) fail('No versioned deployments found. Create the Web App once in the editor (Deploy → New deployment → Web app), then run this again.');
  deployments.forEach((d, i) => console.log(`  ${i + 1}. ${d.id}  (version ${d.version}${d.description ? `, "${d.description}"` : ''})`));
  const pick = deployments.length === 1 ? deployments[0] : null;
  if (!pick) {
    console.log(`\nMore than one deployment. Put the one whose URL the extension uses into ${path.relative(root, deploymentFile)}:\n  { "deploymentId": "AKfycb..." }`);
    process.exit(0);
  }
  fs.writeFileSync(deploymentFile, JSON.stringify({ deploymentId: pick.id }, null, 2) + '\n');
  console.log(`\n✓ Saved ${pick.id} to ${path.relative(root, deploymentFile)}.`);
  console.log(`  Web App URL: https://script.google.com/macros/s/${pick.id}/exec`);
  process.exit(0);
}

// ----------------------------------------------------------------- deploy

requireScriptId();
const pushOnly = args.has('--push-only');
let deploymentId = null;
if (!pushOnly) {
  const dep = readJson(deploymentFile);
  deploymentId = dep && dep.deploymentId;
  if (!deploymentId) fail(`Missing ${path.relative(root, deploymentFile)}. Run "npm run deploy -- --setup" to create it.`);
}

if (!args.has('--skip-tests')) {
  step('Running tests');
  const t = spawnSync(process.execPath, ['--test', 'tests/**/*.test.js'], { cwd: root, stdio: 'inherit' });
  if (t.status !== 0) fail('Tests failed — nothing was deployed.');
}

step('Uploading Apps Script files (clasp push)');
clasp(['push', '--force']);

if (pushOnly) {
  console.log('\n✓ Code uploaded. The Web App still serves the previous version until you deploy.');
  process.exit(0);
}

const description = `${gitShortSha()} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
step(`Publishing a new version of deployment ${deploymentId.slice(0, 12)}…`);
clasp(['update-deployment', deploymentId, '--description', description]);

console.log(`\n✓ Deployed. Same Web App URL as before:\n  https://script.google.com/macros/s/${deploymentId}/exec`);
console.log('  If this release changed the sheet layout, the tabs upgrade themselves on the next request or when the sheet is opened.');
