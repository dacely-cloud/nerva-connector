// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash } from 'node:crypto';
import type { HostProcess } from './HostProcess.js';
import { HostMcpConnection } from './HostMcpConnection.js';
import type { HostMcpChannel } from './HostMcpChannel.js';
import type { HostProcessRequest } from './HostWorkspaceTypes.js';

/** The main application owns actual process creation, typed launch errors, and workspace authorization. */
type HostMcpNative = Pick<typeof HostProcess, 'environment' | 'create'>;

/** Lives inside a single approved host workspace. Retired connections can never evict a newer generation. */
export class HostMcpPool {
    readonly #connections: Map<string, HostMcpConnection> = new Map();

    public constructor(public readonly native: HostMcpNative) {}

    public async open(
        id: string,
        request: HostProcessRequest,
        directory: string,
        windowsLauncher: string | undefined,
        expired: (channel: HostMcpChannel) => void,
        created: (channel: HostMcpChannel) => void,
    ): Promise<HostMcpChannel> {
        const environment: NodeJS.ProcessEnv = this.native.environment(request)[1];
        const key: string = createHash('sha256')
            .update(
                JSON.stringify([
                    request.executable,
                    request.arguments,
                    directory,
                    Object.keys(environment)
                        .sort()
                        .map((name: string): readonly [string, string | undefined] => [
                            name,
                            environment[name],
                        ]),
                ]),
            )
            .digest('hex');
        const obtain = (identity: string): HostMcpConnection => {
            const present: HostMcpConnection | undefined = this.#connections.get(identity);
            if (present !== undefined) {
                return present;
            }
            const opening: HostMcpConnection = new HostMcpConnection(
                this.native,
                request,
                directory,
                windowsLauncher,
                (): void => {
                    if (this.#connections.get(identity) === opening) {
                        this.#connections.delete(identity);
                    }
                },
                (handshake: string): HostMcpConnection => obtain(key + handshake),
            );
            this.#connections.set(identity, opening);
            return opening;
        };
        const connection: HostMcpConnection = obtain(key);
        const peer: HostMcpChannel = await connection.attach(id, request, expired);
        try {
            created(peer);
            return peer;
        } catch (error: unknown) {
            await peer[Symbol.asyncDispose]();
            throw error;
        }
    }
}
