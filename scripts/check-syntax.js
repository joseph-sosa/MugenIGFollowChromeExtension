// Syntax-checks every extension and Apps Script source file.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const roots = ['extension/src', 'apps-script/src'];
let failed = 0;
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return walk(p);
  if (!p.endsWith('.js')) return;
  try {
    execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
  } catch (err) {
    failed++;
    console.error(`✗ ${p}\n${err.stderr}`);
  }
});
roots.forEach(walk);
console.log(failed ? `${failed} file(s) failed` : 'All files parse.');
process.exit(failed ? 1 : 0);
