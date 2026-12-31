import { describe, expect, it } from 'vitest';
import { createNavHistory, MAX_NAV_HISTORY, navBack, navClear, navForward, navLeave } from './history';

describe('navigation history', () => {
  it('restores exact line and column after a cross-file Cmd-click jump even when line numbers are close', () => {
    const history = createNavHistory();

    // Reader is at Foo.kt:42:17 and Cmd-clicks a symbol declared at Bar.kt:44:5 (within 10 lines, different file).
    navLeave(history, { path: 'src/Foo.kt', line: 42, column: 17 });
    const back = navBack(history, { path: 'src/Bar.kt', line: 44, column: 5 });

    expect(back).toEqual({ path: 'src/Foo.kt', line: 42, column: 17 });
    expect(history.back).toHaveLength(0);
    expect(history.forward).toEqual([{ path: 'src/Bar.kt', line: 44, column: 5 }]);

    // Going forward returns to Bar.kt:44:5.
    const fwd = navForward(history, { path: 'src/Foo.kt', line: 42, column: 17 });
    expect(fwd).toEqual({ path: 'src/Bar.kt', line: 44, column: 5 });
    expect(history.back).toEqual([{ path: 'src/Foo.kt', line: 42, column: 17 }]);
  });

  it('deduplicates small moves in the same file while keeping the latest exact line and column', () => {
    const history = createNavHistory();

    navLeave(history, { path: 'src/Main.kt', line: 100, column: 4 });
    // Small move within 10 lines replaces top instead of piling up.
    navLeave(history, { path: 'src/Main.kt', line: 106, column: 19 });
    expect(history.back).toEqual([{ path: 'src/Main.kt', line: 106, column: 19 }]);

    // Far move (> 10 lines) in the same file pushes a new spot.
    navLeave(history, { path: 'src/Main.kt', line: 220, column: 8 });
    expect(history.back).toEqual([
      { path: 'src/Main.kt', line: 106, column: 19 },
      { path: 'src/Main.kt', line: 220, column: 8 },
    ]);

    // Jumping back from Main.kt:225 (near 220) skips the redundant 220 spot and lands on 106:19.
    const back = navBack(history, { path: 'src/Main.kt', line: 225, column: 1 });
    expect(back).toEqual({ path: 'src/Main.kt', line: 106, column: 19 });
  });

  it('supports multi-step back and forward and clears forward on a new jump', () => {
    const history = createNavHistory();

    navLeave(history, { path: 'a.ts', line: 10, column: 1 });
    navLeave(history, { path: 'b.ts', line: 12, column: 3 });
    navLeave(history, { path: 'c.ts', line: 14, column: 7 });

    expect(navBack(history, { path: 'd.ts', line: 15, column: 2 })).toEqual({ path: 'c.ts', line: 14, column: 7 });
    expect(navBack(history, { path: 'c.ts', line: 14, column: 7 })).toEqual({ path: 'b.ts', line: 12, column: 3 });
    expect(navBack(history, { path: 'b.ts', line: 12, column: 3 })).toEqual({ path: 'a.ts', line: 10, column: 1 });
    expect(navBack(history, { path: 'a.ts', line: 10, column: 1 })).toBeUndefined();

    expect(navForward(history, { path: 'a.ts', line: 10, column: 1 })).toEqual({ path: 'b.ts', line: 12, column: 3 });
    expect(navForward(history, { path: 'b.ts', line: 12, column: 3 })).toEqual({ path: 'c.ts', line: 14, column: 7 });

    // A new jump from c.ts wipes the remaining forward entry (d.ts).
    navLeave(history, { path: 'c.ts', line: 14, column: 7 });
    expect(history.forward).toHaveLength(0);
    expect(navForward(history, { path: 'e.ts', line: 1 })).toBeUndefined();
  });

  it('clears all history entries and caps stack growth at MAX_NAV_HISTORY', () => {
    const history = createNavHistory();
    for (let i = 1; i <= MAX_NAV_HISTORY + 15; i++) {
      navLeave(history, { path: `file-${i}.ts`, line: i });
    }
    expect(history.back).toHaveLength(MAX_NAV_HISTORY);
    expect(history.back[0]).toEqual({ path: 'file-16.ts', line: 16 });

    navBack(history, { path: 'tail.ts', line: 1 });
    expect(history.forward).toHaveLength(1);

    navClear(history);
    expect(history.back).toHaveLength(0);
    expect(history.forward).toHaveLength(0);
    expect(navBack(history, { path: 'tail.ts', line: 1 })).toBeUndefined();
    expect(navForward(history, { path: 'tail.ts', line: 1 })).toBeUndefined();
  });
});
