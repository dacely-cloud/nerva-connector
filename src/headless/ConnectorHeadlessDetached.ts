// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ConnectorCommandName } from '../install/ConnectorCommandName.js';
import { ConnectorConnectionLog } from '../runtime/ConnectorConnectionLog.js';
import { ConnectorHeadlessError } from './ConnectorHeadlessError.js';
import type { ConnectorHeadlessProgram } from './ConnectorHeadlessProgram.js';
import type { ConnectorHeadlessService } from './ConnectorHeadlessService.js';

/** One started background process; the start time tells it apart from a later process with the same number. */
interface ConnectorHeadlessProcess {
    readonly pid: number;
    readonly started: string;
}

/** Runs the installed launcher as a plain background process where no systemd exists, such as in a container. */
export class ConnectorHeadlessDetached implements ConnectorHeadlessService {
    readonly #directory: string = dirname(ConnectorConnectionLog.location());
    readonly #record: string = join(this.#directory, 'headless.json');
    readonly #output: string = join(this.#directory, 'headless.log');

    /** The process runs `program` as the current account. */
    public constructor(public readonly program: ConnectorHeadlessProgram) {}

    /** What keeps the connector running, in plain words. */
    public readonly description: string = 'background process (this system has no systemd)';

    /** Follows the captured output. */
    public get logs(): string {
        return `tail -f ${this.#output}`;
    }

    /** Whether it was started before and not removed. */
    public async installed(): Promise<boolean> {
        return (await this.#read()) !== null;
    }

    /** Whether the recorded process is still the one that was started. */
    public async running(signal: AbortSignal): Promise<boolean> {
        signal.throwIfAborted();
        return (await this.#current()) !== null;
    }

    /** Starts it and says how to start it again with the container. */
    public async install(signal: AbortSignal): Promise<readonly string[]> {
        await this.stop(signal);
        await this.start(signal);
        return [
            `Nothing here starts it after a restart. Add this to the system's start command: ${join(this.program.home, '.local/bin')}/${ConnectorCommandName.value} headless start`,
        ];
    }

    /** Starts the launcher in its own session, with its output in a private file. */
    public async start(signal: AbortSignal): Promise<void> {
        if (await this.running(signal)) {
            return;
        }
        await mkdir(this.#directory, { recursive: true, mode: 0o700 });
        await using output: FileHandle = await open(this.#output, 'w', 0o600);
        const child: ChildProcess = spawn('/bin/sh', [this.program.launcher], {
            cwd: this.program.home,
            detached: true,
            env: this.program.environment(),
            stdio: ['ignore', output.fd, output.fd],
        });
        const started: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        child.once('spawn', (): void => started.resolve(undefined));
        child.once('error', started.reject);
        await started.promise;
        child.unref();
        const time: string | null =
            child.pid === undefined ? null : await ConnectorHeadlessDetached.#started(child.pid);
        if (child.pid === undefined || time === null) {
            throw new ConnectorHeadlessError(
                `The connector ended right after it started. See ${this.#output}`,
            );
        }
        const record: ConnectorHeadlessProcess = { pid: child.pid, started: time };
        await writeFile(this.#record, JSON.stringify(record) + '\n', { mode: 0o600 });
    }

    /** Asks it to end, and ends its whole session when it has not after a minute. */
    public async stop(signal: AbortSignal): Promise<void> {
        const current: ConnectorHeadlessProcess | null = await this.#current();
        if (current === null) {
            return;
        }
        process.kill(current.pid, 'SIGTERM');
        for (let attempt: number = 0; attempt < 300; attempt += 1) {
            if ((await this.#current()) === null) {
                return;
            }
            await delay(200, undefined, { signal });
        }
        process.kill(-current.pid, 'SIGKILL');
    }

    /** Stops it and forgets it. */
    public async remove(signal: AbortSignal): Promise<void> {
        await this.stop(signal);
        await rm(this.#record, { force: true });
        await rm(this.#output, { force: true });
    }

    async #current(): Promise<ConnectorHeadlessProcess | null> {
        const record: ConnectorHeadlessProcess | null = await this.#read();
        return record !== null &&
            (await ConnectorHeadlessDetached.#started(record.pid)) === record.started
            ? record
            : null;
    }

    async #read(): Promise<ConnectorHeadlessProcess | null> {
        let text: string;
        try {
            text = await readFile(this.#record, 'utf8');
        } catch (caught: unknown) {
            if (caught instanceof Error && 'code' in caught && caught.code === 'ENOENT') {
                return null;
            }
            throw caught;
        }
        const value: unknown = JSON.parse(text);
        if (
            typeof value !== 'object' ||
            value === null ||
            !('pid' in value) ||
            !('started' in value) ||
            typeof value.pid !== 'number' ||
            !Number.isSafeInteger(value.pid) ||
            value.pid <= 1 ||
            typeof value.started !== 'string'
        ) {
            throw new ConnectorHeadlessError(`Delete the damaged file ${this.#record} and retry.`);
        }
        return { pid: value.pid, started: value.started };
    }

    /** The kernel's start time of a live process, or `null` when it ended. */
    static async #started(pid: number): Promise<string | null> {
        try {
            const text: string = await readFile(`/proc/${pid.toString()}/stat`, 'utf8');
            const fields: readonly string[] = text.slice(text.lastIndexOf(')') + 2).split(' ');
            return fields[0] === 'Z' ? null : (fields[19] ?? null);
        } catch (caught: unknown) {
            if (
                caught instanceof Error &&
                'code' in caught &&
                (caught.code === 'ENOENT' || caught.code === 'ESRCH')
            ) {
                return null;
            }
            throw caught;
        }
    }
}
