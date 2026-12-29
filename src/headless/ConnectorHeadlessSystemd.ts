// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ConnectorHeadlessError } from './ConnectorHeadlessError.js';
import type { ConnectorHeadlessProgram } from './ConnectorHeadlessProgram.js';
import { ConnectorHeadlessRunner } from './ConnectorHeadlessRunner.js';
import type { ConnectorHeadlessService } from './ConnectorHeadlessService.js';

/**
 * Runs the installed launcher as a systemd service that starts with the computer.
 *
 * @remarks
 * Root gets a system service. Any other account gets its own user service, with lingering turned on so it also runs
 * while nobody is logged in.
 */
export class ConnectorHeadlessSystemd implements ConnectorHeadlessService {
    static readonly #unit: string = 'nerva-connector.service';
    readonly #system: boolean = process.getuid?.() === 0;
    readonly #file: string;

    /** The unit runs `program` as the current account. */
    public constructor(public readonly program: ConnectorHeadlessProgram) {
        this.#file = join(
            this.#system ? '/etc/systemd/system' : join(program.home, '.config/systemd/user'),
            ConnectorHeadlessSystemd.#unit,
        );
    }

    /** Whether systemd manages this computer; containers usually have none. */
    public static available(): boolean {
        return existsSync('/run/systemd/system') && existsSync('/usr/bin/systemctl');
    }

    /** What keeps the connector running, in plain words. */
    public get description(): string {
        return `systemd ${this.#system ? 'service' : 'user service'} ${ConnectorHeadlessSystemd.#unit}`;
    }

    /** The journal command for this unit. */
    public get logs(): string {
        return `journalctl ${this.#system ? '' : '--user '}-u nerva-connector -f`;
    }

    /** Whether the unit file exists. */
    public async installed(): Promise<boolean> {
        return await Promise.resolve(existsSync(this.#file));
    }

    /** Whether systemd reports the unit as started. */
    public async running(signal: AbortSignal): Promise<boolean> {
        try {
            await this.#systemctl(['is-active', '--quiet', ConnectorHeadlessSystemd.#unit], signal);
            return true;
        } catch (caught: unknown) {
            signal.throwIfAborted();
            if (caught instanceof Error && 'code' in caught && typeof caught.code === 'number') {
                return false;
            }
            throw caught;
        }
    }

    /** Writes the unit, turns it on for every start of the computer and starts it. */
    public async install(signal: AbortSignal): Promise<readonly string[]> {
        const notes: readonly string[] = this.#system ? [] : await this.#linger(signal);
        await mkdir(dirname(this.#file), { recursive: true });
        await writeFile(
            this.#file,
            this.program.unit(this.#system, ConnectorHeadlessRunner.unlinkedStatus),
            { mode: 0o644 },
        );
        await this.#managed(['daemon-reload'], signal);
        await this.#managed(['enable', '--quiet', ConnectorHeadlessSystemd.#unit], signal);
        await this.#managed(['restart', ConnectorHeadlessSystemd.#unit], signal);
        return notes;
    }

    /** Starts the unit. */
    public async start(signal: AbortSignal): Promise<void> {
        await this.#managed(['start', ConnectorHeadlessSystemd.#unit], signal);
    }

    /** Stops the unit; systemd answers once its programs ended. */
    public async stop(signal: AbortSignal): Promise<void> {
        await this.#managed(['stop', ConnectorHeadlessSystemd.#unit], signal);
    }

    /** Stops the unit and deletes its file. */
    public async remove(signal: AbortSignal): Promise<void> {
        await this.#managed(
            ['disable', '--quiet', '--now', ConnectorHeadlessSystemd.#unit],
            signal,
        );
        await rm(this.#file, { force: true });
        await this.#managed(['daemon-reload'], signal);
    }

    /** Lets the user service run without a login session, and waits for the account's service manager. */
    async #linger(signal: AbortSignal): Promise<readonly string[]> {
        const name: string = userInfo().username;
        const marker: string = join('/var/lib/systemd/linger', name);
        if (!existsSync(marker)) {
            spawnSync('/usr/bin/loginctl', ['--no-ask-password', 'enable-linger'], {
                stdio: 'ignore',
            });
        }
        if (!existsSync(marker) && existsSync('/usr/bin/sudo')) {
            const asks: boolean = process.stdin.isTTY;
            if (asks) {
                process.stdout.write('Starting with the computer needs sudo once:\n');
            }
            spawnSync(
                '/usr/bin/sudo',
                [...(asks ? [] : ['-n']), '/usr/bin/loginctl', 'enable-linger', name],
                { stdio: asks ? 'inherit' : 'ignore' },
            );
        }
        const bus: string = join(this.#runtime(), 'bus');
        for (let attempt: number = 0; attempt < 50 && !existsSync(bus); attempt += 1) {
            await delay(200, undefined, { signal });
        }
        if (!existsSync(bus)) {
            throw new ConnectorHeadlessError(
                `systemd runs no services for ${name} yet. Run sudo loginctl enable-linger ${name}, then run this again.`,
            );
        }
        return existsSync(marker)
            ? []
            : [
                  `It stops when ${name} logs out. To keep it running, use: sudo loginctl enable-linger ${name}`,
              ];
    }

    #runtime(): string {
        return `/run/user/${(process.getuid?.() ?? 0).toString()}`;
    }

    /** Runs one unit operation and reports what systemd said when it refuses. */
    async #managed(args: readonly string[], signal: AbortSignal): Promise<void> {
        try {
            await this.#systemctl(args, signal);
        } catch (caught: unknown) {
            signal.throwIfAborted();
            const said: string =
                caught instanceof Error && 'stderr' in caught && typeof caught.stderr === 'string'
                    ? caught.stderr.trim()
                    : '';
            throw new ConnectorHeadlessError(
                `systemctl ${args.join(' ')} failed${said === '' ? '' : `: ${said}`}`,
                { cause: caught },
            );
        }
    }

    async #systemctl(args: readonly string[], signal: AbortSignal): Promise<void> {
        await promisify(execFile)(
            '/usr/bin/systemctl',
            [this.#system ? '--system' : '--user', ...args],
            {
                signal,
                maxBuffer: 65536,
                env: this.#system
                    ? process.env
                    : { ...process.env, XDG_RUNTIME_DIR: this.#runtime() },
            },
        );
    }
}
