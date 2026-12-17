import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// Samples are assembled at runtime so this test file itself never contains a
// literal that scripts/prescan.mjs would flag on push.

function scanStatus(text: string): number {
  try {
    execFileSync('node', ['scripts/prescan.mjs', '--scan-text'], { input: text, encoding: 'utf8' });
    return 0;
  } catch (err) {
    return (err as { status?: number }).status ?? -1;
  }
}

describe('scripts/prescan.mjs --scan-text', () => {
  it('flags a github token', () => {
    const tok = 'gh' + 'p_' + 'A'.repeat(36);
    expect(scanStatus(`const t = "${tok}";`)).toBe(1);
  });

  it('flags an npm token', () => {
    const tok = 'np' + 'm_' + 'B'.repeat(36);
    expect(scanStatus(`token = ${tok}`)).toBe(1);
  });

  it('flags a private key header', () => {
    const header = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
    expect(scanStatus(header)).toBe(1);
  });

  it('flags a local windows path', () => {
    const p = ['C:', 'Users', 'someone', 'project', 'file.ts'].join('\\');
    expect(scanStatus(`path = "${p}"`)).toBe(1);
  });

  it('flags a local home path', () => {
    const p = '/home/' + 'someone' + '/project/file.ts';
    expect(scanStatus(`path = "${p}"`)).toBe(1);
  });

  it('flags a generic secret assignment', () => {
    expect(scanStatus('api' + '_key = "x9f8e7d6c5b4a3"')).toBe(1);
  });

  it('passes clean text', () => {
    expect(scanStatus('export const answer = 42;\n// nothing to see here')).toBe(0);
  });

  it('passes placeholder secrets', () => {
    expect(scanStatus('password = "example-not-a-real-password"')).toBe(0);
  });

  it('passes a synthetic fixture that declares itself', () => {
    expect(scanStatus("const SECRET = 'SECRET-should-not-be-persisted';")).toBe(0);
  });

  it('passes a line carrying the prescan:allow marker', () => {
    const tok = 'gh' + 'p_' + 'A'.repeat(36);
    expect(scanStatus(`const t = "${tok}"; // prescan:allow synthetic fixture`)).toBe(0);
  });
});
