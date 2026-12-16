// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    ConnectorHostProcessFailure,
    ConnectorHostStdioClosedReason,
    ConnectorHostStdioControllerKind,
    ConnectorHostStdioDeviceKind,
    ConnectorHostStdioLimits,
    ConnectorHostStdioStream,
    type ConnectorHostStdioControllerFrame,
    type ConnectorHostStdioCredit,
    type ConnectorHostStdioDeviceFrame,
    type ConnectorHostStdioOffsets,
    type ConnectorHostStdioOpen,
    type ConnectorHostStdioPermit,
    type ConnectorHostStdioRenew,
    type ConnectorHostStdioUnsigned,
} from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import { ConnectorHostStdioProof } from 'nerva-connector-protocol/protocol/ConnectorHostStdioProof.js';
import type {
    PurposeSigner,
    PurposeVerifier,
} from 'nerva-connector-protocol/identity/PurposeSignature.js';
import { HostStdinError, HostStdinFailure } from '../host/HostStdinError.js';
import {
    HostProcessFailure,
    type HostProcessSnapshot,
    type HostStdioProcess,
} from '../host/HostWorkspaceTypes.js';
import type { ConnectorActivityHandle } from './ConnectorActivity.js';

/** Why a channel ended: a `closed` reason it sent, `lost` it sent, or `dropped` with the socket, sending nothing. */
export const ConnectorHostStdioEnd = {
    ...ConnectorHostStdioClosedReason,
    Lost: 'lost',
    Dropped: 'dropped',
} as const;

/** Allowed values derive from the runtime mapping. */
export type ConnectorHostStdioEnd =
    (typeof ConnectorHostStdioEnd)[keyof typeof ConnectorHostStdioEnd];

/** Bytes one channel carried, from its open to now. */
export interface ConnectorHostStdioCounts {
    readonly stdinBytes: bigint;
    readonly stdoutBytes: bigint;
    readonly stderrBytes: bigint;
}

/** The header fields a channel adds to every device frame it sends. */
type ConnectorHostStdioHeader =
    'channelId' | 'generation' | 'seq' | 'issuedAtMs' | 'stdinOffset' | 'signature';

/** The kind-specific body of one device frame kind, before the channel adds its header. */
type ConnectorHostStdioBody<Frame> = Frame extends ConnectorHostStdioDeviceFrame
    ? Omit<Frame, ConnectorHostStdioHeader>
    : never;

/** What a channel needs from the lane that routes its frames. */
export interface ConnectorHostStdioPort {
    /** Signs every device frame. */
    readonly key: PurposeSigner;
    /** Checks controller and permit signatures. */
    readonly verifier: PurposeVerifier;
    /** Queues one signed device frame for the socket, in order. */
    send(frame: ConnectorHostStdioDeviceFrame): void;
    /** Whether more output frames may be produced now: not renewing, room in the socket and the queue, and within the send pace. */
    room(): boolean;
    /** Schedules the channel's next output pass once there is room again. */
    wait(channel: ConnectorHostStdioChannel): void;
    /**
     * Checks a renewed permit: its authority signature and time, its device binding and its lease.
     *
     * @returns The reason to close the channel, or null when the permit is acceptable
     */
    renewal(permit: ConnectorHostStdioPermit, nowMs: bigint): ConnectorHostStdioClosedReason | null;
    /**
     * Called once when the channel has ended, after its last frame was queued.
     *
     * @param cause - What the device itself failed with, when the channel ended on a local failure
     */
    ended(channel: ConnectorHostStdioChannel, end: ConnectorHostStdioEnd, cause: unknown): void;
}

/**
 * One accepted stdio channel to one started process handle.
 *
 * @remarks
 * Controller frames are verified under the current permit and must arrive in exact sequence. Stdin is written by
 * absolute offset through the handle, so a duplicate is only acknowledged and a gap closes the channel. Output is
 * pumped from the handle's rings within the permit's output window, summed over both streams, and coalesced into one
 * pass per event-loop turn. A ring that moved past the next offset to send ends the channel with `lost`, and `exit` is
 * sent once, after the process ended and every output byte up to its final totals was sent. Every device frame
 * carries the handle's written stdin offset; `accepted` carries it when no output frame is due.
 */
export class ConnectorHostStdioChannel {
    static readonly #failures: Readonly<Record<HostProcessFailure, ConnectorHostProcessFailure>> = {
        [HostProcessFailure.Launch]: ConnectorHostProcessFailure.Launch,
        [HostProcessFailure.Timeout]: ConnectorHostProcessFailure.Timeout,
        [HostProcessFailure.Cancelled]: ConnectorHostProcessFailure.Cancelled,
        [HostProcessFailure.Signal]: ConnectorHostProcessFailure.Signal,
    };
    readonly #port: ConnectorHostStdioPort;
    readonly #activity: ConnectorActivityHandle | null;
    readonly #queued: ConnectorHostStdioControllerFrame[] = [];
    #permit: ConnectorHostStdioPermit;
    #process: HostStdioProcess | null = null;
    #controllerSeq: bigint = 1n;
    #deviceSeq: bigint = 0n;
    #acked: bigint = 0n;
    #openedStdin: bigint = 0n;
    #sentStdout: bigint = 0n;
    #sentStderr: bigint = 0n;
    #creditedStdout: bigint = 0n;
    #creditedStderr: bigint = 0n;
    #openedStdout: bigint = 0n;
    #openedStderr: bigint = 0n;
    #open: boolean = false;
    #ended: boolean = false;
    #exitSent: boolean = false;
    #stopped: boolean = false;
    #released: boolean = false;
    #cause: unknown = null;
    #scheduled: NodeJS.Immediate | null = null;
    #expiry: NodeJS.Timeout | null = null;
    #unsubscribe: (() => void) | null = null;

    /**
     * Creates a channel for a verified open; it accepts no frame until {@link ConnectorHostStdioChannel.attach}.
     *
     * @param port - The lane that routes this channel's frames
     * @param open - The verified open frame
     * @param activity - This channel's entry on the local activity screen
     */
    public constructor(
        port: ConnectorHostStdioPort,
        open: ConnectorHostStdioOpen,
        activity: ConnectorActivityHandle | null,
    ) {
        this.#port = port;
        this.#permit = open.permit;
        this.#activity = activity;
        this.#arm(BigInt(Date.now()));
    }

    /** The current permit; renewals replace it. */
    public get permit(): ConnectorHostStdioPermit {
        return this.#permit;
    }

    /** The started process this channel is bound to. */
    public get processId(): string {
        return this.#permit.processId;
    }

    /** Whether the channel has ended; an ended channel sends and accepts nothing more. */
    public get ended(): boolean {
        return this.#ended;
    }

    /** Stdin bytes this channel saw written, and stdout and stderr bytes it sent, for the activity entry and log. */
    public get counts(): ConnectorHostStdioCounts {
        return {
            stdinBytes: this.#acked - this.#openedStdin,
            stdoutBytes: this.#sentStdout - this.#openedStdout,
            stderrBytes: this.#sentStderr - this.#openedStderr,
        };
    }

    /**
     * Answers an authorized open on its process handle with `opened`, then with `lost` when `resume` asks for output
     * the rings no longer hold.
     *
     * @param process - The started handle the permit names
     * @param open - The open this channel was created for
     */
    public attach(process: HostStdioProcess, open: ConnectorHostStdioOpen): void {
        if (this.#ended) {
            return;
        }
        this.#process = process;
        if (open.stdinOffset > process.stdinOffset) {
            this.close(ConnectorHostStdioClosedReason.Invalid);
            return;
        }
        const retained: HostProcessSnapshot = process.snapshot(0n, 0n, 1);
        const resume: ConnectorHostStdioOffsets = open.resume ?? {
            stdout: retained.stdout.endOffset,
            stderr: retained.stderr.endOffset,
        };
        if (
            resume.stdout > retained.stdout.endOffset ||
            resume.stderr > retained.stderr.endOffset
        ) {
            this.close(ConnectorHostStdioClosedReason.Invalid);
            return;
        }
        this.#sentStdout = resume.stdout;
        this.#sentStderr = resume.stderr;
        this.#creditedStdout = resume.stdout;
        this.#creditedStderr = resume.stderr;
        this.#openedStdout = resume.stdout;
        this.#openedStderr = resume.stderr;
        this.#openedStdin = process.stdinOffset;
        this.#emit({
            kind: ConnectorHostStdioDeviceKind.Opened,
            stdout: {
                retainedOffset: retained.stdout.offset,
                endOffset: retained.stdout.endOffset,
            },
            stderr: {
                retainedOffset: retained.stderr.offset,
                endOffset: retained.stderr.endOffset,
            },
            running: retained.running,
        });
        if (resume.stdout < retained.stdout.offset) {
            this.#lost(ConnectorHostStdioStream.Stdout, resume.stdout, retained.stdout.offset);
            return;
        }
        if (resume.stderr < retained.stderr.offset) {
            this.#lost(ConnectorHostStdioStream.Stderr, resume.stderr, retained.stderr.offset);
            return;
        }
        this.#open = true;
        this.#unsubscribe = process.changes.subscribe((): void => this.#changed());
        if (process.changes.closed) {
            this.#released = true;
        }
        const queued: readonly ConnectorHostStdioControllerFrame[] = this.#queued.splice(0);
        for (const frame of queued) {
            this.receive(frame);
        }
        this.schedule();
    }

    /**
     * Handles one controller frame after the open; frames that arrive while the open is being authorized wait for it.
     *
     * @remarks
     * A frame that does not verify under the current permit, or that is not exactly the next in sequence, closes the
     * channel as `invalid`; one that arrives after the permit expired closes it as `expired`.
     */
    public receive(frame: ConnectorHostStdioControllerFrame): void {
        if (this.#ended) {
            return;
        }
        if (!this.#open) {
            this.#queued.push(frame);
            return;
        }
        const now: bigint = BigInt(Date.now());
        if (this.#permit.expiresAtMs <= now) {
            this.close(ConnectorHostStdioClosedReason.Expired);
            return;
        }
        let payload: Buffer;
        try {
            payload = ConnectorHostStdioProof.verifyController(
                this.#port.verifier,
                this.#permit,
                frame,
                now,
            );
        } catch {
            this.close(ConnectorHostStdioClosedReason.Invalid);
            return;
        }
        if (frame.seq !== this.#controllerSeq + 1n) {
            this.close(ConnectorHostStdioClosedReason.Invalid);
            return;
        }
        this.#controllerSeq = frame.seq;
        switch (frame.kind) {
            case ConnectorHostStdioControllerKind.Input:
                this.#input(frame.offset, payload, frame.end);
                return;
            case ConnectorHostStdioControllerKind.Credit:
                this.#credit(frame);
                return;
            case ConnectorHostStdioControllerKind.Renew:
                this.#renew(frame, now);
                return;
            case ConnectorHostStdioControllerKind.Close:
                this.close(ConnectorHostStdioClosedReason.Requested);
                return;
            case ConnectorHostStdioControllerKind.Open:
                this.close(ConnectorHostStdioClosedReason.Invalid);
                return;
            default: {
                const unknown: never = frame;
                throw new Error('Unsupported host stdio controller frame', { cause: unknown });
            }
        }
    }

    /** The process was stopped durably: the channel delivers the rest of its output and `exit`, then `closed{stopped}`. */
    public stopped(): void {
        this.#stopped = true;
        this.schedule();
    }

    /**
     * The process handle was released: the channel delivers the output its rings still hold and `exit` when it is due,
     * then `closed{released}`.
     */
    public released(): void {
        this.#released = true;
        this.schedule();
    }

    /** Runs one output pass in the next event-loop turn, coalescing every request made before it. */
    public schedule(): void {
        if (this.#scheduled !== null || this.#ended || !this.#open) {
            return;
        }
        this.#scheduled = setImmediate((): void => {
            this.#scheduled = null;
            try {
                this.#pump();
            } catch (caught: unknown) {
                this.fail(caught);
            }
        });
    }

    /**
     * Ends the channel after a local failure, such as a frame that could not be signed; the cause reaches the lane log.
     *
     * @remarks
     * The controller is told `invalid` when that frame can still be signed, and otherwise learns of the end only from
     * the missing frames.
     */
    public fail(caught: unknown): void {
        if (this.#ended) {
            return;
        }
        this.#cause = caught;
        try {
            this.close(ConnectorHostStdioClosedReason.Invalid);
        } catch (unsigned: unknown) {
            this.#cause = new AggregateError([caught, unsigned], 'Host stdio channel failed');
            this.#end(ConnectorHostStdioEnd.Invalid);
        }
    }

    /** Ends the channel with a signed `closed` frame; nothing follows it. */
    public close(reason: ConnectorHostStdioClosedReason): void {
        if (this.#ended) {
            return;
        }
        this.#emit({ kind: ConnectorHostStdioDeviceKind.Closed, reason });
        this.#end(reason);
    }

    /** Ends the channel without a frame, when the socket that carried it is gone. */
    public drop(): void {
        this.#end(ConnectorHostStdioEnd.Dropped);
    }

    #changed(): void {
        if (this.#process?.changes.closed === true) {
            this.#released = true;
        }
        this.schedule();
    }

    #input(offset: bigint, bytes: Buffer, end: boolean): void {
        const process: HostStdioProcess | null = this.#process;
        if (process === null) {
            return;
        }
        if (offset + BigInt(bytes.length) > this.#acked + this.#permit.stdinWindowBytes) {
            this.close(ConnectorHostStdioClosedReason.Limit);
            return;
        }
        let written: Promise<bigint>;
        try {
            written = process.inputAt(offset, bytes, end);
        } catch (caught: unknown) {
            this.#stdinFailed(caught);
            return;
        }
        void this.#written(written);
    }

    async #written(written: Promise<bigint>): Promise<void> {
        try {
            await written;
        } catch (caught: unknown) {
            this.#stdinFailed(caught);
            return;
        }
        this.schedule();
    }

    /** Stdin closed by the ended process is not the controller's fault: `exit` follows; every other failure is. */
    #stdinFailed(caught: unknown): void {
        if (caught instanceof HostStdinError && caught.failure === HostStdinFailure.Closed) {
            this.schedule();
            return;
        }
        this.#settle(ConnectorHostStdioClosedReason.Invalid);
    }

    /** Closes from a timer or a settled write, where nothing above could catch a failure to send `closed`. */
    #settle(reason: ConnectorHostStdioClosedReason): void {
        try {
            this.close(reason);
        } catch (caught: unknown) {
            this.fail(caught);
        }
    }

    #credit(frame: ConnectorHostStdioCredit): void {
        if (
            frame.stdoutOffset < this.#creditedStdout ||
            frame.stderrOffset < this.#creditedStderr ||
            frame.stdoutOffset > this.#sentStdout ||
            frame.stderrOffset > this.#sentStderr
        ) {
            this.close(ConnectorHostStdioClosedReason.Invalid);
            return;
        }
        this.#creditedStdout = frame.stdoutOffset;
        this.#creditedStderr = frame.stderrOffset;
        this.schedule();
    }

    #renew(frame: ConnectorHostStdioRenew, now: bigint): void {
        const refusal: ConnectorHostStdioClosedReason | null = this.#port.renewal(
            frame.permit,
            now,
        );
        if (refusal !== null) {
            this.close(refusal);
            return;
        }
        this.#permit = frame.permit;
        this.#arm(now);
    }

    #arm(now: bigint): void {
        if (this.#expiry !== null) {
            clearTimeout(this.#expiry);
        }
        this.#expiry = setTimeout(
            (): void => this.#settle(ConnectorHostStdioClosedReason.Expired),
            Number(this.#permit.expiresAtMs - now),
        );
        this.#expiry.unref();
    }

    /** Output bytes the controller may still be sent before it credits more, summed over both streams. */
    #window(): bigint {
        return (
            this.#permit.outputWindowBytes -
            (this.#sentStdout - this.#creditedStdout) -
            (this.#sentStderr - this.#creditedStderr)
        );
    }

    #pump(): void {
        const process: HostStdioProcess | null = this.#process;
        if (this.#ended || !this.#open || process === null) {
            return;
        }
        let emitted: boolean = false;
        let snapshot: HostProcessSnapshot;
        for (;;) {
            const window: bigint = this.#window();
            const room: boolean = this.#port.room();
            snapshot = process.snapshot(
                this.#sentStdout,
                this.#sentStderr,
                room ? ConnectorHostStdioChannel.#readBytes(window) : 1,
            );
            if (snapshot.stdout.truncated) {
                this.#lost(
                    ConnectorHostStdioStream.Stdout,
                    this.#sentStdout,
                    snapshot.stdout.offset,
                );
                return;
            }
            if (snapshot.stderr.truncated) {
                this.#lost(
                    ConnectorHostStdioStream.Stderr,
                    this.#sentStderr,
                    snapshot.stderr.offset,
                );
                return;
            }
            if (window < 1n) {
                break;
            }
            if (!room) {
                this.#port.wait(this);
                break;
            }
            const stdout: Buffer = snapshot.stdout.bytes;
            const stderr: Buffer = snapshot.stderr.bytes.subarray(
                0,
                Number(window) - stdout.length,
            );
            if (stdout.length === 0 && stderr.length === 0) {
                break;
            }
            if (stdout.length !== 0) {
                this.#output(ConnectorHostStdioStream.Stdout, this.#sentStdout, stdout);
                this.#sentStdout += BigInt(stdout.length);
            }
            if (stderr.length !== 0) {
                this.#output(ConnectorHostStdioStream.Stderr, this.#sentStderr, stderr);
                this.#sentStderr += BigInt(stderr.length);
            }
            emitted = true;
        }
        if (
            !this.#exitSent &&
            !snapshot.running &&
            snapshot.outputComplete &&
            snapshot.stdoutFinalBytes !== null &&
            snapshot.stderrFinalBytes !== null &&
            snapshot.stdoutFinalBytes === this.#sentStdout &&
            snapshot.stderrFinalBytes === this.#sentStderr
        ) {
            this.#exitSent = true;
            this.#emit({
                kind: ConnectorHostStdioDeviceKind.Exit,
                exitCode: snapshot.exitCode,
                signal: snapshot.signal,
                failure:
                    snapshot.failure === null
                        ? null
                        : ConnectorHostStdioChannel.#failures[snapshot.failure],
                stdoutFinalBytes: snapshot.stdoutFinalBytes,
                stderrFinalBytes: snapshot.stderrFinalBytes,
                treeRunning: snapshot.treeRunning,
            });
        } else if (!emitted && process.stdinOffset > this.#acked) {
            this.#emit({ kind: ConnectorHostStdioDeviceKind.Accepted });
        }
        if (this.#exitSent && this.#stopped) {
            this.close(ConnectorHostStdioClosedReason.Stopped);
        } else if (
            this.#released &&
            (this.#exitSent ||
                (!snapshot.running &&
                    this.#sentStdout === snapshot.stdout.endOffset &&
                    this.#sentStderr === snapshot.stderr.endOffset))
        ) {
            this.close(ConnectorHostStdioClosedReason.Released);
        }
    }

    /** Bytes one pass reads per stream: the window, at most one frame's payload, and at least one to see loss. */
    static #readBytes(window: bigint): number {
        const payload: bigint = BigInt(ConnectorHostStdioLimits.payloadBytes);
        if (window < 1n) {
            return 1;
        }
        return Number(window < payload ? window : payload);
    }

    #output(stream: ConnectorHostStdioStream, offset: bigint, bytes: Buffer): void {
        this.#emit({
            kind: ConnectorHostStdioDeviceKind.Output,
            stream,
            offset,
            bytesBase64: bytes.toString('base64'),
        });
    }

    #lost(stream: ConnectorHostStdioStream, requested: bigint, retained: bigint): void {
        this.#emit({
            kind: ConnectorHostStdioDeviceKind.Lost,
            stream,
            requestedOffset: requested,
            retainedOffset: retained,
        });
        this.#end(ConnectorHostStdioEnd.Lost);
    }

    /** Signs and queues one device frame with the next sequence number and the written stdin offset. */
    #emit(body: ConnectorHostStdioBody<ConnectorHostStdioDeviceFrame>): void {
        const stdinOffset: bigint = this.#process?.stdinOffset ?? 0n;
        this.#deviceSeq += 1n;
        const unsigned: ConnectorHostStdioUnsigned<ConnectorHostStdioDeviceFrame> = {
            ...body,
            channelId: this.#permit.channelId,
            generation: this.#permit.generation,
            seq: this.#deviceSeq,
            issuedAtMs: BigInt(Date.now()),
            stdinOffset,
        };
        this.#acked = stdinOffset > this.#acked ? stdinOffset : this.#acked;
        this.#port.send(ConnectorHostStdioProof.signDevice(this.#port.key, unsigned));
    }

    #end(end: ConnectorHostStdioEnd): void {
        if (this.#ended) {
            return;
        }
        this.#ended = true;
        this.#open = false;
        this.#queued.length = 0;
        if (this.#scheduled !== null) {
            clearImmediate(this.#scheduled);
            this.#scheduled = null;
        }
        if (this.#expiry !== null) {
            clearTimeout(this.#expiry);
            this.#expiry = null;
        }
        this.#unsubscribe?.();
        this.#unsubscribe = null;
        const counts: ConnectorHostStdioCounts = this.counts;
        this.#activity?.finish(
            end === ConnectorHostStdioEnd.Dropped ||
                end === ConnectorHostStdioEnd.Requested ||
                end === ConnectorHostStdioEnd.Stopped ||
                end === ConnectorHostStdioEnd.Released ||
                end === ConnectorHostStdioEnd.Superseded,
            JSON.stringify({
                stdinBytes: counts.stdinBytes.toString(),
                stdoutBytes: counts.stdoutBytes.toString(),
                stderrBytes: counts.stderrBytes.toString(),
            }),
        );
        this.#port.ended(this, end, this.#cause);
    }
}
