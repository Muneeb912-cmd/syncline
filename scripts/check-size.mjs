// Size budget: gzip size of each package's dist/esm JavaScript must stay under its budget.
// Run `npm run build` first. Usage: node scripts/check-size.mjs
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ROOT, listPackages, walk, report } from './lib/packages.mjs';

const budgets = JSON.parse(readFileSync(join(ROOT, 'scripts', 'size-budgets.json'), 'utf8'));
const failures = [];

for (const { dir, path, json } of listPackages()) {
  if (!(json.name in budgets)) {
    failures.push(`${json.name}: no entry in scripts/size-budgets.json`);
    continue;
  }
  const budget = budgets[json.name];
  if (budget === null) continue;
  const files = walk(join(path, 'dist', 'esm'), (p) => p.endsWith('.js'));
  if (!files.length) {
    failures.push(`${json.name}: no build output in packages/${dir}/dist/esm (run npm run build)`);
    continue;
  }
  const bytes = gzipSync(Buffer.concat(files.map((f) => readFileSync(f))), { level: 9 }).length;
  const line = `${json.name}: ${bytes} B gzip (budget ${budget} B)`;
  if (bytes > budget) failures.push(line);
  else console.log(`  ${line}`);
}

report('size budgets', failures);
