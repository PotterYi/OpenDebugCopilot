import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolEnv, expandEnvValue, mergePathValues } from '../../src/core/tool-env.mjs';

test('expands percent variables recursively and case-insensitively', () => {
  assert.equal(
    expandEnvValue('%MAVEN_HOME%/bin;%USERPROFILE%/x', {
      MAVEN_HOME: 'C:/tools/maven',
      UserProfile: 'C:/Users/me',
    }),
    'C:/tools/maven/bin;C:/Users/me/x',
  );
  assert.equal(
    expandEnvValue('%A%', { A: '%B%', B: 'C:/b' }),
    'C:/b',
  );
});

test('merges machine PATH before user PATH and removes duplicates', () => {
  assert.equal(
    mergePathValues('C:/Windows;C:/tools', 'C:/tools;C:/user', ''),
    'C:/Windows;C:/tools;C:/user',
  );
});

test('expands base PATH entries even when registry PATH is present', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows PATH semantics only');
    return;
  }
  const env = await buildToolEnv({
    baseEnv: {
      PATH: '%MAVEN_HOME%/bin;%SystemRoot%/system32',
      MAVEN_HOME: 'C:/tools/maven',
      SystemRoot: 'C:/Windows',
    },
  });
  assert.ok(env.PATH.toLowerCase().includes('c:/tools/maven/bin'));
  assert.ok(!/%MAVEN_HOME%/i.test(env.PATH));
  assert.ok(env.PATH.toLowerCase().includes('c:/windows/system32'));
});
