// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { homedir, userInfo, type UserInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectorHeadlessError } from './ConnectorHeadlessError.js';

/** The installed launcher and the environment a background connector gives to the programs it starts. */
export class ConnectorHeadlessProgram {
    static readonly #paths: readonly string[] = [
        '/usr/local/sbin',
        '/usr/local/bin',
        '/usr/sbin',
        '/usr/bin',
        '/sbin',
        '/bin',
        '/snap/bin',
    ];

    /** The home directory the connector's own state lives in. */
    public readonly home: string = homedir();

    /**
     * @param launcher - The installed `nerva-connector` launcher
     * @param inherited - The environment of the shell that set the service up
     */
    public constructor(
        public readonly launcher: string = fileURLToPath(
            new URL('nerva-connector', import.meta.url),
        ),
        public readonly inherited: NodeJS.ProcessEnv = process.env,
    ) {}

    /**
     * The service environment: this account, and the folders its shell finds programs in.
     *
     * @remarks
     * A service manager starts programs with a short `PATH`. Taking the folders of the shell that ran the setup
     * keeps tools such as CUDA, Conda or a language toolchain reachable for Nexa. No other variable of that shell
     * is copied, because it may hold a secret.
     */
    public environment(): Readonly<Record<string, string>> {
        const account: UserInfo<string> = userInfo();
        const folders: readonly string[] = (this.inherited['PATH'] ?? '')
            .split(':')
            .filter((folder: string): boolean => isAbsolute(folder) && !/\p{Cc}/u.test(folder));
        const state: string | undefined = this.inherited['XDG_STATE_HOME'];
        return {
            HOME: this.home,
            USER: account.username,
            LOGNAME: account.username,
            SHELL: account.shell ?? '/bin/sh',
            LANG: this.inherited['LANG'] ?? 'C.UTF-8',
            PATH: [
                ...new Set([
                    join(this.home, '.local/bin'),
                    ...folders,
                    ...ConnectorHeadlessProgram.#paths,
                ]),
            ].join(':'),
            ...(state !== undefined && isAbsolute(state) ? { XDG_STATE_HOME: state } : {}),
        };
    }

    /** The folder the launcher is installed in. */
    public get directory(): string {
        return dirname(this.launcher);
    }

    /**
     * The systemd unit that keeps this launcher running.
     *
     * @param system - A system service of root, rather than a service of one user account
     * @param unlinkedStatus - The exit status after which a restart cannot help
     */
    public unit(system: boolean, unlinkedStatus: number): string {
        return [
            '[Unit]',
            'Description=Nerva Connector',
            'Documentation=https://nervalabs.com/connector',
            ...(system ? ['Wants=network-online.target', 'After=network-online.target'] : []),
            'StartLimitIntervalSec=0',
            '',
            '[Service]',
            `ExecStart=/bin/sh ${ConnectorHeadlessProgram.#quote(this.launcher).replaceAll('$', '$$$$')}`,
            `WorkingDirectory=${this.home.replaceAll('%', '%%')}`,
            ...Object.entries(this.environment()).map(
                ([name, value]: readonly [string, string]): string =>
                    `Environment=${ConnectorHeadlessProgram.#quote(`${name}=${value}`)}`,
            ),
            'Restart=always',
            'RestartSec=5',
            `RestartPreventExitStatus=${unlinkedStatus.toString()}`,
            'KillMode=mixed',
            'TimeoutStopSec=60',
            'TasksMax=infinity',
            'OOMPolicy=continue',
            '',
            '[Install]',
            `WantedBy=${system ? 'multi-user.target' : 'default.target'}`,
            '',
        ].join('\n');
    }

    static #quote(value: string): string {
        if (/\p{Cc}/u.test(value)) {
            throw new ConnectorHeadlessError(
                'The service cannot use a path with control characters.',
            );
        }
        return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
    }
}
