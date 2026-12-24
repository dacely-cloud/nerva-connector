// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectorDeviceLease } from 'nerva-connector-protocol/protocol/ConnectorDevice.js';
import {
    ConnectorHostOutcome,
    ConnectorHostTool,
    type ConnectorHostCompletion,
    type ConnectorHostPermit,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    ConnectorHostStdioClosedReason,
    ConnectorHostStdioControllerKind,
    ConnectorHostStdioDeviceKind,
    ConnectorHostStdioLimits,
    ConnectorHostStdioStream,
    type ConnectorHostStdioControllerFrame,
    type ConnectorHostStdioDeviceFrame,
    type ConnectorHostStdioOutput,
} from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import { ConnectorHostCapability } from 'nerva-connector-protocol/system/ConnectorHostCapability.js';
import {
    GpuInventoryState,
    SystemPlatform,
    type SystemSpecification,
} from 'nerva-connector-protocol/system/SystemSpecification.js';
import {
    ConnectorFrameKind,
    ConnectorTransportLimits,
    type ConnectorClientFrame,
    type ConnectorHostProfileFrame,
    type ConnectorInventoryFrame,
} from '../src/protocol/ConnectorTransport.js';
import { ConnectorFrameBudget } from '../src/runtime/ConnectorFrameBudget.js';
import { ConnectorClientConnection } from '../src/runtime/ConnectorClientConnection.js';
import type { ConnectorClientHost } from '../src/runtime/ConnectorClientHost.js';
import type { ConnectorClientIdentity } from '../src/runtime/ConnectorClientConfiguration.js';
import type { ConnectorDisconnect } from '../src/runtime/ConnectorDisconnect.js';
import type { ConnectorHostLocalGrant } from '../src/runtime/ConnectorHostGrantTypes.js';
import { SystemInfo } from '../src/system/SystemInfo.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import { ConnectorRenewalPeer } from './support/ConnectorRenewalPeer.js';
import { HostStdioController, type HostStdioTransport } from './support/HostStdioController.js';
import { SocketFixture } from './support/SocketFixture.js';

/** Inventory performs no machine or driver probing here. */
const inventory: SystemSpecification = {
    observedAtMs: '1',
    platform: SystemPlatform.Linux,
    architecture: 'x64',
    osRelease: 'fixture',
    cpuModel: 'fixture',
    logicalCpuCount: 1,
    totalMemoryBytes: '1',
    availableMemoryBytes: '1',
    gpuState: GpuInventoryState.Unavailable,
    gpus: [],
};

afterEach((): void => {
    vi.restoreAllMocks();
});

/** The account side of a real connector socket, carrying stdio frames as text frames. */
class PeerStdioTransport implements HostStdioTransport {
    readonly #peer: ConnectorRenewalPeer;

    /** @param peer - The authority end of the device's socket */
    public constructor(peer: ConnectorRenewalPeer) {
        this.#peer = peer;
    }

    /** Every stdio frame the device sent on the socket, in order. */
    public get frames(): readonly ConnectorHostStdioDeviceFrame[] {
        return this.#peer.frames.flatMap(
            (frame: ConnectorClientFrame): readonly ConnectorHostStdioDeviceFrame[] =>
                frame.kind === ConnectorFrameKind.HostStdioDevice ? [frame.frame] : [],
        );
    }

    /** Sends one controller frame on the socket. */
    public deliver(frame: ConnectorHostStdioControllerFrame): void {
        this.#peer.send({ kind: ConnectorFrameKind.HostStdioControl, frame });
    }
}

/** Whether a device frame is a host profile published on a lease other than `leaseId`. */
function republished(
    leaseId: string,
): (frame: ConnectorClientFrame) => frame is ConnectorHostProfileFrame {
    return (frame: ConnectorClientFrame): frame is ConnectorHostProfileFrame =>
        frame.kind === ConnectorFrameKind.HostProfile && frame.publication.leaseId !== leaseId;
}

/** From here on frame budgets refill no further, so a burst counts the same however long a busy machine takes over it. */
function hold(): void {
    const heldAtMs: number = performance.now();
    const take: ConnectorFrameBudget['take'] = Reflect.get(ConnectorFrameBudget.prototype, 'take');
    vi.spyOn(ConnectorFrameBudget.prototype, 'take').mockImplementation(function (
        this: ConnectorFrameBudget,
        nowMs: number,
    ): boolean {
        return Reflect.apply(take, this, [Math.min(nowMs, heldAtMs)]);
    });
}

it.skipIf(process.platform !== 'linux')(
    'the connection advertises stdio, carries it beside the host lane, holds it across renewal, and admits a catch-up burst within budgets that close a channel before they end the socket',
    async (): Promise<void> => {
        vi.spyOn(SystemInfo, 'read').mockResolvedValue(inventory);
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const grant: ConnectorHostLocalGrant = await fixture.grant();
        const host: ConnectorClientHost = await fixture.open();
        await using tls: SocketFixture = await SocketFixture.create(
            ConnectorTransportLimits.protocol,
        );
        const identity: ConnectorClientIdentity = { ...fixture.identity, ca: tls.certificate };
        const connection: ConnectorClientConnection = new ConnectorClientConnection(
            identity,
            null,
            null,
            (): void => undefined,
            undefined,
            null,
            host,
            null,
        );
        const address: AddressInfo | string | null = tls.server.address();
        if (address === null || typeof address === 'string') {
            throw new Error('Actual TLS listener required');
        }
        const stop: AbortController = new AbortController();
        const running: Promise<ConnectorDisconnect> = connection.run(
            'wss://localhost:' + address.port.toString(),
            stop.signal,
        );
        const socket: Duplex = await tls.upgraded.promise;
        const peer: ConnectorRenewalPeer = new ConnectorRenewalPeer(
            socket,
            fixture.peer,
            [2000n, 30000n],
            (): readonly [] => [],
        );
        try {
            const advertised: ConnectorInventoryFrame = await peer.next(
                (frame: ConnectorClientFrame): frame is ConnectorInventoryFrame =>
                    frame.kind === ConnectorFrameKind.Inventory,
            );
            expect(advertised.publication.specification.hostCapabilities).toContain(
                ConnectorHostCapability.ProcessStdioChannel,
            );
            const first: ConnectorDeviceLease = peer.lease;
            const permit: ConnectorHostPermit = fixture.permit(
                grant,
                1n,
                ConnectorHostTool.ProcessStart,
                JSON.stringify({
                    executable: process.execPath,
                    arguments: [
                        '-e',
                        "setInterval(() => process.stdout.write('tick\\n'), 2); process.stdin.resume();",
                    ],
                    timeoutMs: 60000,
                }),
                first.leaseId,
            );
            const started: ConnectorHostCompletion = await host.execute(
                permit,
                first.leaseId,
                permit.expiresAtMs,
            );
            expect(started.response.outcome).toBe(ConnectorHostOutcome.Succeeded);
            const raw: unknown = JSON.parse(started.response.resultJson ?? 'null');
            const processId: unknown =
                typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'processId') : null;
            if (typeof processId !== 'string') {
                throw new Error('Owned process identifier required');
            }
            const channel: HostStdioController = new HostStdioController(
                fixture,
                new PeerStdioTransport(peer),
                HostStdioController.body(
                    fixture,
                    grant,
                    {
                        jobId: permit.jobId,
                        sequence: permit.sequence,
                        requestHash: permit.requestHash,
                        responseHash: started.responseHash,
                    },
                    processId,
                    first.leaseId,
                ),
            );
            channel.open(0n, { stdout: 0n, stderr: 0n });
            await channel.until(
                (): boolean => channel.text(ConnectorHostStdioStream.Stdout).length >= 50,
            );

            await peer.next(republished(first.leaseId));
            const second: ConnectorDeviceLease = peer.lease;
            channel.renew(channel.renewed({ leaseId: second.leaseId }));
            channel.credit();
            await channel.until((): boolean => true);
            const before: number = channel.text(ConnectorHostStdioStream.Stdout).length;
            await channel.until(
                (): boolean => channel.text(ConnectorHostStdioStream.Stdout).length >= before + 50,
            );
            const order: readonly ConnectorClientFrame[] = peer.frames;
            const hello: number = order.findLastIndex(
                (frame: ConnectorClientFrame): boolean => frame.kind === ConnectorFrameKind.Hello,
            );
            const proof: number = order.findLastIndex(
                (frame: ConnectorClientFrame): boolean => frame.kind === ConnectorFrameKind.Proof,
            );
            expect(hello).toBeGreaterThan(0);
            expect(proof).toBeGreaterThan(hello);
            const kinds: readonly ConnectorFrameKind[] = order.map(
                (frame: ConnectorClientFrame): ConnectorFrameKind => frame.kind,
            );
            expect(kinds.slice(hello, proof)).not.toContain(ConnectorFrameKind.HostStdioDevice);
            expect(kinds.slice(0, hello)).toContain(ConnectorFrameKind.HostStdioDevice);
            expect(kinds.slice(proof)).toContain(ConnectorFrameKind.HostStdioDevice);
            let next: bigint = 0n;
            for (const frame of channel.received) {
                if (frame.kind === ConnectorHostStdioDeviceKind.Output) {
                    const output: ConnectorHostStdioOutput = frame;
                    expect(output.offset).toBe(next);
                    next += BigInt(Buffer.from(output.bytesBase64, 'base64').length);
                }
            }
            expect(channel.text(ConnectorHostStdioStream.Stdout)).toMatch(/^(tick\n)+/);

            channel.renew(channel.renewed());
            const catchUp: readonly ConnectorHostStdioControllerFrame[] = Array.from(
                { length: 600 },
                (): ConnectorHostStdioControllerFrame =>
                    channel.sign({
                        kind: ConnectorHostStdioControllerKind.Credit,
                        stdoutOffset: next,
                        stderrOffset: 0n,
                    }),
            );
            for (const frame of catchUp) {
                channel.deliver(frame);
            }
            channel.input(0n, 'x');
            await channel.until((frames: readonly ConnectorHostStdioDeviceFrame[]): boolean =>
                frames.some(
                    (frame: ConnectorHostStdioDeviceFrame): boolean => frame.stdinOffset === 1n,
                ),
            );
            expect(
                channel.received.some(
                    (frame: ConnectorHostStdioDeviceFrame): boolean =>
                        frame.kind === ConnectorHostStdioDeviceKind.Closed,
                ),
            ).toBe(false);

            channel.renew(channel.renewed());
            await delay(2500);
            channel.renew(channel.renewed());
            const stray: ConnectorHostStdioControllerFrame = new HostStdioController(
                fixture,
                new PeerStdioTransport(peer),
                HostStdioController.body(
                    fixture,
                    grant,
                    {
                        jobId: permit.jobId,
                        sequence: permit.sequence,
                        requestHash: permit.requestHash,
                        responseHash: started.responseHash,
                    },
                    processId,
                    second.leaseId,
                ),
            ).sign(
                {
                    kind: ConnectorHostStdioControllerKind.Credit,
                    stdoutOffset: 0n,
                    stderrOffset: 0n,
                },
                2n,
            );
            const stdioBurst: number =
                (ConnectorHostStdioLimits.framesPerSecond * ConnectorTransportLimits.stallMs) /
                1000;
            hold();
            for (let sent: number = 0; sent < stdioBurst + 400; sent++) {
                channel.deliver(stray);
            }
            channel.credit();
            expect(await channel.closed()).toBe(ConnectorHostStdioClosedReason.Limit);
            await delay(100);
            expect(peer.ended).toBe(false);
            peer.assertHealthy();

            for (let sent: number = 0; sent < 2000; sent++) {
                channel.deliver(stray);
            }
            await vi.waitFor((): void => {
                expect(peer.ended).toBe(true);
            });
        } finally {
            stop.abort();
            await running;
        }
    },
    60000,
);
