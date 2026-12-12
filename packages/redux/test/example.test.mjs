// Phase 3's exit test: an existing Redux Toolkit app gets sync by writing fewer than 30 lines.
// compat/redux/ runs both versions of the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from '../../../scripts/lib/packages.mjs';

test('adding sync to the example app takes fewer than 30 new lines and no component changes', () => {
  const r = spawnSync('git', ['diff', '--no-index', '--numstat', 'before', 'after'], { cwd: join(ROOT, 'examples', 'redux-todo'), encoding: 'utf8' });
  const rows = r.stdout.trim().split('\n').map((line) => line.split('\t'));
  assert.ok(rows.length >= 2, r.stderr);
  const added = rows.reduce((n, [plus]) => n + Number(plus), 0);
  assert.ok(added < 30, `${added} lines added`);
  assert.ok(!rows.some(([, , file]) => file.includes('App.tsx')), 'components are the same');
});
