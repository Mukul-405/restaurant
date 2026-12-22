/**
 * Turns Aiosell's fetched inventory into a push payload with `delta` applied to
 * each night separately (negative = rooms taken, positive = rooms freed).
 *
 * Each night keeps its own count. Pushing one number across the whole stay would
 * overwrite nights that had more rooms free and show them as sold out.
 *
 * Dates are YYYY-MM-DD, inclusive on both ends, so string comparison is safe.
 */
export function buildNightlyUpdates(
  fetched: any[] | undefined,
  startDate: string,
  endDate: string,
  delta: Record<string, number>,
  caps: Record<string, number> = {}
) {
  return (fetched ?? [])
    .map(entry => ({
      startDate: entry.startDate < startDate ? startDate : entry.startDate,
      endDate: entry.endDate > endDate ? endDate : entry.endDate,
      rooms: (entry.rooms ?? [])
        .filter((r: any) => delta[r.roomCode] && typeof r.available === 'number')
        .map((r: any) => ({
          roomCode: r.roomCode as string,
          available: Math.max(0, Math.min(r.available + delta[r.roomCode], caps[r.roomCode] ?? Infinity)),
        })),
    }))
    .filter(u => u.startDate <= u.endDate && u.rooms.length > 0);
}
