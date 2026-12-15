import { isReclaimable, StreamableSweepConfig } from './streamable-sweep';

const CFG: StreamableSweepConfig = { idleMs: 600_000, orphanMs: 120_000 };
const NOW = 1_000_000_000_000;

describe('isReclaimable (SKIRM-832 streamable session reclamation)', () => {
  it('never reclaims a session with an open notification stream', () => {
    expect(
      isReclaimable({ lastActivity: NOW - 999_999, openStreams: 1, orphanedAt: NOW - 999_999 }, NOW, CFG)
    ).toBe(false);
  });

  it('reclaims after the idle window with no stream and no activity', () => {
    expect(isReclaimable({ lastActivity: NOW - 600_001, openStreams: 0 }, NOW, CFG)).toBe(true);
  });

  it('reclaims an abandoned session (last stream died) after the orphan grace, before the idle window', () => {
    expect(
      isReclaimable({ lastActivity: NOW - 120_001, openStreams: 0, orphanedAt: NOW - 120_001 }, NOW, CFG)
    ).toBe(true);
  });

  it('keeps a session whose client re-GETed within the grace (orphanedAt cleared)', () => {
    expect(
      isReclaimable({ lastActivity: NOW - 10_000, openStreams: 1, orphanedAt: undefined }, NOW, CFG)
    ).toBe(false);
  });

  it('keeps a session whose client came back via POST (activity bumps, orphan cleared)', () => {
    expect(
      isReclaimable({ lastActivity: NOW - 10_000, openStreams: 0, orphanedAt: undefined }, NOW, CFG)
    ).toBe(false);
  });

  it('is strict: exactly at the boundary is not yet reclaimable', () => {
    expect(isReclaimable({ lastActivity: NOW - 120_000, openStreams: 0, orphanedAt: NOW - 120_000 }, NOW, CFG)).toBe(false);
    expect(isReclaimable({ lastActivity: NOW - 600_000, openStreams: 0 }, NOW, CFG)).toBe(false);
  });
});
