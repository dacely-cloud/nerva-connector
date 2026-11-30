// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { on, once } from 'node:events';
import {
    McpConfigHeaderEnvironment,
    type McpConfigHeaderPart,
} from 'nerva-connector-protocol/protocol/McpConfigHeaderEnvironment.js';
import WebSocket from 'ws';
import {
    HostMcpProtocol,
    HostMcpRevision,
    type HostJsonObject,
    type HostJsonValue,
    type HostMcpDiagnosticPeer,
} from './HostMcpProtocol.ts';
import { HostMcpHeaderEnvironment } from './HostMcpHeaderEnvironment.ts';
import { HostMcpWireLines } from './HostMcpWireLines.ts';

interface ConnectorMcpCheckEvent {
    readonly type: string;
    readonly data: string;
}

/** Send diagnostic MCP requests from the same computer that will use the server. */
export class ConnectorMcpCheckNetwork implements HostMcpDiagnosticPeer {
    #session: string | null = null;
    #version: string | undefined;
    #events: AsyncGenerator<ConnectorMcpCheckEvent> | null = null;
    #target: URL;
    readonly #stop: AbortController = new AbortController();
    readonly #allowLegacySseFallback: boolean;
    public readonly url: URL;
    public readonly headers: Headers;

    private constructor(url: URL, headers: Headers, allowLegacySseFallback: boolean) {
        this.url = url;
        this.headers = headers;
        this.#target = url;
        this.#allowLegacySseFallback = allowLegacySseFallback;
    }

    public static async connect(
        url: string,
        server: HostJsonObject,
        signal: AbortSignal,
    ): Promise<HostMcpDiagnosticPeer> {
        const target: URL = new URL(url);
        const headers: Headers = new Headers();
        const fields: HostJsonValue = server['headers'] ?? {};
        if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
            throw new Error('MCP headers must be an object of strings.');
        }
        const templates: Map<string, readonly McpConfigHeaderPart[]> = new Map();
        for (const [name, raw] of Object.entries(fields)) {
            if (typeof raw !== 'string') {
                throw new Error('MCP header values must be strings.');
            }
            headers.set(name, raw);
            const parts: readonly McpConfigHeaderPart[] | null =
                McpConfigHeaderEnvironment.parts(raw);
            if (parts !== null) {
                templates.set(name.toLowerCase(), parts);
            }
        }
        await HostMcpHeaderEnvironment.apply(headers, Object.fromEntries(templates), target);
        if (target.protocol === 'ws:' || target.protocol === 'wss:') {
            const rawProtocols: HostJsonValue = server['protocols'] ?? [];
            if (
                !Array.isArray(rawProtocols) ||
                rawProtocols.some((item: unknown): boolean => typeof item !== 'string')
            ) {
                throw new Error('MCP WebSocket protocols must be an array of strings.');
            }
            return await ConnectorMcpCheckSocket.open(
                target,
                headers,
                rawProtocols as string[],
                signal,
            );
        }
        if (server['oauth'] === true) {
            const { HostMcpOAuth }: typeof import('./HostMcpOAuth.ts') =
                await import('./HostMcpOAuth.ts');
            headers.set('authorization', await new HostMcpOAuth(target).authorization(signal));
        }
        const peer: ConnectorMcpCheckNetwork = new ConnectorMcpCheckNetwork(
            target,
            headers,
            (server['transport'] === null || server['transport'] === undefined) &&
                server['type'] === undefined &&
                server['oauth'] !== true,
        );
        if (server['type'] === 'sse' || server['transport'] === 'sse') {
            try {
                await peer.#openEventStream(signal);
            } catch (error: unknown) {
                await peer[Symbol.asyncDispose]();
                throw error;
            }
        }
        return peer;
    }

    async #openEventStream(signal: AbortSignal): Promise<void> {
        const headers: Headers = new Headers(this.headers);
        headers.set('accept', 'text/event-stream');
        const reply: Response = await fetch(this.url, {
            headers,
            redirect: 'error',
            signal: AbortSignal.any([signal, this.#stop.signal]),
        });
        if (
            reply.ok &&
            reply.headers.get('content-type')?.split(';')[0]?.trim() !== 'text/event-stream'
        ) {
            await reply.body?.cancel();
            throw new Error('The MCP endpoint did not provide an SSE stream.');
        }
        this.#events = ConnectorMcpCheckNetwork.#receiveEvents(
            ConnectorMcpCheckNetwork.#body(reply),
        );
        const event: IteratorResult<ConnectorMcpCheckEvent> = await this.#events.next();
        if (event.done === true || event.value.type !== 'endpoint') {
            throw new Error('The MCP event stream must advertise its POST endpoint first.');
        }
        const target: URL = new URL(event.value.data, this.url);
        if (
            target.origin !== this.url.origin ||
            target.username ||
            target.password ||
            target.hash
        ) {
            throw new Error('The MCP event stream changed its origin.');
        }
        this.#target = target;
    }

    public async send(
        message: HostJsonObject,
        signal: AbortSignal,
        version?: string,
    ): Promise<unknown> {
        const headers: Headers = new Headers(this.headers);
        headers.set('accept', 'application/json, text/event-stream');
        headers.set('content-type', 'application/json');
        const stream: AsyncGenerator<ConnectorMcpCheckEvent> | null = this.#events;
        const modern: boolean = version === HostMcpRevision.Modern;
        if (stream === null) {
            if (version !== undefined) {
                headers.set('mcp-protocol-version', version);
            }
            if (!modern && this.#session !== null) {
                headers.set('mcp-session-id', this.#session);
            }
            if (modern && typeof message['method'] === 'string') {
                headers.set('mcp-method', message['method']);
            }
        }
        const reply: Response = await fetch(this.#target, {
            method: 'POST',
            headers,
            body: JSON.stringify(message),
            redirect: 'error',
            signal,
        });
        const id: HostJsonValue | undefined = message['id'];
        if (
            modern &&
            stream === null &&
            message['method'] === HostMcpRevision.Discover &&
            id !== undefined &&
            [400, 404, 405, 415].includes(reply.status)
        ) {
            return await ConnectorMcpCheckNetwork.#rejectedHandshake(reply, id);
        }
        if (
            this.#allowLegacySseFallback &&
            this.#session === null &&
            stream === null &&
            !modern &&
            message['method'] === 'initialize' &&
            id !== undefined &&
            [400, 404, 405].includes(reply.status)
        ) {
            const rejected: unknown = await ConnectorMcpCheckNetwork.#rejectedHandshake(reply, id);
            if (rejected !== null) {
                return rejected;
            }
            await this.#openEventStream(signal);
            return await this.send(message, signal, version);
        }
        if (!reply.ok || id === undefined || stream !== null) {
            await reply.body?.cancel();
            if (!reply.ok) {
                throw new Error(`The MCP server returned HTTP ${reply.status.toString()}.`);
            }
            return id === undefined || stream === null
                ? undefined
                : await ConnectorMcpCheckNetwork.#matching(stream, id);
        }
        if (!modern) {
            this.#session ??= reply.headers.get('mcp-session-id');
            this.#version = version ?? this.#version;
        }
        if (reply.headers.get('content-type')?.startsWith('text/event-stream') === true) {
            const events: AsyncGenerator<ConnectorMcpCheckEvent> =
                ConnectorMcpCheckNetwork.#receiveEvents(ConnectorMcpCheckNetwork.#body(reply));
            try {
                return await ConnectorMcpCheckNetwork.#matching(events, id);
            } finally {
                await events.return(undefined);
            }
        }
        const result: unknown = await ConnectorMcpCheckNetwork.#json(reply);
        if (!HostMcpProtocol.matches(result, id)) {
            throw new Error('The MCP server replied to a different request.');
        }
        return result;
    }

    /** Preserve protocol-level errors when an HTTP endpoint rejects the handshake. */
    static async #rejectedHandshake(reply: Response, id: HostJsonValue): Promise<unknown> {
        if (reply.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
            await reply.body?.cancel();
            return null;
        }
        try {
            const result: unknown = await this.#json(reply, true);
            if (
                HostMcpProtocol.matches(result, id) &&
                typeof result === 'object' &&
                result !== null &&
                Object.hasOwn(result, 'error')
            ) {
                return result;
            }
            return null;
        } catch (error: unknown) {
            if (error instanceof SyntaxError) {
                return null;
            }
            throw error;
        }
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        this.#stop.abort();
        await this.#events?.return(undefined).catch((): void => undefined);
        if (this.#session !== null) {
            const headers: Headers = new Headers(this.headers);
            headers.set('mcp-session-id', this.#session);
            if (this.#version !== undefined) {
                headers.set('mcp-protocol-version', this.#version);
            }
            try {
                const reply: Response = await fetch(this.url, {
                    method: 'DELETE',
                    headers,
                    redirect: 'error',
                    signal: AbortSignal.timeout(1000),
                });
                await reply.body?.cancel();
            } catch {
                // A server may close or decline explicit session termination.
            }
        }
    }

    static async #matching(
        events: AsyncGenerator<ConnectorMcpCheckEvent>,
        id: HostJsonValue,
    ): Promise<unknown> {
        for (;;) {
            const event: IteratorResult<ConnectorMcpCheckEvent> = await events.next();
            if (event.done === true) {
                throw new Error('The MCP stream closed before its reply.');
            }
            if (event.value.type === 'message') {
                const result: unknown = JSON.parse(event.value.data);
                if (HostMcpProtocol.matches(result, id)) {
                    return result;
                }
            }
        }
    }

    static async #json(reply: Response, acceptFailure: boolean = false): Promise<unknown> {
        const chunks: Buffer[] = [];
        for await (const bytes of this.#body(reply, acceptFailure)) {
            chunks.push(bytes);
        }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    }

    static async *#body(reply: Response, acceptFailure: boolean = false): AsyncGenerator<Buffer> {
        if ((!reply.ok && !acceptFailure) || reply.body === null) {
            await reply.body?.cancel();
            throw new Error(`The MCP server returned HTTP ${reply.status.toString()}.`);
        }
        const reader: ReadableStreamDefaultReader<Uint8Array> = reply.body.getReader();
        let length: number = 0;
        try {
            for (;;) {
                const part: ReadableStreamReadResult<Uint8Array> = await reader.read();
                if (part.done) {
                    return;
                }
                length += part.value.byteLength;
                if (length > HostMcpProtocol.maximumBytes) {
                    throw new Error('The MCP response exceeds the diagnostic size limit.');
                }
                yield Buffer.from(part.value);
            }
        } finally {
            await reader.cancel().catch((): void => undefined);
            reader.releaseLock();
        }
    }

    static async *#receiveEvents(
        data: AsyncIterable<Buffer>,
    ): AsyncGenerator<ConnectorMcpCheckEvent> {
        let type: string = 'message';
        const lines: string[] = [];
        for await (const raw of HostMcpWireLines.read(data)) {
            const line: string = raw.replace(/\r$/u, '');
            if (line.startsWith('event:')) {
                type = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
                lines.push(line.slice(5).replace(/^ /u, ''));
            } else if (line === '') {
                if (lines.length > 0) {
                    yield { type, data: lines.join('\n') };
                }
                type = 'message';
                lines.length = 0;
            }
        }
    }
}

/** Treat each WebSocket text message as one exact diagnostic JSON-RPC frame. */
class ConnectorMcpCheckSocket implements HostMcpDiagnosticPeer {
    public readonly socket: WebSocket;

    private constructor(socket: WebSocket) {
        this.socket = socket;
    }

    public static async open(
        url: URL,
        headers: Headers,
        protocols: string[],
        signal: AbortSignal,
    ): Promise<ConnectorMcpCheckSocket> {
        const socket: WebSocket = new WebSocket(url, protocols, {
            headers: Object.fromEntries(headers),
            maxPayload: HostMcpProtocol.maximumBytes,
            handshakeTimeout: 10000,
        });
        socket.on('error', (): void => undefined);
        try {
            await once(socket, 'open', { signal });
            return new ConnectorMcpCheckSocket(socket);
        } catch (error: unknown) {
            socket.terminate();
            throw error;
        }
    }

    public async send(message: HostJsonObject, signal: AbortSignal): Promise<unknown> {
        const id: HostJsonValue | undefined = message['id'];
        if (id === undefined) {
            this.socket.send(JSON.stringify(message));
            return undefined;
        }
        const input: NodeJS.AsyncIterator<unknown[]> = on(this.socket, 'message', {
            signal,
            close: ['close'],
        });
        try {
            this.socket.send(JSON.stringify(message));
            for await (const [frame, binary] of input) {
                if (binary !== false || !Buffer.isBuffer(frame)) {
                    throw new Error('The MCP WebSocket returned an invalid text frame.');
                }
                const result: unknown = JSON.parse(
                    new TextDecoder('utf-8', { fatal: true }).decode(frame),
                );
                if (HostMcpProtocol.matches(result, id)) {
                    return result;
                }
            }
            throw new Error('The MCP WebSocket closed before its reply.');
        } finally {
            await input.return?.();
        }
    }

    public [Symbol.asyncDispose](): Promise<void> {
        this.socket.terminate();
        return Promise.resolve();
    }
}
