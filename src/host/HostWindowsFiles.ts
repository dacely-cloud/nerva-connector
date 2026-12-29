// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { ConnectorHostErrorCode } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { HostOperationError } from './HostOperationError.js';

/** Windows file targets exclude the OS installation tree, including all its system directories. */
export class HostWindowsFiles {
    readonly #roots: readonly string[];
    readonly #canonical: (path: string) => Promise<string>;

    /** Use the desktop process's Windows directories, independent of any requested command environment. */
    public constructor(
        directories: readonly (string | undefined)[],
        canonical: (path: string) => Promise<string> = realpath,
    ) {
        this.#canonical = canonical;
        const roots: Set<string> = new Set();
        for (const path of directories) {
            if (path && win32.isAbsolute(path) && win32.dirname(path) !== path) {
                roots.add(HostWindowsFiles.#key(path));
            }
        }
        this.#roots = [...roots];
    }

    /** Windows returns both ordinary and extended drive names for the same file. */
    static #key(path: string): string {
        return win32
            .resolve(path)
            .replace(/^\\\\[?.]\\(?=[a-z]:\\)/iu, '')
            .toLowerCase();
    }

    #check(path: string): void {
        const key: string = HostWindowsFiles.#key(path);
        for (const root of this.#roots) {
            if (key === root || key.startsWith(root + win32.sep)) {
                throw new HostOperationError(
                    ConnectorHostErrorCode.PermissionDenied,
                    'Choose a file or folder outside the Windows installation directory.',
                    true,
                );
            }
        }
    }

    /** Check both names of a move before either is changed. Never cache a user-selected path. */
    public async check(path: string, destination: string | null = null): Promise<void> {
        if (this.#roots.length === 0) {
            throw new HostOperationError(
                ConnectorHostErrorCode.Unsupported,
                'The Windows installation directory is unavailable.',
                true,
            );
        }
        this.#check(path);
        if (destination === null) {
            await this.#existing(path);
        } else {
            this.#check(destination);
            await Promise.all([this.#existing(path), this.#existing(destination)]);
        }
    }

    /** A new file or directory may have a parent reached through a junction. */
    async #existing(path: string): Promise<void> {
        let current: string = path;
        for (;;) {
            try {
                const resolved: string = await this.#canonical(current);
                if (resolved !== current) {
                    this.#check(resolved);
                }
                return;
            } catch (cause: unknown) {
                const parent: string = win32.dirname(current);
                if (
                    parent === current ||
                    HostOperationError.code(cause) !== ConnectorHostErrorCode.NotFound
                ) {
                    throw HostOperationError.before(
                        cause,
                        'Could not resolve the Windows file target.',
                    );
                }
                current = parent;
            }
        }
    }
}

/** Only Windows host file operations consult these locally supplied system locations. */
export const windowsFiles: HostWindowsFiles | null =
    process.platform === 'win32'
        ? new HostWindowsFiles([process.env['SystemRoot'], process.env['windir']])
        : null;
