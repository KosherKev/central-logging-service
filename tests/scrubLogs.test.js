const { parseArgs, validate, scrubPatch } = require('../scripts/scrub-logs');

describe('scripts/scrub-logs', () => {
  test('dry run by default; --apply needs the confirm flag; range and scope required', () => {
    expect(parseArgs(['--service', 'a']).apply).toBe(false);
    expect(() => validate(parseArgs(['--from', '2026-01-01', '--to', '2026-02-01']))).toThrow(/--service/);
    expect(() => validate(parseArgs(['--service', 'a']))).toThrow(/date range/);
    expect(() => validate(parseArgs(['--service', 'a', '--from', '2026-01-01', '--to', '2026-02-01', '--apply']))).toThrow(/confirm/);
    expect(() => validate(parseArgs(['--service', 'a', '--from', '2026-01-01', '--to', '2026-02-01']))).not.toThrow();
  });

  test('scrubPatch returns only changed fields, null for clean docs', () => {
    expect(scrubPatch({ path: '/x', request: { headers: { accept: '*/*' } }, metadata: { userId: 'u' } })).toBeNull();
    const patch = scrubPatch({
      path: '/x',
      request: { headers: { authorization: 'Bearer abcdefghijkl' }, body: { password: 'p' } },
      metadata: { userId: 'u' }
    });
    expect(Object.keys(patch)).toEqual(['request']);
    expect(patch.request.headers.authorization).toBe('[REDACTED]');
    expect(patch.request.body.password).toBe('[REDACTED]');
    const dropped = scrubPatch({ request: { body: { a: 1 } } }, { unsetBodies: true });
    expect(dropped.request.body).toBeUndefined();
  });
});
