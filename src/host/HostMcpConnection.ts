// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, randomUUID } from 'node:crypto';
import { HostMcpChannel, type HostMcpChannelOwner } from './HostMcpChannel.js';
import { HostMcpFrames } from './HostMcpFrames.js';
import type { HostJsonObject } from './HostMcpProtocol.js';
import { HostMcpRouter } from './HostMcpRouter.js';
import type { HostProcess } from './HostProcess.js';
import {
    HostProcessFailure,
    HostWorkspaceLimits,
    type HostProcessRequest,
    type HostProcessSnapshot,
} from './HostWorkspaceTypes.js';

interface HostMcpWrite {
    readonly bytes: Buffer;
    readonly end: boolean;
    readonly flushed: PromiseWithResolvers<undefined>;
}

/** One physical stdio process with independently addressed logical handles on one approved computer grant. */
export class HostMcpConnection implements HostMcpChannelOwner {
    readonly #ready: Promise<HostProcess>;
    readonly #peers: Set<HostMcpChannel> = new Set();
    readonly #router: HostMcpRouter = new HostMcpRouter((frame: HostJsonObject): Promise<void> =>
        this.#write(HostMcpFrames.bytes(frame), false),
    );
    readonly #frames: HostMcpFrames = new HostMcpFrames();
    readonly #ending: Set<HostMcpChannel> = new Set();
    #ended: boolean = false;
    #stdout: bigint = 0n;
    #stderr: bigint = 0n;
    #unsubscribe: (() => void) | undefined;
    #queued: boolean = false;
    #bytes: number = 0;
    #queue: HostMcpWrite[] = [];
    readonly #waiting: HostMcpWrite[] = [];
    #writing: boolean = false;
    #handshake: string | null = null;
    #closing: boolean = false;
    #failed: boolean = false;
    #cleanup: Promise<void> | null = null;

    public constructor(
        native: Pick<typeof HostProcess, 'create'>,
        request: HostProcessRequest,
        directory: string,
        windowsLauncher: string | undefined,
        readonly retire: () => void,
        readonly compatible: (handshake: string) => HostMcpConnection,
    ) {
        this.#ready = native.create(
            randomUUID(),
            { ...request, timeoutMs: HostWorkspaceLimits.timeoutMs },
            directory,
            windowsLauncher,
        );
    }

    public async attach(
        id: string,
        request: HostProcessRequest,
        expired: (peer: HostMcpChannel) => void,
    ): Promise<HostMcpChannel> {
        const peer: HostMcpChannel = new HostMcpChannel(id, this);
        await this.join(peer);
        peer.activate(request, expired);
        return peer;
    }

    public async join(peer: HostMcpChannel): Promise<void> {
        this.#peers.add(peer);
        this.#router.attach(peer);
        try {
            const native: HostProcess = await this.#ready;
            if (this.#unsubscribe === undefined) {
                const changed: () => void = (): void => {
                    if (this.#queued) {
                        return;
                    }
                    this.#queued = true;
                    queueMicrotask((): void => {
                        this.#queued = false;
                        try {
                            this.#drain(native);
                        } catch {
                            this.#fail();
                        }
                    });
                };
                this.#unsubscribe = native.changes.subscribe(changed);
                changed();
            }
        } catch (error: unknown) {
            this.retire();
            this.#peers.delete(peer);
            await this.#router.detach(peer, false);
            throw error;
        }
    }

    /**
     * Serialize only complete writes to the OS pipe. Requests never wait here for another tool to finish.
     *
     * @remarks
     * The pipe backlog of every caller sharing this process holds at most one maximum frame. A write that would
     * exceed it waits its first-in, first-out turn until earlier writes reach the pipe instead of being refused, and a
     * write always enters an empty backlog, so no caller is refused because others are writing.
     */
    #write(bytes: Buffer, end: boolean): Promise<void> {
        const flushed: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        const write: HostMcpWrite = { bytes, end, flushed };
        if (this.#waiting.length > 0 || !this.#fits(bytes.length)) {
            this.#waiting.push(write);
        } else {
            this.#admit(write);
        }
        return flushed.promise;
    }

    #fits(length: number): boolean {
        return this.#bytes === 0 || this.#bytes + length <= HostMcpFrames.maximumBytes + 1;
    }

    #admit(write: HostMcpWrite): void {
        this.#bytes += write.bytes.length;
        this.#queue.push(write);
        if (!this.#writing) {
            this.#writing = true;
            queueMicrotask((): void => {
                void this.#flush();
            });
        }
    }

    async #flush(): Promise<void> {
        try {
            const native: HostProcess = await this.#ready;
            while (this.#queue.length > 0) {
                const batch: HostMcpWrite[] = this.#queue;
                this.#queue = [];
                const first: HostMcpWrite = batch[0];
                const data: Buffer =
                    batch.length === 1
                        ? first.bytes
                        : Buffer.concat(batch.map((item: HostMcpWrite): Buffer => item.bytes));
                try {
                    const end: boolean = batch[batch.length - 1].end;
                    if (data.length === 0 && end) {
                        await native.input(data, true);
                    }
                    for (
                        let offset: number = 0;
                        offset < data.length;
                        offset += HostWorkspaceLimits.chunkBytes
                    ) {
                        const last: number = Math.min(
                            offset + HostWorkspaceLimits.chunkBytes,
                            data.length,
                        );
                        await native.input(
                            data.subarray(offset, last),
                            end && last === data.length,
                        );
                    }
                    for (const item of batch) {
                        item.flushed.resolve(undefined);
                    }
                } catch (error: unknown) {
                    for (const item of batch) {
                        item.flushed.reject(error);
                    }
                    throw error;
                } finally {
                    this.#bytes -= data.length;
                    for (
                        let next: HostMcpWrite | undefined = this.#waiting[0];
                        next !== undefined && this.#fits(next.bytes.length);
                        next = this.#waiting[0]
                    ) {
                        this.#waiting.shift();
                        this.#admit(next);
                    }
                }
            }
        } catch (error: unknown) {
            for (const item of [...this.#queue, ...this.#waiting.splice(0)]) {
                item.flushed.reject(error);
            }
            this.#queue = [];
            this.#bytes = 0;
            this.#fail();
        } finally {
            this.#writing = false;
        }
    }

    public async input(peer: HostMcpChannel, frame: HostJsonObject): Promise<void> {
        if (frame['method'] === 'initialize' && Object.hasOwn(frame, 'id')) {
            const handshake: string = createHash('sha256')
                .update(JSON.stringify(frame['params'] ?? {}))
                .digest('hex');
            this.#handshake ??= handshake;
            if (this.#handshake !== handshake) {
                if (!this.#router.canNegotiate(peer)) {
                    throw new Error('MCP initialization must precede calls');
                }
                const other: HostMcpConnection = this.compatible(handshake);
                peer.transfer(this, other);
                try {
                    await Promise.all([other.join(peer), this.detach(peer)]);
                    return await other.input(peer, frame);
                } catch (error: unknown) {
                    peer.finish(null, null, false, HostProcessFailure.Launch);
                    throw error;
                }
            }
        }
        return this.#router.input(peer, frame);
    }

    #drain(native: HostProcess): void {
        if (this.#failed || this.#peers.size === 0) {
            return;
        }
        for (;;) {
            const state: HostProcessSnapshot = native.snapshot(
                this.#stdout,
                this.#stderr,
                HostWorkspaceLimits.chunkBytes,
            );
            if (state.stdout.truncated) {
                throw new Error('MCP stdout lost framing');
            }
            this.#stdout = state.stdout.nextOffset;
            this.#stderr = state.stderr.nextOffset;
            if (state.stderr.bytes.length > 0 && this.#router.exclusive instanceof HostMcpChannel) {
                this.#router.exclusive.diagnostic(state.stderr.bytes);
            }
            for (const frame of this.#frames.read(state.stdout.bytes)) {
                void this.#router.receive(frame).catch((): void => this.#fail());
            }
            if (this.#stdout < state.stdout.endOffset || this.#stderr < state.stderr.endOffset) {
                continue;
            }
            if (!state.running && (state.outputComplete || state.failure !== null)) {
                this.#ended = true;
                this.retire();
                for (const peer of this.#peers) {
                    peer.finish(
                        state.exitCode,
                        state.signal,
                        state.treeRunning,
                        state.failure,
                        state.outputComplete,
                    );
                }
            } else {
                for (const peer of this.#ending) {
                    if (!this.#closing && !this.#router.pending(peer)) {
                        void this.end(peer).catch((): void => this.#fail());
                    }
                }
            }
            return;
        }
    }

    #fail(): void {
        if (this.#failed) {
            return;
        }
        this.#failed = true;
        this.retire();
        void this.#disposeNative().then(
            (): void => {
                for (const peer of this.#peers) {
                    peer.finish(null, null, false, HostProcessFailure.Launch);
                }
            },
            (): void => {
                for (const peer of this.#peers) {
                    peer.finish(null, null, null, HostProcessFailure.Launch, false);
                }
            },
        );
    }

    public pending(peer: HostMcpChannel): boolean {
        return !this.#ended && !this.#failed && this.#router.pending(peer);
    }

    /** Graceful EOF drains that caller's accepted requests; the final caller also closes native stdin. */
    public async end(peer: HostMcpChannel): Promise<void> {
        if (!this.#peers.has(peer) || this.#closing) {
            return;
        }
        if (this.#peers.size === 1) {
            this.#closing = true;
            this.retire();
            await this.#write(Buffer.alloc(0), true);
        } else if (!this.#router.pending(peer)) {
            await this.detach(peer);
            peer.finish(0, null, false, null);
        } else {
            this.#ending.add(peer);
        }
    }

    public async detach(peer: HostMcpChannel): Promise<void> {
        this.#ending.delete(peer);
        this.#peers.delete(peer);
        const last: boolean = this.#peers.size === 0;
        if (last) {
            this.retire();
        }
        await this.#router.detach(peer, !last && !this.#ended && !this.#failed);
        if (last) {
            await this.#disposeNative();
        }
    }

    async #disposeNative(): Promise<void> {
        if (this.#cleanup !== null) {
            return this.#cleanup;
        }
        const work: Promise<void> = this.#ready.then((native: HostProcess): Promise<void> =>
            native[Symbol.asyncDispose](),
        );
        this.#cleanup = work;
        try {
            await work;
            this.#unsubscribe?.();
        } catch (error: unknown) {
            this.#cleanup = null;
            throw error;
        }
    }
}
