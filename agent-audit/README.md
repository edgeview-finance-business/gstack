# gstack-agent-audit

Weekly drift detector for the 3 active Paperclip-native EVF agents (Koda, Orion, EAB). Dormant agents are deliberately excluded.

## What this skill does

Wraps `tools/agent-instruction-lint.cjs` (the canonical contract enforcer) plus Paperclip API queries for behavioural signals, and emits a weekly JSON snapshot for trend tracking. Closes the original CEO plan's "Quarterly /gstack-agent-audit Paperclip routine" success criterion + adds ongoing drift detection.

## Files

```
~/.claude/skills/gstack/agent-audit/
  ├── SKILL.md                       — Claude Code skill definition (frontmatter + invocation)
  ├── audit.cjs                      — Node orchestrator (this is the entry point)
  ├── audit.test.cjs                 — Runtime and source-contract regression tests
  └── README.md                      — This file
```

## Invocation

```bash
node ~/.claude/skills/gstack/agent-audit/audit.cjs
```

Run from anywhere inside the EVF repo (`evf-advisory-board`). The script auto-detects the git repo root via `git rev-parse --show-toplevel` and writes outputs there.

The normal Mini-local Paperclip run injects `PAPERCLIP_API_KEY` for every API
request and `PAPERCLIP_RUN_ID` for mutations. Credentials are passed to curl
through stdin configuration, never process arguments. A remote read-only run
can resolve the Mini-local board key; remote mutations fail closed without both
injected values.

### Flags

- `--dry-run` — Skip Paperclip writes (issues + analytics writes still happen locally for debugging)
- `--no-issue` — Skip Paperclip issue creation regardless of findings (useful for first-test runs)

## Expected outputs

| Path | What | When |
|---|---|---|
| `governance/audits/weekly/{YYYY-MM-DD}.json` | Full snapshot — findings + behavioural signals + diff | Always |
| `~/.gstack/analytics/agent-audit.jsonl` | One JSON line per run | Always |
| Paperclip `[NEEDS-FIX]` issue → Koda @ high | Agent-bundle drift, restore from MC-repo SoT (EDG-11335) | Only if `diff.new_p0 > 0` |
| Paperclip `[BUG]` issue | Stderr capture | Only if script crashes |

## How the routine fires

A Paperclip routine titled `[EAB-AUDIT-WEEKLY] Run /gstack-agent-audit` fires every Monday at 06:00 AEST. The routine creates an issue assigned to EAB; EAB picks it up on the next heartbeat and runs the skill.

Routine UUID + creation details are captured in the deployment notes for the build session (governance/audits/agent-orchestration-2026-05-07/).

## What the snapshot looks like

```json
{
  "audit_session": "2026-05-07",
  "schema_version": "1.0",
  "captured_at": "2026-05-07T...",
  "captured_by": "<hostname>",
  "company_id": "0f67b51d-141a-4ee6-9c84-73a3e9ee3fe1",
  "contract_version": "1.0.3",
  "agents_audited": ["Koda", "Orion", "EAB"],
  "summary": { "total_findings": 0, "p0_count": 0, "p1_count": 0, "p2_count": 0 },
  "findings": [],
  "behavioural_signals": {
    "Koda": {
      "agent": "Koda",
      "uuid": "67e2e675-...",
      "productive_24h": 0.84,
      "productive_7d": 0.79,
      "stranded_blocked_count": 2,
      "heartbeat_runs_24h": 38,
      "heartbeat_runs_7d": 251,
      "error": null
    },
    ...
  },
  "diff": {
    "against_prior": "2026-04-30.json",
    "new_p0": 0,
    "new_p1": 1,
    "resolved": 2,
    "new_p0_ids": [],
    "new_p1_ids": ["P1-aios-framing-mandate-AGENTS.md"],
    "resolved_ids": [...]
  }
}
```

## Troubleshooting

**`Not in a git repo`** — The script must be invoked from inside the EVF repo. `cd C:\GitHub Repos\evf-advisory-board` (or equivalent) first.

**`ssh failed (exit 255)`** — SSH key path mismatch. The script tries `~/.ssh/mac-mini` (native) first, then `/c/Users/DanPeters/.ssh/mac-mini` (Windows-Bash). On Mac Mini, the native path applies. On Z1 Windows-Bash, the POSIX-style path applies. Verify with `ssh -i <path> danpeters@dans-mac-mini "echo ok"`.

**`Paperclip API … failed`** — Paperclip binds to 127.0.0.1 only; the script reaches it via SSH-to-localhost-curl. If Paperclip is down or v2026.x has shifted endpoint shapes, the script logs the error and emits the snapshot with `behavioural_signals.<agent>.error` populated. Lint findings still flow through.

**`PAPERCLIP_API_KEY is required`** — Run through the Paperclip routine so authenticated request context is injected. Remote read-only/dry-run execution can resolve the Mini-local board key without placing it in process arguments; remote mutations fail closed without both API key and run ID.

**False-positive P0 on first run** — If lint reports unexpected P0 findings, check whether the contract has been edited since the agent files were last rewritten. The contract is the source of truth; agent files must conform.

**Missing prior snapshot** — `diff.against_prior: null`. First-run/baseline behavior. Diff numbers reflect total findings, not week-over-week change.

## Maintenance

- **Canonical lint binary** is resolved from the detected `evf-advisory-board` repo root at `tools/agent-instruction-lint.cjs`. The skill keeps no duplicate copy (Meridian GOV-S06).
- **Deployment** — this directory is reviewed source in the EVF gstack fork and reaches the Mac Mini only through the reviewed gstack deployment lane.
- **Contract version** is read from `governance/agent-instruction-contract.md` and recorded in each snapshot for traceability.

## See also

- `governance/agent-instruction-contract.md` — what the lint enforces (v1.0.3 at time of writing)
- `tools/agent-instruction-lint.cjs` — canonical lint binary
- `governance/audits/agent-orchestration-2026-05-07/` — Stage A baseline (one-shot, manual)
- `docs/designs/agent-reliability-program.md` — CEO plan that defined this skill's mandate
- `governance/audits/agent-orchestration-2026-05-07/platform.md` §"What Stage B should produce" — emit contract this skill implements
