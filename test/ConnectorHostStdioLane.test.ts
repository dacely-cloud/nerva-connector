// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { SignaturePurpose } from 'nerva-connector-protocol/identity/IdentityFormat.js';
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
    type ConnectorHostStdioExit,
    type ConnectorHostStdioInput,
    type ConnectorHostStdioLost,
    type ConnectorHostStdioUnsigned,
} from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import { ConnectorHostStdioProof } from 'nerva-connector-protocol/protocol/ConnectorHostStdioProof.js';
import { SigningKey } from '../src/identity/SigningKey.js';
import { ConnectorTransportLimits } from '../src/protocol/ConnectorTransport.js';
import {
    ConnectorActivityState,
    type ConnectorActivityEntry,
} from '../src/runtime/ConnectorActivity.js';
import { ConnectorActivityFeed } from '../src/runtime/ConnectorActivityFeed.js';
import type { ConnectorClientHost } from '../src/runtime/ConnectorClientHost.js';
import {
    ConnectorConnectionLog,
    type ConnectorLogFields,
} from '../src/runtime/ConnectorConnectionLog.js';
import { ConnectorHostGrant } from '../src/runtime/ConnectorHostGrant.js';
import type { ConnectorHostLocalGrant } from '../src/runtime/ConnectorHostGrantTypes.js';
import type {
    ConnectorHostStdioLane,
    ConnectorHostStdioStart,
} from '../src/runtime/ConnectorHostStdioLane.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import {
    HostStdioController,
    HostStdioSocket,
    type HostStdioPermitChange,
} from './support/HostStdioController.js';

/** Keeps every line the lane logs, in memory. */
class RecordingLog extends ConnectorConnectionLog {
    /** Each logged event with its fields, in order. */
    public readonly lines: (ConnectorLogFields & { readonly event: string })[] = [];

    /** Keeps the line instead of writing it. */
    public override record(event: string, fields: ConnectorLogFields = {}): void {
        this.lines.push({ ...fields, event });
    }
}

/** One paired host with a started process and a lane leased on a test socket. */
interface StartedHost {
    readonly fixture: ConnectorHostFixture;
    readonly grant: ConnectorHostLocalGrant;
    readonly host: ConnectorClientHost;
    readonly lane: ConnectorHostStdioLane;
    readonly socket: HostStdioSocket;
    readonly leaseId: string;
    readonly feed: ConnectorActivityFeed;
    readonly log: RecordingLog;
    sequence: bigint;
}

/** One process started through the durable `process_start`, with the binding a stdio permit names. */
interface StartedProcess {
    readonly processId: string;
    readonly start: ConnectorHostStdioStart;
}

/** Copies stdin to stdout and says `done` on stderr when stdin ends. */
const echo: string =
    "process.stdin.on('data', (d) => process.stdout.write(d));" +
    "process.stdin.on('end', () => process.stderr.write('done', () => process.exit(0)));";

/** Opens a paired host on a fresh fixture and leases its stdio lane on a test socket. */
async function paired(fixture: ConnectorHostFixture): Promise<StartedHost> {
    const grant: ConnectorHostLocalGrant = await fixture.grant();
    const feed: ConnectorActivityFeed = new ConnectorActivityFeed();
    const log: RecordingLog = new RecordingLog(join(fixture.directory, 'connection.log'));
    const host: ConnectorClientHost = await fixture.open(feed, log);
    const lane: ConnectorHostStdioLane | null = host.stdio;
    if (lane === null) {
        throw new Error('A paired host owner serves stdio channels');
    }
    const socket: HostStdioSocket = new HostStdioSocket(lane);
    const leaseId: string = randomBytes(32).toString('base64url');
    lane.lease(socket, leaseId, BigInt(Date.now()) + 600000n);
    return { fixture, grant, host, lane, socket, leaseId, feed, log, sequence: 0n };
}

/** Runs one durable host operation on the current lease and acknowledges it as the account would. */
async function durable(
    paired: StartedHost,
    toolName: ConnectorHostTool,
    args: Readonly<Record<string, unknown>>,
): Promise<{ readonly permit: ConnectorHostPermit; readonly completion: ConnectorHostCompletion }> {
    paired.sequence++;
    const permit: ConnectorHostPermit = paired.fixture.permit(
        paired.grant,
        paired.sequence,
        toolName,
        JSON.stringify(args),
        paired.leaseId,
    );
    const completion: ConnectorHostCompletion = await paired.host.execute(
        permit,
        paired.leaseId,
        BigInt(Date.now()) + 600000n,
    );
    await paired.host.acknowledge(paired.fixture.acknowledgment(completion), paired.leaseId);
    expect(completion.response.outcome).toBe(ConnectorHostOutcome.Succeeded);
    return { permit, completion };
}

/** Starts `script` under Node through the durable `process_start`. */
async function start(paired: StartedHost, script: string): Promise<StartedProcess> {
    const { permit, completion } = await durable(paired, ConnectorHostTool.ProcessStart, {
        executable: process.execPath,
        arguments: ['-e', script],
        timeoutMs: 120000,
    });
    const raw: unknown = JSON.parse(completion.response.resultJson ?? 'null');
    const processId: unknown =
        typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'processId') : null;
    if (typeof processId !== 'string') {
        throw new Error('Owned process identifier required');
    }
    return {
        processId,
        start: {
            jobId: permit.jobId,
            sequence: permit.sequence,
            requestHash: permit.requestHash,
            responseHash: completion.responseHash,
        },
    };
}

/** A controller for `started` whose permit takes `change`. */
function controller(
    paired: StartedHost,
    started: StartedProcess,
    change: HostStdioPermitChange = {},
): HostStdioController {
    return new HostStdioController(
        paired.fixture,
        paired.socket,
        HostStdioController.body(
            paired.fixture,
            paired.grant,
            started.start,
            started.processId,
            paired.leaseId,
            change,
        ),
    );
}

/** Frames the socket carried for `channelId`. */
function framesFor(
    paired: StartedHost,
    channelId: string,
): readonly ConnectorHostStdioDeviceFrame[] {
    return paired.socket.frames.filter(
        (frame: ConnectorHostStdioDeviceFrame): boolean => frame.channelId === channelId,
    );
}

/** Whether `kind` was received. */
function has(
    kind: ConnectorHostStdioDeviceKind,
): (frames: readonly ConnectorHostStdioDeviceFrame[]) => boolean {
    return (frames: readonly ConnectorHostStdioDeviceFrame[]): boolean =>
        frames.some((frame: ConnectorHostStdioDeviceFrame): boolean => frame.kind === kind);
}

/** Whether `frame` is of `kind`. */
function isKind<Kind extends ConnectorHostStdioDeviceFrame['kind']>(
    frame: ConnectorHostStdioDeviceFrame,
    kind: Kind,
): frame is Extract<ConnectorHostStdioDeviceFrame, { readonly kind: Kind }> {
    return frame.kind === kind;
}

/** The received frame of `kind`. */
function only<Kind extends ConnectorHostStdioDeviceFrame['kind']>(
    frames: readonly ConnectorHostStdioDeviceFrame[],
    kind: Kind,
): Extract<ConnectorHostStdioDeviceFrame, { readonly kind: Kind }> {
    for (const frame of frames) {
        if (isKind(frame, kind)) {
            return frame;
        }
    }
    throw new Error('Missing host stdio ' + kind + ' frame');
}

describe.skipIf(process.platform !== 'linux')('host stdio lane', (): void => {
    it('writes stdin exactly once by offset, streams output, and sends exit after all of it', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(host, echo);
        const channel: HostStdioController = controller(host, started);
        channel.open(0n, { stdout: 0n, stderr: 0n });
        await channel.until(has(ConnectorHostStdioDeviceKind.Opened));
        expect(channel.received[0]).toMatchObject({
            kind: ConnectorHostStdioDeviceKind.Opened,
            seq: 1n,
            stdinOffset: 0n,
            running: true,
            stdout: { retainedOffset: 0n, endOffset: 0n },
        });

        channel.input(0n, 'hello ');
        await channel.until(
            (): boolean => channel.text(ConnectorHostStdioStream.Stdout) === 'hello ',
        );
        channel.input(0n, 'hello ');
        channel.input(3n, 'lo world\n');
        await channel.until(
            (): boolean => channel.text(ConnectorHostStdioStream.Stdout) === 'hello world\n',
        );
        channel.credit();
        channel.input(12n, '', true);
        const frames: readonly ConnectorHostStdioDeviceFrame[] = await channel.until(
            has(ConnectorHostStdioDeviceKind.Exit),
        );
        const exit: ConnectorHostStdioExit = only(frames, ConnectorHostStdioDeviceKind.Exit);
        expect(exit).toMatchObject({
            exitCode: 0,
            signal: null,
            failure: null,
            stdoutFinalBytes: 12n,
            stderrFinalBytes: 4n,
            stdinOffset: 12n,
        });
        expect(frames.at(-1)).toBe(exit);
        expect(channel.text(ConnectorHostStdioStream.Stdout)).toBe('hello world\n');
        expect(channel.text(ConnectorHostStdioStream.Stderr)).toBe('done');

        channel.close();
        expect(await channel.closed()).toBe(ConnectorHostStdioClosedReason.Requested);
        const entry: ConnectorActivityEntry | undefined = host.feed.snapshot().recent[0];
        expect(entry).toMatchObject({
            state: ConnectorActivityState.Done,
            title: 'Talked to a program: 12 bytes in, 16 bytes out',
        });
        const logged: readonly string[] = host.log.lines.map(
            (line: ConnectorLogFields & { readonly event: string }): string => line.event,
        );
        expect(logged.filter((event: string): boolean => event.startsWith('host-stdio'))).toEqual([
            'host-stdio-opening',
            'host-stdio-closed',
        ]);
        expect(JSON.stringify(host.log.lines)).not.toContain('hello');
        expect(host.lane.size).toBe(0);
    });

    it('answers opens it cannot verify with nothing and refuses authentic opens with a signed closed', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(host, echo);

        const forged: HostStdioController = controller(host, started);
        const unsigned: ConnectorHostStdioUnsigned<ConnectorHostStdioControllerFrame> = {
            kind: ConnectorHostStdioControllerKind.Open,
            channelId: forged.permit.channelId,
            generation: forged.permit.generation,
            seq: 1n,
            issuedAtMs: BigInt(Date.now()),
            permit: forged.permit,
            stdinOffset: 0n,
            resume: null,
        };
        const other: SigningKey = SigningKey.generate();
        forged.deliver({
            ...unsigned,
            signature: other.sign(
                SignaturePurpose.HostStdioControllerFrame,
                ConnectorHostStdioProof.controllerTranscript(unsigned),
            ),
        });
        const now: bigint = BigInt(Date.now());
        const expired: HostStdioController = controller(host, started, {
            issuedAtMs: now - 20000n,
            expiresAtMs: now - 10001n,
        });
        expired.open();
        await delay(50);
        expect(framesFor(host, forged.permit.channelId)).toEqual([]);
        expect(framesFor(host, expired.permit.channelId)).toEqual([]);
        expect(
            host.log.lines.filter(
                (line: ConnectorLogFields & { readonly event: string }): boolean =>
                    line.event === 'host-stdio-refused',
            ),
        ).toHaveLength(2);

        const lease: HostStdioController = controller(host, started, {
            leaseId: randomBytes(32).toString('base64url'),
        });
        lease.open();
        expect(await lease.closed()).toBe(ConnectorHostStdioClosedReason.Expired);
        const binding: HostStdioController = controller(host, started, {
            startResponseHash: started.start.requestHash,
        });
        binding.open();
        expect(await binding.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);
        const device: HostStdioController = controller(host, started, {
            slot: fixture.identity.settings.slot + 1,
        });
        device.open();
        expect(await device.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);

        const fifth: HostStdioController = controller(host, started, { generation: 5n });
        fifth.open();
        await fifth.until(has(ConnectorHostStdioDeviceKind.Opened));
        const third: HostStdioController = controller(host, started, { generation: 3n });
        third.open();
        expect(await third.closed()).toBe(ConnectorHostStdioClosedReason.Superseded);
        const same: HostStdioController = controller(host, started, { generation: 5n });
        same.open();
        expect(await same.closed()).toBe(ConnectorHostStdioClosedReason.Superseded);
        const seventh: HostStdioController = controller(host, started, { generation: 7n });
        seventh.open();
        expect(await fifth.closed()).toBe(ConnectorHostStdioClosedReason.Superseded);
        await seventh.until(has(ConnectorHostStdioDeviceKind.Opened));

        seventh.credit(0n, 0n);
        seventh.send(
            { kind: ConnectorHostStdioControllerKind.Credit, stdoutOffset: 0n, stderrOffset: 0n },
            4n,
        );
        expect(await seventh.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);

        const eighth: HostStdioController = controller(host, started, { generation: 8n });
        eighth.open();
        await eighth.until(has(ConnectorHostStdioDeviceKind.Opened));
        const input: ConnectorHostStdioControllerFrame = eighth.input(0n, 'once\n');
        await eighth.until(
            (): boolean => eighth.text(ConnectorHostStdioStream.Stdout) === 'once\n',
        );
        eighth.deliver(input);
        expect(await eighth.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);

        const ninth: HostStdioController = controller(host, started, { generation: 9n });
        ninth.open(5n);
        await ninth.until(has(ConnectorHostStdioDeviceKind.Opened));
        const gap: ConnectorHostStdioInput = ninth.input(7n, 'late') as ConnectorHostStdioInput;
        expect(gap.offset).toBe(7n);
        expect(await ninth.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);

        const tenth: HostStdioController = controller(host, started, { generation: 10n });
        tenth.open(6n);
        expect(await tenth.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);

        const eleventh: HostStdioController = controller(host, started, { generation: 11n });
        eleventh.open();
        await eleventh.until(has(ConnectorHostStdioDeviceKind.Opened));
        host.lane.limit(eleventh.credit());
        expect(await eleventh.closed()).toBe(ConnectorHostStdioClosedReason.Limit);
        expect(host.lane.size).toBe(0);
    });

    it('sends output only within credit and sends exit only once every byte was delivered', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(
            host,
            "process.stdout.write('a'.repeat(200000), () => process.exit(0));",
        );
        const channel: HostStdioController = controller(host, started, {
            outputWindowBytes: 65536n,
        });
        channel.open(0n, { stdout: 0n, stderr: 0n });
        await channel.until(
            (): boolean => channel.offset(ConnectorHostStdioStream.Stdout) === 65536n,
        );
        await delay(100);
        expect(channel.offset(ConnectorHostStdioStream.Stdout)).toBe(65536n);
        expect(has(ConnectorHostStdioDeviceKind.Exit)(channel.received)).toBe(false);
        for (const end of [131072n, 196608n]) {
            channel.credit();
            await channel.until(
                (): boolean => channel.offset(ConnectorHostStdioStream.Stdout) === end,
            );
            await delay(50);
            expect(channel.offset(ConnectorHostStdioStream.Stdout)).toBe(end);
            expect(has(ConnectorHostStdioDeviceKind.Exit)(channel.received)).toBe(false);
        }
        channel.credit();
        const frames: readonly ConnectorHostStdioDeviceFrame[] = await channel.until(
            has(ConnectorHostStdioDeviceKind.Exit),
        );
        expect(only(frames, ConnectorHostStdioDeviceKind.Exit)).toMatchObject({
            exitCode: 0,
            stdoutFinalBytes: 200000n,
            stderrFinalBytes: 0n,
        });
        expect(frames.at(-1)?.kind).toBe(ConnectorHostStdioDeviceKind.Exit);
        expect(channel.text(ConnectorHostStdioStream.Stdout)).toBe('a'.repeat(200000));
        channel.close();
        expect(await channel.closed()).toBe(ConnectorHostStdioClosedReason.Requested);
    });

    it('paces its frames to the edge stdio budget and coalesces output while it waits', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(
            host,
            "let n = 0; const t = setInterval(() => { process.stdout.write('x'); if (++n === 3000) { clearInterval(t); } }, 0);",
        );
        const channel: HostStdioController = controller(host, started);
        channel.open(0n, { stdout: 0n, stderr: 0n });
        const frames: readonly ConnectorHostStdioDeviceFrame[] = await channel.until(
            has(ConnectorHostStdioDeviceKind.Exit),
            30000,
        );
        expect(channel.text(ConnectorHostStdioStream.Stdout)).toBe('x'.repeat(3000));
        const outputs: number = frames.filter(
            (frame: ConnectorHostStdioDeviceFrame): boolean =>
                frame.kind === ConnectorHostStdioDeviceKind.Output,
        ).length;
        expect(outputs).toBeLessThan(3000);
        const sentAtMs: readonly number[] = host.socket.sentAtMs;
        let most: number = 0;
        let first: number = 0;
        for (let last: number = 0; last < sentAtMs.length; last++) {
            while (
                (sentAtMs[last] ?? 0) - (sentAtMs[first] ?? 0) >=
                ConnectorTransportLimits.stdioSendWindowMs
            ) {
                first++;
            }
            most = Math.max(most, last - first + 1);
        }
        expect(most).toBe(ConnectorHostStdioLimits.framesPerSecond);
    });

    it('resumes output once the socket drains, with no other frame to wake it', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(
            host,
            "setTimeout(() => process.stdout.write('late\\n'), 300); setInterval(() => undefined, 1000);",
        );
        const channel: HostStdioController = controller(host, started);
        channel.open(0n, { stdout: 0n, stderr: 0n });
        await channel.until(has(ConnectorHostStdioDeviceKind.Opened));
        host.socket.bufferedAmount = ConnectorTransportLimits.stdioSocketBytes;
        const held: number = host.socket.frames.length;
        await delay(600);
        expect(host.socket.frames.length).toBe(held);
        host.socket.bufferedAmount = 0;
        await channel.until(
            (): boolean => channel.text(ConnectorHostStdioStream.Stdout) === 'late\n',
            2000,
        );
    });

    it('ends with lost when the ring moved past the next offset, and on a resume older than it retains', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(
            host,
            'const chunk = Buffer.alloc(1048576, 98); let left = 6;' +
                "function write() { while (left > 0) { left--; if (!process.stdout.write(chunk)) { process.stdout.once('drain', write); return; } } }" +
                "process.stdin.once('data', write);",
        );
        const channel: HostStdioController = controller(host, started, {
            outputWindowBytes: 65536n,
        });
        channel.open(0n, { stdout: 0n, stderr: 0n });
        await channel.until(has(ConnectorHostStdioDeviceKind.Opened));
        channel.input(0n, 'go');
        const frames: readonly ConnectorHostStdioDeviceFrame[] = await channel.until(
            has(ConnectorHostStdioDeviceKind.Lost),
        );
        const lost: ConnectorHostStdioLost = only(frames, ConnectorHostStdioDeviceKind.Lost);
        expect(lost.stream).toBe(ConnectorHostStdioStream.Stdout);
        expect(lost.requestedOffset).toBe(65536n);
        expect(lost.retainedOffset).toBeGreaterThan(65536n);
        expect(frames.at(-1)).toBe(lost);
        await delay(50);
        expect(framesFor(host, channel.permit.channelId)).toHaveLength(frames.length);

        const resumed: HostStdioController = controller(host, started, { generation: 2n });
        resumed.open(0n, { stdout: 0n, stderr: 0n });
        const again: readonly ConnectorHostStdioDeviceFrame[] = await resumed.until(
            has(ConnectorHostStdioDeviceKind.Lost),
        );
        expect(again.map((frame: ConnectorHostStdioDeviceFrame): string => frame.kind)).toEqual([
            ConnectorHostStdioDeviceKind.Opened,
            ConnectorHostStdioDeviceKind.Lost,
        ]);
        expect(only(again, ConnectorHostStdioDeviceKind.Lost).requestedOffset).toBe(0n);

        const ahead: HostStdioController = controller(host, started, { generation: 3n });
        ahead.open(0n, { stdout: 7n * 1048576n, stderr: 0n });
        expect(await ahead.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);
        await durable(host, ConnectorHostTool.ProcessStop, { processId: started.processId });
        expect(host.lane.size).toBe(0);
    });

    it('holds frames while the lease renews and moves the permit to the renewed lease', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(host, echo);
        const channel: HostStdioController = controller(host, started);
        channel.open();
        await channel.until(has(ConnectorHostStdioDeviceKind.Opened));

        host.lane.hold();
        channel.input(0n, 'held\n');
        await delay(200);
        expect(framesFor(host, channel.permit.channelId)).toHaveLength(1);
        const renewed: string = randomBytes(32).toString('base64url');
        host.lane.lease(host.socket, renewed, BigInt(Date.now()) + 600000n);
        await channel.until(
            (): boolean => channel.text(ConnectorHostStdioStream.Stdout) === 'held\n',
        );

        const previous: HostStdioController = controller(host, started, { generation: 2n });
        previous.open(5n);
        await previous.until(has(ConnectorHostStdioDeviceKind.Opened));
        expect(await channel.closed()).toBe(ConnectorHostStdioClosedReason.Superseded);
        previous.renew(previous.renewed({ leaseId: renewed }));
        previous.input(5n, 'moved\n');
        await previous.until(
            (): boolean => previous.text(ConnectorHostStdioStream.Stdout) === 'moved\n',
        );

        host.lane.lease(
            host.socket,
            randomBytes(32).toString('base64url'),
            BigInt(Date.now()) + 600000n,
        );
        host.lane.lease(
            host.socket,
            randomBytes(32).toString('base64url'),
            BigInt(Date.now()) + 600000n,
        );
        previous.renew(previous.renewed());
        expect(await previous.closed()).toBe(ConnectorHostStdioClosedReason.Expired);
    });

    it('closes after exit when the process is stopped or released, and refuses opens after release', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const stopped: StartedProcess = await start(host, echo);
        const stopping: HostStdioController = controller(host, stopped);
        stopping.open();
        await stopping.until(has(ConnectorHostStdioDeviceKind.Opened));
        await durable(host, ConnectorHostTool.ProcessStop, { processId: stopped.processId });
        expect(await stopping.closed()).toBe(ConnectorHostStdioClosedReason.Stopped);
        expect(stopping.received.at(-2)?.kind).toBe(ConnectorHostStdioDeviceKind.Exit);

        const released: StartedProcess = await start(host, echo);
        const releasing: HostStdioController = controller(host, released);
        releasing.open();
        await releasing.until(has(ConnectorHostStdioDeviceKind.Opened));
        releasing.input(0n, 'bye\n', true);
        await releasing.until(has(ConnectorHostStdioDeviceKind.Exit));
        await durable(host, ConnectorHostTool.ProcessRelease, { processId: released.processId });
        expect(await releasing.closed()).toBe(ConnectorHostStdioClosedReason.Released);
        const late: HostStdioController = controller(host, released, { generation: 2n });
        late.open();
        expect(await late.closed()).toBe(ConnectorHostStdioClosedReason.Invalid);
        expect(host.lane.size).toBe(0);
    });

    it('closes every channel with revoked when local consent is withdrawn', async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const host: StartedHost = await paired(fixture);
        const started: StartedProcess = await start(host, echo);
        const channel: HostStdioController = controller(host, started);
        channel.open();
        await channel.until(has(ConnectorHostStdioDeviceKind.Opened));
        await rm(join(ConnectorHostGrant.directory(fixture.identity), 'grant.json'));
        expect(await channel.closed(5000)).toBe(ConnectorHostStdioClosedReason.Revoked);
        expect(host.feed.snapshot().recent[0]?.state).toBe(ConnectorActivityState.Failed);
        expect(host.lane.size).toBe(0);
    });
});
