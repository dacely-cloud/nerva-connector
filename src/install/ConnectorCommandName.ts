// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The command a person types to run this connector, as named in help and guidance text.
 *
 * @remarks
 * The Linux desktop installer adds a `connector` command to `~/.local/bin`, so guidance printed by a program in that
 * installation names `connector`. Every other installation is run as `nexa connector`. The installation marker beside
 * the running program decides, and is read once per process.
 */
export class ConnectorCommandName {
    /** The marker the Linux desktop installer writes beside its programs. */
    static readonly #linuxMarker: string = 'nerva-connector-linux-v1';
    static #resolved: string | undefined;

    /** The command to show, such as `connector` or `nexa connector`. */
    public static get value(): string {
        this.#resolved ??= this.#resolve();
        return this.#resolved;
    }

    /** Guidance that names the command, such as `Run connector to pair it.` */
    public static run(purpose: string): string {
        return `Run ${this.value} ${purpose}`;
    }

    static #resolve(): string {
        if (process.platform !== 'linux') {
            return 'nexa connector';
        }
        let marker: string;
        try {
            marker = readFileSync(
                fileURLToPath(new URL('.nerva-installation', import.meta.url)),
                'utf8',
            );
        } catch {
            /** A program outside a desktop installation has no marker beside it. */
            marker = '';
        }
        return marker.trim() === this.#linuxMarker ? 'connector' : 'nexa connector';
    }
}
