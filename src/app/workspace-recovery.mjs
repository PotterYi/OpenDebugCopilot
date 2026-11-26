import { listPendingWorkspaceJournals } from '../core/inplace-session.mjs';

/**
 * Finalize pending workspace journals that a user forgot to keep/discard.
 * Keeping is non-destructive and releases the repo lock so a new diagnosis can
 * proceed. Active runs (current process or concurrent follow-ups) are excluded.
 *
 * @param {{
 *   runsRoot: string,
 *   excludeRunIds?: Set<string>,
 *   listPending?: (runsRoot: string) => Promise<Array<{ runId: string }>>,
 *   finalize: (runId: string) => Promise<{ ok: boolean, error?: string }>
 * }} options
 */
export async function autoKeepForgottenWorkspaceSessions({
  runsRoot,
  excludeRunIds = new Set(),
  listPending = listPendingWorkspaceJournals,
  finalize,
} = {}) {
  if (typeof finalize !== 'function') throw new Error('autoKeepForgottenWorkspaceSessions requires finalize');
  let pending = [];
  try {
    pending = await listPending(runsRoot);
  } catch (error) {
    return { kept: [], failed: [], skipped: [], scanError: error?.message ?? String(error) };
  }
  const kept = [];
  const failed = [];
  const skipped = [];
  for (const item of pending) {
    if (!item?.runId || excludeRunIds.has(item.runId)) {
      if (item?.runId) skipped.push(item.runId);
      continue;
    }
    try {
      const outcome = await finalize(item.runId);
      if (outcome?.ok) kept.push(item.runId);
      else failed.push({ runId: item.runId, error: outcome?.error ?? '保留工作区修改失败' });
    } catch (error) {
      failed.push({ runId: item.runId, error: error?.message ?? String(error) });
    }
  }
  return { kept, failed, skipped };
}
