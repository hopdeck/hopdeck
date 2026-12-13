// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Mateusz T (Tenir)

import { describe, expect, it } from 'vitest';
import { dropIndex } from './useRowDrag.tsx';

describe('dropIndex', () => {
  const dropped = (from: number, over: number, after: boolean) => {
    const rows = ['a', 'b', 'c', 'd'];
    const [row] = rows.splice(from, 1);
    rows.splice(dropIndex(from, over, after), 0, row!);
    return rows.join('');
  };

  it('puts a row right before or after the one it is dropped on, up or down', () => {
    expect(dropped(0, 2, false)).toBe('bacd');
    expect(dropped(0, 2, true)).toBe('bcad');
    expect(dropped(3, 1, false)).toBe('adbc');
    expect(dropped(3, 1, true)).toBe('abdc');
    expect(dropped(0, 3, true)).toBe('bcda');
    expect(dropped(3, 0, false)).toBe('dabc');
  });

  it('leaves a row dropped beside its own place where it was', () => {
    for (const [over, after] of [[1, false], [1, true], [0, true], [2, false]] as const) expect(dropIndex(1, over, after)).toBe(1);
  });
});
