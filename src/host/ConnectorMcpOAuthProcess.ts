// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import type { HostMcpOAuthAuthorization } from './HostMcpOAuth.js';
import { HostMcpOAuthOptions, type HostMcpOAuthLogin } from './HostMcpOAuthOptions.js';
import { HostProcessLaunch } from './HostProcessLaunch.js';

/** Own the local sign-in worker. Its only message is the browser URL. */
export class ConnectorMcpOAuthProcess {
    public constructor(public readonly worker: string = HostProcessLaunch.worker()) {}

    public async login(
        endpoint: URL,
        options: HostMcpOAuthLogin,
        notify: HostMcpOAuthAuthorization,
        signal: AbortSignal,
    ): Promise<void> {
        await this.#run(
            ['login', endpoint.href, ...HostMcpOAuthOptions.flags(options)],
            signal,
            notify,
        );
    }

    public async logout(endpoint: URL, signal: AbortSignal): Promise<void> {
        await this.#run(['logout', endpoint.href], signal);
    }

    async #run(
        args: readonly string[],
        signal: AbortSignal,
        notify?: HostMcpOAuthAuthorization,
    ): Promise<void> {
        signal.throwIfAborted();
        const child: ChildProcess = spawn(process.execPath, [this.worker, 'mcp-auth', ...args], {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            windowsHide: true,
        });
        let timer: NodeJS.Timeout | undefined;
        let opened: boolean = false;
        let invalid: boolean = false;
        const stop: () => void = (): void => {
            if (timer !== undefined) {
                return;
            }
            if (child.connected) {
                child.disconnect();
            }
            timer = setTimeout((): void => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill();
                }
            }, 5000);
        };
        child.on('message', (raw: unknown): void => {
            if (signal.aborted) {
                return;
            }
            try {
                const fields: Readonly<Record<string, unknown>> = Boundary.record(raw, [
                    'authorizationUrl',
                ]);
                const url: URL = HostMcpOAuthOptions.url(
                    Boundary.text(fields['authorizationUrl'], 16384),
                );
                if (
                    opened ||
                    notify === undefined ||
                    url.protocol !== 'http:' ||
                    url.hostname !== '127.0.0.1' ||
                    url.port === ''
                ) {
                    throw new Error('Unexpected OAuth browser request');
                }
                opened = true;
                notify(url);
            } catch {
                invalid = true;
                stop();
            }
        });
        signal.addEventListener('abort', stop, { once: true });
        try {
            const closed: Promise<unknown[]> = once(child, 'close');
            if (signal.aborted) {
                stop();
            }
            const [code]: unknown[] = await closed;
            signal.throwIfAborted();
            if (invalid || code !== 0 || (notify !== undefined && !opened)) {
                throw new Error('The local MCP sign-in operation failed');
            }
        } finally {
            signal.removeEventListener('abort', stop);
            clearTimeout(timer);
        }
    }
}
