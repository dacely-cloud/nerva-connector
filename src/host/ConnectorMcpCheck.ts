// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    McpConfigInput,
    McpConfigTransport,
    McpToolSelection,
    type McpConfigServer,
} from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import {
    HostMcpRevision,
    type HostJsonObject,
    type HostMcpDiagnosticPeer,
} from './HostMcpProtocol.js';
import { ConnectorMcpCheckProcess } from './ConnectorMcpCheckProcess.js';
import { ConnectorMcpCheckStdio, ConnectorMcpCheckStdioClosed } from './ConnectorMcpCheckStdio.js';
import { ConnectorMcpCheckFailure } from './ConnectorMcpCheckFailure.js';
import { ConnectorMcpCheckTrace } from './ConnectorMcpCheckTrace.js';

/** One check reads the server's advertised catalog and never calls a tool. */
export interface ConnectorMcpCheckResult {
    readonly tools: number;
    readonly checkedAt: number;
}

/** A legacy stdio server can exit when it receives a request before initialize. */
const ReopenForInitialize: unique symbol = Symbol('MCP diagnostic legacy reconnect');

/** Discover current MCP peers first, keeping the handshake and exact pins for older servers. */
export class ConnectorMcpCheck {
    static readonly #client: HostJsonObject = { name: 'Nerva Connector check', version: '1' };
    static readonly #metadata: HostJsonObject = {
        [HostMcpRevision.Version]: HostMcpRevision.Modern,
        [HostMcpRevision.ClientInfo]: ConnectorMcpCheck.#client,
        [HostMcpRevision.ClientCapabilities]: {},
    };

    /**
     * Connect to one configured server and count the tools it offers.
     *
     * @param directory - The workspace a stdio program starts in
     * @param server - One server configuration
     * @param signal - Cancels the check; a cancellation is rethrown as is
     * @returns The number of offered tools that the configuration allows
     * @throws {ConnectorMcpCheckFailure} With the concrete cause and the program's last error output
     */
    public static async run(
        directory: string,
        server: HostJsonObject,
        signal: AbortSignal,
    ): Promise<ConnectorMcpCheckResult> {
        const timeout: AbortSignal = AbortSignal.timeout(10000);
        const deadline: AbortSignal = AbortSignal.any([signal, timeout]);
        const trace: ConnectorMcpCheckTrace = new ConnectorMcpCheckTrace();
        let network: boolean = false;
        try {
            const configuration: McpConfigServer = McpConfigInput.server(server);
            network = 'url' in configuration;
            return await this.#check(directory, configuration, deadline, trace);
        } catch (caught: unknown) {
            signal.throwIfAborted();
            throw ConnectorMcpCheckFailure.describe(caught, {
                stage: trace.stage,
                program: trace.program,
                closed: caught instanceof ConnectorMcpCheckStdioClosed,
                timedOut: timeout.aborted,
                network,
            });
        }
    }

    static async #check(
        directory: string,
        configuration: McpConfigServer,
        deadline: AbortSignal,
        trace: ConnectorMcpCheckTrace,
    ): Promise<ConnectorMcpCheckResult> {
        const selection: McpToolSelection = new McpToolSelection(
            configuration.tools,
            configuration.excludeTools,
        );
        const pin: string | undefined = configuration.protocolVersion;
        const network: boolean = 'url' in configuration;
        const legacy: boolean =
            configuration.protocol === 'legacy' ||
            ('url' in configuration && configuration.transport === McpConfigTransport.Sse);
        const discover: boolean = pin === HostMcpRevision.Modern || (pin === undefined && !legacy);
        const connect: () => Promise<HostMcpDiagnosticPeer> =
            async (): Promise<HostMcpDiagnosticPeer> => {
                trace.begin();
                return trace.track(
                    'url' in configuration
                        ? await ConnectorMcpCheckProcess.connect(
                              {
                                  url: configuration.url,
                                  transport: configuration.transport ?? null,
                                  headers: configuration.headers ?? {},
                                  protocols: configuration.protocols ?? [],
                                  oauth: configuration.oauth !== undefined,
                              },
                              deadline,
                          )
                        : await ConnectorMcpCheckStdio.open(directory, configuration, deadline),
                );
            };
        {
            await using peer: HostMcpDiagnosticPeer = await connect();
            const modern: ConnectorMcpCheckResult | typeof ReopenForInitialize | null = discover
                ? await this.#modern(peer, deadline, selection, !network && pin === undefined)
                : null;
            if (modern !== ReopenForInitialize) {
                return modern ?? (await this.#legacy(peer, pin, deadline, selection));
            }
        }
        await using peer: HostMcpDiagnosticPeer = await connect();
        return await this.#legacy(peer, undefined, deadline, selection);
    }

    static async #modern(
        peer: HostMcpDiagnosticPeer,
        signal: AbortSignal,
        selection: McpToolSelection,
        stdioFallback: boolean,
    ): Promise<ConnectorMcpCheckResult | typeof ReopenForInitialize | null> {
        const { Modern, Discover, DiscoveryErrors }: typeof HostMcpRevision = HostMcpRevision;
        const probeTimeout: AbortSignal | undefined = stdioFallback
            ? AbortSignal.timeout(2000)
            : undefined;
        const probe: AbortSignal =
            probeTimeout === undefined ? signal : AbortSignal.any([signal, probeTimeout]);
        let response: unknown;
        try {
            response = await peer.send(
                { jsonrpc: '2.0', id: 1, method: Discover, params: { _meta: this.#metadata } },
                probe,
                Modern,
            );
        } catch (error: unknown) {
            signal.throwIfAborted();
            if (stdioFallback && error instanceof ConnectorMcpCheckStdioClosed) {
                return ReopenForInitialize;
            }
            if (
                probeTimeout?.aborted === true &&
                (error === probeTimeout.reason ||
                    (error instanceof Error && error.cause === probeTimeout.reason))
            ) {
                return null;
            }
            throw error;
        }
        if (response === null) {
            return null;
        }
        const discovery: Readonly<Record<string, unknown>> = this.#object(response);
        if (discovery['error'] !== undefined) {
            const code: unknown = this.#object(discovery['error'])['code'];
            if (typeof code !== 'number' || (DiscoveryErrors as readonly number[]).includes(code)) {
                throw new Error('The MCP server refused discovery.');
            }
            return null;
        }
        const result: Readonly<Record<string, unknown>> = this.#object(discovery['result']);
        const versions: unknown = result['supportedVersions'];
        if (versions === undefined) {
            return null;
        }
        if (!Array.isArray(versions) || !versions.includes(Modern)) {
            throw new Error('The MCP server returned no supported current protocol version.');
        }
        return await this.#list(peer, result, Modern, signal, selection, { _meta: this.#metadata });
    }

    static async #legacy(
        peer: HostMcpDiagnosticPeer,
        pin: string | undefined,
        signal: AbortSignal,
        selection: McpToolSelection,
    ): Promise<ConnectorMcpCheckResult> {
        if (pin === HostMcpRevision.Modern) {
            throw new Error('The MCP server does not offer the requested current protocol.');
        }
        const version: string = pin ?? '2025-06-18';
        const hello: Readonly<Record<string, unknown>> = this.#object(
            await peer.send(
                {
                    jsonrpc: '2.0',
                    id: 2,
                    method: 'initialize',
                    params: {
                        protocolVersion: version,
                        capabilities: {},
                        clientInfo: this.#client,
                    },
                },
                signal,
                version,
            ),
        );
        if (hello['error'] !== undefined) {
            throw new Error('The MCP server refused initialization.');
        }
        const initialized: Readonly<Record<string, unknown>> = this.#object(hello['result']);
        const chosen: unknown = initialized['protocolVersion'];
        if (
            typeof chosen !== 'string' ||
            chosen === HostMcpRevision.Modern ||
            !(HostMcpRevision.Supported as readonly string[]).includes(chosen) ||
            (pin !== undefined && chosen !== pin)
        ) {
            throw new Error('The MCP server returned an unsupported protocol version.');
        }
        await peer.send({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal, chosen);
        return await this.#list(peer, initialized, chosen, signal, selection, {});
    }

    static async #list(
        peer: HostMcpDiagnosticPeer,
        connection: Readonly<Record<string, unknown>>,
        version: string,
        signal: AbortSignal,
        selection: McpToolSelection,
        params: HostJsonObject,
    ): Promise<ConnectorMcpCheckResult> {
        const capabilities: Readonly<Record<string, unknown>> = this.#object(
            connection['capabilities'],
        );
        if (capabilities['tools'] === undefined) {
            return { tools: 0, checkedAt: Date.now() };
        }
        const seen: Set<string> = new Set();
        let cursor: string | undefined;
        let toolCount: number = 0;
        do {
            signal.throwIfAborted();
            const response: Readonly<Record<string, unknown>> = this.#object(
                await peer.send(
                    {
                        jsonrpc: '2.0',
                        id: 3 + seen.size,
                        method: 'tools/list',
                        params: cursor === undefined ? params : { ...params, cursor },
                    },
                    signal,
                    version,
                ),
            );
            const result: Readonly<Record<string, unknown>> = this.#object(response['result']);
            const entries: unknown = result['tools'];
            if (!Array.isArray(entries)) {
                throw new Error('The MCP server returned an invalid tool catalog.');
            }
            for (const entry of entries) {
                const name: unknown = this.#object(entry)['name'];
                if (typeof name !== 'string') {
                    throw new Error('The MCP server returned an invalid tool catalog.');
                }
                if (selection.allows(name)) {
                    toolCount += 1;
                }
            }
            const next: unknown = result['nextCursor'];
            if (next !== undefined) {
                if (typeof next !== 'string' || seen.has(next) || seen.size >= 10000) {
                    throw new Error('The MCP server returned an invalid tool cursor.');
                }
                seen.add(next);
            }
            cursor = next;
        } while (cursor !== undefined);
        return { tools: toolCount, checkedAt: Date.now() };
    }

    static #object(value: unknown): Readonly<Record<string, unknown>> {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error('The server did not return a valid MCP response.');
        }
        return value as Readonly<Record<string, unknown>>;
    }
}
