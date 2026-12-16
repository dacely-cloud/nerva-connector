// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { expect, it } from 'vitest';
import { ConnectorFrameBudget } from '../src/runtime/ConnectorFrameBudget.js';

/** Takes `count` frames at `nowMs` and returns how many were admitted. */
function admitted(budget: ConnectorFrameBudget, count: number, nowMs: number): number {
    let taken: number = 0;
    for (let frame: number = 0; frame < count; frame++) {
        if (budget.take(nowMs)) {
            taken++;
        }
    }
    return taken;
}

it('admits a full burst at once, then only the rate, and refills no further than the burst', (): void => {
    const budget: ConnectorFrameBudget = new ConnectorFrameBudget(256, 25000, 0);
    expect(budget.burst).toBe(6400);
    expect(admitted(budget, 7000, 0)).toBe(6400);
    expect(admitted(budget, 1000, 1000)).toBe(256);
    expect(admitted(budget, 1000, 1500)).toBe(128);
    expect(admitted(budget, 20000, 100000)).toBe(6400);
});

it('takes no token for a refused frame and never refills backwards in time', (): void => {
    const budget: ConnectorFrameBudget = new ConnectorFrameBudget(32, 1000, 5000);
    expect(admitted(budget, 40, 5000)).toBe(32);
    expect(admitted(budget, 10, 4000)).toBe(0);
    expect(admitted(budget, 10, 5250)).toBe(8);
});

it('refuses a rate or burst that cannot bound anything', (): void => {
    expect((): ConnectorFrameBudget => new ConnectorFrameBudget(0, 1000, 0)).toThrow(RangeError);
    expect((): ConnectorFrameBudget => new ConnectorFrameBudget(1.5, 1000, 0)).toThrow(RangeError);
    expect((): ConnectorFrameBudget => new ConnectorFrameBudget(32, 999, 0)).toThrow(RangeError);
});
