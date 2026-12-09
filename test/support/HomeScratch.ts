// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { randomBytes } from 'node:crypto';
import type { BigIntStats, Dirent } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';

/**
 * Private scratch folders for tests that need a home-rooted ancestry with no world-writable
 * directory in it.
 *
 * @remarks
 * Folders live below one per-repository parent, `~/.nerva-test/nerva-connector`, whose two levels
 * are created with mode 0700 where the platform has POSIX modes. Protected-file and key ancestry
 * checks therefore still pass, while the home folder itself stays clean. Each folder is named
 * `<name>-<pid>-<suffix>` after the process that owns it. Every creation first sweeps sibling
 * folders whose owner process no longer exists, so a run that was killed, timed out or crashed is
 * cleaned up by the next run. A folder whose owner is alive is never touched, entries that do not
 * carry an owner are ignored, and the parent itself is never cleared. On Linux, a dead owner's
 * folder that still has a mount below it is left in place, because a recursive removal would
 * cross into the mounted filesystem; macOS and Windows expose no such mount table, so the guard
 * covers Linux only. The parent is resolved once when this module loads, so a test that
 * points `HOME` at one of these folders does not move later folders. Callers keep removing their
 * own folder on dispose or in `finally`.
 */
export class HomeScratch {
    static readonly #NAME: RegExp = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
    static readonly #OWNED: RegExp = /^[a-z0-9-]+-(?<pid>[1-9][0-9]{0,8})-[A-Za-z0-9]+$/u;
    static readonly #MOUNT_ESCAPE: RegExp = /\\([0-7]{3})/gu;

    /** Per-repository parent below the home folder, created private on first use. */
    public static readonly parent: string = join(homedir(), '.nerva-test', 'nerva-connector');

    /** Creates a private `<name>-<pid>-XXXXXX` folder below {@link HomeScratch.parent}. */
    public static async create(name: string): Promise<string> {
        return await mkdtemp(await HomeScratch.#prefix(name));
    }

    /**
     * Returns a fresh, not yet created `<name>-<pid>-<suffix>` path below
     * {@link HomeScratch.parent} for a creator whose own code must make the directory.
     */
    public static async path(name: string): Promise<string> {
        return (await HomeScratch.#prefix(name)) + randomBytes(8).toString('hex');
    }

    /** Prepares the parent, sweeps folders of exited owners and returns `<parent>/<name>-<pid>-`. */
    static async #prefix(name: string): Promise<string> {
        if (!HomeScratch.#NAME.test(name)) {
            throw new Error('Home scratch names are lowercase hyphenated words: ' + name);
        }
        await HomeScratch.#prepare();
        await HomeScratch.#sweep();
        return join(HomeScratch.parent, name + '-' + String(process.pid) + '-');
    }

    /**
     * Both parent levels must be real directories; with POSIX ids they must also be owned by this
     * user and private to it.
     */
    static async #prepare(): Promise<void> {
        const user: number | undefined = process.getuid?.();
        for (const directory of [dirname(HomeScratch.parent), HomeScratch.parent]) {
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const status: BigIntStats = await lstat(directory, { bigint: true });
            if (!status.isDirectory() || (user !== undefined && status.uid !== BigInt(user))) {
                throw new Error('Home scratch parent is not a directory owned by this user');
            }
            if (user !== undefined && (status.mode & 0o777n) !== 0o700n) {
                await chmod(directory, 0o700);
            }
        }
    }

    /** Removes sibling folders whose owner has exited, skipping any that still contain a mount. */
    static async #sweep(): Promise<void> {
        const exited: string[] = [];
        const entries: readonly Dirent[] = await readdir(HomeScratch.parent, {
            withFileTypes: true,
        });
        for (const entry of entries) {
            const owner: string | undefined = HomeScratch.#OWNED.exec(entry.name)?.groups?.['pid'];
            if (owner !== undefined && entry.isDirectory() && !HomeScratch.#alive(Number(owner))) {
                exited.push(join(HomeScratch.parent, entry.name));
            }
        }
        if (exited.length === 0) {
            return;
        }
        const mounts: readonly string[] = await HomeScratch.#mounts();
        for (const folder of exited) {
            if (
                !mounts.some(
                    (mount: string): boolean => mount === folder || mount.startsWith(folder + sep),
                )
            ) {
                await HomeScratch.#remove(folder);
            }
        }
    }

    /** Signal 0 only probes existence; `EPERM` still proves a live process owned by another user. */
    static #alive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error: unknown) {
            const code: unknown = error instanceof Error && 'code' in error ? error.code : null;
            if (code === 'ESRCH') {
                return false;
            }
            if (code === 'EPERM') {
                return true;
            }
            throw error;
        }
    }

    /**
     * Mount points from the Linux kernel's table, with its octal escapes for spaces and tabs
     * decoded.
     *
     * @remarks
     * Only a missing table, as on macOS and Windows, yields no mount points; any other read
     * failure propagates.
     */
    static async #mounts(): Promise<readonly string[]> {
        let table: string;
        try {
            table = await readFile('/proc/self/mountinfo', 'utf8');
        } catch (error: unknown) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                return [];
            }
            throw error;
        }
        return table
            .split('\n')
            .filter((line: string): boolean => line.length > 0)
            .map((line: string): string =>
                (line.split(' ')[4] ?? '').replace(
                    HomeScratch.#MOUNT_ESCAPE,
                    (_escape: string, code: string): string =>
                        String.fromCharCode(Number.parseInt(code, 8)),
                ),
            );
    }

    /**
     * Removes one exited owner's folder.
     *
     * @remarks
     * Several runs may sweep the same folder at once. A removal that fails only because another
     * sweeper already deleted the folder is complete; any other failure names the folder.
     */
    static async #remove(folder: string): Promise<void> {
        try {
            await rm(folder, { recursive: true, force: true, maxRetries: 3 });
        } catch (error: unknown) {
            if (await HomeScratch.#present(folder)) {
                throw new Error('Cannot remove the scratch folder of an exited run: ' + folder, {
                    cause: error,
                });
            }
        }
    }

    /** Only a missing path counts as absent; other lookup failures propagate. */
    static async #present(path: string): Promise<boolean> {
        try {
            await lstat(path);
            return true;
        } catch (error: unknown) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                return false;
            }
            throw error;
        }
    }
}
