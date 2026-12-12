// Check a sync server against the protocol's conformance scenarios (spec/vectors/server/).
// Run `npm run build` first.
// Usage: node scripts/conformance.mjs                    check the reference server (HTTP)
//        node scripts/conformance.mjs --url http://localhost:3000/sync [--control <url>]
//        node scripts/conformance.mjs --serve 4000       run the reference server to test against
// Your server needs the test control endpoint described in spec/vectors/README.md. Every scenario
// deletes all its data, so never point this at a real database.
import { httpTarget, runScenario, sqliteStore } from '@syncline/server';
import { conformanceServer, openSqlite } from '../test/support/http-server.mjs';
import { loadScenarios } from '../test/support/vectors.mjs';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const Database = await openSqlite();
const reference = (port) => conformanceServer({ port, ...(Database ? { store: () => sqliteStore(new Database(':memory:')) } : {}) });

if (opt('serve') !== undefined) {
  const { url } = await reference(Number(opt('serve')));
  console.log(`reference server on ${url} (${Database ? 'SQLite' : 'memory'}); sign in with "Authorization: Bearer <user>"`);
} else {
  const own = opt('url') ? null : await reference();
  const url = opt('url') ?? own.url;
  const target = httpTarget({ url, ...(opt('control') ? { controlUrl: opt('control') } : {}) });
  const scenarios = loadScenarios();
  let failed = 0;
  for (const s of scenarios) {
    const problem = await runScenario(s, target).catch((err) => `${err.message}${err.cause ? ` (${err.cause.message || err.cause.code})` : ''}`);
    if (!problem) continue;
    failed++;
    console.error(`✗ ${s.file}: ${s.name}\n    ${problem}`);
  }
  if (own) await own.close();
  console.log(`${scenarios.length - failed}/${scenarios.length} scenarios pass against ${url}`);
  if (failed) process.exitCode = 1;
  else console.log('✓ conformance');
}
