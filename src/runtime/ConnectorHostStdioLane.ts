// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    ConnectorHostStdioClosedReason,
    ConnectorHostStdioControllerKind,
    ConnectorHostStdioDeviceKind,
    ConnectorHostStdioLimits,
    type ConnectorHostStdioControllerFrame,
    type ConnectorHostStdioDeviceFrame,
    type ConnectorHostStdioOpen,
    type ConnectorHostStdioPermit,
} from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import { ConnectorHostStdioProof } from 'nerva-connector-protocol/protocol/ConnectorHostStdioProof.js';
import type {
    PurposeSigner,
    PurposeVerifier,
} from 'nerva-connector-protocol/identity/PurposeSignature.js';
import type { SignaturePurpose } from 'nerva-connector-protocol/identity/IdentityFormat.js';
import { SigningKey } from '../identity/SigningKey.js';
import type { HostStdioProcess } from '../host/HostWorkspaceTypes.js';
import type { ConnectorActivitySink } from './ConnectorActivity.js';
import { ConnectorActivityLaneOperation } from './ConnectorActivityLane.js';
import { ConnectorConnectionLog } from './ConnectorConnectionLog.js';
import { ConnectorTransportLimits } from '../protocol/ConnectorTransport.js';
import type { ConnectorClientIdentity } from './ConnectorClientConfiguration.js';
import type { ConnectorHostLocalGrant } from './ConnectorHostGrantTypes.js';
import {
    ConnectorHostStdioChannel,
    ConnectorHostStdioEnd,
    type ConnectorHostStdioCounts,
    type ConnectorHostStdioPort,
} from './ConnectorHostStdioChannel.js';

/** The durable `process_start` original whose successful result named a process. */
export interface ConnectorHostStdioStart {
    readonly jobId: string;
    readonly sequence: bigint;
    readonly requestHash: string;
    /** The response hash of the signed completion, as `ConnectorHostProof.responseHash` computes it. */
    readonly responseHash: string;
}

/** What the lane needs from the paired host owner that holds the consent and the processes. */
export interface ConnectorHostStdioOwner {
    /**
     * Re-reads local consent and checks that the permit's grant still allows `process_read` and `process_write`.
     *
     * @throws Error when it does not, or when the owner is closed or retired
     */
    authorize(permit: ConnectorHostStdioPermit): Promise<void>;
    /** Whether the owner still admits work: neither closed nor retired. */
    active(): boolean;
    /** The started handle for `processId`, or null when it was released, expired or never started here. */
    process(processId: string): HostStdioProcess | null;
}

/** The socket the lane's device frames leave on; the connection supplies it for each authenticated socket. */
export interface ConnectorHostStdioLink {
    /** Sends one device frame now; the lane only calls it while there is room. */
    send(frame: ConnectorHostStdioDeviceFrame): void;
    /** Bytes the socket has not written yet. */
    readonly bufferedAmount: number;
}

/** One device lease a permit may name. */
interface ConnectorHostStdioLease {
    readonly leaseId: string;
    readonly expiresAtMs: bigint;
}

/**
 * Serves streaming stdio channels to started host processes, beside the durable host lane.
 *
 * @remarks
 * An open is accepted only when its authority-signed permit and controller signature verify now, the permit names this
 * device, its enrolled key and slot, a current or still-valid previous lease, and a process this owner started with the
 * exact `process_start` original the permit binds, with a generation above every generation seen for that process, and
 * local consent still allows `process_read` and `process_write` under the permit's grant. An open that does not verify
 * gets no answer, since the device signs nothing in reply to unverified input; every other refusal is a signed
 * `closed`. A higher generation supersedes the process's current channel. Device frames leave in order through one
 * queue, which holds them while the lease renews, while the socket already buffers
 * {@link ConnectorTransportLimits.stdioSocketBytes}, and while {@link ConnectorHostStdioLimits.framesPerSecond} frames
 * left in the last {@link ConnectorTransportLimits.stdioSendWindowMs}, the pace the edge admits without costing a
 * channel. Channels waiting for that room coalesce their output meanwhile. The socket's backlog reserves the stdio room
 * beside the durable host frame bound, so durable host results are never refused behind stdio. Logs name opens and
 * closes, never stdio bytes.
 */
export class ConnectorHostStdioLane implements ConnectorHostStdioPort {
    /** Native WebSocket has no drain event, so a lane waiting for socket room rechecks it this often. */
    static readonly #drainMs: number = 5;
    public readonly key: PurposeSigner;
    public readonly verifier: PurposeVerifier = {
        verify: (
            purpose: SignaturePurpose,
            publicKey: string,
            payload: Uint8Array,
            signature: string,
        ): boolean => SigningKey.verify(purpose, publicKey, payload, signature),
    };
    readonly #identity: ConnectorClientIdentity;
    readonly #grant: ConnectorHostLocalGrant;
    readonly #owner: ConnectorHostStdioOwner;
    readonly #activity: ConnectorActivitySink | null;
    readonly #log: ConnectorConnectionLog | null;
    readonly #channels: Map<string, ConnectorHostStdioChannel> = new Map();
    readonly #processes: Map<string, ConnectorHostStdioChannel> = new Map();
    readonly #starts: Map<string, ConnectorHostStdioStart> = new Map();
    readonly #generations: Map<string, bigint> = new Map();
    readonly #outbox: ConnectorHostStdioDeviceFrame[] = [];
    readonly #waiting: Set<ConnectorHostStdioChannel> = new Set();
    #link: ConnectorHostStdioLink | null = null;
    #held: boolean = true;
    #current: ConnectorHostStdioLease | null = null;
    #previous: ConnectorHostStdioLease | null = null;
    #drain: NodeJS.Timeout | null = null;
    /** When each of the last {@link ConnectorHostStdioLimits.framesPerSecond} device frames left, on the monotonic clock. */
    readonly #sentAtMs: Float64Array = new Float64Array(
        ConnectorHostStdioLimits.framesPerSecond,
    ).fill(Number.NEGATIVE_INFINITY);
    #sends: number = 0;

    /**
     * @param identity - The enrolled device: its key signs device frames and its authority key verifies permits
     * @param grant - The local full-computer grant whose authority and environment a permit must name
     * @param owner - The paired host owner
     * @param activity - Receives one entry per channel
     * @param log - Receives one line per open and close
     */
    public constructor(
        identity: ConnectorClientIdentity,
        grant: ConnectorHostLocalGrant,
        owner: ConnectorHostStdioOwner,
        activity: ConnectorActivitySink | null,
        log: ConnectorConnectionLog | null,
    ) {
        this.#identity = identity;
        this.#grant = grant;
        this.#owner = owner;
        this.#activity = activity;
        this.#log = log;
        this.key = identity.key;
    }

    /** Channels currently open or being opened. */
    public get size(): number {
        return this.#channels.size;
    }

    /**
     * Records a `process_start` original that completed successfully, so channels to its process can be opened.
     *
     * @remarks
     * Records of processes whose handles are gone, released, expired or ended with the workspace, are pruned here, so
     * the records follow the live handles.
     */
    public started(processId: string, start: ConnectorHostStdioStart): void {
        for (const id of this.#starts.keys()) {
            if (this.#owner.process(id) === null) {
                this.#starts.delete(id);
                this.#generations.delete(id);
            }
        }
        this.#starts.set(processId, start);
    }

    /** A durable `process_stop` finished: the process's channel sends its remaining output and `exit`, then closes. */
    public stopped(processId: string): void {
        this.#processes.get(processId)?.stopped();
    }

    /** A durable `process_release` finished: no channel can open to the process again. */
    public released(processId: string): void {
        this.#starts.delete(processId);
        this.#generations.delete(processId);
        this.#processes.get(processId)?.released();
    }

    /** Consent was withdrawn or the owner closed: every channel ends with `closed{revoked}`. */
    public revoke(): void {
        for (const channel of Array.from(this.#channels.values())) {
            ConnectorHostStdioLane.#close(channel, ConnectorHostStdioClosedReason.Revoked);
        }
    }

    /** A lease renewal began: device frames wait in the queue until the renewed lease is confirmed. */
    public hold(): void {
        this.#held = true;
    }

    /**
     * A lease was confirmed on the socket `link` sends on: it becomes current, the one before it on the same socket
     * stays valid for permits until it expires, and queued frames are sent.
     */
    public lease(link: ConnectorHostStdioLink, leaseId: string, expiresAtMs: bigint): void {
        this.#link = link;
        if (this.#current?.leaseId !== leaseId) {
            this.#previous = this.#current;
            this.#current = { leaseId, expiresAtMs };
        }
        this.#held = false;
        this.#flush();
    }

    /** The socket closed: its channels end without frames, since the controller learns that from the relay. */
    public detach(): void {
        this.#link = null;
        this.#held = true;
        this.#current = null;
        this.#previous = null;
        this.#outbox.length = 0;
        if (this.#drain !== null) {
            clearTimeout(this.#drain);
            this.#drain = null;
        }
        for (const channel of Array.from(this.#channels.values())) {
            channel.drop();
        }
    }

    /**
     * Handles one controller frame from the socket.
     *
     * @remarks
     * Frames for a channel this device does not hold are stragglers after its end and are ignored.
     */
    public receive(frame: ConnectorHostStdioControllerFrame): void {
        if (frame.kind === ConnectorHostStdioControllerKind.Open) {
            this.#open(frame);
            return;
        }
        const channel: ConnectorHostStdioChannel | undefined = this.#channels.get(frame.channelId);
        if (channel === undefined || channel.permit.generation !== frame.generation) {
            return;
        }
        try {
            channel.receive(frame);
        } catch (caught: unknown) {
            channel.fail(caught);
        }
    }

    /** A frame beyond the device's stdio frame rate ends its channel with `closed{limit}`. */
    public limit(frame: ConnectorHostStdioControllerFrame): void {
        const channel: ConnectorHostStdioChannel | undefined = this.#channels.get(frame.channelId);
        if (channel !== undefined && channel.permit.generation === frame.generation) {
            ConnectorHostStdioLane.#close(channel, ConnectorHostStdioClosedReason.Limit);
        }
    }

    public send(frame: ConnectorHostStdioDeviceFrame): void {
        this.#outbox.push(frame);
        this.#flush();
    }

    public wait(channel: ConnectorHostStdioChannel): void {
        this.#waiting.add(channel);
        this.#flush();
    }

    public room(): boolean {
        return (
            !this.#held &&
            this.#link !== null &&
            this.#outbox.length === 0 &&
            this.#delay(this.#link) === 0
        );
    }

    public renewal(
        permit: ConnectorHostStdioPermit,
        nowMs: bigint,
    ): ConnectorHostStdioClosedReason | null {
        try {
            ConnectorHostStdioProof.verifyPermit(
                this.verifier,
                this.#identity.authority.publicKey,
                permit,
                nowMs,
            );
        } catch {
            return ConnectorHostStdioClosedReason.Invalid;
        }
        if (!this.#owner.active()) {
            return ConnectorHostStdioClosedReason.Revoked;
        }
        return this.#binding(permit, nowMs);
    }

    public ended(
        channel: ConnectorHostStdioChannel,
        end: ConnectorHostStdioEnd,
        cause: unknown,
    ): void {
        if (this.#channels.get(channel.permit.channelId) === channel) {
            this.#channels.delete(channel.permit.channelId);
        }
        if (this.#processes.get(channel.processId) === channel) {
            this.#processes.delete(channel.processId);
        }
        this.#waiting.delete(channel);
        const counts: ConnectorHostStdioCounts = channel.counts;
        this.#log?.record('host-stdio-closed', {
            jobId: channel.permit.startJobId,
            generation: channel.permit.generation.toString(),
            end,
            stdinBytes: counts.stdinBytes.toString(),
            stdoutBytes: counts.stdoutBytes.toString(),
            stderrBytes: counts.stderrBytes.toString(),
            ...(cause === null ? {} : ConnectorConnectionLog.failure(cause)),
        });
    }

    #open(frame: ConnectorHostStdioOpen): void {
        const now: bigint = BigInt(Date.now());
        let permit: ConnectorHostStdioPermit;
        try {
            permit = ConnectorHostStdioProof.verifyPermit(
                this.verifier,
                this.#identity.authority.publicKey,
                frame.permit,
                now,
            );
            ConnectorHostStdioProof.verifyController(this.verifier, permit, frame, now);
        } catch (caught: unknown) {
            this.#log?.record('host-stdio-refused', {
                reason: 'The open or its permit did not verify',
                ...ConnectorConnectionLog.failure(caught),
            });
            return;
        }
        const existing: ConnectorHostStdioChannel | undefined = this.#channels.get(
            permit.channelId,
        );
        if (existing !== undefined) {
            ConnectorHostStdioLane.#close(existing, ConnectorHostStdioClosedReason.Invalid);
            return;
        }
        const binding: ConnectorHostStdioClosedReason | null = this.#binding(permit, now);
        if (binding !== null) {
            this.#refuse(permit, binding);
            return;
        }
        const start: ConnectorHostStdioStart | undefined = this.#starts.get(permit.processId);
        if (
            start === undefined ||
            start.jobId !== permit.startJobId ||
            start.sequence !== permit.startSequence ||
            start.requestHash !== permit.startRequestHash ||
            start.responseHash !== permit.startResponseHash
        ) {
            this.#refuse(permit, ConnectorHostStdioClosedReason.Invalid);
            return;
        }
        if (permit.generation <= (this.#generations.get(permit.processId) ?? 0n)) {
            this.#refuse(permit, ConnectorHostStdioClosedReason.Superseded);
            return;
        }
        this.#generations.set(permit.processId, permit.generation);
        const superseded: ConnectorHostStdioChannel | undefined = this.#processes.get(
            permit.processId,
        );
        if (superseded !== undefined) {
            ConnectorHostStdioLane.#close(superseded, ConnectorHostStdioClosedReason.Superseded);
        }
        const channel: ConnectorHostStdioChannel = new ConnectorHostStdioChannel(
            this,
            frame,
            this.#activity?.begin({
                jobId: permit.startJobId,
                toolName: ConnectorActivityLaneOperation.ProcessStdio,
                argumentsJson: JSON.stringify({ processId: permit.processId }),
            }) ?? null,
        );
        this.#channels.set(permit.channelId, channel);
        this.#processes.set(permit.processId, channel);
        this.#log?.record('host-stdio-opening', {
            jobId: permit.startJobId,
            generation: permit.generation.toString(),
            resumed: frame.resume !== null,
        });
        void this.#authorize(channel, frame);
    }

    async #authorize(
        channel: ConnectorHostStdioChannel,
        frame: ConnectorHostStdioOpen,
    ): Promise<void> {
        try {
            await this.#owner.authorize(frame.permit);
        } catch (caught: unknown) {
            if (!channel.ended) {
                this.#log?.record('host-stdio-refused', {
                    reason: 'Local consent does not allow the channel',
                    ...ConnectorConnectionLog.failure(caught),
                });
                ConnectorHostStdioLane.#close(channel, ConnectorHostStdioClosedReason.Revoked);
            }
            return;
        }
        if (channel.ended) {
            return;
        }
        const process: HostStdioProcess | null = this.#owner.process(frame.permit.processId);
        if (process === null) {
            ConnectorHostStdioLane.#close(channel, ConnectorHostStdioClosedReason.Released);
            return;
        }
        try {
            channel.attach(process, frame);
        } catch (caught: unknown) {
            channel.fail(caught);
        }
    }

    /** Closes a channel; a local failure to sign or send its `closed` still ends it, with the cause logged. */
    static #close(
        channel: ConnectorHostStdioChannel,
        reason: ConnectorHostStdioClosedReason,
    ): void {
        try {
            channel.close(reason);
        } catch (caught: unknown) {
            channel.fail(caught);
        }
    }

    /**
     * Checks that a verified permit names this device and a lease a permit may still use.
     *
     * @returns `invalid` for another device, slot, environment or authority; `expired` for a lease that is neither
     * current nor the still-unexpired one before it; null when it binds this device
     */
    #binding(
        permit: ConnectorHostStdioPermit,
        nowMs: bigint,
    ): ConnectorHostStdioClosedReason | null {
        if (
            permit.authorityId !== this.#grant.authorityId ||
            permit.authorityId !== this.#identity.authority.authorityId ||
            permit.environmentId !== this.#grant.environmentId ||
            permit.enrollmentId !== this.#identity.settings.enrollmentId ||
            permit.enrollmentId !== this.#grant.enrollmentId ||
            permit.slot !== this.#identity.settings.slot ||
            permit.devicePublicKey !== this.#identity.publicKey
        ) {
            return ConnectorHostStdioClosedReason.Invalid;
        }
        const lease: ConnectorHostStdioLease | null =
            permit.leaseId === this.#current?.leaseId
                ? this.#current
                : permit.leaseId === this.#previous?.leaseId
                  ? this.#previous
                  : null;
        if (lease === null || lease.expiresAtMs <= nowMs) {
            return ConnectorHostStdioClosedReason.Expired;
        }
        return null;
    }

    /** Answers an authentic open it will not accept with one signed `closed`. */
    #refuse(permit: ConnectorHostStdioPermit, reason: ConnectorHostStdioClosedReason): void {
        this.#log?.record('host-stdio-refused', {
            jobId: permit.startJobId,
            generation: permit.generation.toString(),
            reason,
        });
        this.send(
            ConnectorHostStdioProof.signDevice(this.key, {
                kind: ConnectorHostStdioDeviceKind.Closed,
                channelId: permit.channelId,
                generation: permit.generation,
                seq: 1n,
                issuedAtMs: BigInt(Date.now()),
                stdinOffset: this.#owner.process(permit.processId)?.stdinOffset ?? 0n,
                reason,
            }),
        );
    }

    /**
     * Sends queued frames while there is room, then lets waiting channels produce more; when room runs out with
     * frames queued or channels waiting, it rechecks once room is due.
     */
    #flush(): void {
        const link: ConnectorHostStdioLink | null = this.#link;
        if (this.#held || link === null) {
            return;
        }
        while (this.#outbox.length !== 0) {
            const delayMs: number = this.#delay(link);
            if (delayMs !== 0) {
                this.#recheck(delayMs);
                return;
            }
            const frame: ConnectorHostStdioDeviceFrame | undefined = this.#outbox.shift();
            if (frame !== undefined) {
                this.#sentAtMs[this.#sends % this.#sentAtMs.length] = performance.now();
                this.#sends++;
                link.send(frame);
            }
        }
        if (this.#waiting.size === 0) {
            return;
        }
        const delayMs: number = this.#delay(link);
        if (delayMs !== 0) {
            this.#recheck(delayMs);
            return;
        }
        for (const channel of this.#waiting) {
            channel.schedule();
        }
        this.#waiting.clear();
    }

    #recheck(delayMs: number): void {
        this.#drain ??= setTimeout((): void => {
            this.#drain = null;
            this.#flush();
        }, delayMs);
    }

    /**
     * Milliseconds before another device frame may leave: while the socket buffers a full stdio backlog, until it is
     * rechecked; while a full budget left within the send window, until the oldest of them leaves the window.
     *
     * @returns 0 when a frame may leave now
     */
    #delay(link: ConnectorHostStdioLink): number {
        if (link.bufferedAmount >= ConnectorTransportLimits.stdioSocketBytes) {
            return ConnectorHostStdioLane.#drainMs;
        }
        const oldest: number =
            this.#sentAtMs[this.#sends % this.#sentAtMs.length] ?? Number.NEGATIVE_INFINITY;
        return Math.max(
            0,
            Math.ceil(oldest + ConnectorTransportLimits.stdioSendWindowMs - performance.now()),
        );
    }
}
