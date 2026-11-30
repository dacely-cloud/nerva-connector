// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { ExecutionMachineBoundary as Boundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import { McpOAuthGrant } from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import {
    HostMcpOAuthApprovalCodec,
    type HostMcpOAuthApproval,
    type HostMcpOAuthProvider,
} from './HostMcpOAuthApproval.js';
import type { HostMcpOAuthAuthorization } from './HostMcpOAuth.js';
import { HostMcpOAuthOptions, type HostMcpOAuthLogin } from './HostMcpOAuthOptions.js';
import { HostProcessLaunch } from './HostProcessLaunch.js';

/** Own the local sign-in worker. Its replies contain only public provider or browser information. */
export class ConnectorMcpOAuthProcess {
    public constructor(public readonly worker: string = HostProcessLaunch.worker()) {}

    public async login(
        endpoint: URL,
        options: HostMcpOAuthLogin,
        notify: HostMcpOAuthAuthorization,
        signal: AbortSignal,
        approval?: HostMcpOAuthApproval,
    ): Promise<void> {
        const receive: ((raw: unknown) => void) | undefined =
            options.grantType === McpOAuthGrant.Client
                ? undefined
                : (raw: unknown): void => {
                      const fields: Readonly<Record<string, unknown>> = Boundary.record(raw, [
                          'authorizationUrl',
                      ]);
                      const url: URL = HostMcpOAuthOptions.url(
                          Boundary.text(fields['authorizationUrl'], 16384),
                      );
                      if (
                          url.protocol !== 'http:' ||
                          url.hostname !== '127.0.0.1' ||
                          url.port === ''
                      ) {
                          throw new Error('Unexpected OAuth browser request');
                      }
                      notify(url);
                  };
        await this.#run(
            ['login', endpoint.href, ...HostMcpOAuthOptions.flags(options)],
            signal,
            receive,
            approval,
        );
    }

    public async provider(
        endpoint: URL,
        options: HostMcpOAuthLogin,
        signal: AbortSignal,
    ): Promise<HostMcpOAuthProvider> {
        let provider: HostMcpOAuthProvider | undefined;
        await this.#run(
            ['inspect-client', endpoint.href, ...HostMcpOAuthOptions.flags(options)],
            signal,
            (raw: unknown): void => {
                const fields: Readonly<Record<string, unknown>> = Boundary.record(raw, [
                    'provider',
                ]);
                provider = HostMcpOAuthApprovalCodec.provider(fields['provider']);
            },
        );
        if (provider === undefined) {
            throw new Error('Missing MCP OAuth provider');
        }
        return provider;
    }

    public async logout(endpoint: URL, signal: AbortSignal): Promise<void> {
        await this.#run(['logout', endpoint.href], signal);
    }

    async #run(
        args: readonly string[],
        signal: AbortSignal,
        receive?: (raw: unknown) => void,
        approval?: HostMcpOAuthApproval,
    ): Promise<void> {
        signal.throwIfAborted();
        const child: ChildProcess = spawn(process.execPath, [this.worker, 'mcp-auth', ...args], {
            stdio: [approval === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore', 'ipc'],
            windowsHide: true,
        });
        let timer: NodeJS.Timeout | undefined;
        let replied: boolean = false;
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
                if (replied || receive === undefined) {
                    throw new Error('Unexpected OAuth worker reply');
                }
                replied = true;
                receive(raw);
            } catch {
                invalid = true;
                stop();
            }
        });
        signal.addEventListener('abort', stop, { once: true });
        let bytes: Buffer | undefined;
        try {
            const closed: Promise<unknown[]> = once(child, 'close');
            if (signal.aborted) {
                stop();
            } else if (approval !== undefined && child.stdin !== null) {
                bytes = Buffer.from(JSON.stringify(approval));
                child.stdin.once('error', stop);
                child.stdin.end(bytes, (): void => {
                    bytes?.fill(0);
                });
            }
            const [code]: unknown[] = await closed;
            signal.throwIfAborted();
            if (invalid || code !== 0 || (receive !== undefined && !replied)) {
                throw new Error('The local MCP sign-in operation failed');
            }
        } finally {
            signal.removeEventListener('abort', stop);
            clearTimeout(timer);
            bytes?.fill(0);
        }
    }
}
