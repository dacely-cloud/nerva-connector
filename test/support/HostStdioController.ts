// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, randomBytes } from 'node:crypto';
import { vi } from 'vitest';
import type { SignaturePurpose } from 'nerva-connector-protocol/identity/IdentityFormat.js';
import type { PurposeVerifier } from 'nerva-connector-protocol/identity/PurposeSignature.js';
import {
    ConnectorHostStdioCloseReason,
    ConnectorHostStdioControllerKind,
    ConnectorHostStdioDeviceKind,
    ConnectorHostStdioLimits,
    ConnectorHostStdioStream,
    type ConnectorHostStdioClosedReason,
    type ConnectorHostStdioControllerFrame,
    type ConnectorHostStdioDeviceFrame,
    type ConnectorHostStdioOffsets,
    type ConnectorHostStdioOutput,
    type ConnectorHostStdioPermit,
    type ConnectorHostStdioPermitBody,
    type ConnectorHostStdioUnsigned,
} from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import { ConnectorHostStdioProof } from 'nerva-connector-protocol/protocol/ConnectorHostStdioProof.js';
import { SigningKey } from '../../src/identity/SigningKey.js';
import {
    ConnectorFrameKind,
    ConnectorTransportCodec,
    ConnectorTransportLimits,
    type ConnectorClientFrame,
    type ConnectorServerFrame,
} from '../../src/protocol/ConnectorTransport.js';
import type { ConnectorHostLocalGrant } from '../../src/runtime/ConnectorHostGrantTypes.js';
import type {
    ConnectorHostStdioLane,
    ConnectorHostStdioLink,
    ConnectorHostStdioStart,
} from '../../src/runtime/ConnectorHostStdioLane.js';
import type { ConnectorHostFixture } from './ConnectorHostFixture.js';

/** What a test may change in a permit before the authority signs it. */
export type HostStdioPermitChange = Partial<ConnectorHostStdioPermitBody>;

/** Verifies purpose signatures the way the account and the device do. */
export const hostStdioVerifier: PurposeVerifier = {
    verify: (
        purpose: SignaturePurpose,
        publicKey: string,
        payload: Uint8Array,
        signature: string,
    ): boolean => SigningKey.verify(purpose, publicKey, payload, signature),
};

/** How a controller reaches a device: what it delivers and the device frames it has read back. */
export interface HostStdioTransport {
    /** Every device frame received so far, in order, across every channel. */
    readonly frames: readonly ConnectorHostStdioDeviceFrame[];
    /** Delivers one signed controller frame to the device. */
    deliver(frame: ConnectorHostStdioControllerFrame): void;
}

/**
 * The socket a lane sends on, and the account side of it: every frame crosses the real transport codec in both
 * directions.
 */
export class HostStdioSocket implements ConnectorHostStdioLink, HostStdioTransport {
    /** Every device frame the lane sent, decoded as the account would decode it. */
    public readonly frames: ConnectorHostStdioDeviceFrame[] = [];
    /** When the lane sent each frame in {@link HostStdioSocket.frames}, on the monotonic clock. */
    public readonly sentAtMs: number[] = [];
    /** Bytes the socket reports as still unwritten. */
    public bufferedAmount: number = 0;
    readonly #lane: ConnectorHostStdioLane;

    /** @param lane - The device lane controller frames are delivered to */
    public constructor(lane: ConnectorHostStdioLane) {
        this.#lane = lane;
    }

    /** Encodes one device frame, checks it against the transport budget, and decodes it again. */
    public send(frame: ConnectorHostStdioDeviceFrame): void {
        const text: string = ConnectorTransportCodec.encode({
            kind: ConnectorFrameKind.HostStdioDevice,
            frame,
        });
        if (
            Buffer.byteLength(text) >
            ConnectorTransportLimits.bytes(ConnectorFrameKind.HostStdioDevice)
        ) {
            throw new Error('Host stdio device frame exceeds its transport budget');
        }
        const decoded: ConnectorClientFrame = ConnectorTransportCodec.client(text);
        if (decoded.kind !== ConnectorFrameKind.HostStdioDevice) {
            throw new Error('Host stdio device frame decoded as another kind');
        }
        this.frames.push(decoded.frame);
        this.sentAtMs.push(performance.now());
    }

    /** Encodes one controller frame as the account would, decodes it as the connection does, and hands it over. */
    public deliver(frame: ConnectorHostStdioControllerFrame): void {
        const decoded: ConnectorServerFrame = ConnectorTransportCodec.server(
            ConnectorTransportCodec.encode({ kind: ConnectorFrameKind.HostStdioControl, frame }),
        );
        if (decoded.kind !== ConnectorFrameKind.HostStdioControl) {
            throw new Error('Host stdio control frame decoded as another kind');
        }
        this.#lane.receive(decoded.frame);
    }
}

/** One controller: an ephemeral composite key, a permit for one channel, and the frames it sends and reads. */
export class HostStdioController {
    /** The controller's ephemeral composite key. */
    public readonly key: SigningKey = SigningKey.generate();
    /** Device frames this controller has consumed, in order. */
    public readonly received: ConnectorHostStdioDeviceFrame[] = [];
    /** The current permit; a renewal replaces it. */
    public permit: ConnectorHostStdioPermit;
    #body: ConnectorHostStdioPermitBody;
    #seq: bigint = 0n;
    #read: number = 0;
    readonly #fixture: ConnectorHostFixture;
    readonly #transport: HostStdioTransport;

    /**
     * @param fixture - The paired host fixture whose authority signs permits
     * @param transport - How frames reach the device and come back
     * @param body - The permit this controller opens with, before its signature; its controller key is replaced
     */
    public constructor(
        fixture: ConnectorHostFixture,
        transport: HostStdioTransport,
        body: ConnectorHostStdioPermitBody,
    ) {
        this.#fixture = fixture;
        this.#transport = transport;
        this.#body = { ...body, controllerPublicKey: this.key.publicKey };
        this.permit = ConnectorHostStdioProof.signPermit(fixture.peer.authority, this.#body);
    }

    /** A permit body for the started process `start`, on `leaseId`, valid for the protocol's whole lifetime. */
    public static body(
        fixture: ConnectorHostFixture,
        grant: ConnectorHostLocalGrant,
        start: ConnectorHostStdioStart,
        processId: string,
        leaseId: string,
        change: HostStdioPermitChange = {},
    ): ConnectorHostStdioPermitBody {
        const now: bigint = BigInt(Date.now());
        return {
            authorityId: grant.authorityId,
            channelId: randomBytes(32).toString('base64url'),
            generation: 1n,
            environmentId: grant.environmentId,
            enrollmentId: grant.enrollmentId,
            slot: fixture.identity.settings.slot,
            leaseId,
            devicePublicKey: fixture.identity.publicKey,
            accountSha256: createHash('sha256').update('stdio-account').digest('hex'),
            grantId: grant.profile.grantId,
            grantRevision: grant.profile.grantRevision,
            startJobId: start.jobId,
            startSequence: start.sequence,
            startRequestHash: start.requestHash,
            startResponseHash: start.responseHash,
            processId,
            controllerPublicKey: SigningKey.generate().publicKey,
            stdinWindowBytes: ConnectorHostStdioLimits.stdinWindowBytes,
            outputWindowBytes: ConnectorHostStdioLimits.outputWindowBytes,
            issuedAtMs: now,
            expiresAtMs: now + ConnectorHostStdioLimits.permitMs,
            ...change,
        };
    }

    /** A renewed permit: the same binding with a new lifetime, and optionally a new lease. */
    public renewed(change: HostStdioPermitChange = {}): ConnectorHostStdioPermit {
        const now: bigint = BigInt(Date.now());
        return ConnectorHostStdioProof.signPermit(this.#fixture.peer.authority, {
            ...this.#body,
            issuedAtMs: now,
            expiresAtMs: now + ConnectorHostStdioLimits.permitMs,
            ...change,
        });
    }

    /** Sends `open` at stdin offset `stdinOffset`, resuming output at `resume` or at the current ends. */
    public open(stdinOffset: bigint = 0n, resume: ConnectorHostStdioOffsets | null = null): void {
        this.send({
            kind: ConnectorHostStdioControllerKind.Open,
            permit: this.permit,
            stdinOffset,
            resume,
        });
    }

    /** Sends stdin bytes that start at `offset`. */
    public input(
        offset: bigint,
        text: string,
        end: boolean = false,
    ): ConnectorHostStdioControllerFrame {
        return this.send({
            kind: ConnectorHostStdioControllerKind.Input,
            offset,
            bytesBase64: Buffer.from(text).toString('base64'),
            end,
        });
    }

    /** Credits output up to the offsets this controller has consumed. */
    public credit(
        stdoutOffset: bigint = this.offset(ConnectorHostStdioStream.Stdout),
        stderrOffset: bigint = this.offset(ConnectorHostStdioStream.Stderr),
    ): ConnectorHostStdioControllerFrame {
        return this.send({
            kind: ConnectorHostStdioControllerKind.Credit,
            stdoutOffset,
            stderrOffset,
        });
    }

    /** Sends a renewal carrying `permit`, which becomes this controller's permit. */
    public renew(permit: ConnectorHostStdioPermit): void {
        this.send({ kind: ConnectorHostStdioControllerKind.Renew, permit });
        const { signature, ...body }: ConnectorHostStdioPermit = permit;
        this.#body = body;
        this.permit = { ...body, signature };
    }

    /** Asks the device to end the channel. */
    public close(): void {
        this.send({
            kind: ConnectorHostStdioControllerKind.Close,
            reason: ConnectorHostStdioCloseReason.Done,
        });
    }

    /**
     * Signs the next frame and delivers it.
     *
     * @param frame - The frame body; its header comes from this controller
     * @param seq - Overrides the next sequence number, to model a gap
     */
    public send(
        frame: HostStdioFrameBody,
        seq: bigint = this.#seq + 1n,
    ): ConnectorHostStdioControllerFrame {
        const signed: ConnectorHostStdioControllerFrame = this.sign(frame, seq);
        this.deliver(signed);
        return signed;
    }

    /** Signs the next frame without delivering it, so a burst can be signed before it is sent. */
    public sign(
        frame: HostStdioFrameBody,
        seq: bigint = this.#seq + 1n,
    ): ConnectorHostStdioControllerFrame {
        this.#seq = seq;
        return ConnectorHostStdioProof.signController(this.key, {
            ...frame,
            channelId: this.permit.channelId,
            generation: this.permit.generation,
            seq,
            issuedAtMs: BigInt(Date.now()),
        });
    }

    /** Delivers an already signed frame, as a replay would. */
    public deliver(frame: ConnectorHostStdioControllerFrame): void {
        this.#transport.deliver(frame);
    }

    /**
     * Waits for this channel's device frames until `done` holds, verifying each frame's signature, channel, generation
     * and sequence as it arrives.
     */
    public async until(
        done: (frames: readonly ConnectorHostStdioDeviceFrame[]) => boolean,
        timeoutMs: number = 15000,
    ): Promise<readonly ConnectorHostStdioDeviceFrame[]> {
        await vi.waitFor(
            (): void => {
                this.#consume();
                if (!done(this.received)) {
                    throw new Error('Waiting for host stdio device frames');
                }
            },
            { timeout: timeoutMs, interval: 2 },
        );
        return this.received;
    }

    /** Waits for the channel's terminal `closed` frame and returns its reason. */
    public async closed(timeoutMs: number = 15000): Promise<ConnectorHostStdioClosedReason> {
        const frames: readonly ConnectorHostStdioDeviceFrame[] = await this.until(
            (seen: readonly ConnectorHostStdioDeviceFrame[]): boolean =>
                seen.some(
                    (frame: ConnectorHostStdioDeviceFrame): boolean =>
                        frame.kind === ConnectorHostStdioDeviceKind.Closed,
                ),
            timeoutMs,
        );
        const last: ConnectorHostStdioDeviceFrame | undefined = frames.at(-1);
        if (last?.kind !== ConnectorHostStdioDeviceKind.Closed) {
            throw new Error('A frame followed the terminal closed frame');
        }
        return last.reason;
    }

    /** The text of every output frame for `stream`, in order. */
    public text(stream: ConnectorHostStdioStream): string {
        return Buffer.concat(
            this.#outputs(stream).map((frame: ConnectorHostStdioOutput): Buffer =>
                Buffer.from(frame.bytesBase64, 'base64'),
            ),
        ).toString('utf8');
    }

    /** The offset after the last output frame received for `stream`, or where the channel opened it. */
    public offset(stream: ConnectorHostStdioStream): bigint {
        const last: ConnectorHostStdioOutput | undefined = this.#outputs(stream).at(-1);
        if (last !== undefined) {
            return last.offset + BigInt(Buffer.from(last.bytesBase64, 'base64').length);
        }
        const opened: ConnectorHostStdioDeviceFrame | undefined = this.received[0];
        if (opened?.kind !== ConnectorHostStdioDeviceKind.Opened) {
            return 0n;
        }
        return stream === ConnectorHostStdioStream.Stderr
            ? opened.stderr.endOffset
            : opened.stdout.endOffset;
    }

    #outputs(stream: ConnectorHostStdioStream): readonly ConnectorHostStdioOutput[] {
        return this.received.filter(
            (frame: ConnectorHostStdioDeviceFrame): frame is ConnectorHostStdioOutput =>
                frame.kind === ConnectorHostStdioDeviceKind.Output && frame.stream === stream,
        );
    }

    #consume(): void {
        const frames: readonly ConnectorHostStdioDeviceFrame[] = this.#transport.frames;
        while (this.#read < frames.length) {
            const frame: ConnectorHostStdioDeviceFrame | undefined = frames[this.#read];
            this.#read++;
            if (frame === undefined || frame.channelId !== this.permit.channelId) {
                continue;
            }
            ConnectorHostStdioProof.verifyDevice(
                hostStdioVerifier,
                this.permit,
                frame,
                BigInt(Date.now()),
            );
            if (frame.generation !== this.permit.generation) {
                throw new Error('Host stdio device frame names another generation');
            }
            if (frame.seq !== BigInt(this.received.length + 1)) {
                throw new Error('Host stdio device frames are out of sequence');
            }
            const previous: ConnectorHostStdioDeviceFrame | undefined = this.received.at(-1);
            if (previous !== undefined && frame.stdinOffset < previous.stdinOffset) {
                throw new Error('Host stdio device stdin offset moved backwards');
            }
            this.received.push(frame);
        }
    }
}

/** Omit distributed over each member of a union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A controller frame without the header the controller fills in. */
export type HostStdioFrameBody = DistributiveOmit<
    ConnectorHostStdioUnsigned<ConnectorHostStdioControllerFrame>,
    'channelId' | 'generation' | 'seq' | 'issuedAtMs'
>;
