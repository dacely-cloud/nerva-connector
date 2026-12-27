// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { Hash } from 'node:crypto';
import type {
    ConnectorFileDownloadCommit,
    ConnectorFileDownloadPermit,
    ConnectorFileTransferWrite,
} from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorFileDownloadProof } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadProof.js';
import { ConnectorFileDownloadWindow } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadWindow.js';
import { ConnectorHostStdioLimits } from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';

/** A staging writer drives credit by pulling one ordered range at a time. */
export class ConnectorFileDownloadReceiver {
    readonly #window: ConnectorFileDownloadWindow = new ConnectorFileDownloadWindow((): bigint =>
        process.hrtime.bigint(),
    );
    readonly #queue: Buffer<ArrayBuffer>[] = [];
    #tailBytes: number = 0;
    #received: bigint = 0n;
    #released: boolean = false;
    #verified: boolean = false;
    #waiting: PromiseWithResolvers<undefined> | undefined;

    /** The sender released this write and the writer consumed the complete verified contents. */
    public get verified(): boolean {
        return this.#verified;
    }

    /**
     * Accept only nonempty frames within the previously issued byte credit.
     *
     * @remarks
     * Whole frames pass through directly. Coalescing adjacent short frames under backpressure
     * keeps the queue's storage proportional to outstanding bytes even for fragmented input.
     */
    public push(bytes: Buffer<ArrayBuffer>): void {
        const end: bigint = this.#received + BigInt(bytes.length);
        this.#window.received(end);
        this.#received = end;
        let last: Buffer<ArrayBuffer> | undefined = this.#queue.at(-1);
        if (last && this.#tailBytes + bytes.length <= ConnectorHostStdioLimits.frameBytes) {
            if (last.length !== ConnectorHostStdioLimits.frameBytes) {
                const block: Buffer<ArrayBuffer> = Buffer.alloc(
                    ConnectorHostStdioLimits.frameBytes,
                );
                block.set(last);
                this.#queue[this.#queue.length - 1] = block;
                last = block;
            }
            last.set(bytes, this.#tailBytes);
            this.#tailBytes += bytes.length;
        } else {
            if (last && last.length !== this.#tailBytes) {
                this.#queue[this.#queue.length - 1] = last.subarray(0, this.#tailBytes);
            }
            this.#queue.push(bytes);
            this.#tailBytes = bytes.length;
        }
        this.wake();
    }

    /** Accept the single release proof only after the last credited byte arrived. */
    public release(
        permit: ConnectorFileDownloadPermit,
        frame: ConnectorFileDownloadCommit,
        size: bigint,
    ): void {
        if (this.#released || this.#received !== size) {
            throw new Error('Unexpected file commit');
        }
        ConnectorFileDownloadProof.verifyCommit(permit, frame);
        this.#released = true;
        this.wake();
    }

    /** Resume a pending pull on new data, sender release or channel cancellation. */
    public wake(): void {
        this.#waiting?.resolve(undefined);
        this.#waiting = undefined;
    }

    /**
     * Return credit after the preceding write completes, then verify the signed digest at EOF.
     *
     * @param write - Size and digest from the admitted operation.
     * @param hash - This transfer's incremental SHA-256 state.
     * @param signal - Cancellation from the authenticated channel.
     * @param ready - Wait for the active lease and local transport space.
     * @param grant - Send a cumulative exclusive byte offset synchronously.
     */
    public async *chunks(
        write: ConnectorFileTransferWrite,
        hash: Hash,
        signal: AbortSignal,
        ready: () => Promise<void>,
        grant: (offset: bigint) => void,
    ): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
        const size: bigint = BigInt(write.size);
        let consumed: bigint = 0n;
        for (;;) {
            await ready();
            const offset: bigint | undefined = this.#window.demand(consumed, size);
            if (offset !== undefined) {
                grant(offset);
            }
            signal.throwIfAborted();
            let bytes: Buffer<ArrayBuffer> | undefined = this.#queue.shift();
            if (bytes) {
                if (this.#queue.length === 0 && bytes.length !== this.#tailBytes) {
                    bytes = bytes.subarray(0, this.#tailBytes);
                }
                hash.update(bytes);
                yield bytes;
                consumed += BigInt(bytes.length);
            } else if (this.#released) {
                if (consumed !== size || hash.digest('hex') !== write.sha256) {
                    throw new Error('File transfer content mismatch');
                }
                this.#verified = true;
                return;
            } else {
                this.#waiting = Promise.withResolvers<undefined>();
                await this.#waiting.promise;
            }
        }
    }
}
