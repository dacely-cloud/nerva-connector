// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { SignaturePurpose } from 'nerva-connector-protocol/identity/IdentityFormat.js';
import {
    ConnectorLinkLimits,
    type ConnectorLinkIssued,
    type ConnectorLinkReceipt,
    type ConnectorLinkStart,
} from 'nerva-connector-protocol/protocol/ConnectorLink.js';
import { ConnectorLinkCodec } from 'nerva-connector-protocol/protocol/ConnectorLinkCodec.js';
import {
    ConnectorFrameKind,
    ConnectorTransportLimits,
    ConnectorTransportCodec,
    type ConnectorLinkIssuedFrame,
} from '../src/protocol/ConnectorTransport.js';
import {
    ConnectorPairTransport,
    type ConnectorPairReply,
} from '../src/runtime/ConnectorPairTransport.js';
import { ConnectorSessionFixture } from './support/ConnectorSessionFixture.js';
import { SocketFixture } from './support/SocketFixture.js';

it('a slow upgrade leaves time to verify the original signed code on the same socket', async (): Promise<void> => {
    await using tls: SocketFixture = await SocketFixture.create(ConnectorTransportLimits.protocol);
    using session: ConnectorSessionFixture = new ConnectorSessionFixture();
    const bound: AddressInfo | string | null = tls.server.address();
    if (bound === null || typeof bound === 'string') {
        throw new Error('Actual TLS listener required');
    }
    const transport: ConnectorPairTransport = new ConnectorPairTransport(
        ['wss://localhost:' + bound.port.toString() + ConnectorTransportLimits.path],
        tls.certificate,
        session.identity.authority,
    );
    const original: Omit<ConnectorLinkStart, 'signature'> = {
        authorityId: session.identity.authority.authorityId,
        deviceName: 'Fixture',
        requestId: randomBytes(32).toString('base64url'),
        proofNonce: randomBytes(32).toString('base64url'),
        publicKey: session.device.publicKey,
        issuedAtMs: session.now,
    };
    const request: ConnectorLinkStart = {
        ...original,
        signature: session.device.sign(
            SignaturePurpose.LinkStart,
            Buffer.from(ConnectorLinkCodec.startPayload(original)),
        ),
    };
    const stop: AbortController = new AbortController();
    tls.server.prependOnceListener('upgrade', (_request, socket: Duplex): void => socket.cork());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const result: Promise<ConnectorPairReply> = transport.exchange(
        { kind: ConnectorFrameKind.LinkStart, request },
        stop.signal,
    );
    try {
        const socket: Duplex = await tls.upgraded.promise;
        await vi.advanceTimersByTimeAsync(7000);
        const sent: Promise<unknown[]> = once(socket, 'data');
        socket.uncork();
        await sent;
        const now: bigint = BigInt(Date.now());
        const issued: ConnectorLinkIssued = {
            linkId: createHash('sha256')
                .update(Buffer.from(request.requestId, 'base64url'))
                .digest('hex'),
            code: 'ABCD-EFGH',
            expiresAtMs: now + BigInt(ConnectorLinkLimits.lifetimeMs),
            pollIntervalMs: ConnectorLinkLimits.pollMs,
        };
        const timing: Omit<ConnectorLinkReceipt, 'signature'> = {
            authorityId: request.authorityId,
            issuedAtMs: now,
            expiresAtMs: now + BigInt(ConnectorLinkLimits.proofAgeMs),
        };
        const frame: ConnectorLinkIssuedFrame = {
            kind: ConnectorFrameKind.LinkIssued,
            issued,
            receipt: {
                ...timing,
                signature: session.authority.sign(
                    SignaturePurpose.LinkIssued,
                    Buffer.from(ConnectorLinkCodec.receiptPayload(request, issued, timing)),
                ),
            },
        };
        const payload: Buffer = Buffer.from(ConnectorTransportCodec.encode(frame));
        const header: Buffer = Buffer.from([0x81, 126, 0, 0]);
        header.writeUInt16BE(payload.length, 2);
        await vi.advanceTimersByTimeAsync(5000);
        socket.write(Buffer.concat([header, payload]));
        expect(await result).toEqual(frame);
        expect(tls.requests).toHaveLength(1);
    } finally {
        stop.abort();
        vi.useRealTimers();
    }
});
