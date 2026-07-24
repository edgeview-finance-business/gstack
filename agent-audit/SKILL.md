---
name: gstack-agent-audit
preamble-tier: 2
version: 1.0.0
description: |
  Weekly agent reliability audit. Lints all 3 active Paperclip-native agent
  instruction files (Koda, Orion, EAB × AGENTS.md / HEARTBEAT.md /
  SOUL.md / TOOLS.md = 12 files) against governance/agent-instruction-contract.md,
  queries Paperclip API for productive-rate + stranded-issue signals, emits a
  weekly JSON snapshot at governance/audits/weekly/{ISO-date}.json, and
  diffs against the prior week to surface drift. Auto-files [NEEDS-FIX] routed to
  Koda @ high when new P0 findings appear (agent-bundle drift, restore from MC-repo
  SoT — config-drift routing per EDG-11335); auto-files [BUG] against Koda if the
  audit crashes.
  Use when: "audit agents", "agent reliability check", "/gstack-agent-audit",
  "weekly agent audit". (gstack)
allowed-tools:
  - Bash
  - Read
  - Write
  - Glob
triggers:
  - audit agents
  - agent reliability check
  - /gstack-agent-audit
  - weekly agent audit
---

# /gstack-agent-audit

Weekly drift detector for the 3 active Paperclip-native EVF agents. Wraps `tools/agent-instruction-lint.cjs` (the canonical contract enforcer) plus Paperclip API queries for behavioural signals, and emits a single weekly JSON snapshot for trend tracking. Dormant agents are deliberately excluded.

## What it does

1. **Pulls instruction files** — SSH to Mac Mini and copy all 12 files (3 active agents × 4 file types) into a local temp dir.
2. **Lints each file** against `governance/agent-instruction-contract.md` v1.0.3 using the canonical `tools/agent-instruction-lint.cjs` resolved from the advisory repo root (Meridian GOV-S06).
3. **Queries Paperclip behavioural signals** per agent over trailing 24h + 7d:
   - Productive rate (`outputTokens > 10000` ratio)
   - Stranded-issue counts (`status: blocked` whose last heartbeat-run succeeded)
4. **Emits weekly snapshot** at `governance/audits/weekly/{ISO-date}.json` (relative to git repo root).
5. **Diffs against prior week** if it exists — surfaces `new_p0`, `new_p1`, `resolved` counts.
6. **Auto-files Paperclip issues**:
   - `[NEEDS-FIX]` routed to Koda @ `high` if `new_p0 > 0` (agent-bundle drift — restore from MC-repo SoT; config-drift routing per EDG-11335)
   - `[BUG]` routed to Koda if audit crashes (with stderr capture)
7. **Appends analytics line** to `~/.gstack/analytics/agent-audit.jsonl`.

## Invocation

```bash
node ~/.claude/skills/gstack/agent-audit/audit.cjs
```

The audit script auto-detects the git repo as cwd (must run from the EVF repo root or any subdirectory). Run from `C:\GitHub Repos\evf-advisory-board` on Z1 or `~/clawd-eab/evf-advisory-board` (or wherever the repo is checked out) on Mac Mini.

## Inputs

The script discovers its runtime surfaces and receives request context from Paperclip:
- Agent UUIDs hardcoded (3 active Paperclip-native agents)
- SSH key at `~/.ssh/mac-mini` on the host running it
- Git repo root via `git rev-parse --show-toplevel`
- Prior week's JSON via filesystem glob (most recent dated file before today)
- Paperclip-injected `PAPERCLIP_API_KEY` for all API requests and `PAPERCLIP_RUN_ID` for mutations; remote mutations fail closed without both

## Expected outputs

- `governance/audits/weekly/{YYYY-MM-DD}.json` — full snapshot with lint findings + behavioural signals
- `~/.gstack/analytics/agent-audit.jsonl` — one JSON line per run (timestamp, agent_count, p0_count, p1_count, duration_ms)
- Optional Paperclip `[NEEDS-FIX]` issue (routed to Koda @ high) if agent-bundle drift detected
- Optional Paperclip `[BUG]` issue if crash

## Failure modes

- **SSH unreachable** — script exits non-zero with clear error, files `[BUG]` issue if Paperclip API is reachable from the runner
- **Paperclip API down** — script continues with lint-only output; behavioural section marked `unavailable`
- **Paperclip request context absent** — local requests fail closed without `PAPERCLIP_API_KEY`; mutations also require `PAPERCLIP_RUN_ID`
- **Contract version drift** — `agent-instruction-contract.md` revision is captured in snapshot for traceability

## Routine driver

Fired weekly via Paperclip routine `[EAB-AUDIT-WEEKLY] Run /gstack-agent-audit` (Mondays 06:00 AEST). EAB's heartbeat picks up the issue and runs the skill. Routine UUID captured in deployment notes.

## See also

- `governance/agent-instruction-contract.md` — what the lint enforces
- `tools/agent-instruction-lint.cjs` — canonical lint binary consumed directly from the advisory repo
- `governance/audits/agent-orchestration-2026-05-07/` — Stage A baseline audit (one-shot, manual)
- `docs/designs/agent-reliability-program.md` — CEO plan that defined this skill's mandate
- `governance/audits/agent-orchestration-2026-05-07/platform.md` §"What Stage B should produce" — emit contract this skill implements
