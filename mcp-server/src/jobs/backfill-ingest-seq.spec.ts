import { retainedWalBytes, waitForWal } from './backfill-ingest-seq';

const MB16 = 16 * 1024 * 1024;

describe('DGX-2200: the backfill keeps retained WAL bounded on its own', () => {
  test('retained WAL is the larger of the unarchived segments and the slot lag', () => {
    // Current segment 0x5B9/0x4F, last archived 0x5B9/0x4B: 0x4C..0x4E are ready and unarchived.
    const base = { current: '00000047000005B90000004F', segment: MB16 };
    expect(retainedWalBytes({ ...base, archived: '00000047000005B90000004B', slotLag: 0 })).toBe(3 * MB16);
    expect(retainedWalBytes({ ...base, archived: '00000047000005B90000004B', slotLag: 9 * MB16 })).toBe(9 * MB16);
    // Across a log boundary: 256 segments of 16 MB per log id.
    expect(
      retainedWalBytes({ current: '00000047000005BA00000001', archived: '00000047000005B9000000FE', segment: MB16, slotLag: null })
    ).toBe(2 * MB16);
    // Archiving off or nothing archived yet, no slots: nothing held back.
    expect(retainedWalBytes({ ...base, archived: null, slotLag: null })).toBe(0);
    // A .history / .backup name is not a segment: it does not count as archive progress.
    expect(retainedWalBytes({ ...base, archived: '00000047.history', slotLag: 2 * MB16 })).toBe(2 * MB16);
  });

  test('waits between batches while retained WAL is over the limit and resumes when it drops', async () => {
    const readings = [3e9, 2e9, 5e8];
    const read = jest.fn(async () => readings.shift()!);
    await waitForWal(read, 1e9, 0);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test('does not wait at all under the limit', async () => {
    const read = jest.fn(async () => 1e8);
    await waitForWal(read, 1e9, 0);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
