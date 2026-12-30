// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { constants, type Dirent, type BigIntStats, type Dir } from 'node:fs';
import {
    lstat,
    mkdir,
    open,
    opendir,
    rm,
    rename,
    chmod,
    link,
    unlink,
    stat,
    type FileHandle,
} from 'node:fs/promises';
import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { HostOperationError } from './HostOperationError.js';
import { HostFileIdentity } from './HostFileIdentity.js';
import { HostFileSnapshotCodec } from './HostFileSnapshotCodec.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';
import {
    HostFileKind,
    HostWorkspaceLimits,
    type HostFileRead,
    type HostFileSnapshot,
    type HostFileMetadata,
    type HostDirectoryEntry,
    type HostDirectoryPage,
} from './HostWorkspaceTypes.js';
import { ConnectorHostWriteMode } from 'nerva-connector-protocol/protocol/ConnectorHostArgumentChoices.js';

/** Bounded write metadata from the native file descriptor. */
interface HostWriteResult {
    readonly bytesWritten: number;
}

/** Whether a staged file takes a free name or the place of the file the writer has checked. */
export const HostPublication = {
    Create: 'create',
    Replace: 'replace',
} as const;

/** The two publications of a staged file. */
export type HostPublication = (typeof HostPublication)[keyof typeof HostPublication];

/** Portable host file operations use the user's existing OS permissions, without confined-root guarantees. */
export class HostFilesystem {
    /** Regular-file reads are bounded and preserve exact metadata; special files cannot block this operation. */
    public static async read(
        path: string,
        offset: bigint,
        maximum: number,
        snapshot?: HostFileSnapshot,
        signal?: AbortSignal,
    ): Promise<HostFileRead> {
        signal?.throwIfAborted();
        if (snapshot !== undefined) {
            HostFileSnapshotCodec.validate(snapshot);
        }
        const position: number = HostWorkspaceValidation.offset(offset);
        HostWorkspaceValidation.count(maximum, 1, HostWorkspaceLimits.chunkBytes);
        const handle: FileHandle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
            const metadata: BigIntStats = await handle.stat({ bigint: true });
            if (!metadata.isFile()) {
                throw this.#irregular(metadata, 'Host file reads require a regular file');
            }
            signal?.throwIfAborted();
            if (snapshot !== undefined) {
                HostFileSnapshotCodec.assert(metadata, snapshot);
            }
            const bytes: Buffer = Buffer.alloc(maximum);
            const result: Awaited<ReturnType<FileHandle['read']>> = await handle.read(
                bytes,
                0,
                maximum,
                position,
            );
            signal?.throwIfAborted();
            if (snapshot !== undefined) {
                HostFileSnapshotCodec.assert(await handle.stat({ bigint: true }), snapshot);
            }
            signal?.throwIfAborted();
            const nextOffset: bigint = offset + BigInt(result.bytesRead);
            return {
                offset,
                nextOffset,
                size: metadata.size,
                eof: nextOffset >= metadata.size,
                bytes: bytes.subarray(0, result.bytesRead),
            };
        } finally {
            await handle.close();
        }
    }

    /** Opens a new regular-file destination without overwriting a name reserved by another operation. */
    public static async openExclusive(path: string): Promise<FileHandle> {
        try {
            return await open(
                path,
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NONBLOCK,
                0o600,
            );
        } catch (cause: unknown) {
            if (this.#alreadyExists(cause)) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.AlreadyExists,
                    'Host file already exists before exclusive creation',
                    true,
                    { cause },
                );
            }
            throw cause;
        }
    }

    /** Writes distinguish exclusive creation, truncation, in-place updates and atomic OS append positioning. */
    public static async write(
        path: string,
        bytes: Buffer,
        mode: ConnectorHostWriteMode,
        offset: bigint,
    ): Promise<bigint> {
        const position: number = HostWorkspaceValidation.offset(offset);
        if (
            !Buffer.isBuffer(bytes) ||
            offset + BigInt(bytes.length) > BigInt(Number.MAX_SAFE_INTEGER) ||
            bytes.length > HostWorkspaceLimits.chunkBytes ||
            !Object.values(ConnectorHostWriteMode).includes(mode) ||
            (mode !== ConnectorHostWriteMode.Update && offset !== 0n)
        ) {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                'Host file writes take at most one chunk, and an offset only in update mode',
                true,
            );
        }
        const flags: number =
            mode === ConnectorHostWriteMode.Replace
                ? constants.O_WRONLY | constants.O_CREAT
                : mode === ConnectorHostWriteMode.Append
                  ? constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
                  : constants.O_WRONLY;
        const handle: FileHandle =
            mode === ConnectorHostWriteMode.Create
                ? await this.openExclusive(path)
                : await open(path, flags | constants.O_NONBLOCK, 0o600);
        try {
            if (!(await handle.stat()).isFile()) {
                throw new Error('Host file writes require a regular file');
            }
            if (mode === ConnectorHostWriteMode.Replace) {
                await handle.truncate(0);
            }
            const written: number = await this.writeRange(
                handle,
                bytes,
                mode === ConnectorHostWriteMode.Append ? null : position,
            );
            await handle.sync();
            return BigInt(written);
        } finally {
            await handle.close();
        }
    }

    /** Drain one borrowed range, including short writes, using the descriptor cursor when position is null. */
    public static async writeRange(
        handle: FileHandle,
        bytes: Uint8Array,
        position: number | null,
        signal?: AbortSignal,
    ): Promise<number> {
        let written: number = 0;
        while (written < bytes.length) {
            signal?.throwIfAborted();
            const result: HostWriteResult = await handle.write(
                bytes,
                written,
                bytes.length - written,
                position === null ? null : position + written,
            );
            if (result.bytesWritten === 0) {
                throw new Error('Host file write made no progress');
            }
            written += result.bytesWritten;
        }
        return written;
    }

    /**
     * A new file is published by a hard link, which never replaces, and its original name is then
     * removed. A replacement is one atomic rename, so readers see the old or the new file whole.
     * An optional staged writer verifies its opened data and renewed consent before either.
     */
    public static async publish(
        source: string,
        destination: string,
        publication: HostPublication = HostPublication.Create,
        beforeLink?: (file: FileHandle) => Promise<void>,
    ): Promise<void> {
        let published: boolean = false;
        try {
            const named: BigIntStats = await lstat(source, { bigint: true });
            if (!named.isFile()) {
                throw new Error('Host publication requires a regular non-symlink source');
            }
            const file: FileHandle = await open(
                source,
                constants.O_RDONLY |
                    constants.O_NONBLOCK |
                    (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW),
            );
            try {
                const opened: BigIntStats = await file.stat({ bigint: true });
                if (!opened.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) {
                    throw new Error('Host publication source changed before admission');
                }
                if (beforeLink !== undefined) {
                    await beforeLink(file);
                }
                if (publication === HostPublication.Replace) {
                    await rename(source, destination);
                    published = true;
                    const placed: BigIntStats = await lstat(destination, { bigint: true });
                    if (placed.dev !== opened.dev || placed.ino !== opened.ino) {
                        throw new Error('Host replacement identity changed');
                    }
                    return;
                }
                try {
                    await link(source, destination);
                } catch (caught: unknown) {
                    if (this.#alreadyExists(caught)) {
                        throw new HostOperationError(
                            ConnectorHostErrorCode.AlreadyExists,
                            'Host publication destination already exists',
                            true,
                            { cause: caught },
                        );
                    }
                    throw caught;
                }
                published = true;
                const installed: BigIntStats = await lstat(destination, { bigint: true });
                const current: BigIntStats = await lstat(source, { bigint: true });
                if (
                    !installed.isFile() ||
                    !current.isFile() ||
                    installed.dev !== opened.dev ||
                    installed.ino !== opened.ino ||
                    current.dev !== opened.dev ||
                    current.ino !== opened.ino
                ) {
                    throw new Error('Host publication source identity changed');
                }
                await unlink(source);
            } finally {
                await file.close();
            }
        } catch (caught: unknown) {
            if (published) {
                throw new Error(
                    'Host destination publication may have completed; original source cleanup is unconfirmed. Inspect both paths before any retry.',
                    { cause: caught },
                );
            }
            throw caught;
        }
    }

    /** OS-native rename can atomically replace an existing destination on the same filesystem; no copy/delete fallback is attempted. */
    public static async rename(source: string, destination: string): Promise<void> {
        await rename(source, destination);
    }

    /** POSIX permission bits are exact; Windows DACLs require a distinct native access-control operation. */
    public static async chmod(path: string, mode: number): Promise<void> {
        HostWorkspaceValidation.count(mode, 0, 0o7777);
        if (process.platform === 'win32') {
            throw new Error(
                'POSIX chmod is unsupported on Windows; Windows permissions require explicit DACL operations',
            );
        }
        await chmod(path, mode);
    }

    /** Link metadata remains explicit; paths resolve according to ordinary host filesystem semantics. */
    public static async stat(path: string, follow: boolean = false): Promise<HostFileMetadata> {
        if (typeof follow !== 'boolean') {
            throw new Error('Host stat requires explicit boolean link-following intent');
        }
        const metadata: BigIntStats = follow
            ? await stat(path, { bigint: true })
            : await lstat(path, { bigint: true });
        return {
            identity: HostFileIdentity.from(metadata),
            kind: this.#kind(metadata),
            size: metadata.size,
            modifiedAtNs: metadata.mtimeNs,
            mode: Number(metadata.mode & 0o7777n),
        };
    }

    /** Streaming enumeration retains at most the requested page, including on very large directories. */
    public static async list(
        path: string,
        offset: number,
        maximum: number,
        signal?: AbortSignal,
    ): Promise<HostDirectoryPage> {
        HostWorkspaceValidation.count(offset, 0, 1000000);
        HostWorkspaceValidation.count(maximum, 1, HostWorkspaceLimits.directoryEntries);
        const directory: Dir = await opendir(path);
        const entries: HostDirectoryEntry[] = [];
        try {
            let index: number = 0;
            while (true) {
                signal?.throwIfAborted();
                const entry: Dirent | null = await directory.read();
                if (entry === null) {
                    return { entries, nextOffset: null };
                }
                if (index >= offset) {
                    if (entries.length === maximum) {
                        return { entries, nextOffset: index };
                    }
                    entries.push({ name: entry.name, kind: this.#kind(entry) });
                }
                index += 1;
            }
        } finally {
            await directory.close();
        }
    }

    /** Recursive behavior is always explicit at the operation boundary. */
    public static async mkdir(path: string, recursive: boolean): Promise<void> {
        if (typeof recursive !== 'boolean') {
            throw new Error('Host directory creation requires an explicit recursive flag');
        }
        await mkdir(path, { recursive });
    }

    /**
     * Normal host removal preserves OS errors and requires explicit recursive intent.
     *
     * @remarks
     * The named path is examined before anything is removed, as `rm` itself does first. A path that cannot be
     * examined, such as one that does not exist, and a directory named without recursive intent are definitive
     * failures, because nothing was attempted. A failure once removal began keeps its uncertainty: a recursive
     * removal may have deleted part of the tree.
     */
    public static async remove(path: string, recursive: boolean): Promise<void> {
        if (typeof recursive !== 'boolean') {
            throw new HostOperationError(
                ConnectorHostErrorCode.InvalidRequest,
                'Host removal requires an explicit recursive flag',
                true,
            );
        }
        let named: BigIntStats;
        try {
            named = await lstat(path, { bigint: true });
        } catch (cause: unknown) {
            throw HostOperationError.before(cause, 'Host removal path could not be examined');
        }
        if (named.isDirectory() && !recursive) {
            throw new HostOperationError(
                ConnectorHostErrorCode.IsDirectory,
                'Host removal of a directory requires recursive true',
                true,
            );
        }
        await rm(path, { recursive, force: false, maxRetries: 0 });
    }

    static #irregular(metadata: BigIntStats, message: string): HostOperationError {
        return new HostOperationError(
            metadata.isDirectory()
                ? ConnectorHostErrorCode.IsDirectory
                : ConnectorHostErrorCode.Unsupported,
            message,
            true,
        );
    }

    static #alreadyExists(caught: unknown): boolean {
        return caught instanceof Error && 'code' in caught && caught.code === 'EEXIST';
    }

    static #kind(metadata: BigIntStats | Dirent): HostFileKind {
        return metadata.isSymbolicLink()
            ? HostFileKind.Symlink
            : metadata.isDirectory()
              ? HostFileKind.Directory
              : metadata.isFile()
                ? HostFileKind.File
                : HostFileKind.Other;
    }
}
