#!/usr/bin/env node
/**
 * audit.cjs — /gstack-agent-audit orchestrator
 *
 * Weekly agent reliability audit for the 3 active Paperclip-native EVF agents.
 *
 * Pipeline:
 *   1. SSH to Mac Mini, copy 12 instruction files (3 agents × 4 file types)
 *      into a local temp dir.
 *   2. Run the advisory repo's canonical agent-instruction-lint.cjs against
 *      each file.
 *   3. Query Paperclip API for behavioural signals (productive-rate + stranded
 *      issues) per agent over trailing 24h + 7d.
 *   4. Aggregate to a weekly snapshot at governance/audits/weekly/{ISO-date}.json.
 *   5. Diff against prior week if it exists (new_p0 / new_p1 / resolved).
 *   6. If new_p0 > 0: file [NEEDS-FIX] Paperclip issue routed to Koda @ high (agent-bundle drift,
 *      restore from MC-repo SoT). Config-drift routing per EDG-11335. NOT a [DAN-FYI].
 *   7. If crash: file [BUG] issue routed to Koda with stderr.
 *   8. Append analytics line to ~/.gstack/analytics/agent-audit.jsonl.
 *
 * Pure Node 18+ stdlib. Shells out to ssh + scp + node only.
 *
 * Usage:
 *   node audit.cjs                  # full weekly run
 *   node audit.cjs --dry-run        # skip Paperclip writes (still emit JSON)
 *   node audit.cjs --no-issue       # skip Paperclip issue creation regardless
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// Constants — Paperclip topology + agent UUIDs (per reference_paperclip_runtime_topology.md)
// ---------------------------------------------------------------------------

const PAPERCLIP_HOST = '127.0.0.1';
const PAPERCLIP_PORT = 3100;
const COMPANY_ID = '0f67b51d-141a-4ee6-9c84-73a3e9ee3fe1';
const SSH_HOST = 'danpeters@dans-mac-mini';
const SSH_KEY_POSIX = '/c/Users/DanPeters/.ssh/mac-mini';   // Windows-Bash path
const SSH_KEY_NATIVE = path.join(os.homedir(), '.ssh', 'mac-mini'); // Mac path fallback
const LOCAL_INSTRUCTIONS_BASE = path.join(
  os.homedir(),
  '.paperclip',
  'instances',
  'default',
  'companies',
  COMPANY_ID,
  'agents',
);
const REMOTE_INSTRUCTIONS_BASE = `~/.paperclip/instances/default/companies/${COMPANY_ID}/agents`;

const ACTIVE_AGENTS = [
  { name: 'Koda',  uuid: '67e2e675-0a47-4e96-87e3-7714a812a164' },
  { name: 'Orion', uuid: 'ae76d782-7cab-4b44-a65e-be268394eb43' },
  { name: 'EAB',   uuid: 'd8ebb5d7-1752-4bde-88a7-d3fbf93dcc7c' },
];
const activeAgentNames = ACTIVE_AGENTS.map((agent) => agent.name);

// Config-drift routing (EDG-11335): agent-bundle drift is restored from the MC-repo SoT by Koda.
const KODA_AGENT_ID = '67e2e675-0a47-4e96-87e3-7714a812a164';
const FILE_TYPES = ['AGENTS.md', 'HEARTBEAT.md', 'SOUL.md', 'TOOLS.md'];

// CLI flags
const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.includes('--dry-run');
const NO_ISSUE = ARGS.includes('--no-issue') || DRY_RUN;

const START_TS = Date.now();
const TODAY_ISO = new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(msg) {
  process.stderr.write(`[agent-audit] ${msg}\n`);
}

function pathApiFor(target) {
  return target && target.includes('/') && !target.includes('\\') ? path.posix : path;
}

function resolveLintBin(repoRoot) {
  return pathApiFor(repoRoot).join(repoRoot, 'tools', 'agent-instruction-lint.cjs');
}

function isRepoRoot(candidate, options = {}) {
  const exists = options.exists || fs.existsSync;
  if (!candidate) return false;
  const pathApi = pathApiFor(candidate);
  return (
    exists(pathApi.join(candidate, '.git')) &&
    exists(pathApi.join(candidate, 'governance', 'agent-instruction-contract.md'))
  );
}

function gitRepoRoot(options = {}) {
  const cwd = options.cwd || process.cwd();
  const exec = options.execSync || execSync;
  const exists = options.exists || fs.existsSync;

  try {
    return exec('git rev-parse --show-toplevel', { cwd, encoding: 'utf8' }).trim();
  } catch {
    // Paperclip wakes EAB in a wrapper workspace whose repo checkout usually
    // lives at ./clawd/evf-advisory-board. Fall back to marker-based discovery.
  }

  const ancestorChain = [];
  const cwdPath = pathApiFor(cwd);
  let probe = cwdPath.resolve(cwd);
  while (true) {
    ancestorChain.push(probe);
    const parent = cwdPath.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const candidates = [];
  for (const base of ancestorChain) {
    const basePath = pathApiFor(base);
    candidates.push(base);
    candidates.push(basePath.join(base, 'evf-advisory-board'));
    candidates.push(basePath.join(base, 'clawd', 'evf-advisory-board'));
  }
  candidates.push(path.join(os.homedir(), 'clawd-eab', 'evf-advisory-board'));

  for (const candidate of candidates) {
    if (isRepoRoot(candidate, { exists })) {
      return candidate;
    }
  }

  throw new Error(
    `Not in a git repo and could not auto-discover evf-advisory-board from ${cwd}`,
  );
}

function resolveRuntimeContext(options = {}) {
  const exists = options.exists || fs.existsSync;
  const localInstructionsBase = options.localInstructionsBase || LOCAL_INSTRUCTIONS_BASE;
  const sshKeyNative = options.sshKeyNative || SSH_KEY_NATIVE;
  const sshKeyPosix = options.sshKeyPosix || SSH_KEY_POSIX;
  const useLocalPaperclip = exists(localInstructionsBase);

  return {
    useLocalPaperclip,
    localInstructionsBase,
    sshKey: exists(sshKeyNative) ? sshKeyNative : sshKeyPosix,
  };
}

function pickSshKey() {
  // Prefer the POSIX-style path on Windows-Bash (per feedback_runtime_topology_first.md);
  // fall back to native homedir path on Mac Mini.
  return resolveRuntimeContext().sshKey;
}

function sshExec(remoteCmd) {
  const key = pickSshKey();
  const result = spawnSync('ssh', ['-i', key, SSH_HOST, remoteCmd], {
    encoding: 'utf8',
    maxBuffer: 100 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `ssh failed (exit ${result.status}): ${result.stderr || result.stdout || '(no output)'}`,
    );
  }
  return result.stdout;
}

function scpFetch(remotePath, localPath) {
  const key = pickSshKey();
  const result = spawnSync('scp', ['-i', key, '-q', `${SSH_HOST}:${remotePath}`, localPath], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`scp failed for ${remotePath}: ${result.stderr || '(no stderr)'}`);
  }
}

function parseJsonResponse(method, urlPath, stdout) {
  if (!stdout || stdout.trim() === '') return null;
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `Paperclip API ${method} ${urlPath} returned non-JSON: ${stdout.slice(0, 500)}`,
    );
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function buildCurlArgs(method, url, body) {
  const args = ['--silent', '--show-error', '--fail-with-body', '--request', method, url];
  if (body) {
    args.push('--header', 'Content-Type: application/json', '--data', JSON.stringify(body));
  }
  return args;
}

function curlConfig(apiKey, runId, mutation) {
  if (!apiKey) throw new Error('PAPERCLIP_API_KEY is required for Paperclip API requests');
  if (mutation && !runId) {
    throw new Error('PAPERCLIP_RUN_ID is required for Paperclip API mutations');
  }
  const lines = [`header = "Authorization: Bearer ${apiKey.replace(/["\\]/g, '\\$&')}"`];
  if (mutation) {
    lines.push(`header = "X-Paperclip-Run-Id: ${runId.replace(/["\\]/g, '\\$&')}"`);
  }
  return `${lines.join('\n')}\n`;
}

function httpRequest(method, urlPath, body, options = {}) {
  const url = `http://${PAPERCLIP_HOST}:${PAPERCLIP_PORT}${urlPath}`;
  const args = buildCurlArgs(method, url, body);
  const runtime = options.runtime || resolveRuntimeContext();
  const spawn = options.spawnSync || spawnSync;
  const env = options.env || process.env;
  const mutation = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method);

  if (runtime.useLocalPaperclip) {
    const config = curlConfig(env.PAPERCLIP_API_KEY, env.PAPERCLIP_RUN_ID, mutation);
    const result = spawn('curl', [...args, '--config', '-'], {
      encoding: 'utf8',
      maxBuffer: 100 * 1024 * 1024,
      input: config,
    });
    if (result.status !== 0) {
      throw new Error(
        `Paperclip API ${method} ${urlPath} failed: ${result.stderr || '(no stderr)'}`,
      );
    }
    return parseJsonResponse(method, urlPath, result.stdout);
  }

  // Reach the Mac Mini-local API via SSH when running from another machine.
  let curlCmd;
  let config;
  if (env.PAPERCLIP_API_KEY) {
    config = curlConfig(env.PAPERCLIP_API_KEY, env.PAPERCLIP_RUN_ID, mutation);
    curlCmd = `curl ${args.map(shellQuote).join(' ')} --config -`;
  } else {
    if (mutation) {
      throw new Error(
        'PAPERCLIP_API_KEY and PAPERCLIP_RUN_ID are required for remote Paperclip API mutations',
      );
    }
    curlCmd = [
      'key="$(bash ~/clawd-shared/tools/emit-local-session-key.sh 2>/dev/null)"',
      '[ -n "$key" ]',
      `printf 'header = "Authorization: Bearer %s"\\n' "$key" | curl ${args
        .map(shellQuote)
        .join(' ')} --config -`,
    ].join(' && ');
    config = undefined;
  }
  const result = spawn('ssh', ['-i', runtime.sshKey, SSH_HOST, curlCmd], {
    encoding: 'utf8',
    maxBuffer: 100 * 1024 * 1024,
    ...(config ? { input: config } : {}),
  });
  if (result.status !== 0) {
    throw new Error(
      `Paperclip API ${method} ${urlPath} failed: ${result.stderr || '(no stderr)'}`,
    );
  }
  return parseJsonResponse(method, urlPath, result.stdout);
}

// ---------------------------------------------------------------------------
// Step 1: Pull all 12 instruction files into local temp dir
// ---------------------------------------------------------------------------

function pullInstructionFiles() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-audit-'));
  log(`Temp dir: ${tmpDir}`);
  const runtime = resolveRuntimeContext();
  log(
    runtime.useLocalPaperclip
      ? `  Source: local Paperclip tree (${runtime.localInstructionsBase})`
      : `  Source: remote Paperclip tree over SSH (${SSH_HOST})`,
  );

  for (const agent of ACTIVE_AGENTS) {
    const agentDir = path.join(tmpDir, agent.name);
    fs.mkdirSync(agentDir, { recursive: true });
    for (const ft of FILE_TYPES) {
      const localPath = path.join(agentDir, ft);
      try {
        if (runtime.useLocalPaperclip) {
          const sourcePath = path.join(
            runtime.localInstructionsBase,
            agent.uuid,
            'instructions',
            ft,
          );
          fs.copyFileSync(sourcePath, localPath);
        } else {
          const remotePath = `${REMOTE_INSTRUCTIONS_BASE}/${agent.uuid}/instructions/${ft}`;
          scpFetch(remotePath, localPath);
        }
      } catch (err) {
        log(`  WARN: could not fetch ${agent.name}/${ft}: ${err.message}`);
        // Write empty placeholder so lint surfaces required-section failure
        fs.writeFileSync(localPath, '', 'utf8');
      }
    }
    log(`  Pulled ${agent.name} (4 files)`);
  }

  return tmpDir;
}

// ---------------------------------------------------------------------------
// Step 2: Lint each file
// ---------------------------------------------------------------------------

function lintAllFiles(tmpDir, lintBin) {
  const lintModule = require(lintBin);
  const findings = [];
  for (const agent of ACTIVE_AGENTS) {
    for (const ft of FILE_TYPES) {
      const filePath = path.join(tmpDir, agent.name, ft);
      const fileFindings = lintModule.lintFile(filePath);
      // Tag findings with agent name (lint already does this from path)
      for (const f of fileFindings) {
        // Override agent inference with the canonical agent name
        f.agents = [agent.name];
        f.file_type = ft;
        findings.push(f);
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Step 3: Query Paperclip behavioural signals per agent
// ---------------------------------------------------------------------------

function computeBehaviouralSignals() {
  const signals = {};
  const now = Date.now();
  const ms24h = 24 * 60 * 60 * 1000;
  const ms7d = 7 * 24 * 60 * 60 * 1000;

  for (const agent of ACTIVE_AGENTS) {
    const result = {
      agent: agent.name,
      uuid: agent.uuid,
      productive_24h: null,
      productive_7d: null,
      stranded_blocked_count: null,
      heartbeat_runs_24h: null,
      heartbeat_runs_7d: null,
      error: null,
    };

    try {
      // Pull last 7d of heartbeat runs (limit 500 — sufficient for ~50/day max)
      const runs = httpRequest(
        'GET',
        `/api/companies/${COMPANY_ID}/heartbeat-runs?agentId=${agent.uuid}&limit=500`,
      );
      if (!Array.isArray(runs)) {
        result.error = 'heartbeat-runs endpoint returned non-array';
      } else {
        const runs24h = runs.filter(
          (r) => r.startedAt && (now - new Date(r.startedAt).getTime()) <= ms24h,
        );
        const runs7d = runs.filter(
          (r) => r.startedAt && (now - new Date(r.startedAt).getTime()) <= ms7d,
        );
        result.heartbeat_runs_24h = runs24h.length;
        result.heartbeat_runs_7d = runs7d.length;
        const productive24 = runs24h.filter(
          (r) => r.usageJson && (r.usageJson.outputTokens || 0) > 10000,
        ).length;
        const productive7 = runs7d.filter(
          (r) => r.usageJson && (r.usageJson.outputTokens || 0) > 10000,
        ).length;
        result.productive_24h =
          runs24h.length > 0
            ? Math.round((productive24 / runs24h.length) * 1000) / 1000
            : null;
        result.productive_7d =
          runs7d.length > 0
            ? Math.round((productive7 / runs7d.length) * 1000) / 1000
            : null;
      }
    } catch (err) {
      result.error = `heartbeat-runs query failed: ${err.message}`;
    }

    try {
      // Stranded issues: status=blocked AND last heartbeat-run for this agent succeeded
      // Approximation: count blocked issues assigned to this agent. The "last run
      // succeeded" qualifier requires per-issue run-history correlation — too expensive
      // for the weekly snapshot. We count blocked-assigned as the upper bound;
      // an issue-level filter can refine later.
      const blocked = httpRequest(
        'GET',
        `/api/companies/${COMPANY_ID}/issues?status=blocked&assigneeAgentId=${agent.uuid}&limit=200`,
      );
      result.stranded_blocked_count = Array.isArray(blocked) ? blocked.length : null;
    } catch (err) {
      // Don't kill the whole run — record and continue
      if (!result.error) result.error = `blocked-issues query failed: ${err.message}`;
    }

    signals[agent.name] = result;
  }

  return signals;
}

// ---------------------------------------------------------------------------
// Step 4: Build snapshot JSON
// ---------------------------------------------------------------------------

function buildSnapshot(findings, behavioural, contractVersion) {
  const p0 = findings.filter((f) => f.severity === 'P0');
  const p1 = findings.filter((f) => f.severity === 'P1');
  const p2 = findings.filter((f) => f.severity === 'P2');

  return {
    audit_session: TODAY_ISO,
    schema_version: '1.0',
    captured_at: new Date().toISOString(),
    captured_by: os.hostname(),
    company_id: COMPANY_ID,
    contract_version: contractVersion,
    agents_audited: activeAgentNames,
    summary: {
      total_findings: findings.length,
      p0_count: p0.length,
      p1_count: p1.length,
      p2_count: p2.length,
    },
    findings,
    behavioural_signals: behavioural,
    notes: [
      'stranded_blocked_count is approximated by count of blocked-assigned issues per agent.',
      'productive_24h / productive_7d = (heartbeat runs with outputTokens > 10000) / total runs in window.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Step 5: Diff against prior week
// ---------------------------------------------------------------------------

function findPriorSnapshot(weeklyDir) {
  if (!fs.existsSync(weeklyDir)) return null;
  const candidates = fs
    .readdirSync(weeklyDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .filter((f) => f.replace('.json', '') < TODAY_ISO)
    .sort()
    .reverse();
  if (candidates.length === 0) return null;
  const prior = path.join(weeklyDir, candidates[0]);
  try {
    return { path: prior, data: JSON.parse(fs.readFileSync(prior, 'utf8')) };
  } catch (err) {
    log(`  WARN: prior snapshot ${prior} unreadable: ${err.message}`);
    return null;
  }
}

function computeDiff(current, prior) {
  if (!prior) {
    return {
      against_prior: null,
      new_p0: current.findings.filter((f) => f.severity === 'P0').length,
      new_p1: current.findings.filter((f) => f.severity === 'P1').length,
      resolved: 0,
      note: 'No prior snapshot — baseline week.',
    };
  }
  const priorIds = new Set((prior.data.findings || []).map((f) => f.id));
  const currentIds = new Set(current.findings.map((f) => f.id));
  const newOnes = current.findings.filter((f) => !priorIds.has(f.id));
  const resolved = (prior.data.findings || []).filter((f) => !currentIds.has(f.id));
  return {
    against_prior: path.basename(prior.path),
    new_p0: newOnes.filter((f) => f.severity === 'P0').length,
    new_p1: newOnes.filter((f) => f.severity === 'P1').length,
    new_p0_ids: newOnes.filter((f) => f.severity === 'P0').map((f) => f.id),
    new_p1_ids: newOnes.filter((f) => f.severity === 'P1').map((f) => f.id),
    resolved: resolved.length,
    resolved_ids: resolved.map((f) => f.id),
  };
}

// ---------------------------------------------------------------------------
// Step 6: File Paperclip issue if drift
// ---------------------------------------------------------------------------

// Config-drift routing (EDG-11335): every new-P0 finding here is agent-bundle drift — a rendered
// bundle no longer matches its MC-repo canonical SoT (missing/truncated required sections, dropped
// HARD RULES, size-budget breach, stale routing refs). The fixer lane is Koda (restore from SoT +
// re-guard), NOT a [DAN-FYI] to Dan's board where it rots until a manual stocktake finds it. P0 =
// priority high, same-day expectation. See governance/paperclip-issue-routing.md
// § Config-drift remediation routing.
function buildDriftFixIssueBody(snapshot, diff) {
  const lines = [];
  lines.push(`Weekly agent audit detected ${diff.new_p0} new P0 agent-bundle drift finding(s).`);
  lines.push('');
  lines.push('**Remediation:** restore each drifted bundle from its MC-repo canonical SoT (`<agent>-agent/*.md`, synced by F011 `CANONICAL_AGENT_FILES`) and re-guard. Routed per `governance/paperclip-issue-routing.md` § Config-drift remediation routing (EDG-11335).');
  lines.push('');
  lines.push(`**Snapshot:** governance/audits/weekly/${TODAY_ISO}.json`);
  lines.push(`**Prior:** ${diff.against_prior || '(none — baseline week)'}`);
  lines.push('');
  lines.push('## New P0 findings');
  for (const id of diff.new_p0_ids || []) {
    const finding = snapshot.findings.find((f) => f.id === id);
    if (finding) {
      lines.push(`- **${id}** [${finding.agents.join(', ')}] — ${finding.description}`);
    }
  }
  lines.push('');
  lines.push(`## P1/resolved counts`);
  lines.push(`- new_p1: ${diff.new_p1}`);
  lines.push(`- resolved: ${diff.resolved}`);
  lines.push('');
  lines.push('Full details in the JSON snapshot. Reference: `governance/agent-instruction-contract.md` v' + (snapshot.contract_version || 'unknown') + '.');
  lines.push('');
  lines.push('<!-- paperclip-avd-definition-of-success:start -->');
  lines.push('## Definition of Success');
  lines.push('Outcome claim: The affected active-agent instruction bundles are restored from their canonical repo source and the P0 drift no longer fires.');
  lines.push('Observable signal: A fresh agent-audit snapshot contains none of the listed new P0 finding IDs.');
  lines.push('Probe: Run `node ~/.claude/skills/gstack/agent-audit/audit.cjs --dry-run` against the deployed active-agent bundles.');
  lines.push('Pass condition: The command exits zero, active-agent P0 is zero for the listed drift, and canonical-source/deployed hashes or diffs are recorded.');
  lines.push('Independence: Orion verifies the merged canonical fix and the deployed recurrence probe; the Koda builder does not self-attest.');
  lines.push('Acceptance check artefact: Commit the affected `<agent>-agent/*.md` source changes and any contract regression in the fixing repo; attach exact paths and the fresh snapshot in closing evidence.');
  lines.push('Standing regression: The weekly agent-audit routine reruns the same contract and re-files on any new P0 drift.');
  lines.push('<!-- paperclip-avd-definition-of-success:end -->');

  return {
    title: `[NEEDS-FIX] Weekly agent audit ${TODAY_ISO}: ${diff.new_p0} new P0 agent-bundle drift`,
    description: lines.join('\n'),
    priority: 'high',
    status: 'todo',
    assigneeAgentId: KODA_AGENT_ID,
  };
}

function fileDriftFixIssue(snapshot, diff) {
  if (NO_ISSUE) {
    log('  --no-issue / --dry-run: skipping [NEEDS-FIX] issue creation');
    return null;
  }
  const body = buildDriftFixIssueBody(snapshot, diff);
  const created = httpRequest('POST', `/api/companies/${COMPANY_ID}/issues`, body);
  log(`  Filed [NEEDS-FIX] drift-fix issue → Koda: ${created && created.id}`);
  return created && created.id;
}

function buildBugIssueBody(stderr) {
  return {
    title: `[BUG] /gstack-agent-audit crashed ${TODAY_ISO}`,
    description: [
      `Weekly agent audit run failed.`,
      '',
      '## Stderr capture',
      '```',
      String(stderr).slice(0, 8000),
      '```',
      '',
      'Reference: `~/.claude/skills/gstack/agent-audit/audit.cjs`. Investigate, fix, and re-run.',
      '',
      '<!-- paperclip-avd-definition-of-success:start -->',
      '## Definition of Success',
      'Outcome claim: The agent-audit crash is fixed in reviewed source and the deployed audit completes normally.',
      'Observable signal: The focused regression and a deployed `--dry-run` both exit zero and emit a valid snapshot.',
      'Probe: Run `node --test agent-audit/audit.test.cjs`, deploy the merged gstack source, then run `node ~/.claude/skills/gstack/agent-audit/audit.cjs --dry-run`.',
      'Pass condition: Tests are green, the deployed command returns `ok: true`, and no replacement crash issue is filed.',
      'Independence: Orion reviews the Koda-authored fix and verifies the deployed recurrence probe.',
      'Acceptance check artefact: `agent-audit/audit.test.cjs` ships with the fix and covers the reproduced failure.',
      'Standing regression: The committed test and weekly deployed audit re-alarm if the crash recurs.',
      '<!-- paperclip-avd-definition-of-success:end -->',
    ].join('\n'),
    priority: 'high',
    status: 'todo',
    assigneeAgentId: KODA_AGENT_ID,
  };
}

function fileBugIssue(stderr) {
  if (NO_ISSUE) {
    log('  --no-issue / --dry-run: skipping [BUG] issue creation');
    return null;
  }
  const body = buildBugIssueBody(stderr);
  try {
    const created = httpRequest('POST', `/api/companies/${COMPANY_ID}/issues`, body);
    log(`  Filed [BUG] issue: ${created && created.id}`);
    return created && created.id;
  } catch (err) {
    log(`  Could not file [BUG] issue: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Step 7: Append analytics line
// ---------------------------------------------------------------------------

function appendAnalytics(snapshot, durationMs) {
  const analyticsDir = path.join(os.homedir(), '.gstack', 'analytics');
  fs.mkdirSync(analyticsDir, { recursive: true });
  const line = JSON.stringify({
    skill: 'agent-audit',
    ts: new Date().toISOString(),
    agent_count: snapshot.agents_audited.length,
    p0_count: snapshot.summary.p0_count,
    p1_count: snapshot.summary.p1_count,
    p2_count: snapshot.summary.p2_count,
    duration_ms: durationMs,
  });
  fs.appendFileSync(path.join(analyticsDir, 'agent-audit.jsonl'), line + '\n', 'utf8');
}

// ---------------------------------------------------------------------------
// Read contract version
// ---------------------------------------------------------------------------

function readContractVersion(repoRoot) {
  const contractPath = path.join(repoRoot, 'governance', 'agent-instruction-contract.md');
  try {
    const content = fs.readFileSync(contractPath, 'utf8');
    const match = content.match(/agent-instruction-contract\.md.*schema:.*\*\*v([\d.]+)\*\*/);
    if (match) return match[1];
    const altMatch = content.match(/##\s*Schema version[\s\S]{0,200}?v([\d.]+)/);
    return altMatch ? altMatch[1] : 'unknown';
  } catch {
    return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  let snapshotPath = null;
  try {
    log(`Run start ${new Date().toISOString()} (DRY_RUN=${DRY_RUN}, NO_ISSUE=${NO_ISSUE})`);
    const repoRoot = gitRepoRoot();
    log(`Repo root: ${repoRoot}`);

    const contractVersion = readContractVersion(repoRoot);
    log(`Contract version: ${contractVersion}`);

    log('Step 1: Pulling instruction files from Mac Mini...');
    const tmpDir = pullInstructionFiles();

    const lintBin = resolveLintBin(repoRoot);
    log(`Step 2: Linting all 12 files with ${lintBin}...`);
    const findings = lintAllFiles(tmpDir, lintBin);
    log(`  ${findings.length} findings (P0=${findings.filter((f) => f.severity === 'P0').length}, P1=${findings.filter((f) => f.severity === 'P1').length}, P2=${findings.filter((f) => f.severity === 'P2').length})`);

    log('Step 3: Querying Paperclip behavioural signals...');
    let behavioural;
    try {
      behavioural = computeBehaviouralSignals();
    } catch (err) {
      log(`  WARN: behavioural section unavailable: ${err.message}`);
      behavioural = { error: err.message };
    }

    log('Step 4: Building snapshot...');
    const snapshot = buildSnapshot(findings, behavioural, contractVersion);
    const weeklyDir = path.join(repoRoot, 'governance', 'audits', 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    snapshotPath = path.join(weeklyDir, `${TODAY_ISO}.json`);

    log('Step 5: Diffing against prior week...');
    const prior = findPriorSnapshot(weeklyDir);
    const diff = computeDiff(snapshot, prior);
    snapshot.diff = diff;
    log(`  new_p0=${diff.new_p0} new_p1=${diff.new_p1} resolved=${diff.resolved} (against ${diff.against_prior || 'baseline'})`);

    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2), 'utf8');
    log(`  Snapshot written: ${snapshotPath}`);

    log('Step 6: Filing Paperclip issues if drift...');
    if (diff.new_p0 > 0) {
      fileDriftFixIssue(snapshot, diff);
    } else {
      log('  No new P0 findings — no issue filed.');
    }

    const durationMs = Date.now() - START_TS;
    log(`Step 7: Appending analytics (duration ${durationMs}ms)...`);
    appendAnalytics(snapshot, durationMs);

    // Cleanup temp dir
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (err) {
      log(`  WARN: temp dir cleanup failed: ${err.message}`);
    }

    log(`Done. p0=${snapshot.summary.p0_count} duration=${durationMs}ms`);
    process.stdout.write(JSON.stringify({
      ok: true,
      snapshot_path: snapshotPath,
      p0_count: snapshot.summary.p0_count,
      p1_count: snapshot.summary.p1_count,
      duration_ms: durationMs,
      diff,
    }, null, 2) + '\n');
    process.exit(0);
  } catch (err) {
    const stderr = `${err.message}\n${err.stack || ''}`;
    process.stderr.write(`[agent-audit] FATAL: ${stderr}\n`);
    fileBugIssue(stderr);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  main,
  resolveRuntimeContext,
  gitRepoRoot,
  isRepoRoot,
  resolveLintBin,
  activeAgentNames,
  httpRequest,
  buildDriftFixIssueBody,
  buildBugIssueBody,
};
