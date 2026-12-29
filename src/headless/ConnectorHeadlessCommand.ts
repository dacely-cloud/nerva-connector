// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
    ConnectorConsoleLocation,
    ConnectorConsoleSourceKind,
} from '../cli/ConnectorConsoleLocation.js';
import { ConnectorHostPermissionWizard } from '../cli/ConnectorHostPermissionWizard.js';
import { ConnectorSetupCommand, type ConnectorSetupRequest } from '../cli/ConnectorSetupCommand.js';
import { ConnectorSetupSession } from '../cli/ConnectorSetupSession.js';
import { ConnectorCommandName } from '../install/ConnectorCommandName.js';
import { ProtectedFiles } from '../local/ProtectedFiles.js';
import {
    ConnectorClientConfiguration,
    type ConnectorClientIdentity,
} from '../runtime/ConnectorClientConfiguration.js';
import { ConnectorCloudConfiguration } from '../runtime/ConnectorCloudConfiguration.js';
import { ConnectorConnectionLog } from '../runtime/ConnectorConnectionLog.js';
import { ConnectorHostGrant } from '../runtime/ConnectorHostGrant.js';
import type { ConnectorHostLocalGrant } from '../runtime/ConnectorHostGrantTypes.js';
import type { ConnectorPairCompleted } from '../runtime/ConnectorPairClient.js';
import {
    ConnectorSetupAccess,
    type ConnectorSetupProfile,
} from '../runtime/ConnectorSetupProfile.js';
import { ConnectorHeadlessDetached } from './ConnectorHeadlessDetached.js';
import { ConnectorHeadlessError } from './ConnectorHeadlessError.js';
import { ConnectorHeadlessLink } from './ConnectorHeadlessLink.js';
import { ConnectorHeadlessProgram } from './ConnectorHeadlessProgram.js';
import type { ConnectorHeadlessService } from './ConnectorHeadlessService.js';
import { ConnectorHeadlessSystemd } from './ConnectorHeadlessSystemd.js';

/** What `headless` can be asked to do. */
const ConnectorHeadlessAction = {
    Setup: 'setup',
    Status: 'status',
    Start: 'start',
    Stop: 'stop',
    Restart: 'restart',
    Remove: 'remove',
} as const;
type ConnectorHeadlessAction =
    (typeof ConnectorHeadlessAction)[keyof typeof ConnectorHeadlessAction];

/**
 * Sets up and controls the connector on a Linux computer without a screen.
 *
 * @remarks
 * `setup` asks for access, links the computer with a code approved in any browser, signs the access grant and starts
 * a background service. Running it again keeps the link and applies the new answers.
 */
export class ConnectorHeadlessCommand {
    /** The usage lines for the connector's help. */
    public static readonly usage: readonly string[] = [
        'headless setup [--name N] [--folder DIR] [--access full-computer|pairing-only]',
        'headless status|start|stop|restart|remove',
    ];
    static readonly #connectMs: number = 90_000;
    readonly #service: ConnectorHeadlessService;
    readonly #log: ConnectorConnectionLog = new ConnectorConnectionLog(
        ConnectorConnectionLog.location(),
    );

    private constructor(public readonly signal: AbortSignal) {
        const program: ConnectorHeadlessProgram = new ConnectorHeadlessProgram();
        this.#service = ConnectorHeadlessSystemd.available()
            ? new ConnectorHeadlessSystemd(program)
            : new ConnectorHeadlessDetached(program);
    }

    /**
     * Runs one `headless` command.
     *
     * @param args - The command line from `headless` on
     * @throws {@link ConnectorHeadlessError} with a message for the terminal
     */
    public static async run(args: readonly string[], signal: AbortSignal): Promise<void> {
        const action: ConnectorHeadlessAction | undefined = Object.values(
            ConnectorHeadlessAction,
        ).find((name: ConnectorHeadlessAction): boolean => name === args[1]);
        if (
            action === undefined ||
            (action !== ConnectorHeadlessAction.Setup && args.length !== 2)
        ) {
            throw new ConnectorHeadlessError(
                [
                    'Usage:',
                    ...this.usage.map(
                        (line: string): string => `  ${ConnectorCommandName.value} ${line}`,
                    ),
                ].join('\n'),
            );
        }
        if (process.platform !== 'linux') {
            throw new ConnectorHeadlessError('Headless setup is for Linux computers.');
        }
        const command: ConnectorHeadlessCommand = new ConnectorHeadlessCommand(signal);
        if (action === ConnectorHeadlessAction.Setup) {
            await command.#setup(ConnectorSetupCommand.parse(args.slice(1)));
        } else if (action === ConnectorHeadlessAction.Status) {
            await command.#status();
        } else if (action === ConnectorHeadlessAction.Stop) {
            if (await command.#service.installed()) {
                await command.#service.stop(signal);
            }
            command.#print('Nerva Connector is stopped.');
        } else if (action === ConnectorHeadlessAction.Remove) {
            if (await command.#service.installed()) {
                await command.#service.remove(signal);
            }
            command.#print(
                `The background service is removed. ${ConnectorCommandName.run('logout to unlink this computer too.')}`,
            );
        } else {
            await command.#begin(action === ConnectorHeadlessAction.Restart);
        }
    }

    async #begin(restart: boolean): Promise<void> {
        if (!(await this.#service.installed())) {
            throw new ConnectorHeadlessError(
                ConnectorCommandName.run('headless setup first; no background service exists yet.'),
            );
        }
        if (restart) {
            await this.#service.stop(this.signal);
        } else if (await this.#service.running(this.signal)) {
            this.#print('Nerva Connector is already running.');
            return;
        }
        const since: number = Date.now();
        await this.#service.start(this.signal);
        await this.#connected(since);
    }

    async #setup(request: ConnectorSetupRequest): Promise<void> {
        const directory: string = await ConnectorCloudConfiguration.defaultDirectory();
        const setup: ConnectorSetupSession = new ConnectorSetupSession(
            (): Promise<string> => Promise.resolve(directory),
            this.signal,
        );
        const access: ConnectorSetupAccess = request.access ?? (await this.#ask(directory));
        const resume: boolean =
            (await this.#service.installed()) && (await this.#service.running(this.signal));
        if (resume) {
            await this.#service.stop(this.signal);
        }
        let notes: readonly string[];
        let since: number;
        try {
            await ConnectorSetupCommand.run(directory, { ...request, access }, this.signal);
            const profile: ConnectorSetupProfile | null = await setup.load();
            if (profile === null) {
                throw new ConnectorHeadlessError('The setup answers were not saved. Try again.');
            }
            const linked: ConnectorPairCompleted = await new ConnectorHeadlessLink({
                location: new ConnectorConsoleLocation({
                    kind: ConnectorConsoleSourceKind.Cloud,
                    path: directory,
                }),
                setup,
                print: (line: string): void => this.#print(line),
                attended: true,
            }).run(this.signal);
            this.#print(`Linked as “${profile.name}”.`);
            await this.#grant(linked.configurationFile, profile, access);
            this.#print('Starting the background service…');
            since = Date.now();
            notes = await this.#service.install(this.signal);
        } catch (caught: unknown) {
            if (resume) {
                await this.#service.start(AbortSignal.timeout(30_000));
            }
            throw caught;
        }
        await this.#connected(since);
        notes.forEach((line: string): void => this.#print(line));
        this.#print('');
        const command: string = this.#reachable();
        this.#print(`Check it:   ${command} headless status`);
        this.#print(`Follow it:  ${this.#service.logs}`);
        this.#print(`Turn off:   ${command} headless remove`);
    }

    /** The command as this shell can run it: a new `~/.local/bin` joins `PATH` only at the next login. */
    #reachable(): string {
        const folder: string = join(homedir(), '.local/bin');
        return (process.env['PATH'] ?? '').split(':').includes(folder)
            ? ConnectorCommandName.value
            : `~/.local/bin/${ConnectorCommandName.value}`;
    }

    /** Asks once in plain words; an earlier approval on this computer is kept without asking again. */
    async #ask(directory: string): Promise<ConnectorSetupAccess> {
        if ((await this.#grantState(directory)) === true) {
            return ConnectorSetupAccess.FullComputer;
        }
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
            throw new ConnectorHeadlessError(
                'No terminal to ask on. Add --access full-computer to let Nexa use this computer, or --access pairing-only to only link it.',
            );
        }
        const account: string = userInfo().username;
        this.#print('');
        this.#print(
            `Nexa will be able to run programs, use the GPU, and read and change files on ${hostname()} as ${account}.`,
        );
        if (account === 'root') {
            this.#print('As root, that includes installing software and changing the system.');
        }
        using terminal: Interface = createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        for (;;) {
            const answer: string = (
                await terminal.question('Allow this? [Y/n] ', { signal: this.signal })
            )
                .trim()
                .toLowerCase();
            if (['', 'y', 'yes'].includes(answer)) {
                return ConnectorSetupAccess.FullComputer;
            }
            if (['n', 'no'].includes(answer)) {
                throw new ConnectorHeadlessError('Nothing was linked or started.');
            }
        }
    }

    /** Signs the answered access for the linked device; the connector must not be running. */
    async #grant(
        configurationFile: string,
        profile: ConnectorSetupProfile,
        access: ConnectorSetupAccess,
    ): Promise<void> {
        if (access === ConnectorSetupAccess.FullComputer) {
            if (
                !(await ConnectorHostPermissionWizard.matches(
                    configurationFile,
                    profile.tasksDirectory,
                ))
            ) {
                await ConnectorHostPermissionWizard.enable(
                    configurationFile,
                    profile.tasksDirectory,
                    this.signal,
                );
            }
            this.#print(
                `Nexa can use this computer. New work starts in ${profile.tasksDirectory}.`,
            );
            return;
        }
        const identity: ConnectorClientIdentity =
            await ConnectorClientConfiguration.load(configurationFile);
        using resources: DisposableStack = new DisposableStack();
        resources.use(identity.key);
        const grant: ConnectorHostLocalGrant | null = await ConnectorHostGrant.read(identity);
        if (grant?.profile.enabled === true) {
            await ConnectorHostGrant.install(identity, grant.profile.directory, false, this.signal);
        }
        this.#print('Linked only: Nexa cannot run programs or use files here.');
    }

    /** Waits until the background connector signed in, which its connection log records. */
    async #connected(since: number): Promise<void> {
        const deadline: number = performance.now() + ConnectorHeadlessCommand.#connectMs;
        while (performance.now() < deadline) {
            const lines: readonly Readonly<Record<string, unknown>>[] = await this.#log.recent(50);
            if (
                lines.some(
                    (line: Readonly<Record<string, unknown>>): boolean =>
                        line['event'] === 'signed-in' &&
                        typeof line['time'] === 'string' &&
                        Date.parse(line['time']) >= since,
                )
            ) {
                this.#print(
                    'Connected. This computer is online in https://nervalabs.com/chat/connectors',
                );
                return;
            }
            await delay(500, undefined, { signal: this.signal });
        }
        throw new ConnectorHeadlessError(
            `The service started but has not connected yet, and keeps trying. See: ${this.#service.logs}`,
        );
    }

    async #status(): Promise<void> {
        const directory: string = await ConnectorCloudConfiguration.defaultDirectory();
        const grant: boolean | null = await this.#grantState(directory);
        const running: boolean =
            (await this.#service.installed()) && (await this.#service.running(this.signal));
        const last: Readonly<Record<string, unknown>> | undefined = (
            await this.#log.recent(200)
        ).findLast((line: Readonly<Record<string, unknown>>): boolean =>
            ['signed-in', 'closed', 'retry', 'failed', 'stopped', 'startup-failed'].includes(
                String(line['event']),
            ),
        );
        const online: boolean = running && last?.['event'] === 'signed-in';
        this.#print(
            `Service:     ${running ? 'running' : 'not running'}, ${this.#service.description}`,
        );
        this.#print(`Account:     ${grant === null ? 'not linked' : 'linked'}`);
        this.#print(`Connection:  ${online ? 'connected' : 'not connected'}`);
        this.#print(`Full access: ${grant === true ? 'on' : 'off'}`);
        this.#print(`Log:         ${this.#service.logs}`);
        if (!online) {
            process.exitCode = 1;
        }
    }

    /** Whether full computer access is on, or `null` while this computer is not linked. */
    async #grantState(directory: string): Promise<boolean | null> {
        if (!(await ProtectedFiles.exists(join(directory, 'pairing.json')))) {
            return null;
        }
        return await ConnectorCloudConfiguration.inspect(
            directory,
            this.signal,
            async (identity: ConnectorClientIdentity): Promise<boolean> =>
                (await ConnectorHostGrant.read(identity))?.profile.enabled === true,
        );
    }

    #print(line: string): void {
        process.stdout.write(line + '\n');
    }
}
