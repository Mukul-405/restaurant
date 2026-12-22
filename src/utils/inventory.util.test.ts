/// <reference types="node" />
// Run: npx ts-node src/utils/inventory.util.test.ts
import assert from 'node:assert';
import { buildNightlyUpdates } from './inventory.util';

const CODE = 'standard-room';
const live: Record<string, number> = { '2026-12-24': 8, '2026-12-25': 8, '2026-12-26': 8 };

function apply(start: string, end: string, rooms: number) {
  const fetched = Object.entries(live)
    .filter(([d]) => d >= start && d <= end)
    .map(([d, available]) => ({ startDate: d, endDate: d, rooms: [{ roomCode: CODE, available }] }));
  for (const u of buildNightlyUpdates(fetched, start, end, { [CODE]: rooms }, { [CODE]: 8 })) {
    live[u.startDate] = u.rooms[0].available;
  }
}

// Real December 2026 sequence that left the 24th and 26th wrongly sold out.
apply('2026-12-25', '2026-12-25', -7); // 7 rooms, 25-26
apply('2026-12-24', '2026-12-25', -1); // 1 room, 24-26
apply('2026-12-25', '2026-12-25', 7);  // the 7-room booking is cancelled
apply('2026-12-25', '2026-12-26', -4); // 4 rooms, 25-27
apply('2026-12-26', '2026-12-26', -3); // 3 rooms, 26-27
assert.deepStrictEqual(live, { '2026-12-24': 7, '2026-12-25': 3, '2026-12-26': 1 });

// Cancelling a multi-night stay gives rooms back to each night separately.
apply('2026-12-25', '2026-12-26', 4);
assert.deepStrictEqual(live, { '2026-12-24': 7, '2026-12-25': 7, '2026-12-26': 5 });

// Never above the physical total, never below zero.
apply('2026-12-24', '2026-12-24', 5);
assert.strictEqual(live['2026-12-24'], 8);
apply('2026-12-26', '2026-12-26', -9);
assert.strictEqual(live['2026-12-26'], 0);

// A multi-night entry wider than the stay is clipped, other room types are left alone.
assert.deepStrictEqual(
  buildNightlyUpdates(
    [{ startDate: '2026-12-20', endDate: '2026-12-31', rooms: [{ roomCode: CODE, available: 5 }, { roomCode: 'swiss-tent', available: 2 }] }],
    '2026-12-24', '2026-12-25', { [CODE]: -1 }
  ),
  [{ startDate: '2026-12-24', endDate: '2026-12-25', rooms: [{ roomCode: CODE, available: 4 }] }]
);

console.log('inventory.util: ok');
