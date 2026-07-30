import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const WORKFLOW = path.resolve(__dirname, '..', '.github', 'workflows', 'required.yml');

describe('required pull-request gates', () => {
  test('defines the two stable branch-protection contexts on every PR', () => {
    expect(fs.existsSync(WORKFLOW)).toBe(true);
    const content = fs.readFileSync(WORKFLOW, 'utf8');

    expect(content).toMatch(/^on:\s*\n\s+pull_request:\s*$/m);
    expect(content).not.toMatch(/^\s+paths(?:-ignore)?:/m);
    expect(content).toMatch(/^\s+name:\s+CI \/ Required\s*$/m);
    expect(content).toMatch(/^\s+name:\s+Security \/ Secrets\s*$/m);
  });

  test('keeps both gates read-only and fail-closed', () => {
    const content = fs.readFileSync(WORKFLOW, 'utf8');

    expect(content).toMatch(/^permissions:\s*\n\s+contents:\s+read\s*$/m);
    expect(content).toContain('bun run build');
    expect(content).toContain('bun test test/required-workflow.test.ts');
    expect(content).toContain('trufflesecurity/trufflehog@');
    expect(content).toContain('--fail');
    expect(content).toContain('--fail-on-scan-errors');
    expect(content).toContain('fetch-depth: 0');
  });
});
