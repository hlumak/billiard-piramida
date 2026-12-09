import { expect, test } from 'vitest';
import type { BookingDto, WeeklyHours } from '@repo/shared';
import { occupancyOf, rowCells } from '../src/components/admin/schedule-cells';

/** Open 16:00–23:00 every day. */
const WEEK = [0, 1, 2, 3, 4, 5, 6].map(() => ({ open: 16, close: 23 })) as WeeklyHours;

/** A booking on a winter Saturday (Warsaw is UTC+1), by its local hours. */
function booking(tableId: number, from: number, to: number): BookingDto {
  const at = (hour: number) =>
    new Date(Date.UTC(2026, 11, 5, 0, 0) + (hour - 1) * 3_600_000).toISOString();
  return {
    id: `b-${tableId}-${from}`,
    tableId,
    kind: 'billiard',
    game: null,
    tableLabel: String(tableId),
    customerName: null,
    customerPhone: null,
    startsAt: at(from),
    endsAt: at(to),
    status: 'confirmed',
    phase: 'upcoming',
    items: [],
    tableTotalGrosz: 0,
    foodTotalGrosz: 0,
    sportCardCount: 0,
    discountGrosz: 0,
    totalGrosz: 0
  };
}

/** A row as "kind@minute×span", which reads better in a failure than objects. */
const shape = (cells: ReturnType<typeof rowCells>) =>
  cells.map(cell => `${cell.kind}@${cell.minute / 60}${'span' in cell ? `×${cell.span}` : ''}`);

test('every half hour a booking covers points at it, on its own spot', () => {
  const evening = booking(2, 18, 19.5);
  const occupancy = occupancyOf([evening, booking(3, 20, 21)], WEEK);
  expect([...occupancy.keys()].sort()).toEqual(
    ['2:1080', '2:1110', '2:1140', '3:1200', '3:1230'].sort()
  );
  expect(occupancy.get('2:1110')).toBe(evening);
  expect(occupancy.has('2:1170')).toBe(false);
});

test('a free row is one cell per half hour', () => {
  const cells = rowCells(1, 16, 18, new Map(), [], WEEK);
  expect(shape(cells)).toEqual(['free@16', 'free@16.5', 'free@17', 'free@17.5']);
});

test('a booking is one cell as wide as it is long', () => {
  const occupancy = occupancyOf([booking(1, 17, 18.5)], WEEK);
  expect(shape(rowCells(1, 16, 20, occupancy, [], WEEK))).toEqual([
    'free@16',
    'free@16.5',
    'booking@17×3',
    'free@18.5',
    'free@19',
    'free@19.5'
  ]);
  // Another spot's row does not see it
  expect(shape(rowCells(2, 16, 17, occupancy, [], WEEK))).toEqual(['free@16', 'free@16.5']);
});

test('a booking that outlasts the grid is clamped to it', () => {
  // Booked to 23:00, then closing time was moved to 22:00
  const occupancy = occupancyOf([booking(1, 21, 23)], WEEK);
  const cells = rowCells(1, 20, 22, occupancy, [], WEEK);
  expect(shape(cells)).toEqual(['free@20', 'free@20.5', 'booking@21×2']);
  // The row is exactly as wide as the grid: four half hours
  const width = cells.reduce((sum, cell) => sum + ('span' in cell ? cell.span : 1), 0);
  expect(width).toBe(4);
});

test('a closed stretch is one cell, with the reason staff gave', () => {
  const closed = [{ from: 18, to: 20, reason: 'private event' }];
  const cells = rowCells(1, 17, 21, new Map(), closed, WEEK);
  expect(shape(cells)).toEqual(['free@17', 'free@17.5', 'closed@18×4', 'free@20', 'free@20.5']);
  expect(cells[2]).toMatchObject({ kind: 'closed', reason: 'private event' });
});

test('a booking inside a closure keeps its cell and splits the closed stretch', () => {
  // Staff closed 18–21 around a game they chose to keep at 19:00
  const occupancy = occupancyOf([booking(1, 19, 20)], WEEK);
  const closed = [{ from: 18, to: 21, reason: null }];
  expect(shape(rowCells(1, 18, 21, occupancy, closed, WEEK))).toEqual([
    'closed@18×2',
    'booking@19×2',
    'closed@20×2'
  ]);
});

test('a closure running past the grid stops where the grid does', () => {
  const closed = [{ from: 21, to: 24, reason: null }];
  expect(shape(rowCells(1, 20, 22, new Map(), closed, WEEK))).toEqual([
    'free@20',
    'free@20.5',
    'closed@21×2'
  ]);
});
