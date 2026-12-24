// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi, type Mock, type MockInstance } from 'vitest';
import { ConnectorHostCapability } from 'nerva-connector-protocol/system/ConnectorHostCapability.js';
import {
    GpuInventoryState,
    SystemPlatform,
} from 'nerva-connector-protocol/system/SystemSpecification.js';
import {
    ConnectorFrameKind,
    ConnectorTransportCodec,
    ConnectorTransportLimits,
    type ConnectorClientFrame,
    type ConnectorInventoryFrame,
    type ConnectorServerFrame,
} from '../src/protocol/ConnectorTransport.js';
import { ConnectorUpdateChannel } from '../src/cli/ConnectorUpdateChannel.js';
import { ConnectorClientConnection } from '../src/runtime/ConnectorClientConnection.js';
import type { ConnectorDisconnect } from '../src/runtime/ConnectorDisconnect.js';
import { SystemInfo } from '../src/system/SystemInfo.js';
import {
    ConnectorUpdateMessage,
    ConnectorUpdateStatus,
} from '../src/update/ConnectorUpdateMessage.js';
import { ConnectorUpdateRequests } from '../src/update/ConnectorUpdateRequests.js';
import { WindowsBackgroundUpdate } from '../src/windows/WindowsBackgroundUpdate.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import { ConnectorRenewalPeer } from './support/ConnectorRenewalPeer.js';
import { SocketFixture } from './support/SocketFixture.js';

afterEach((): void => {
    vi.restoreAllMocks();
});

/** The rows a person sees while the supervisor or the Windows updater answers. */
const checking: string = 'Checking for updates…';
const current: string = 'Nerva Connector is up to date.';
const installing: string = 'Installing an update. Nerva Connector will restart automatically.';

/** One console's channel to an installed updater, with a clock the test moves. */
class ChannelRig implements Disposable {
    /** Milliseconds since the start of the process. */
    public now: number = 0;
    /** Every status the person was shown. */
    public readonly shown: string[] = [];
    /** Requests the supervisor received; empty on Windows. */
    public readonly send: Mock<
        (packet: unknown, done: (failure: Error | null) => void) => boolean
    > = vi.fn<(packet: unknown, done: (failure: Error | null) => void) => boolean>(
        (_packet: unknown, done: (failure: Error | null) => void): boolean => {
            done(this.failure);
            return true;
        },
    );
    /** What handing the next request to the supervisor ends with. */
    public failure: Error | null = null;
    /** The console side under test. */
    public readonly channel: ConnectorUpdateChannel;
    readonly #listener: (message: unknown) => void;
    readonly #properties: readonly (readonly [string, PropertyDescriptor | undefined])[];

    /** @param windows - The Windows updater, or `null` for the private channel of a Linux or Mac launcher */
    public constructor(windows: WindowsBackgroundUpdate | null) {
        this.#properties = ['send', 'connected'].map(
            (name: string): readonly [string, PropertyDescriptor | undefined] => [
                name,
                Object.getOwnPropertyDescriptor(process, name),
            ],
        );
        Object.defineProperty(process, 'send', { configurable: true, value: this.send });
        Object.defineProperty(process, 'connected', { configurable: true, value: true });
        vi.spyOn(WindowsBackgroundUpdate, 'find').mockReturnValue(windows);
        const on: MockInstance<typeof process.on> = vi.spyOn(process, 'on');
        this.channel = new ConnectorUpdateChannel(
            (rows: readonly string[]): void => {
                this.shown.push(...rows);
            },
            (): void => undefined,
            (): number => this.now,
        );
        this.#listener = on.mock.calls.find(
            (call: Parameters<typeof process.on>): boolean => call[0] === 'message',
        )?.[1] as (message: unknown) => void;
        on.mockRestore();
    }

    /** The server asks one hour later than the last time. */
    public ask(): void {
        this.now += ConnectorUpdateRequests.intervalMs;
        this.channel.requests.request();
    }

    /** The supervisor reports a status. */
    public answer(status: ConnectorUpdateStatus): void {
        this.#listener({ nervaConnectorUpdate: status });
    }

    /** Gives the test process its own channel back. */
    public [Symbol.dispose](): void {
        this.channel[Symbol.dispose]();
        for (const [name, descriptor] of this.#properties) {
            if (descriptor === undefined) {
                Reflect.deleteProperty(process, name);
            } else {
                Object.defineProperty(process, name, descriptor);
            }
        }
    }
}

it('counts one request an hour, whatever its check ends with, and none in the first hour of a process', (): void => {
    using rig: ChannelRig = new ChannelRig(null);
    const minute: number = 60_000;
    for (rig.now = 0; rig.now < ConnectorUpdateRequests.intervalMs; rig.now += minute) {
        rig.channel.requests.request();
    }
    expect(rig.send).not.toHaveBeenCalled();
    const ends: readonly (ConnectorUpdateStatus | null)[] = [
        ConnectorUpdateStatus.Current,
        ConnectorUpdateStatus.Failed,
        null,
    ];
    for (const [index, end] of ends.entries()) {
        rig.failure = end === null ? new Error('The channel is closed') : null;
        const until: number = rig.now + ConnectorUpdateRequests.intervalMs;
        for (; rig.now < until; rig.now += minute) {
            rig.channel.requests.request();
            if (end !== null) {
                rig.answer(end);
            }
        }
        expect(rig.send).toHaveBeenCalledTimes(index + 1);
    }
});

it('shows nothing of a check the server asked for, unless it installs or the person asks as well', (): void => {
    using rig: ChannelRig = new ChannelRig(null);
    rig.ask();
    rig.answer(ConnectorUpdateStatus.Checking);
    rig.answer(ConnectorUpdateStatus.Current);
    rig.ask();
    rig.answer(ConnectorUpdateStatus.Checking);
    rig.answer(ConnectorUpdateStatus.Failed);
    rig.failure = new Error('The channel is closed');
    rig.ask();
    rig.failure = null;
    expect(rig.shown).toEqual([]);
    rig.ask();
    rig.answer(ConnectorUpdateStatus.Checking);
    rig.channel.check(new AbortController().signal);
    rig.answer(ConnectorUpdateStatus.Current);
    expect(rig.shown.splice(0)).toEqual([checking, current]);
    rig.ask();
    rig.answer(ConnectorUpdateStatus.Checking);
    rig.answer(ConnectorUpdateStatus.Installing);
    rig.answer(ConnectorUpdateStatus.Failed);
    expect(rig.shown).toEqual([
        installing,
        ...ConnectorUpdateMessage.rows(ConnectorUpdateStatus.Failed),
    ]);
});

it('keeps the same limit and silence with the Windows updater', async (): Promise<void> => {
    const windows: WindowsBackgroundUpdate | null = WindowsBackgroundUpdate.find(
        'win32',
        {
            NERVA_CONNECTOR_SUPERVISOR:
                'C:\\Users\\fixture\\Programs\\Nerva Connector\\Nerva Connector.exe',
            NERVA_CONNECTOR_UPDATE_EVENT: 'Local\\NervaConnector.Update.' + 'a'.repeat(32),
        },
        (): boolean => true,
    );
    if (windows === null) {
        throw new Error('Expected installed fixture updater');
    }
    let result: PromiseWithResolvers<ConnectorUpdateStatus> =
        Promise.withResolvers<ConnectorUpdateStatus>();
    const check: MockInstance<typeof windows.check> = vi
        .spyOn(windows, 'check')
        .mockImplementation((): Promise<ConnectorUpdateStatus> => {
            result = Promise.withResolvers<ConnectorUpdateStatus>();
            return result.promise;
        });
    using rig: ChannelRig = new ChannelRig(windows);
    rig.channel.requests.request();
    expect(check).not.toHaveBeenCalled();
    rig.ask();
    result.resolve(ConnectorUpdateStatus.Current);
    await setImmediate();
    rig.channel.requests.request();
    expect(check).toHaveBeenCalledTimes(1);
    rig.ask();
    result.resolve(ConnectorUpdateStatus.Failed);
    await setImmediate();
    rig.ask();
    result.reject(new Error('The updater is gone'));
    await setImmediate();
    expect(check).toHaveBeenCalledTimes(3);
    expect(rig.shown).toEqual([]);
    rig.ask();
    rig.channel.check(new AbortController().signal);
    result.resolve(ConnectorUpdateStatus.Current);
    await setImmediate();
    expect(check).toHaveBeenCalledTimes(4);
    expect(rig.shown.splice(0)).toEqual([checking, current]);
    rig.ask();
    result.resolve(ConnectorUpdateStatus.Installing);
    await setImmediate();
    expect(rig.shown).toEqual([installing]);
    expect(rig.send).not.toHaveBeenCalled();
});

it('refuses a request that names a version or an address', (): void => {
    const frame: ConnectorServerFrame = { kind: ConnectorFrameKind.UpdateCheck };
    expect(ConnectorTransportCodec.server(ConnectorTransportCodec.encode(frame))).toEqual(frame);
    for (const extra of [{ version: '9.9.9' }, { url: 'https://example.com/feed' }]) {
        expect((): ConnectorServerFrame =>
            ConnectorTransportCodec.server(JSON.stringify({ ...frame, ...extra })),
        ).toThrow();
    }
});

it.skipIf(process.platform !== 'linux').each([
    { installed: 'an installed updater', update: vi.fn<() => void>() },
    { installed: 'no updater', update: null },
])(
    'a connection with $installed reports whether it can be asked, and passes a request on only then',
    async (row: { readonly update: Mock<() => void> | null }): Promise<void> => {
        vi.spyOn(SystemInfo, 'read').mockResolvedValue({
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
        });
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        await fixture.grant();
        await using tls: SocketFixture = await SocketFixture.create(
            ConnectorTransportLimits.protocol,
        );
        const connection: ConnectorClientConnection = new ConnectorClientConnection(
            { ...fixture.identity, ca: tls.certificate },
            null,
            null,
            (): void => undefined,
            undefined,
            null,
            await fixture.open(),
            null,
            null,
            null,
            row.update,
        );
        const stop: AbortController = new AbortController();
        const running: Promise<ConnectorDisconnect> = connection.run(
            'wss://localhost:' + (tls.server.address() as AddressInfo).port.toString(),
            stop.signal,
        );
        try {
            const socket: Duplex = await tls.upgraded.promise;
            const peer: ConnectorRenewalPeer = new ConnectorRenewalPeer(
                socket,
                fixture.peer,
                [30000n],
                (): readonly [] => [],
            );
            const inventory: ConnectorInventoryFrame = await peer.next(
                (frame: ConnectorClientFrame): frame is ConnectorInventoryFrame =>
                    frame.kind === ConnectorFrameKind.Inventory,
            );
            expect(
                inventory.publication.specification.hostCapabilities?.includes(
                    ConnectorHostCapability.UpdateCheck,
                ),
            ).toBe(row.update !== null);
            peer.send({ kind: ConnectorFrameKind.UpdateCheck });
            await vi.waitFor((): void => {
                if (row.update === null) {
                    expect(peer.ended).toBe(true);
                } else {
                    expect(row.update).toHaveBeenCalledOnce();
                    expect(peer.ended).toBe(false);
                }
            });
        } finally {
            stop.abort();
            await running;
        }
    },
    30000,
);
