// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { BigIntStats } from 'node:fs';
import { constants } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';

/** Local account databases that define Linux users and groups. */
export interface LinuxAccountFiles {
    readonly passwd: string;
    readonly group: string;
}

/** One private-group decision and the identity of the account databases it was read from. */
interface LinuxPrivateGroupDecision {
    readonly identity: string;
    readonly uid: bigint;
    readonly gid: bigint;
    readonly owned: boolean;
}

/**
 * Recognizes a Linux user private group, so a folder that only its owner can change stays trusted
 * while it is group-writable.
 *
 * @remarks
 * Debian, Ubuntu and their derivatives give each account a same-named primary group and a 002
 * umask, so folders such as `~/.local` and `~/.local/share` are often mode 775. Write access through
 * that group reaches nobody but the owner. A group qualifies only when it is the account's primary
 * group, its single local `/etc/group` entry carries one of the account's names and lists no other
 * member, and no other local account uses it as a primary group. Compatibility (`+`/`-`) entries,
 * malformed entries and oversized databases refuse the decision. Accounts that exist only in a
 * network directory are not enumerated, so their groups are refused unless they are defined locally.
 * World-writable folders are never trusted. A decision is reused while both databases keep their
 * identity, size and timestamps.
 */
export class LinuxPrivateGroup {
    static readonly #maximumBytes: number = 4194304;
    static readonly #numeric: RegExp = /^[0-9]{1,10}$/u;
    static readonly #system: LinuxPrivateGroup = new LinuxPrivateGroup({
        passwd: '/etc/passwd',
        group: '/etc/group',
    });

    #decision: LinuxPrivateGroupDecision | null = null;

    /** Account databases this instance reads; release scripts load it directly, so no parameter property. */
    public readonly files: LinuxAccountFiles;

    /** Reads the given account databases instead of the system's. */
    public constructor(files: LinuxAccountFiles) {
        this.files = files;
    }

    /** Whether group write access on this directory reaches only the calling Linux account. */
    public static async writable(status: BigIntStats): Promise<boolean> {
        if (
            process.platform !== 'linux' ||
            process.getuid === undefined ||
            process.getgid === undefined
        ) {
            return false;
        }
        return await LinuxPrivateGroup.#system.trusts(
            status,
            BigInt(process.getuid()),
            BigInt(process.getgid()),
        );
    }

    /** A folder owned by `uid`, in its primary group `gid`, and closed to other users. */
    public async trusts(status: BigIntStats, uid: bigint, gid: bigint): Promise<boolean> {
        return (
            status.isDirectory() &&
            (status.mode & 0o002n) === 0n &&
            status.uid === uid &&
            status.gid === gid &&
            (await this.owns(uid, gid))
        );
    }

    /** Whether `gid` is the private primary group of account `uid` in the local account databases. */
    public async owns(uid: bigint, gid: bigint): Promise<boolean> {
        const identity: string | null = await this.#identity();
        if (identity === null) {
            return false;
        }
        if (
            this.#decision !== null &&
            this.#decision.identity === identity &&
            this.#decision.uid === uid &&
            this.#decision.gid === gid
        ) {
            return this.#decision.owned;
        }
        const passwd: string | null = await LinuxPrivateGroup.#read(this.files.passwd);
        const group: string | null = await LinuxPrivateGroup.#read(this.files.group);
        const owned: boolean =
            passwd !== null && group !== null && LinuxPrivateGroup.#decide(passwd, group, uid, gid);
        this.#decision = { identity, uid, gid, owned };
        return owned;
    }

    /** Applies the private-group rules to the text of both account databases. */
    static #decide(passwd: string, group: string, uid: bigint, gid: bigint): boolean {
        const names: Set<string> = new Set();
        for (const fields of LinuxPrivateGroup.#entries(passwd)) {
            const entryUid: bigint | null = LinuxPrivateGroup.#id(fields[2]);
            const entryGid: bigint | null = LinuxPrivateGroup.#id(fields[3]);
            if (fields.length !== 7 || entryUid === null || entryGid === null) {
                return false;
            }
            if (entryUid === uid) {
                if (entryGid !== gid) {
                    return false;
                }
                names.add(fields[0] ?? '');
            } else if (entryGid === gid) {
                return false;
            }
        }
        if (names.size === 0 || names.has('')) {
            return false;
        }
        let matches: number = 0;
        for (const fields of LinuxPrivateGroup.#entries(group)) {
            const entryGid: bigint | null = LinuxPrivateGroup.#id(fields[2]);
            if (fields.length !== 4 || entryGid === null) {
                return false;
            }
            if (entryGid !== gid) {
                continue;
            }
            matches++;
            if (
                !names.has(fields[0] ?? '') ||
                (fields[3] ?? '')
                    .split(',')
                    .some((member: string): boolean => member !== '' && !names.has(member))
            ) {
                return false;
            }
        }
        return matches === 1;
    }

    /** Colon-separated entries; a compatibility entry yields one empty entry that no rule accepts. */
    static *#entries(text: string): Generator<readonly string[], void, undefined> {
        for (const line of text.split('\n')) {
            if (line.length === 0 || line.startsWith('#')) {
                continue;
            }
            yield line.startsWith('+') || line.startsWith('-') ? [] : line.split(':');
        }
    }

    /** A decimal account id of at most ten digits, or null for any other field. */
    static #id(field: string | undefined): bigint | null {
        return field !== undefined && LinuxPrivateGroup.#numeric.test(field) ? BigInt(field) : null;
    }

    /** Device, inode, size and both timestamps of each database, or null when one is unusable. */
    async #identity(): Promise<string | null> {
        try {
            const passwd: BigIntStats = await stat(this.files.passwd, { bigint: true });
            const group: BigIntStats = await stat(this.files.group, { bigint: true });
            if (!passwd.isFile() || !group.isFile()) {
                return null;
            }
            return [passwd, group]
                .map((status: BigIntStats): string =>
                    [status.dev, status.ino, status.size, status.mtimeNs, status.ctimeNs].join(':'),
                )
                .join('/');
        } catch (caught: unknown) {
            return LinuxPrivateGroup.#unusable(caught);
        }
    }

    /** A bounded UTF-8 read of one regular account database, or null when it is unusable. */
    static async #read(path: string): Promise<string | null> {
        let handle: FileHandle;
        try {
            handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        } catch (caught: unknown) {
            return LinuxPrivateGroup.#unusable(caught);
        }
        try {
            const status: BigIntStats = await handle.stat({ bigint: true });
            if (!status.isFile() || status.size > BigInt(LinuxPrivateGroup.#maximumBytes)) {
                return null;
            }
            const bytes: Buffer = Buffer.alloc(Number(status.size) + 1);
            let total: number = 0;
            while (total < bytes.length) {
                const result: Awaited<ReturnType<FileHandle['read']>> = await handle.read(
                    bytes,
                    total,
                    bytes.length - total,
                    null,
                );
                if (result.bytesRead === 0) {
                    break;
                }
                total += result.bytesRead;
            }
            if (BigInt(total) !== status.size) {
                return null;
            }
            const text: string = bytes.subarray(0, total).toString('utf8');
            return text.isWellFormed() && !text.includes('\uFFFD') ? text : null;
        } catch (caught: unknown) {
            return LinuxPrivateGroup.#unusable(caught);
        } finally {
            await handle.close();
        }
    }

    /**
     * A database the operating system cannot provide leaves the folder untrusted.
     *
     * @remarks
     * Only file system errors, which carry a `code`, become an untrusted result; the caller then
     * reports its usual ancestry refusal. Programming errors propagate.
     */
    static #unusable(caught: unknown): null {
        if (caught instanceof Error && 'code' in caught && typeof caught.code === 'string') {
            return null;
        }
        throw caught;
    }
}
