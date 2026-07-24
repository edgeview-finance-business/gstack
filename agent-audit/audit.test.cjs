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

test('local Paperclip curl uses authenticated config, run-id, and fail-with-body', () => {
  const calls = [];
  const result = audit.httpRequest(
    'POST',
    '/api/companies/company/issues',
    { title: 'x' },
    {
      runtime: { useLocalPaperclip: true },
      env: { PAPERCLIP_API_KEY: 'pcp_secret', PAPERCLIP_RUN_ID: 'run-123' },
      spawnSync: (command, args, options) => {
        calls.push({ command, args, options });
        return { status: 0, stdout: '{"id":"issue-1"}', stderr: '' };
      },
    },
  );

  assert.deepEqual(result, { id: 'issue-1' });
  assert.equal(calls[0].command, 'curl');
  assert.ok(calls[0].args.includes('--fail-with-body'));
  assert.deepEqual(calls[0].args.slice(-2), ['--config', '-']);
  assert.match(calls[0].options.input, /Authorization: Bearer pcp_secret/);
  assert.match(calls[0].options.input, /X-Paperclip-Run-Id: run-123/);
  assert.doesNotMatch(calls[0].args.join(' '), /pcp_secret/);
});

test('SSH Paperclip curl keeps credentials off argv and fails on non-2xx', () => {
  const calls = [];
  assert.throws(
    () =>
      audit.httpRequest('GET', '/api/issues/issue-1', null, {
        runtime: {
          useLocalPaperclip: false,
          sshKey: '/mock/.ssh/mac-mini',
        },
        env: { PAPERCLIP_API_KEY: 'pcp_secret' },
        spawnSync: (command, args, options) => {
          calls.push({ command, args, options });
          return { status: 22, stdout: '{"error":"forbidden"}', stderr: 'curl: (22)' };
        },
      }),
    /Paperclip API GET .* failed/,
  );

  assert.equal(calls[0].command, 'ssh');
  assert.match(calls[0].args.at(-1), /curl .*--fail-with-body.*--config -/);
  assert.doesNotMatch(calls[0].args.join(' '), /pcp_secret/);
  assert.match(calls[0].options.input, /Authorization: Bearer pcp_secret/);
});

test('auto-filed drift and crash issues carry FC-004 AVD blocks and route to Koda', () => {
  const drift = audit.buildDriftFixIssueBody(
    {
      contract_version: '1.0.3',
      findings: [
        {
          id: 'P0-example',
          agents: ['Koda'],
          description: 'example drift',
        },
      ],
    },
    {
      new_p0: 1,
      new_p0_ids: ['P0-example'],
      new_p1: 0,
      resolved: 0,
      against_prior: 'prior.json',
    },
  );
  const bug = audit.buildBugIssueBody('boom');

  for (const issue of [drift, bug]) {
    assert.match(issue.description, /paperclip-avd-definition-of-success:start/);
    assert.match(issue.description, /Acceptance check artefact:/);
    assert.match(issue.description, /paperclip-avd-definition-of-success:end/);
    assert.equal(issue.assigneeAgentId, '67e2e675-0a47-4e96-87e3-7714a812a164');
  }
});
