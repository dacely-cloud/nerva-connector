// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ConnectorFileTransferWrite } from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    ConnectorUploadConflict,
    type ConnectorUploadSource,
} from '../runtime/ConnectorDownloadRead.js';
import { HostFileDigest } from './HostFileDigest.js';
import { HostFileIdentity } from './HostFileIdentity.js';
import { HostFileSnapshotCodec } from './HostFileSnapshotCodec.js';
import { HostFilesystem } from './HostFilesystem.js';
import { HostOperationError } from './HostOperationError.js';
import type { HostFileSnapshot } from './HostWorkspaceTypes.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';

/** A single approved host destination. No file or directory handle lives across the offer. */
export class HostFileReceive {
    private constructor(
        private readonly path: string,
        private readonly parent: BigIntStats,
        private readonly write: ConnectorFileTransferWrite,
    ) {}

    /** Bind the existing parent directory while the original FileWrite grant is active. */
    public static async prepare(
        path: string,
        write: ConnectorFileTransferWrite,
    ): Promise<HostFileReceive> {
        if (process.platform === 'win32') {
            HostWorkspaceValidation.windowsDownload(path);
        }
        try {
            const parent: BigIntStats = await HostFileDigest.named(dirname(path));
            if (!parent.isDirectory()) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.NotDirectory,
                    'The destination parent must be a directory',
                    true,
                );
            }
            return new HostFileReceive(path, parent, write);
        } catch (cause: unknown) {
            throw HostOperationError.before(cause, 'The destination directory is unavailable');
        }
    }

    /** Stage privately beside the selected name and publish only after verified sender commitment. */
    public async receive(source: ConnectorUploadSource, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        const directory: string = dirname(this.path);
        const handle: FileHandle | null =
            process.platform === 'win32'
                ? null
                : await open(
                      directory,
                      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK,
                  );
        try {
            if (handle !== null) {
                this.#check(await handle.stat({ bigint: true }));
            }
            this.#check(await HostFileDigest.named(directory));
            const base: string =
                process.platform === 'linux' && handle !== null
                    ? '/proc/self/fd/' + handle.fd.toString()
                    : directory;
            const destination: string = join(base, basename(this.path));
            if ((await this.#entry(destination)) !== null) {
                throw new ConnectorUploadConflict();
            }
            signal.throwIfAborted();
            await this.#stage(
                join(base, '.nerva-connector-' + randomUUID()),
                destination,
                source,
                signal,
            );
            await handle?.sync();
        } finally {
            await handle?.close();
        }
    }

    async #stage(
        path: string,
        destination: string,
        source: ConnectorUploadSource,
        signal: AbortSignal,
    ): Promise<void> {
        const output: FileHandle = await HostFilesystem.openExclusive(path);
        let linking: boolean = false;
        let published: boolean = false;
        try {
            signal.throwIfAborted();
            await source.open();
            for await (const bytes of source.chunks) {
                await HostFilesystem.writeRange(output, bytes, null, signal);
            }
            signal.throwIfAborted();
            const info: BigIntStats = await output.stat({ bigint: true });
            if (info.nlink !== 1n) {
                throw new Error('The private host staging file was linked or removed');
            }
            const snapshot: HostFileSnapshot = {
                identity: HostFileIdentity.from(info),
                modifiedAtNs: info.mtimeNs,
                size: BigInt(this.write.size),
            };
            await HostFilesystem.publish(
                path,
                destination,
                async (file: FileHandle): Promise<void> => {
                    const checks: readonly Promise<void>[] = [
                        output.sync(),
                        HostFileDigest.verify(file, snapshot, this.write.sha256, signal),
                    ];
                    try {
                        await Promise.all(checks);
                    } catch (cause: unknown) {
                        await Promise.allSettled(checks);
                        throw cause;
                    }
                    this.#check(await HostFileDigest.named(dirname(this.path)));
                    await source.commit();
                    this.#check(await HostFileDigest.named(dirname(this.path)));
                    HostFileSnapshotCodec.assert(await lstat(path, { bigint: true }), snapshot);
                    signal.throwIfAborted();
                    linking = true;
                },
            );
            published = true;
        } catch (cause: unknown) {
            if (
                linking &&
                cause instanceof HostOperationError &&
                cause.definitive &&
                cause.code === ConnectorHostErrorCode.AlreadyExists
            ) {
                throw new ConnectorUploadConflict();
            }
            throw cause;
        } finally {
            try {
                if (!published) {
                    const original: BigIntStats = await output.stat({ bigint: true });
                    const entry: BigIntStats | null = await this.#entry(path);
                    if (
                        entry?.isFile() &&
                        entry.dev === original.dev &&
                        entry.ino === original.ino
                    ) {
                        await unlink(path);
                    }
                }
            } finally {
                await output.close();
            }
        }
    }

    #check(current: BigIntStats): void {
        if (
            !current.isDirectory() ||
            current.dev !== this.parent.dev ||
            current.ino !== this.parent.ino ||
            current.birthtimeNs !== this.parent.birthtimeNs
        ) {
            throw new Error('The host destination directory changed');
        }
    }

    async #entry(path: string): Promise<BigIntStats | null> {
        try {
            return await lstat(path, { bigint: true });
        } catch (cause: unknown) {
            if (HostOperationError.code(cause) === ConnectorHostErrorCode.NotFound) {
                return null;
            }
            throw cause;
        }
    }
}
