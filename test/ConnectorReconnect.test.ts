// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { ConnectorClient } from '../src/runtime/ConnectorClient.js';
import { ConnectorClientState } from '../src/runtime/ConnectorClientState.js';
import {
    type ConnectorConnectionEnd,
    ConnectorReconnect,
} from '../src/runtime/ConnectorReconnect.js';
import { ConnectorTransportLimits } from '../src/protocol/ConnectorTransport.js';
import { ConnectorRenewalPeer } from './support/ConnectorRenewalPeer.js';
import { ConnectorRevocationFixture } from './support/ConnectorRevocationFixture.js';
import { SocketFixture } from './support/SocketFixture.js';

const lost: ConnectorConnectionEnd = {
    signedIn: true,
    away: false,
    degraded: false,
    lastedMs: 3600000,
};
const away: ConnectorConnectionEnd = { signedIn: false, away: true, degraded: false, lastedMs: 20 };
const refused: ConnectorConnectionEnd = {
    signedIn: false,
    away: false,
    degraded: false,
    lastedMs: 90,
};

/** The moments of the tries that follow, when each of them ends the same way. */
function tries(
    policy: ConnectorReconnect,
    end: ConnectorConnectionEnd,
    from: number,
    until: number,
): readonly number[] {
    const moments: number[] = [];
    for (let now: number = from; ;) {
        now += policy.next(moments.length === 0 ? lost : end, now);
        if (now > until) {
            return moments;
        }
        moments.push(now - from);
        now += end.lastedMs;
    }
}

/** The pause as it was before the short ones existed, without its random part. */
function growing(failures: number): number {
    return Math.min(30000, 250 * 2 ** Math.min(7, failures));
}

it('a computer that had been connected tries at least every two seconds for the first minute, then less and less', (): void => {
    for (let round: number = 0; round < 200; round++) {
        const moments: readonly number[] = tries(new ConnectorReconnect(), away, 0, 180000);
        const gaps: readonly number[] = moments.map(
            (moment: number, index: number): number => moment - (moments[index - 1] ?? 0),
        );
        for (const [index, moment] of moments.entries()) {
            if (moment < 60000) {
                expect(gaps[index]).toBeLessThanOrEqual(2000 + away.lastedMs);
            }
        }
        expect(moments.filter((moment: number): boolean => moment < 60000).length).toBeLessThan(62);
        expect(gaps.at(-1)).toBeGreaterThan(8000);
    }
});

it('many computers do not come back at the same moment', (): void => {
    const second: number[] = Array.from({ length: 20 }, (): number => 0);
    for (let computer: number = 0; computer < 2000; computer++) {
        for (const moment of tries(new ConnectorReconnect(), away, 0, 20000)) {
            const slot: number = Math.floor(moment / 1000);
            second[slot] = (second[slot] ?? 0) + 1;
        }
    }
    expect(Math.max(...second.slice(10))).toBeLessThan(2000);
});

it('a refused computer never tries sooner than before, also right after it had been connected', (): void => {
    for (const first of [lost, refused]) {
        const policy: ConnectorReconnect = new ConnectorReconnect();
        expect(policy.next(first, 0)).toBeGreaterThanOrEqual(growing(first.signedIn ? 0 : 1));
        for (let failure: number = first.signedIn ? 1 : 2; failure < 12; failure++) {
            expect(policy.next(refused, failure)).toBeGreaterThanOrEqual(growing(failure));
        }
    }
    const never: ConnectorReconnect = new ConnectorReconnect();
    for (let failure: number = 1; failure < 12; failure++) {
        expect(never.next(away, failure)).toBeGreaterThanOrEqual(growing(failure));
    }
});

it('a refusal after an outage ends the short pauses for good', (): void => {
    const policy: ConnectorReconnect = new ConnectorReconnect();
    policy.next(lost, 0);
    for (let now: number = 1; now < 10; now++) {
        policy.next(away, now);
    }
    for (let failure: number = 2; failure < 10; failure++) {
        expect(policy.next(failure % 2 === 0 ? refused : away, failure)).toBeGreaterThanOrEqual(
            growing(failure),
        );
    }
});

it.skipIf(process.platform !== 'linux')(
    'a real client is back within two seconds after its server was gone for 17 seconds, and a refusing one is left alone',
    async (): Promise<void> => {
        await using tls: SocketFixture = await SocketFixture.create(
            ConnectorTransportLimits.protocol,
        );
        const address: AddressInfo | string | null = tls.server.address();
        if (address === null || typeof address === 'string') {
            throw new Error('Actual TLS listener required');
        }
        await using fixture: ConnectorRevocationFixture = await ConnectorRevocationFixture.create(
            'wss://localhost:' + address.port.toString() + ConnectorTransportLimits.path,
            tls.certificate,
        );
        const sockets: Duplex[] = [];
        tls.server.on('upgrade', (_request: IncomingMessage, socket: Duplex): void => {
            sockets.push(socket);
            if (tls.refusal === null) {
                new ConnectorRenewalPeer(socket, fixture.session, [30000n], (): readonly [] => []);
            }
        });
        const connected: number[] = [];
        await using client: ConnectorClient = await ConnectorClient.load(
            fixture.identity.configurationFile,
            (state: ConnectorClientState): void => {
                if (state === ConnectorClientState.Authenticated) {
                    connected.push(performance.now());
                }
            },
        );
        const stop: AbortController = new AbortController();
        const running: Promise<void> = client.run(stop.signal);
        try {
            await vi.waitUntil((): boolean => connected.length === 1, { timeout: 10000 });
            await delay(31000);
            expect(sockets, 'the connection had been up without a break').toHaveLength(1);
            tls.refusal = '502 Bad Gateway';
            for (const socket of sockets) {
                socket.destroy();
            }
            await delay(17000);
            const signedIn: number = connected.length;
            const back: number = performance.now();
            expect(
                sockets.length,
                'it kept asking about every one and a half seconds',
            ).toBeGreaterThan(8);
            tls.refusal = null;
            await vi.waitUntil((): boolean => connected.length > signedIn, { timeout: 10000 });
            expect((connected[signedIn] ?? Infinity) - back).toBeLessThan(2500);
            tls.refusal = '403 Forbidden';
            const before: number = sockets.length;
            for (const socket of sockets) {
                socket.destroy();
            }
            await delay(12000);
            expect(sockets.length - before).toBeGreaterThan(1);
            expect(sockets.length - before).toBeLessThanOrEqual(5);
        } finally {
            stop.abort();
            await client[Symbol.asyncDispose]();
            await running;
        }
    },
    90000,
);
