// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { Readable, Writable } from 'node:stream';
import { HostWorkspaceLimits } from './HostWorkspaceTypes.js';
import {
    HostMcpProtocol,
    HostMcpRevision,
    type HostMcpRequest,
    type HostMcpTools,
    type HostMcpTool,
    type HostJsonValue,
    type HostJsonObject,
} from './HostMcpProtocol.js';

/** One explicit MCP initialization lifecycle, independent of connector pairing. */
const HostMcpState = {
    New: 0,
    Negotiated: 1,
    Ready: 2,
} as const;

/** State transitions use only the declared protocol lifecycle values. */
type HostMcpState = (typeof HostMcpState)[keyof typeof HostMcpState];

const HOST_MCP_INFO = { name: 'nerva-connector-host', version: '0.1.0' } as const;
const HOST_MCP_CACHE = { ttlMs: 0, cacheScope: 'private' } as const;

interface HostMcpCatalogResult {
    readonly tools: readonly HostMcpTool[];
    readonly ttlMs?: number;
    readonly cacheScope?: 'private';
}

interface HostMcpActiveCall {
    readonly stop: AbortController;
    readonly work: Promise<void>;
}

/** Bounded stdio MCP transport; stdout contains protocol messages exclusively. */
export class HostMcpServer {
    static readonly #decoder: TextDecoder = new TextDecoder('utf-8', { fatal: true });
    #state: HostMcpState = HostMcpState.New;
    #running: boolean = false;
    readonly #active: Map<string | number, HostMcpActiveCall> = new Map();
    #retained: number = 0;

    /** The caller owns authorization, tool resources, and the input/output stream lifecycle. */
    public constructor(
        public readonly service: HostMcpTools,
        public readonly input: Readable,
        public readonly output: Writable,
        public readonly outputTimeoutMs: number = 10000,
    ) {
        if (
            !Number.isSafeInteger(outputTimeoutMs) ||
            outputTimeoutMs < 1 ||
            outputTimeoutMs > 60000
        ) {
            throw new Error('Invalid output deadline');
        }
    }

    /** Protocol setup stays ordered while independent tool requests execute and complete by ID. */
    public async run(signal: AbortSignal): Promise<void> {
        if (this.#running) {
            throw new Error('MCP server already started');
        }
        this.#running = true;
        signal.throwIfAborted();
        const stop: AbortController = new AbortController();
        const lifetime: AbortSignal = AbortSignal.any([signal, stop.signal]);
        let pending: Buffer = Buffer.alloc(0);
        const abort: () => void = (): void => {
            this.input.destroy();
        };
        const outputError: (error: Error) => void = (error: Error): void => {
            stop.abort(error);
            this.input.destroy(error);
        };
        this.output.on('error', outputError);
        signal.addEventListener('abort', abort, { once: true });
        try {
            for await (const raw of this.input) {
                if (!Buffer.isBuffer(raw)) {
                    throw new Error('Expected MCP bytes');
                }
                let offset: number = 0;
                while (offset < raw.byteLength) {
                    signal.throwIfAborted();
                    const newline: number = raw.indexOf(0x0a, offset);
                    const end: number = newline < 0 ? raw.byteLength : newline;
                    const part: Buffer = raw.subarray(offset, end);
                    if (pending.byteLength + part.byteLength > HostMcpProtocol.maximumBytes) {
                        throw new Error('MCP frame limit exceeded');
                    }
                    pending =
                        pending.byteLength === 0
                            ? Buffer.from(part)
                            : Buffer.concat([pending, part]);
                    if (newline < 0) {
                        break;
                    }
                    await this.#line(pending, lifetime);
                    pending = Buffer.alloc(0);
                    offset = end + 1;
                }
            }
            if (pending.byteLength !== 0 && !signal.aborted) {
                await this.#error(null, -32700, 'Incomplete MCP message', signal);
            }
            if (!lifetime.aborted && this.#active.size !== 0) {
                const drained: Promise<void> = Promise.all(
                    [...this.#active.values()].map(
                        (call: HostMcpActiveCall): Promise<void> => call.work,
                    ),
                ).then((): void => undefined);
                const ended: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
                const abortDrain = (): void => ended.resolve(undefined);
                lifetime.addEventListener('abort', abortDrain, { once: true });
                try {
                    await Promise.race([drained, ended.promise]);
                } finally {
                    lifetime.removeEventListener('abort', abortDrain);
                }
            }
            if (stop.signal.aborted && !signal.aborted) {
                stop.signal.throwIfAborted();
            }
        } catch (caught: unknown) {
            if (!signal.aborted) {
                throw caught;
            }
        } finally {
            stop.abort();
            signal.removeEventListener('abort', abort);
            this.output.removeListener('error', outputError);
        }
    }

    async #line(bytes: Buffer, signal: AbortSignal): Promise<void> {
        let raw: unknown;
        try {
            raw = JSON.parse(HostMcpServer.#decoder.decode(bytes));
        } catch {
            await this.#error(null, -32700, 'Invalid JSON', signal);
            return;
        }
        let request: HostMcpRequest;
        try {
            request = HostMcpProtocol.request(raw);
        } catch {
            await this.#error(null, -32600, 'Invalid request', signal);
            return;
        }
        if (request.notification) {
            if (request.method === 'notifications/cancelled') {
                const id: HostJsonValue | undefined = request.params['requestId'];
                if (typeof id === 'string' || typeof id === 'number') {
                    this.#active.get(id)?.stop.abort();
                }
            }
            if (
                request.method === 'notifications/initialized' &&
                this.#state === HostMcpState.Negotiated
            ) {
                this.#state = HostMcpState.Ready;
            }
            return;
        }
        const rawMetadata: HostJsonValue | undefined = request.params['_meta'];
        const metadata: HostJsonObject | undefined = this.#record(rawMetadata)
            ? rawMetadata
            : undefined;
        const version: HostJsonValue | undefined = metadata?.[HostMcpRevision.Version];
        if (request.method === 'server/discover' || version !== undefined) {
            if (typeof version !== 'string') {
                return this.#invalidParams(request, signal);
            }
            if (version !== HostMcpRevision.Modern) {
                return this.#error(request.id, -32022, 'Unsupported protocol version', signal, {
                    supported: HostMcpRevision.Supported,
                    requested: version,
                });
            }
            if (!this.#record(metadata?.[HostMcpRevision.ClientCapabilities])) {
                return this.#invalidParams(request, signal);
            }
            if (request.method === 'server/discover') {
                return this.#response(
                    request.id,
                    {
                        supportedVersions: HostMcpRevision.Supported,
                        capabilities: { tools: {} },
                        ...HOST_MCP_CACHE,
                    },
                    true,
                    signal,
                );
            }
            return this.#dispatch(request, true, signal, bytes.length);
        }
        if (request.method === 'initialize') {
            const info: HostJsonValue | undefined = request.params['clientInfo'];
            const requested: HostJsonValue | undefined = request.params['protocolVersion'];
            if (
                this.#state !== HostMcpState.New ||
                typeof requested !== 'string' ||
                !this.#record(request.params['capabilities']) ||
                !this.#record(info) ||
                typeof info['name'] !== 'string' ||
                typeof info['version'] !== 'string'
            ) {
                return this.#invalidParams(request, signal);
            }
            this.#state = HostMcpState.Negotiated;
            return this.#response(
                request.id,
                {
                    protocolVersion: HostMcpProtocol.legacyVersion(requested),
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: HOST_MCP_INFO,
                },
                false,
                signal,
            );
        }
        if (
            this.#state !== HostMcpState.Ready &&
            !(request.method === 'ping' && this.#state === HostMcpState.Negotiated)
        ) {
            return this.#error(request.id, -32002, 'MCP initialization required', signal);
        }
        return this.#dispatch(request, false, signal, bytes.length);
    }

    async #dispatch(
        request: HostMcpRequest,
        modern: boolean,
        signal: AbortSignal,
        bytes: number,
    ): Promise<void> {
        if (request.method === 'ping') {
            return this.#response(request.id, {}, modern, signal);
        }
        if (request.method === 'tools/list') {
            return this.#response(
                request.id,
                {
                    tools: this.service.tools,
                    ...(modern ? HOST_MCP_CACHE : {}),
                },
                modern,
                signal,
            );
        }
        if (request.method !== 'tools/call') {
            return this.#error(request.id, -32601, 'Unknown method', signal);
        }
        const name: HostJsonValue | undefined = request.params['name'];
        const args: HostJsonValue | undefined = request.params['arguments'];
        if (
            typeof name !== 'string' ||
            !this.service.tools.some((tool: HostMcpTool): boolean => tool.name === name) ||
            (args !== undefined && !this.#record(args))
        ) {
            return this.#invalidParams(request, signal);
        }
        const id: string | number | null = request.id;
        if (id === null || this.#active.has(id)) {
            return this.#error(id, -32600, 'Duplicate or missing MCP request ID', signal);
        }
        // Budget in-flight parsed input and per-request state, independently of the number of agents.
        const retained: number = bytes + 512;
        if (this.#retained + retained > HostWorkspaceLimits.streamBytes) {
            return this.#error(id, -32000, 'Pending MCP input exceeds the stream budget', signal);
        }
        this.#retained += retained;
        const stop: AbortController = new AbortController();
        const work: Promise<void> = this.#call(
            id,
            name,
            args ?? {},
            modern,
            signal,
            AbortSignal.any([signal, stop.signal]),
        );
        this.#active.set(id, { stop, work });
        const done = (): void => {
            this.#active.delete(id);
            this.#retained -= retained;
        };
        void work.then(done, (error: unknown): void => {
            done();
            if (!signal.aborted) {
                this.input.destroy(error instanceof Error ? error : new Error('MCP output failed'));
            }
        });
    }

    async #call(
        id: string | number,
        name: string,
        args: HostJsonObject,
        modern: boolean,
        lifetime: AbortSignal,
        signal: AbortSignal,
    ): Promise<void> {
        let text: string;
        let isError: boolean = false;
        try {
            text = await this.service.call(name, args, undefined, signal);
        } catch {
            text = 'Host operation failed. Verify before retrying.';
            isError = true;
        }
        if (!signal.aborted) {
            await this.#response(
                id,
                { content: [{ type: 'text', text }], isError },
                modern,
                lifetime,
            );
        }
    }

    #invalidParams(request: HostMcpRequest, signal: AbortSignal): Promise<void> {
        return this.#error(request.id, -32602, 'Invalid MCP parameters', signal);
    }

    #record(value: HostJsonValue | undefined): value is HostJsonObject {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    async #response(
        id: string | number | null,
        result: HostJsonObject | HostMcpCatalogResult,
        modern: boolean,
        signal: AbortSignal,
    ): Promise<void> {
        await this.#write(
            JSON.stringify({
                jsonrpc: '2.0',
                id,
                result: modern
                    ? {
                          ...result,
                          resultType: 'complete',
                          _meta: { [HostMcpRevision.ServerInfo]: HOST_MCP_INFO },
                      }
                    : result,
            }),
            signal,
        );
    }

    async #error(
        id: string | number | null,
        code: number,
        message: string,
        signal: AbortSignal,
        data?: HostJsonObject,
    ): Promise<void> {
        await this.#write(
            JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } }),
            signal,
        );
    }

    async #write(text: string, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        if (this.output.writableLength > HostWorkspaceLimits.streamBytes) {
            throw new Error('MCP output backlog exceeds the stream budget');
        }
        await new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
            const finish: (error?: Error | null) => void = (error?: Error | null): void => {
                clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                if (error != null) {
                    reject(error);
                } else {
                    resolve();
                }
            };
            const abort: () => void = (): void => {
                this.output.destroy();
                finish(new Error('MCP output aborted'));
            };
            const timer: NodeJS.Timeout = setTimeout((): void => {
                this.output.destroy();
                finish(new Error('MCP output deadline hit'));
            }, this.outputTimeoutMs);
            signal.addEventListener('abort', abort, { once: true });
            try {
                this.output.write(text + '\n', finish);
            } catch (caught: unknown) {
                finish(caught instanceof Error ? caught : new Error('MCP output failed'));
            }
        });
    }
}
