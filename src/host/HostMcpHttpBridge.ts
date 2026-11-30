// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ExecutionMachineBoundary as MachineBoundary } from 'nerva-connector-protocol/execution/ExecutionMachineBoundary.js';
import type { HostMcpOAuth } from './HostMcpOAuth.ts';
import { HostMcpHeaderEnvironment } from './HostMcpHeaderEnvironment.ts';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';

interface HostMcpRequest {
    readonly abort: AbortController;
    reader: ReadableStreamDefaultReader<Uint8Array> | null;
    pending: Uint8Array | null;
    reading: boolean;
}

/** Runs HTTP from the selected device. One pull grants one bounded response chunk. */
export class HostMcpHttpBridge {
    static readonly #lineLimit: number = 1048576;
    static readonly #chunkLimit: number = 16384;
    readonly #requests: Map<number, HostMcpRequest> = new Map();
    readonly #origin: string;
    readonly #authenticatedEndpoint: URL | null;
    #authorization: Promise<HostMcpOAuth> | null = null;
    readonly #legacySse: boolean;

    public constructor(origin: string, authenticatedEndpoint?: string, legacySse: boolean = false) {
        const url: URL = new URL(origin);
        if (url.origin !== origin || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
            throw new Error('Invalid MCP HTTP origin');
        }
        this.#origin = origin;
        this.#legacySse = legacySse;
        const endpoint: URL | null =
            authenticatedEndpoint === undefined ? null : new URL(authenticatedEndpoint);
        if (endpoint !== null && endpoint.origin !== origin) {
            throw new Error('Invalid MCP OAuth endpoint');
        }
        this.#authenticatedEndpoint = endpoint;
    }

    async #oauth(endpoint: URL): Promise<HostMcpOAuth> {
        const { HostMcpOAuth }: typeof import('./HostMcpOAuth.ts') =
            await import('./HostMcpOAuth.ts');
        return new HostMcpOAuth(endpoint);
    }

    public async run(): Promise<void> {
        process.stdout.on('error', (): void => {
            process.stdin.destroy();
        });
        const parts: Buffer[] = [];
        let size: number = 0;
        try {
            for await (const raw of process.stdin) {
                if (!Buffer.isBuffer(raw)) {
                    throw new Error('Invalid MCP HTTP input bytes');
                }
                let offset: number = 0;
                while (offset < raw.length) {
                    const newline: number = raw.indexOf(10, offset);
                    const end: number = newline === -1 ? raw.length : newline;
                    const part: Buffer = raw.subarray(offset, end);
                    size += part.length;
                    if (size > HostMcpHttpBridge.#lineLimit) {
                        throw new Error('MCP HTTP request is too large');
                    }
                    parts.push(part);
                    if (newline !== -1) {
                        const message: unknown = JSON.parse(
                            Buffer.concat(parts, size).toString('utf8'),
                        );
                        this.#dispatch(message);
                        parts.length = 0;
                        size = 0;
                    }
                    offset = end + 1;
                }
            }
        } finally {
            for (const request of this.#requests.values()) {
                request.abort.abort();
            }
        }
    }

    #dispatch(raw: unknown): void {
        const message: Readonly<Record<string, unknown>> = Boundary.record(raw, [
            'id',
            'kind',
            'url',
            'method',
            'headers',
            'headerEnvironment',
            'body',
        ]);
        const id: unknown = message['id'];
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
            throw new Error('Invalid MCP HTTP request ID');
        }
        const request: HostMcpRequest | undefined = this.#requests.get(id);
        switch (message['kind']) {
            case 'open':
                if (request !== undefined || this.#requests.size >= 32) {
                    throw new Error('MCP HTTP request limit exceeded');
                }
                this.#start(id, message);
                return;
            case 'pull':
                if (request !== undefined && request.reader !== null && !request.reading) {
                    request.reading = true;
                    void this.#pull(id, request, request.reader);
                }
                return;
            case 'cancel':
                this.#requests.delete(id);
                request?.abort.abort();
                return;
            default:
                throw new Error('Invalid MCP HTTP request frame');
        }
    }

    #start(id: number, message: Readonly<Record<string, unknown>>): void {
        const url: URL = new URL(MachineBoundary.text(message['url'], 16384));
        if (
            url.origin !== this.#origin ||
            url.username !== '' ||
            url.password !== '' ||
            url.hash !== ''
        ) {
            throw new Error('MCP HTTP request left its configured origin');
        }
        const method: unknown = message['method'];
        const body: unknown = message['body'];
        if (
            (method !== 'GET' && method !== 'POST' && method !== 'DELETE') ||
            (body !== null && (typeof body !== 'string' || method !== 'POST'))
        ) {
            throw new Error('Invalid MCP HTTP request method or body');
        }
        const headers: Headers = new Headers();
        for (const pair of Boundary.array(message['headers'], 128)) {
            const entries: readonly unknown[] = Boundary.array(pair, 2);
            headers.append(
                MachineBoundary.text(entries[0], 256),
                MachineBoundary.text(entries[1], 16384),
            );
        }
        try {
            HostMcpHeaderEnvironment.apply(headers, message['headerEnvironment']);
        } catch {
            void this.#send(JSON.stringify({ id, kind: 'error', code: 'environment' }));
            return;
        }
        const request: HostMcpRequest = {
            abort: new AbortController(),
            reader: null,
            pending: null,
            reading: false,
        };
        this.#requests.set(id, request);
        void this.#open(id, request, url, { method, headers, body }, headers);
    }

    async #open(
        id: number,
        request: HostMcpRequest,
        url: URL,
        init: RequestInit,
        headers: Headers,
    ): Promise<void> {
        if (this.#authenticatedEndpoint !== null) {
            if (url.href !== this.#authenticatedEndpoint.href && !this.#legacySse) {
                this.#requests.delete(id);
                await this.#send(JSON.stringify({ id, kind: 'error', code: 'oauth' }));
                return;
            }
            try {
                this.#authorization ??= this.#oauth(this.#authenticatedEndpoint);
                headers.set('authorization', await (await this.#authorization).authorization());
            } catch {
                this.#requests.delete(id);
                if (!request.abort.signal.aborted) {
                    await this.#send(JSON.stringify({ id, kind: 'error', code: 'oauth' }));
                }
                return;
            }
        }
        try {
            const response: Response = await fetch(url, {
                ...init,
                redirect: 'manual',
                signal: request.abort.signal,
            });
            if (request.abort.signal.aborted) {
                await response.body?.cancel();
                return;
            }
            request.reader = response.body?.getReader() ?? null;
            if (request.reader === null) {
                this.#requests.delete(id);
            }
            await this.#send(
                JSON.stringify({
                    id,
                    kind: 'head',
                    status: response.status,
                    headers: [...response.headers],
                    body: request.reader !== null,
                }),
            );
        } catch {
            this.#fail(id, request);
        }
    }

    async #pull(
        id: number,
        request: HostMcpRequest,
        reader: ReadableStreamDefaultReader<Uint8Array>,
    ): Promise<void> {
        try {
            if (request.pending === null) {
                const result: ReadableStreamReadResult<Uint8Array> = await reader.read();
                if (request.abort.signal.aborted) {
                    return;
                }
                if (result.done) {
                    this.#requests.delete(id);
                    reader.releaseLock();
                    await this.#send(JSON.stringify({ id, kind: 'end' }));
                    return;
                }
                request.pending = result.value;
            }
            const length: number = Math.min(request.pending.length, HostMcpHttpBridge.#chunkLimit);
            const data: string = Buffer.from(request.pending.subarray(0, length)).toString(
                'base64',
            );
            request.pending =
                length === request.pending.length ? null : request.pending.subarray(length);
            request.reading = false;
            await this.#send(JSON.stringify({ id, kind: 'chunk', data }));
        } catch {
            this.#fail(id, request);
        }
    }

    #fail(id: number, request: HostMcpRequest): void {
        this.#requests.delete(id);
        if (!request.abort.signal.aborted) {
            request.abort.abort();
            void this.#send(JSON.stringify({ id, kind: 'error' }));
        }
    }

    #send(line: string): Promise<void> {
        return new Promise<void>((resolve: () => void): void => {
            process.stdout.write(line + '\n', (error?: Error | null): void => {
                if (error != null) {
                    process.stdin.destroy();
                }
                resolve();
            });
        });
    }
}
