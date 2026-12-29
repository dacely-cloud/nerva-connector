// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
    ConnectorFileDownloadFailure,
    type ConnectorFileTransferWrite,
} from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    ConnectorUploadConflict,
    type ConnectorUploadSource,
} from '../runtime/ConnectorDownloadRead.js';
import { HostFileDigest } from './HostFileDigest.js';
import { HostFileIdentity } from './HostFileIdentity.js';
import { HostFileSnapshotCodec } from './HostFileSnapshotCodec.js';
import { HostFilesystem, HostPublication } from './HostFilesystem.js';
import { HostOperationError } from './HostOperationError.js';
import type { HostFileDigestResult, HostFileSnapshot } from './HostWorkspaceTypes.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';

/** The generation a replacement was approved against, with the owner and permissions its successor keeps. */
interface HostPresentFile {
    readonly snapshot: HostFileSnapshot;
    readonly mode: number;
    readonly uid: bigint;
    readonly gid: bigint;
}

/** A single approved host destination. No file or directory handle lives across the offer. */
export class HostFileReceive {
    /** The bits that run a program with the rights of the file's owner or group. */
    static readonly #identityBits: number = 0o6000;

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
            const present: HostPresentFile | null = await this.#present(destination, signal);
            signal.throwIfAborted();
            await this.#stage(
                join(base, '.nerva-connector-' + randomUUID()),
                destination,
                present,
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
        present: HostPresentFile | null,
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
            if (present !== null && process.platform !== 'win32') {
                await HostFileReceive.#keepAccess(output, present);
            }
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
                present === null ? HostPublication.Create : HostPublication.Replace,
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
                    if (present !== null) {
                        await this.#unchanged(destination, present.snapshot, signal);
                    }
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
                throw await this.#conflict(
                    destination,
                    ConnectorFileDownloadFailure.Exists,
                    signal,
                );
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

    /**
     * Compare the destination with the state the sender approved, before any byte is requested.
     *
     * @returns The generation to replace, or null for a new file
     */
    async #present(destination: string, signal: AbortSignal): Promise<HostPresentFile | null> {
        const entry: BigIntStats | null = await this.#entry(destination);
        if (this.write.replaces === undefined) {
            if (entry !== null) {
                throw await this.#conflict(
                    destination,
                    ConnectorFileDownloadFailure.Exists,
                    signal,
                );
            }
            return null;
        }
        if (!entry?.isFile()) {
            throw new ConnectorUploadConflict(ConnectorFileDownloadFailure.Changed);
        }
        const snapshot: HostFileSnapshot = {
            identity: HostFileIdentity.from(entry),
            modifiedAtNs: entry.mtimeNs,
            size: entry.size,
        };
        const { digest }: HostFileDigestResult = await HostFileDigest.read(
            destination,
            snapshot,
            signal,
        );
        if (digest !== this.write.replaces) {
            throw new ConnectorUploadConflict(
                digest === this.write.sha256
                    ? ConnectorFileDownloadFailure.Present
                    : ConnectorFileDownloadFailure.Changed,
            );
        }
        return {
            snapshot,
            mode: Number(entry.mode & 0o7777n),
            uid: entry.uid,
            gid: entry.gid,
        };
    }

    /**
     * Give the staged file the owner, group and permissions of the file it replaces.
     *
     * @remarks
     * The owner comes first because changing it clears the set-user-ID and set-group-ID bits. An
     * account that may not give files away keeps the owner it has. The new file then loses both
     * bits, so a program never starts running with the rights of somebody else.
     * Under another group it also grants that group no more than everybody has, because the former
     * permissions were meant for the former group.
     */
    static async #keepAccess(output: FileHandle, present: HostPresentFile): Promise<void> {
        let staged: BigIntStats = await output.stat({ bigint: true });
        if (staged.uid !== present.uid || staged.gid !== present.gid) {
            if (!(await this.#give(output, present.uid, present.gid))) {
                await this.#give(output, staged.uid, present.gid);
            }
            staged = await output.stat({ bigint: true });
        }
        if (staged.uid === present.uid && staged.gid === present.gid) {
            await output.chmod(present.mode);
            return;
        }
        const mode: number = present.mode & ~this.#identityBits;
        const others: number = (mode & 0o007) << 3;
        await output.chmod(staged.gid === present.gid ? mode : mode & (~0o070 | others));
    }

    /** @returns False when this account may not set that owner or group */
    static async #give(output: FileHandle, uid: bigint, gid: bigint): Promise<boolean> {
        try {
            await output.chown(Number(uid), Number(gid));
            return true;
        } catch (cause: unknown) {
            const code: ConnectorHostErrorCode = HostOperationError.code(cause);
            if (
                code !== ConnectorHostErrorCode.PermissionDenied &&
                code !== ConnectorHostErrorCode.Unsupported &&
                code !== ConnectorHostErrorCode.InvalidRequest
            ) {
                throw cause;
            }
            return false;
        }
    }

    /** The rename follows at once. A name that moved on since its digest is never replaced. */
    async #unchanged(
        destination: string,
        snapshot: HostFileSnapshot,
        signal: AbortSignal,
    ): Promise<void> {
        const entry: BigIntStats | null = await this.#entry(destination);
        if (
            !entry?.isFile() ||
            HostFileIdentity.from(entry) !== snapshot.identity ||
            entry.mtimeNs !== snapshot.modifiedAtNs ||
            entry.size !== snapshot.size
        ) {
            throw await this.#conflict(destination, ConnectorFileDownloadFailure.Changed, signal);
        }
    }

    /**
     * Tell a destination that already holds the approved contents from any other one.
     *
     * @remarks
     * A sender whose connection was lost after the release starts again. Only the contents can
     * tell it that the file had arrived, also after a restart of this program.
     */
    async #conflict(
        destination: string,
        reason: ConnectorFileDownloadFailure,
        signal: AbortSignal,
    ): Promise<ConnectorUploadConflict> {
        const entry: BigIntStats | null = await this.#entry(destination);
        if (!entry?.isFile() || entry.size !== BigInt(this.write.size)) {
            return new ConnectorUploadConflict(reason);
        }
        try {
            const { digest }: HostFileDigestResult = await HostFileDigest.read(
                destination,
                {
                    identity: HostFileIdentity.from(entry),
                    modifiedAtNs: entry.mtimeNs,
                    size: entry.size,
                },
                signal,
            );
            return new ConnectorUploadConflict(
                digest === this.write.sha256 ? ConnectorFileDownloadFailure.Present : reason,
            );
        } catch {
            // A file that is unreadable or still changing cannot be told apart: the conflict stands.
            signal.throwIfAborted();
            return new ConnectorUploadConflict(reason);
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
