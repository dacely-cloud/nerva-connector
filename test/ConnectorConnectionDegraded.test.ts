// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, it } from 'vitest';
import { ConnectorFailure } from '../src/cli/ConnectorFailure.js';
import { ConnectorClientConnection } from '../src/runtime/ConnectorClientConnection.js';
import {
    ConnectorConnectionLatency,
    type ConnectorConnectionDegradation,
} from '../src/runtime/ConnectorConnectionLatency.js';
import { ConnectorDisconnect } from '../src/runtime/ConnectorDisconnect.js';
import { ConnectorTransportLimits } from '../src/protocol/ConnectorTransport.js';
import { ConnectorRevocationFixture } from './support/ConnectorRevocationFixture.js';
import { SocketFixture } from './support/SocketFixture.js';

it('ends a socket only after consecutive sign-in round trips far above the usual ones, once per interval', (): void => {
    const latency: ConnectorConnectionLatency = new ConnectorConnectionLatency();
    for (let index: number = 0; index < ConnectorConnectionLatency.baselineSamples; index += 1) {
        expect(latency.sample(200, index)).toBeNull();
    }
    expect(latency.sample(3600, 10)).toBeNull();
    expect(latency.sample(250, 11)).toBeNull();
    expect(latency.sample(3600, 12)).toBeNull();
    latency.reset();
    expect(latency.sample(3600, 13)).toBeNull();
    expect(latency.sample(4100, 14)).toBeNull();
    const degraded: ConnectorConnectionDegradation | null = latency.sample(3900, 15);
    expect(degraded).toEqual({
        samplesMs: [3600, 4100, 3900],
        baselineMs: 250,
        thresholdMs: ConnectorConnectionLatency.floorMs,
    });
    for (let index: number = 0; index < 3; index += 1) {
        expect(latency.sample(30_000, 16 + index)).toBeNull();
    }
    expect(
        latency.sample(30_000, 15 + ConnectorConnectionLatency.replaceIntervalMs),
    ).not.toBeNull();
    expect(new ConnectorConnectionLatency().sample(2999, 0)).toBeNull();
    expect(ConnectorFailure.dropped(ConnectorDisconnect.Degraded).detail).toContain('slow');
});

it('reports a socket Nerva closed as degraded so the client connects again at once', async (): Promise<void> => {
    await using tls: SocketFixture = await SocketFixture.create(ConnectorTransportLimits.protocol);
    const bound: AddressInfo | string | null = tls.server.address();
    if (bound === null || typeof bound === 'string') {
        throw new Error('Actual TLS listener required');
    }
    await using fixture: ConnectorRevocationFixture = await ConnectorRevocationFixture.create(
        'wss://localhost:' + bound.port.toString() + ConnectorTransportLimits.path,
        tls.certificate,
    );
    const connection: ConnectorClientConnection = new ConnectorClientConnection(
        fixture.identity,
        null,
        null,
        (): void => {},
    );
    const stop: AbortController = new AbortController();
    const running: Promise<ConnectorDisconnect> = connection.run(
        fixture.identity.settings.endpoints[0] ?? '',
        stop.signal,
    );
    try {
        const socket: Duplex = await tls.upgraded.promise;
        const reason: Buffer = Buffer.from(ConnectorDisconnect.Degraded);
        const payload: Buffer = Buffer.alloc(2 + reason.length);
        payload.writeUInt16BE(1000, 0);
        reason.copy(payload, 2);
        socket.end(Buffer.concat([Buffer.from([0x88, payload.length]), payload]));
        expect(await running).toBe(ConnectorDisconnect.Degraded);
    } finally {
        stop.abort();
        connection.terminate();
        await running;
    }
}, 10000);
