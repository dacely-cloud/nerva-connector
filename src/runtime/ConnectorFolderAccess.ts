// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import {
    ConnectorHostTool,
    ConnectorHostErrorCode,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    HostOperation,
    type HostWorkspaceAccess,
    type HostFileSnapshot,
} from '../host/HostWorkspaceTypes.js';
import { HostFileSnapshotCodec } from '../host/HostFileSnapshotCodec.js';
import { HostFolderDenied } from '../host/HostFolderDenied.js';
import { HostOperationError } from '../host/HostOperationError.js';
import { ConnectorSetupCodec } from './ConnectorSetupCodec.js';

/** An explicit folder rule refused the path. Unexpected failures must still abort the operation. */
class UnapprovedPath extends Error {}

/** The first record is always the task directory. Identities never leave the local grant. */
export interface ApprovedFolder {
    /** Canonical absolute directory selected at approval. */
    readonly path: string;
    /** Whether the user allowed changes under this directory. */
    readonly writable: boolean;
    /** Local device, inode and birth time used to detect directory replacement. */
    readonly identity: string;
}
/** User actions for creating a folder grant or changing its shared directories. */
export const FolderOperation = {
    Start: 'start',
    Read: 'read',
    Write: 'write',
    Remove: 'remove',
} as const;
/** One action submitted by the local folder review. */
export type FolderOperation = (typeof FolderOperation)[keyof typeof FolderOperation];
/** An edit to the set of directories reviewed by the user. */
export interface FolderChange {
    /** Requested change to the folder grant. */
    readonly operation: FolderOperation;
    /** Absolute directory to which the change applies. */
    readonly path: string;
    /** Revision displayed when the user reviewed the grant. */
    readonly revision: string;
}

/** A folder approval advertises only file tools. There is no process, desktop, MCP or network authority. */
export class ConnectorFolderAccess {
    /** File operations advertised for folder access, subject to each directory's permissions. */
    public static readonly tools: readonly ConnectorHostTool[] = Object.freeze([
        ConnectorHostTool.FileRead,
        ConnectorHostTool.FileStat,
        ConnectorHostTool.FileDigest,
        ConnectorHostTool.DirectoryList,
        ConnectorHostTool.FileWrite,
        ConnectorHostTool.DirectoryCreate,
        ConnectorHostTool.FilePublish,
        ConnectorHostTool.FileRename,
    ]);
    static readonly #reads: ReadonlySet<HostOperation> = new Set([
        HostOperation.Read,
        HostOperation.Stat,
        HostOperation.List,
        HostOperation.Digest,
    ]);
    static readonly #writes: ReadonlySet<HostOperation> = new Set([
        HostOperation.Write,
        HostOperation.Mkdir,
        HostOperation.Publish,
        HostOperation.Rename,
    ]);

    /** Decode without touching the filesystem so a missing drive never prevents revocation. */
    public static decode(raw: unknown, directory: string): readonly ApprovedFolder[] {
        const roots: ApprovedFolder[] = [];
        for (const item of Boundary.array(raw, 9)) {
            const value: Readonly<Record<string, unknown>> = Boundary.record(item, [
                'path',
                'writable',
                'identity',
            ]);
            const path: unknown = value['path'];
            const identity: unknown = value['identity'];
            if (
                typeof path !== 'string' ||
                ConnectorSetupCodec.tasksDirectory(path) !== path ||
                typeof identity !== 'string' ||
                !/^-?\d+:\d+:-?\d+$/u.test(identity)
            ) {
                throw new Error('Invalid folder approval');
            }
            for (const other of roots) {
                ConnectorSetupCodec.distinct(path, other.path);
            }
            roots.push(
                Object.freeze({ path, writable: Boundary.boolean(value['writable']), identity }),
            );
        }
        if (
            roots[0]?.path !== directory ||
            !roots[0].writable ||
            Buffer.byteLength(JSON.stringify(roots)) > 5120
        ) {
            throw new Error('Invalid task folder or permission size');
        }
        return Object.freeze(roots);
    }

    static #id(info: BigIntStats): string {
        return [info.dev, info.ino, info.birthtimeNs].join(':');
    }

    /** Retain the original identities on edits. Never silently reapprove a replaced directory. */
    public static async change(
        directory: string,
        privateDirectory: string,
        current: readonly ApprovedFolder[] | undefined,
        change: FolderChange,
    ): Promise<readonly ApprovedFolder[]> {
        const { operation, path }: FolderChange = change;
        const start: boolean = operation === FolderOperation.Start;
        if (start !== (current === undefined) || start !== (path === directory)) {
            throw new Error('Review the current folder approval again');
        }
        const roots: ApprovedFolder[] = [...(current ?? [])];
        const index: number = roots.findIndex(
            (root: ApprovedFolder): boolean => root.path === path,
        );
        if (operation === FolderOperation.Remove) {
            if (index < 1) {
                throw new Error('Folder no longer shared');
            }
            roots.splice(index, 1);
        } else {
            ConnectorSetupCodec.distinct(path, privateDirectory);
            this.#segments(path);
            const info: BigIntStats = await lstat(path, { bigint: true });
            if (!info.isDirectory() || info.ino === 0n || (await realpath(path)) !== path) {
                throw new Error('Choose an existing local directory without links');
            }
            const identity: string = this.#id(info);
            if (index >= 0 && roots[index]?.identity !== identity) {
                throw new Error('Folder changed during review');
            }
            roots[index < 0 ? roots.length : index] = {
                path,
                identity,
                writable: operation !== FolderOperation.Read,
            };
        }
        return this.decode(roots, directory);
    }

    static #segments(path: string): void {
        if (
            process.platform === 'win32' &&
            (!/^[a-z]:\\/iu.test(path) || path.slice(2).includes(':'))
        ) {
            throw new UnapprovedPath('Choose a local path');
        }
        for (const segment of path.split(sep)) {
            if (
                /^\.nerva-connector/iu.test(segment) ||
                (process.platform === 'win32' &&
                    (/[. ]$/u.test(segment) ||
                        /^(?:aux|con|nul|prn|com\d|lpt\d)(?:\.|$)/iu.test(segment)))
            ) {
                throw new UnapprovedPath('Reserved path');
            }
        }
    }

    /**
     * Check the original approved directory and each existing component on both sides of a move.
     *
     * @param roots - Locally retained approvals for this job.
     * @param access - Operation and paths about to be used.
     * @param snapshot - Expected source file identity, modification time and size for a download.
     */
    public static async authorize(
        roots: readonly ApprovedFolder[],
        access: HostWorkspaceAccess,
        snapshot?: HostFileSnapshot,
    ): Promise<void> {
        try {
            const write: boolean = this.#writes.has(access.operation);
            if (!access.path || (!write && !this.#reads.has(access.operation))) {
                throw new Error('Not a folder operation');
            }
            const root: ApprovedFolder | undefined = roots.find(
                (entry: ApprovedFolder): boolean =>
                    access.path === entry.path ||
                    access.path?.startsWith(entry.path + sep) === true,
            );
            if (!root || (write && !root.writable)) {
                throw new UnapprovedPath('Folder not approved for this operation');
            }
            const info: BigIntStats = await lstat(root.path, { bigint: true });
            if (
                !info.isDirectory() ||
                this.#id(info) !== root.identity ||
                (await realpath(root.path)) !== root.path
            ) {
                throw new UnapprovedPath('Folder changed');
            }
            for (const path of [access.path, access.destinationPath]) {
                if (path === null || (!write && path === root.path)) {
                    continue;
                }
                if (!path.startsWith(root.path + sep)) {
                    throw new UnapprovedPath('Cannot move across folder grants');
                }
                this.#segments(path);
                let next: string = root.path;
                for (const part of path.slice(root.path.length + 1).split(sep)) {
                    if (!part || part === '.' || part === '..') {
                        throw new UnapprovedPath('Invalid path');
                    }
                    next = join(next, part);
                    let entry: BigIntStats;
                    try {
                        entry = await lstat(next, { bigint: true });
                    } catch (error: unknown) {
                        if (
                            !(error instanceof Error) ||
                            !('code' in error) ||
                            error.code !== 'ENOENT'
                        ) {
                            throw error;
                        }
                        if (write) {
                            break;
                        }
                        throw new HostOperationError(
                            ConnectorHostErrorCode.NotFound,
                            'The approved folder holds no entry with this name',
                            true,
                            { cause: error },
                        );
                    }
                    if (
                        entry.dev !== info.dev ||
                        (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1n)) ||
                        (await realpath(next)) !== next
                    ) {
                        throw new UnapprovedPath('Linked or special path');
                    }
                    if (snapshot !== undefined && next === access.path) {
                        HostFileSnapshotCodec.assert(entry, snapshot);
                    }
                }
            }
        } catch (cause: unknown) {
            if (
                cause instanceof HostOperationError &&
                cause.code === ConnectorHostErrorCode.NotFound
            ) {
                throw cause;
            }
            const Failure: typeof HostOperationError =
                cause instanceof UnapprovedPath || HostFolderDenied.pathCode(cause) !== null
                    ? HostFolderDenied
                    : HostOperationError;
            throw new Failure(
                ConnectorHostErrorCode.AdmissionDenied,
                'This operation requires an approved local folder and the corresponding file permission.',
                true,
                { cause },
            );
        }
    }
}
