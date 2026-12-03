// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { HostTurnQueue } from '../src/host/HostTurnQueue.js';

it('runs overlapping callers one at a time in arrival order, and a failure never blocks the next caller', async (): Promise<void> => {
    const turns: HostTurnQueue = new HostTurnQueue();
    const events: string[] = [];
    let active: number = 0;
    const work = (name: string, fail: boolean): Promise<string> =>
        turns.run(async (): Promise<string> => {
            active += 1;
            expect(active).toBe(1);
            events.push('start ' + name);
            await delay(5);
            events.push('end ' + name);
            active -= 1;
            if (fail) {
                throw new Error(name + ' failed');
            }
            return name;
        });
    const outcomes: readonly PromiseSettledResult<string>[] = await Promise.allSettled([
        work('a', false),
        work('b', true),
        work('c', false),
    ]);
    expect(outcomes.map((outcome: PromiseSettledResult<string>): string => outcome.status)).toEqual(
        ['fulfilled', 'rejected', 'fulfilled'],
    );
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    await turns.idle;
});

it('a caller whose signal aborts while it waits never runs, and later callers keep their order', async (): Promise<void> => {
    const turns: HostTurnQueue = new HostTurnQueue();
    const ran: string[] = [];
    const release: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
    const first: Promise<void> = turns.run(async (): Promise<void> => {
        await release.promise;
        ran.push('first');
    });
    const control: AbortController = new AbortController();
    const cancelled: Promise<void> = turns.run((): Promise<void> => {
        ran.push('cancelled');
        return Promise.resolve();
    }, control.signal);
    const last: Promise<void> = turns.run((): Promise<void> => {
        ran.push('last');
        return Promise.resolve();
    });
    control.abort(new Error('caller left'));
    release.resolve(undefined);
    await expect(cancelled).rejects.toThrow('caller left');
    await Promise.all([first, last]);
    expect(ran).toEqual(['first', 'last']);
});
