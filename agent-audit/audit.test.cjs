'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const audit = require('./audit.cjs');

test('audit consumes the advisory-repo lint and excludes dormant agents', () => {
  assert.equal(
    audit.resolveLintBin('/repo'),
    '/repo/tools/agent-instruction-lint.cjs',
  );
  assert.deepEqual(audit.activeAgentNames, ['Koda', 'Orion', 'EAB']);
});

test('resolveRuntimeContext prefers local Paperclip files on Mac Mini', () => {
  assert.equal(typeof audit.resolveRuntimeContext, 'function');

  const context = audit.resolveRuntimeContext({
    exists: (target) => target === '/mock/.paperclip/agents',
    localInstructionsBase: '/mock/.paperclip/agents',
    sshKeyNative: '/mock/.ssh/mac-mini',
    sshKeyPosix: '/c/Users/DanPeters/.ssh/mac-mini',
  });

  assert.equal(context.useLocalPaperclip, true);
  assert.equal(context.localInstructionsBase, '/mock/.paperclip/agents');
});

test('resolveRuntimeContext keeps native ssh key when remote mode still needs ssh', () => {
  const context = audit.resolveRuntimeContext({
    exists: (target) => target === '/mock/.ssh/mac-mini',
    localInstructionsBase: '/mock/.paperclip/agents',
    sshKeyNative: '/mock/.ssh/mac-mini',
    sshKeyPosix: '/c/Users/DanPeters/.ssh/mac-mini',
  });

  assert.equal(context.useLocalPaperclip, false);
  assert.equal(context.sshKey, '/mock/.ssh/mac-mini');
});

test('resolveRuntimeContext falls back to the WSL ssh key only when local mode is unavailable', () => {
  const context = audit.resolveRuntimeContext({
    exists: () => false,
    localInstructionsBase: '/mock/.paperclip/agents',
    sshKeyNative: '/mock/.ssh/mac-mini',
    sshKeyPosix: '/c/Users/DanPeters/.ssh/mac-mini',
  });

  assert.equal(context.useLocalPaperclip, false);
  assert.equal(context.sshKey, '/c/Users/DanPeters/.ssh/mac-mini');
});

test('gitRepoRoot discovers repo from the Paperclip wrapper workspace', () => {
  const repoRoot = audit.gitRepoRoot({
    cwd: '/tmp/paperclip-workspace',
    execSync: () => {
      throw new Error('not a git repo');
    },
    exists: (target) =>
      target === '/tmp/paperclip-workspace/clawd/evf-advisory-board/.git' ||
      target ===
        '/tmp/paperclip-workspace/clawd/evf-advisory-board/governance/agent-instruction-contract.md',
  });

  assert.equal(repoRoot, '/tmp/paperclip-workspace/clawd/evf-advisory-board');
});

test('gitRepoRoot still prefers git when cwd is already inside the repo', () => {
  const repoRoot = audit.gitRepoRoot({
    cwd: '/tmp/paperclip-workspace/clawd/evf-advisory-board/governance',
    execSync: (_cmd, options) => {
      assert.equal(options.cwd, '/tmp/paperclip-workspace/clawd/evf-advisory-board/governance');
      return '/tmp/paperclip-workspace/clawd/evf-advisory-board\n';
    },
  });

  assert.equal(repoRoot, '/tmp/paperclip-workspace/clawd/evf-advisory-board');
});
