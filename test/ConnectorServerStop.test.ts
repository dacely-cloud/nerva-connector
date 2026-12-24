// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { ConnectorTransportLimits } from '../src/protocol/ConnectorTransport.js';
import { ConnectorClient } from '../src/runtime/ConnectorClient.js';
import { ConnectorClientState } from '../src/runtime/ConnectorClientState.js';
import { ConnectorRenewalPeer } from './support/ConnectorRenewalPeer.js';
import { ConnectorRevocationFixture } from './support/ConnectorRevocationFixture.js';
import { SocketFixture } from './support/SocketFixture.js';

/** The close frame of a server that stops: code 1001 with its reason, as RFC 6455 section 5.5.1 lays it out. */
function goodbye(): Buffer {
    const reason: Buffer = Buffer.from('server stopping');
    return Buffer.concat([Buffer.from([0x88, 2 + reason.byteLength, 0x03, 0xe9]), reason]);
}

/** Lets a real client sign in, ends the connection, refuses for a while and returns every moment it tried again. */
async function outage(
    end: (socket: Duplex) => void,
    refusal: string,
): Promise<{ readonly pauses: readonly number[]; readonly backMs: number }> {
    await using tls: SocketFixture = await SocketFixture.create(ConnectorTransportLimits.protocol);
    const address: AddressInfo | string | null = tls.server.address();
    if (address === null || typeof address === 'string') {
        throw new Error('Actual TLS listener required');
    }
    await using fixture: ConnectorRevocationFixture = await ConnectorRevocationFixture.create(
        'wss://localhost:' + address.port.toString() + ConnectorTransportLimits.path,
        tls.certificate,
    );
    const sockets: Duplex[] = [];
    const tries: number[] = [];
    tls.server.on('upgrade', (_request: IncomingMessage, socket: Duplex): void => {
        tries.push(performance.now());
        if (tls.refusal === null) {
            sockets.push(socket);
            new ConnectorRenewalPeer(socket, fixture.session, [30000n], (): readonly [] => []);
        }
    });
    let signedIn: number = 0;
    await using client: ConnectorClient = await ConnectorClient.load(
        fixture.identity.configurationFile,
        (state: ConnectorClientState): void => {
            signedIn += state === ConnectorClientState.Authenticated ? 1 : 0;
        },
    );
    const stop: AbortController = new AbortController();
    const running: Promise<void> = client.run(stop.signal);
    try {
        await vi.waitUntil((): boolean => signedIn === 1, { timeout: 10000 });
        await delay(500);
        tls.refusal = refusal;
        const ended: number = performance.now();
        for (const socket of sockets) {
            end(socket);
        }
        await delay(5000);
        tls.refusal = null;
        const back: number = performance.now();
        await vi.waitUntil((): boolean => signedIn === 2, { timeout: 20000 });
        const again: readonly number[] = tries.filter((moment: number): boolean => moment > ended);
        return {
            pauses: again.map(
                (moment: number, index: number): number => moment - (again[index - 1] ?? ended),
            ),
            backMs: performance.now() - back,
        };
    } finally {
        stop.abort();
        await client[Symbol.asyncDispose]();
        await running;
    }
}

it.skipIf(process.platform !== 'linux').each([
    ['a clean goodbye and 503', '503 Service Unavailable', true],
    ['a clean goodbye and 403', '403 Forbidden', true],
    ['a cut line and 503', '503 Service Unavailable', false],
])(
    'after %s a computer signs in again by itself and pauses before every try',
    async (_case: string, refusal: string, clean: boolean): Promise<void> => {
        const { pauses, backMs } = await outage((socket: Duplex): void => {
            if (clean) {
                socket.write(goodbye());
            } else {
                socket.destroy();
            }
        }, refusal);
        expect(Math.min(...pauses)).toBeGreaterThan(240);
        expect(pauses.length).toBeGreaterThan(1);
        expect(pauses.length).toBeLessThan(12);
        expect(backMs).toBeLessThan(10000);
    },
    60000,
);
