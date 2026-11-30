// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    HostMcpRevision,
    type HostJsonObject,
    type HostJsonValue,
    type HostMcpDiagnosticPeer,
} from './HostMcpProtocol.js';
import { ConnectorMcpCheckProcess } from './ConnectorMcpCheckProcess.js';
import { ConnectorMcpCheckStdio } from './ConnectorMcpCheckStdio.js';

/** One check reads the server's advertised catalog and never calls a tool. */
export interface ConnectorMcpCheckResult {
    readonly tools: number;
    readonly checkedAt: number;
}

/** Verify JSON-RPC initialization and tool discovery under a bounded, disposable diagnostic session. */
export class ConnectorMcpCheck {
    public static async run(
        directory: string,
        server: HostJsonObject,
        signal: AbortSignal,
    ): Promise<ConnectorMcpCheckResult> {
        const deadline: AbortSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
        await using peer: HostMcpDiagnosticPeer =
            typeof server['url'] === 'string'
                ? await ConnectorMcpCheckProcess.connect(server, deadline)
                : await ConnectorMcpCheckStdio.open(directory, server, deadline);
        const requested: HostJsonValue | undefined =
            server['protocolVersion'] ?? server['protocol'];
        const client: HostJsonObject = { name: 'Nerva Connector check', version: '1' };
        const properties: HostJsonObject = {
            [HostMcpRevision.Version]: HostMcpRevision.Modern,
            [HostMcpRevision.ClientInfo]: client,
            [HostMcpRevision.ClientCapabilities]: {},
        };
        let tools: readonly unknown[];
        if (requested === HostMcpRevision.Modern) {
            const discovery: Readonly<Record<string, unknown>> = this.#object(
                await peer.send(
                    {
                        jsonrpc: '2.0',
                        id: 1,
                        method: 'server/discover',
                        params: { _meta: properties },
                    },
                    deadline,
                    requested,
                ),
            );
            if (discovery['error'] !== undefined) {
                throw new Error('The MCP server refused discovery.');
            }
            const discovered: Readonly<Record<string, unknown>> = this.#object(discovery['result']);
            const capabilities: Readonly<Record<string, unknown>> = this.#object(
                discovered['capabilities'],
            );
            if (capabilities['tools'] === undefined) {
                return { tools: 0, checkedAt: Date.now() };
            }
            tools = this.#tools(
                await peer.send(
                    {
                        jsonrpc: '2.0',
                        id: 2,
                        method: 'tools/list',
                        params: { _meta: properties },
                    },
                    deadline,
                    requested,
                ),
            );
        } else {
            const version: string =
                typeof requested === 'string' &&
                (HostMcpRevision.Supported as readonly string[]).includes(requested)
                    ? requested
                    : '2025-06-18';
            const hello: Readonly<Record<string, unknown>> = this.#object(
                await peer.send(
                    {
                        jsonrpc: '2.0',
                        id: 1,
                        method: 'initialize',
                        params: { protocolVersion: version, capabilities: {}, clientInfo: client },
                    },
                    deadline,
                ),
            );
            if (hello['error'] !== undefined) {
                throw new Error('The MCP server refused initialization.');
            }
            const initialized: Readonly<Record<string, unknown>> = this.#object(hello['result']);
            const chosen: unknown = initialized['protocolVersion'];
            if (
                typeof chosen !== 'string' ||
                !(HostMcpRevision.Supported as readonly string[]).includes(chosen)
            ) {
                throw new Error('The MCP server returned an unsupported protocol version.');
            }
            await peer.send(
                { jsonrpc: '2.0', method: 'notifications/initialized' },
                deadline,
                chosen,
            );
            const capabilities: Readonly<Record<string, unknown>> = this.#object(
                initialized['capabilities'],
            );
            if (capabilities['tools'] === undefined) {
                return { tools: 0, checkedAt: Date.now() };
            }
            tools = this.#tools(
                await peer.send(
                    {
                        jsonrpc: '2.0',
                        id: 2,
                        method: 'tools/list',
                        params: {},
                    },
                    deadline,
                    chosen,
                ),
            );
        }
        if (
            tools.some((entry: unknown): boolean => typeof this.#object(entry)['name'] !== 'string')
        ) {
            throw new Error('The MCP server returned an invalid tool catalog.');
        }
        return { tools: tools.length, checkedAt: Date.now() };
    }

    static #tools(reply: unknown): readonly unknown[] {
        const result: Readonly<Record<string, unknown>> = this.#object(
            this.#object(reply)['result'],
        );
        if (!Array.isArray(result['tools'])) {
            throw new Error('The MCP server returned an invalid tool catalog.');
        }
        return result['tools'];
    }

    static #object(value: unknown): Readonly<Record<string, unknown>> {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error('The server did not return a valid MCP response.');
        }
        return value as Readonly<Record<string, unknown>>;
    }
}
