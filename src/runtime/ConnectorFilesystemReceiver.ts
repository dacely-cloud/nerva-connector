// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { Writable } from 'node:stream';
import { ConnectorFileDownloadFailure } from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorUploadConflict, type ConnectorUploadSource } from './ConnectorDownloadRead.js';

/** Private binary acknowledgments shared only with the confined receive-file helper. */
const NativeReceipt = {
    Ready: 0x82,
    Staged: 0x83,
    Commit: 0x84,
    Published: 0x85,
    Conflict: 0x86,
} as const;
/** Legal values of one private binary acknowledgment. */
type NativeReceipt = (typeof NativeReceipt)[keyof typeof NativeReceipt];

/** The caller retains the native child until its durable receipt and successful exit. */
export class ConnectorFilesystemReceiver {
    /**
     * Bind the signed size and the source that verifies the remote commit.
     *
     * @param source - Borrowed until the transfer finishes or is cancelled.
     * @param size - Exact expected bytes, exclusive of the private commit marker.
     */
    public constructor(
        public readonly source: ConnectorUploadSource,
        public readonly size: bigint,
    ) {}

    /**
     * Only a complete verified stream may authorize creating the destination name.
     *
     * @param input - Child stdin following the private request header.
     * @param output - Ordered binary acknowledgments, possibly delivered together.
     * @param signal - Authority withdrawal or shutdown.
     */
    public async receive(
        input: Writable,
        output: AsyncIterable<unknown>,
        signal: AbortSignal,
    ): Promise<void> {
        let expected: NativeReceipt | null = NativeReceipt.Ready;
        for await (const raw of output) {
            if (!Buffer.isBuffer(raw)) {
                throw new Error('Invalid native write response');
            }
            for (const marker of raw) {
                if (marker !== NativeReceipt.Published) {
                    signal.throwIfAborted();
                }
                if (
                    marker === NativeReceipt.Conflict &&
                    (expected === NativeReceipt.Ready || expected === NativeReceipt.Published)
                ) {
                    throw new ConnectorUploadConflict(ConnectorFileDownloadFailure.Exists);
                }
                if (marker !== expected) {
                    throw new Error('Unexpected native write response');
                }
                if (marker === NativeReceipt.Ready) {
                    await this.#write(input, signal);
                    expected = NativeReceipt.Staged;
                } else if (marker === NativeReceipt.Staged) {
                    await this.source.commit();
                    signal.throwIfAborted();
                    input.end(Buffer.of(NativeReceipt.Commit));
                    expected = NativeReceipt.Published;
                } else {
                    expected = null;
                }
            }
        }
        if (expected !== null) {
            throw new Error('Native write did not confirm publication');
        }
    }

    async #write(input: Writable, signal: AbortSignal): Promise<void> {
        await this.source.open();
        let remaining: bigint = this.size;
        for await (const bytes of this.source.chunks) {
            signal.throwIfAborted();
            remaining -= BigInt(bytes.byteLength);
            if (remaining < 0n) {
                throw new Error('Excess file transfer data');
            }
            await new Promise<void>((resolve, reject): void => {
                input.write(bytes, (error?: Error | null): void => {
                    if (error) {
                        reject(error);
                    } else {
                        resolve();
                    }
                });
            });
        }
        if (remaining !== 0n) {
            throw new Error('Incomplete file transfer data');
        }
    }
}
