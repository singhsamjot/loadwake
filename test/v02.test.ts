import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { findingAnnotations, locator, verdictAnnotation } from '../src/cli/github.js';
import { main } from '../src/cli/main.js';
import { applyFix, parseTopology, remediate, simulate, verdict } from '../src/index.js';
import { decodeShare, encodeShare } from '../src/core/share.js';

describe('combined fixes', () => {
  it('finds a working combination when no single fix helps', () => {
    const t = parseTopology(readFileSync('examples/llm-gateway.yaml', 'utf8'));
    t.client.rps = 21.6;
    const rep = remediate(t);
    expect(rep.best).toBeNull();
    expect(rep.combined!.id).toContain('+');
    const fixed = applyFix(t, rep.combined!.id);
    expect(verdict(fixed, simulate(fixed)).kind).toBe(rep.combined!.verdict);
  });
});

describe('github annotations', () => {
  const src = 'client:\n  call: { to: a.b }\nservices:\n  a.b:\n    calls:\n      - { to: c }\n      - { to: d }\n';
  it('locates findings in the source', () => {
    const at = locator(src);
    expect(at('client.call')).toBe(2);
    expect(at('a.b')).toBe(5);
    expect(at('a.b.calls[1]')).toBe(7);
    expect(at('nope')).toBe(1);
  });
  it('escapes workflow command syntax', () => {
    const out = findingAnnotations([{ id: 'x', severity: 'info', title: 'a:b,c', detail: '50%\nnext', where: [] }], 'f.yaml', src);
    expect(out).toBe('::notice file=f.yaml,line=1,title=a%3Ab%2Cc::50%25%0Anext');
  });
  it('maps verdicts to levels', () => {
    const t = parseTopology(readFileSync('examples/checkout.yaml', 'utf8'));
    expect(verdictAnnotation(verdict(t, simulate(t)), 'f')).toMatch(/^::error /);
  });
  it('is wired into the CLI', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(main(['check', 'examples/checkout.yaml', '--github'])).toBe(1);
    expect(String(out.mock.calls[0]![0])).toMatch(/^::error file=examples\/checkout.yaml,line=\d+/);
    expect(main(['sweep', 'examples/checkout.yaml', '--github'])).toBe(2);
    out.mockRestore();
    err.mockRestore();
  });
});

describe('share links', () => {
  it('round-trips text', async () => {
    const text = readFileSync('examples/checkout.yaml', 'utf8') + '# ünïcode\n';
    const code = await encodeShare(text);
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await decodeShare(code)).toBe(text);
  });
  it('rejects damaged links', async () => {
    await expect(decodeShare('!!!')).rejects.toThrow('damaged');
    await expect(decodeShare('________')).rejects.toThrow('damaged');
  });
  it('refuses decompression bombs', async () => {
    await expect(decodeShare(await encodeShare('a'.repeat(2_000_000)))).rejects.toThrow('too large');
  });
});
