// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcess } from 'node:child_process';
import { HostProcessLaunch } from './HostProcessLaunch.js';
import type { HostJsonObject, HostMcpDiagnosticPeer } from './HostMcpProtocol.js';

/** Keep network libraries in the shipped worker. IPC keeps configuration off the command line. */
export class ConnectorMcpCheckProcess implements HostMcpDiagnosticPeer {
    readonly #exited: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
    #pending: PromiseWithResolvers<unknown> | null = null;

    private constructor(public readonly child: ChildProcess) {
        child.on('message', (reply: unknown): void => {
            const pending: PromiseWithResolvers<unknown> | null = this.#pending;
            if (reply !== null && typeof reply === 'object' && Reflect.get(reply, 'ok') === true) {
                pending?.resolve(Reflect.get(reply, 'result'));
            } else {
                const reason: unknown =
                    reply !== null && typeof reply === 'object'
                        ? Reflect.get(reply, 'error')
                        : undefined;
                pending?.reject(
                    new Error(
                        typeof reason === 'string' && reason.length > 0 && reason.length <= 300
                            ? reason
                            : 'The MCP connection check failed.',
                    ),
                );
            }
        });
        const closed: () => void = (): void => {
            this.#pending?.reject(new Error('The MCP check worker closed.'));
        };
        child.on('error', (): void => {
            closed();
            if (child.pid === undefined) {
                this.#exited.resolve(undefined);
            }
        });
        child.once('disconnect', closed);
        child.once('exit', (): void => {
            closed();
            this.#exited.resolve(undefined);
        });
    }

    /**
     * Start the network check worker and connect it to the server.
     *
     * @param server - The server's URL, transport, headers, protocols and whether it uses OAuth
     * @param signal - Cancels connecting
     * @param lifetimeMs - How long the worker may run before it gives up on its own
     * @returns A peer that relays requests through the worker
     */
    public static async connect(
        server: HostJsonObject,
        signal: AbortSignal,
        lifetimeMs: number,
    ): Promise<ConnectorMcpCheckProcess> {
        signal.throwIfAborted();
        const child: ChildProcess = spawn(
            process.execPath,
            [HostProcessLaunch.worker(), 'mcp-check'],
            {
                stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
                windowsHide: true,
            },
        );
        const peer: ConnectorMcpCheckProcess = new ConnectorMcpCheckProcess(child);
        try {
            await peer.#request({ server, lifetimeMs }, signal);
            return peer;
        } catch (error: unknown) {
            await peer[Symbol.asyncDispose]();
            throw error;
        }
    }

    public send(message: HostJsonObject, signal: AbortSignal, version?: string): Promise<unknown> {
        return this.#request({ message, ...(version === undefined ? {} : { version }) }, signal);
    }

    async #request(frame: HostJsonObject, signal: AbortSignal): Promise<unknown> {
        signal.throwIfAborted();
        if (this.#pending !== null || !this.child.connected) {
            throw new Error('The MCP check worker is unavailable.');
        }
        const pending: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
        this.#pending = pending;
        const abort: () => void = (): void => pending.reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        try {
            this.child.send(frame, (error: Error | null): void => {
                if (error !== null) {
                    pending.reject(error);
                }
            });
            return await pending.promise;
        } finally {
            signal.removeEventListener('abort', abort);
            this.#pending = null;
        }
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        if (this.child.connected) {
            this.child.disconnect();
        }
        await this.#exited.promise;
    }
}
