import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const MIN_SAFE = [8, 0, 3] as const;

function parseVersion(value: string): [number, number, number] {
  const match = value.match(/^(\d+)\.(\d+)\.(\d+)$/);
  expect(match, `expected an exact semver pin, received ${value}`).not.toBeNull();
  return [Number(match![1]), Number(match![2]), Number(match![3])];
}

function isAtLeast(actual: readonly number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

describe('diff dependency security pin', () => {
  test('package.json uses a Dependabot-readable exact safe version', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'));
    const pin = String(pkg.dependencies?.diff ?? '');
    const version = parseVersion(pin);

    expect(isAtLeast(version, MIN_SAFE), `diff ${pin} is vulnerable to GHSA-73rr-hh4g-fpgx`).toBeTrue();
  });

  test('bun.lock resolves the same safe version', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'));
    const pin = String(pkg.dependencies.diff);
    const lock = readFileSync(join(ROOT, 'bun.lock'), 'utf-8');

    expect(lock).toContain(`"diff": ["diff@${pin}"`);
  });
});
