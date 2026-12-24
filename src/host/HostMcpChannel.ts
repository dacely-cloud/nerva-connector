// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostByteRing } from './HostByteRing.js';
import { HostMcpFrames } from './HostMcpFrames.js';
import type { HostJsonObject } from './HostMcpProtocol.js';
import { HostReadRevision } from './HostReadRevision.js';
import { HostStdin } from './HostStdin.js';
import { HostStdinError, HostStdinFailure } from './HostStdinError.js';
import { HostTurnQueue } from './HostTurnQueue.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';
import {
    HostProcessFailure,
    HostWorkspaceLimits,
    type HostProcessRequest,
    type HostProcessSnapshot,
    type HostStdioProcess,
} from './HostWorkspaceTypes.js';

/** One native MCP connection owns these operations for each of its private read/write handles. */
export interface HostMcpChannelOwner {
    input(peer: HostMcpChannel, frame: HostJsonObject): Promise<void>;
    end(peer: HostMcpChannel): Promise<void>;
    detach(peer: HostMcpChannel): Promise<void>;
    /** Whether a request of this caller waits for its answer. */
    pending(peer: HostMcpChannel): boolean;
}

/**
 * An independently cancellable handle on a multiplexed MCP stream. Its output contains only its own frames.
 *
 * @remarks
 * Its stdin offsets for {@link HostMcpChannel.inputAt} are its own, so each caller sharing one connection counts
 * only the bytes it sent.
 */
export class HostMcpChannel implements AsyncDisposable, HostStdioProcess {
    public readonly changes: HostReadRevision = new HostReadRevision();
    readonly #stdout: HostByteRing = new HostByteRing(HostMcpFrames.maximumBytes + 1);
    readonly #stderr: HostByteRing = new HostByteRing();
    readonly #frames: HostMcpFrames = new HostMcpFrames();
    #running: boolean = true;
    #tree: boolean | null = process.platform === 'win32' ? true : null;
    #failure: HostProcessFailure | null = null;
    #exitCode: number | null = null;
    #signal: string | null = null;
    #inputClosed: boolean = false;
    #complete: boolean = false;
    #timer: NodeJS.Timeout | undefined;
    #retention: NodeJS.Timeout | undefined;
    #cleanup: Promise<void> | null = null;

    public constructor(
        public readonly id: string,
        owner: HostMcpChannelOwner,
    ) {
        this.#owner = owner;
    }
    #owner: HostMcpChannelOwner | null;
    readonly #writes: HostTurnQueue = new HostTurnQueue();
    readonly #stdin: HostStdin = new HostStdin(
        this.#writes,
        (bytes: Buffer, end: boolean): Promise<void> => this.#stdinWrite(bytes, end),
    );
    #queuedBytes: number = 0;
    #inputs: number = 0;

    /** Move a new caller to a compatible handshake before it has issued a tool request. */
    public transfer(previous: HostMcpChannelOwner, next: HostMcpChannelOwner): void {
        if (this.#owner !== previous || this.#inputClosed) {
            throw new Error('MCP caller has detached');
        }
        this.#owner = next;
    }

    public activate(request: HostProcessRequest, expire: (peer: HostMcpChannel) => void): void {
        if (this.ended || this.#cleanup !== null) {
            return;
        }
        this.#timer = setTimeout((): void => {
            this.#failure = HostProcessFailure.Timeout;
            void this.stop().then(
                (): void => {
                    if (request.retentionAfterTimeoutMs !== undefined && !this.changes.closed) {
                        this.#retention = setTimeout((): void => {
                            this.changes[Symbol.dispose]();
                            expire(this);
                        }, request.retentionAfterTimeoutMs).unref();
                    }
                },
                (): void => undefined,
            );
        }, request.timeoutMs).unref();
    }

    public get ended(): boolean {
        return !this.#running && this.#tree !== true;
    }
    /** A server that only waits for the next request is not running work; one with an unanswered request is. */
    public get busy(): boolean {
        return !this.ended && (this.#inputs > 0 || this.#owner?.pending(this) === true);
    }
    /** This caller's writes keep their order; a write whose signal aborts while it waits is never framed. */
    public async input(bytes: Buffer, end: boolean, signal?: AbortSignal): Promise<void> {
        if (
            !Buffer.isBuffer(bytes) ||
            bytes.length > HostWorkspaceLimits.chunkBytes ||
            typeof end !== 'boolean'
        ) {
            throw new Error('Invalid MCP process input');
        }
        if (this.#queuedBytes + bytes.length > HostWorkspaceLimits.streamBytes) {
            throw new Error('MCP caller input exceeds the stream budget');
        }
        this.#queuedBytes += bytes.length;
        try {
            await this.#writes.run((): Promise<void> => this.#input(bytes, end), signal);
        } finally {
            this.#queuedBytes -= bytes.length;
        }
    }

    /** Every stdin byte before this offset was written by {@link HostMcpChannel.inputAt}; durable writes move no offset. */
    public get stdinOffset(): bigint {
        return this.#stdin.offset;
    }

    /**
     * Writes this caller's stdin bytes that start at an absolute offset exactly once, in its write turn order.
     *
     * @returns The written stdin offset once these bytes and every byte admitted before them were framed
     * @throws {HostStdinError} Synchronously on a gap, a contradicted end or after a failed write
     */
    public inputAt(offset: bigint, bytes: Buffer, end: boolean): Promise<bigint> {
        if (
            !Buffer.isBuffer(bytes) ||
            bytes.length > HostWorkspaceLimits.chunkBytes ||
            typeof end !== 'boolean'
        ) {
            throw new Error('Invalid MCP process input');
        }
        return this.#stdin.write(offset, bytes, end);
    }

    /** Input after this caller ended or detached reports stdin as closed; a frame the router refuses is a failed write. */
    async #stdinWrite(bytes: Buffer, end: boolean): Promise<void> {
        if (this.#inputClosed || !this.#running || this.#owner === null) {
            throw new HostStdinError(HostStdinFailure.Closed, 'MCP input is closed');
        }
        await this.#input(bytes, end);
    }

    async #input(bytes: Buffer, end: boolean): Promise<void> {
        if (this.#inputClosed || !this.#running || this.#owner === null) {
            throw new Error('MCP input is closed');
        }
        this.#inputs++;
        try {
            for (const frame of this.#frames.read(bytes)) {
                await this.#owner.input(this, frame);
            }
            if (end && !this.#inputClosed) {
                this.#inputClosed = true;
                await this.#owner.end(this);
            }
        } finally {
            this.#inputs--;
        }
    }

    public send(packet: HostJsonObject): void {
        if (this.#complete) {
            return;
        }
        this.#stdout.append(HostMcpFrames.bytes(packet));
        this.changes.advance();
    }

    /** Stderr from a shared physical stream has no request identity. Only an exclusive caller may receive it. */
    public diagnostic(bytes: Buffer): void {
        this.#stderr.append(bytes);
        this.changes.advance();
    }

    public snapshot(
        stdoutOffset: bigint,
        stderrOffset: bigint,
        maximum: number,
    ): HostProcessSnapshot {
        HostWorkspaceValidation.count(maximum, 1, HostWorkspaceLimits.chunkBytes);
        return {
            processId: this.id,
            running: this.#running,
            treeRunning: this.#tree,
            outputComplete: this.#complete,
            stdoutFinalBytes: this.#complete ? this.#stdout.endOffset : null,
            stderrFinalBytes: this.#complete ? this.#stderr.endOffset : null,
            exitCode: this.#exitCode,
            signal: this.#signal,
            failure: this.#failure,
            stdout: this.#stdout.read(stdoutOffset, maximum),
            stderr: this.#stderr.read(stderrOffset, maximum),
        };
    }

    public finish(
        exitCode: number | null,
        signal: string | null,
        tree: boolean | null,
        failure: HostProcessFailure | null,
        complete: boolean = true,
    ): void {
        if (this.ended && this.#complete) {
            return;
        }
        this.#running = false;
        this.#complete = complete;
        this.#inputClosed = true;
        this.#exitCode = exitCode;
        this.#signal = signal;
        this.#tree = tree;
        this.#failure ??= failure;
        if (this.ended) {
            clearTimeout(this.#timer);
        }
        this.changes.advance();
    }

    public async stop(): Promise<void> {
        if (this.#cleanup !== null) {
            return this.#cleanup;
        }
        this.#inputClosed = true;
        const work: Promise<void> = this.#owner?.detach(this) ?? Promise.resolve();
        this.#cleanup = work;
        try {
            await work;
            this.#owner = null;
            this.finish(null, 'SIGTERM', false, HostProcessFailure.Cancelled);
        } catch (error: unknown) {
            this.#cleanup = null;
            throw error;
        }
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        await this.stop();
        clearTimeout(this.#timer);
        clearTimeout(this.#retention);
        this.changes[Symbol.dispose]();
    }
}
