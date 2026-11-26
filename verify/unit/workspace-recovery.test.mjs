import test from 'node:test';
import assert from 'node:assert/strict';
import { autoKeepForgottenWorkspaceSessions } from '../../src/app/workspace-recovery.mjs';

test('auto-keeps forgotten sessions and skips active runs', async () => {
  const finalized = [];
  const result = await autoKeepForgottenWorkspaceSessions({
    runsRoot: '/runs',
    excludeRunIds: new Set(['active-run']),
    listPending: async () => ([
      { runId: 'forgotten-a' },
      { runId: 'active-run' },
      { runId: 'forgotten-b' },
      { runId: 'forgotten-c' },
    ]),
    finalize: async (runId) => {
      finalized.push(runId);
      if (runId === 'forgotten-c') return { ok: false, error: 'lock busy' };
      return { ok: true };
    },
  });
  assert.deepEqual(finalized, ['forgotten-a', 'forgotten-b', 'forgotten-c']);
  assert.deepEqual(result.kept, ['forgotten-a', 'forgotten-b']);
  assert.deepEqual(result.skipped, ['active-run']);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].runId, 'forgotten-c');
  assert.match(result.failed[0].error, /lock busy/);
});

test('auto-keep tolerates journal scan failures without blocking diagnosis', async () => {
  const result = await autoKeepForgottenWorkspaceSessions({
    runsRoot: '/runs',
    listPending: async () => { throw new Error('cannot read runs'); },
    finalize: async () => ({ ok: true }),
  });
  assert.deepEqual(result.kept, []);
  assert.deepEqual(result.failed, []);
  assert.match(result.scanError, /cannot read runs/);
});
