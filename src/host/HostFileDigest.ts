// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, type Hash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { open, lstat, stat, type FileHandle } from 'node:fs/promises';
import { win32 } from 'node:path';
import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { HostOperationError } from './HostOperationError.js';
import { HostFileSnapshotCodec } from './HostFileSnapshotCodec.js';
import { HostFileIdentity } from './HostFileIdentity.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';
import type { ConnectorDownloadSink } from '../runtime/ConnectorDownloadRead.js';
import {
    HostFileDigestAlgorithm,
    HostWorkspaceLimits,
    type HostFileSnapshot,
    type HostFileDigestResult,
} from './HostWorkspaceTypes.js';

/** One bounded streaming digest reads one opened file generation and joins its I/O on cancellation. */
export class HostFileDigest {
    /** Capture the generation under the admitted read, before its subsequent transfer offer. */
    public static async capture(path: string): Promise<HostFileSnapshot> {
        let metadata: BigIntStats;
        try {
            metadata = await this.named(path);
        } catch (error: unknown) {
            if (error instanceof HostOperationError) {
                throw error;
            }
            throw new HostOperationError(
                HostOperationError.code(error),
                'The requested file is unavailable on this computer',
                true,
            );
        }
        if (!metadata.isFile()) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                'File transfers require a regular file',
                true,
            );
        }
        const snapshot: HostFileSnapshot = {
            identity: HostFileIdentity.from(metadata),
            modifiedAtNs: metadata.mtimeNs,
            size: metadata.size,
        };
        HostFileSnapshotCodec.validate(snapshot);
        HostFileSnapshotCodec.assert(metadata, snapshot);
        return Object.freeze(snapshot);
    }

    /**
     * Stream a regular file under the renewed read permit and verify its final length.
     *
     * @remarks
     * Both the open handle and the named file must match the snapshot before delivery
     * and at EOF. The sink hashes each chunk before the reader reuses its buffer.
     *
     * @param path - Approved host file name.
     * @param snapshot - File identity, modification time and size captured for this download.
     * @param sink - Consumer that waits for credit and hashes the transferred bytes.
     * @param signal - Cancels the read when transfer authority ends.
     */
    public static async stream(
        path: string,
        snapshot: HostFileSnapshot,
        sink: ConnectorDownloadSink,
        signal: AbortSignal,
    ): Promise<void> {
        HostFileSnapshotCodec.validate(snapshot);
        if (process.platform === 'win32') {
            HostFileSnapshotCodec.assert(await this.named(path), snapshot);
        }
        await this.#consume(path, snapshot, signal, sink);
    }

    /** Deadline exhaustion fails explicitly; it never returns the digest of a prefix as a complete-file hash. */
    public static async read(
        path: string,
        snapshot: HostFileSnapshot,
        signal?: AbortSignal,
    ): Promise<HostFileDigestResult> {
        HostFileSnapshotCodec.validate(snapshot);
        signal?.throwIfAborted();
        const stop: AbortController = new AbortController();
        const timer: NodeJS.Timeout = setTimeout(
            (): void => stop.abort(new Error('Host file digest deadline exceeded')),
            HostWorkspaceLimits.digestTimeoutMs,
        );
        timer.unref();
        const active: AbortSignal =
            signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]);
        try {
            const hash: Hash = createHash('sha256');
            await this.#consume(path, snapshot, active, hash);
            return {
                algorithm: HostFileDigestAlgorithm.Sha256,
                digest: hash.digest('hex'),
                size: snapshot.size,
                identity: snapshot.identity,
                modifiedAtNs: snapshot.modifiedAtNs,
            };
        } finally {
            clearTimeout(timer);
        }
    }

    static async #consume(
        path: string,
        snapshot: HostFileSnapshot,
        active: AbortSignal,
        sink: Hash | ConnectorDownloadSink,
    ): Promise<void> {
        active.throwIfAborted();
        const file: FileHandle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
            active.throwIfAborted();
            HostFileSnapshotCodec.assert(await file.stat({ bigint: true }), snapshot);
            if ('open' in sink) {
                HostFileSnapshotCodec.assert(await this.named(path), snapshot);
                await sink.open(snapshot.size);
            }
            await this.#pump(file, snapshot, active, sink);
            if ('open' in sink) {
                HostFileSnapshotCodec.assert(await this.named(path), snapshot);
                active.throwIfAborted();
            }
        } finally {
            await file.close();
        }
    }

    /**
     * Re-read the new file through the publisher's no-follow descriptor. The stream digest
     * authenticates bytes in transit, while this check also detects changes to named staging.
     */
    public static async verify(
        file: FileHandle,
        snapshot: HostFileSnapshot,
        sha256: string,
        signal: AbortSignal,
    ): Promise<void> {
        signal.throwIfAborted();
        HostFileSnapshotCodec.assert(await file.stat({ bigint: true }), snapshot);
        const hash: Hash = createHash('sha256');
        await this.#pump(file, snapshot, signal, hash);
        if (hash.digest('hex') !== sha256) {
            throw new Error('The staged host file changed before publication');
        }
    }

    static async #pump(
        file: FileHandle,
        snapshot: HostFileSnapshot,
        active: AbortSignal,
        sink: Hash | ConnectorDownloadSink,
    ): Promise<void> {
        const bytes: Buffer<ArrayBuffer> = Buffer.alloc(HostWorkspaceLimits.digestChunkBytes);
        let read: bigint = 0n;
        while (read < snapshot.size) {
            active.throwIfAborted();
            const remaining: bigint = snapshot.size - read;
            const maximum: number =
                remaining > BigInt(bytes.length) ? bytes.length : Number(remaining);
            const result: Awaited<ReturnType<FileHandle['read']>> = await file.read(
                bytes,
                0,
                maximum,
                null,
            );
            active.throwIfAborted();
            if (result.bytesRead === 0) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.SnapshotChanged,
                    'Host file snapshot changed before complete digest',
                    true,
                );
            }
            const data: Buffer<ArrayBuffer> = bytes.subarray(0, result.bytesRead);
            if ('open' in sink) {
                await sink.write(data);
            } else {
                sink.update(data);
            }
            read += BigInt(result.bytesRead);
        }
        if ('open' in sink && (await file.read(bytes, 0, 1, null)).bytesRead !== 0) {
            throw new HostOperationError(
                ConnectorHostErrorCode.SnapshotChanged,
                'The file extends beyond the reported size',
                true,
            );
        }
        const after: BigIntStats = await file.stat({ bigint: true });
        active.throwIfAborted();
        HostFileSnapshotCodec.assert(after, snapshot);
    }

    /** Check each Windows component without following junctions to a remote target. */
    public static async named(path: string): Promise<BigIntStats> {
        if (process.platform !== 'win32') {
            return await stat(path, { bigint: true });
        }
        HostWorkspaceValidation.windowsDownload(path);
        let current: string = win32.parse(path).root;
        for (const part of path.slice(current.length).split(win32.sep)) {
            current = win32.join(current, part);
            const entry: BigIntStats = await lstat(current, { bigint: true });
            if (entry.isSymbolicLink()) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.InvalidRequest,
                    'Select the file on its Windows drive directly instead of a link',
                    true,
                );
            }
            if (current === path) {
                return entry;
            }
        }
        throw new HostOperationError(
            ConnectorHostErrorCode.InvalidRequest,
            'The Windows file path is unavailable',
            true,
        );
    }
}
