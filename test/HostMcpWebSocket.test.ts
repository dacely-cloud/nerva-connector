// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import type { HostProcessSnapshot } from '../src/host/HostWorkspaceTypes.js';
import { HostWorkspaceFixture } from './support/HostWorkspaceFixture.js';

class WebSocketFixturePipe {
    #cursor: bigint = 0n;
    #pending: string = '';
    readonly #decoder: StringDecoder = new StringDecoder('utf8');

    public constructor(
        public readonly fixture: HostWorkspaceFixture,
        public readonly id: string,
    ) {}

    public async send(message: Readonly<Record<string, unknown>>): Promise<void> {
        await this.fixture.host.input(this.id, Buffer.from(JSON.stringify(message) + '\n'), false);
    }

    public async read(): Promise<unknown> {
        for (let attempt: number = 0; attempt < 200; attempt++) {
            const newline: number = this.#pending.indexOf('\n');
            if (newline >= 0) {
                const line: string = this.#pending.slice(0, newline);
                this.#pending = this.#pending.slice(newline + 1);
                const decoded: unknown = JSON.parse(line);
                return decoded;
            }
            const output: HostProcessSnapshot = await this.fixture.host.output(
                this.id,
                this.#cursor,
                0n,
                32768,
            );
            if (output.stdout.truncated) {
                throw new Error('MCP WebSocket fixture output was lost');
            }
            this.#cursor = output.stdout.nextOffset;
            this.#pending += this.#decoder.write(output.stdout.bytes);
            if (!output.running && !this.#pending.includes('\n')) {
                throw new Error('Original MCP WebSocket process exited without a reply');
            }
            await wait(10);
        }
        throw new Error('Timed out waiting for the original MCP WebSocket process');
    }
}

const cases: readonly (string | null)[] = ((): readonly (string | null)[] => {
    const application: string | undefined = process.env['NERVA_MCP_TEST_APP'];
    return application === undefined
        ? [null]
        : [null, resolve(dirname(application), 'nerva-connector-host-worker.mjs')];
})();

it.each(cases)(
    'runs one text-framed MCP socket with device-local headers from %s',
    async (artifact: string | null): Promise<void> => {
        const endpoint: WebSocketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
        const upgraded: PromiseWithResolvers<IncomingMessage> =
            Promise.withResolvers<IncomingMessage>();
        const closed: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        const methods: string[] = [];
        endpoint.on('connection', (socket: WebSocket, request: IncomingMessage): void => {
            upgraded.resolve(request);
            socket.on('close', (): void => closed.resolve(undefined));
            socket.send(
                JSON.stringify(
                    { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
                    null,
                    2,
                ),
            );
            socket.on('message', (payload: RawData, binary: boolean): void => {
                if (binary || !Buffer.isBuffer(payload)) {
                    socket.close(1003);
                    return;
                }
                const parsed: unknown = JSON.parse(payload.toString('utf8'));
                const message: Readonly<Record<string, unknown>> = Boundary.record(parsed, [
                    'jsonrpc',
                    'id',
                    'method',
                    'params',
                ]);
                methods.push(String(message['method']));
                socket.send(
                    JSON.stringify(
                        {
                            jsonrpc: '2.0',
                            id: message['id'],
                            result: {
                                resultType: 'complete',
                                content: [{ type: 'text', text: 'approved café' }],
                            },
                        },
                        null,
                        2,
                    ),
                );
            });
        });
        await once(endpoint, 'listening');
        try {
            await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
            const start: HostProcessSnapshot = await fixture.host.start({
                executable: artifact === null ? 'nerva-connector:mcp-ws' : process.execPath,
                arguments: artifact === null ? [] : [artifact, 'mcp-ws'],
                shell: null,
                command: null,
                directory: null,
                environment: { NERVA_MCP_WS_FIXTURE_KEY: 'selected-device' },
                timeoutMs: 10000,
            });
            const pipe: WebSocketFixturePipe = new WebSocketFixturePipe(fixture, start.processId);
            const origin: string =
                'ws://127.0.0.1:' + (endpoint.address() as AddressInfo).port.toString();
            await pipe.send({
                url: origin + '/mcp?fixture=1',
                protocols: ['fixture-mcp'],
                headers: [['authorization', 'Bearer {env:NERVA_MCP_WS_FIXTURE_KEY}']],
                headerEnvironment: {
                    authorization: ['Bearer ', { name: 'NERVA_MCP_WS_FIXTURE_KEY' }],
                },
                timeoutMs: 2000,
            });
            const request: IncomingMessage | null = await Promise.race([
                upgraded.promise,
                wait(5000, null, { ref: false }),
            ]);
            if (request === null) {
                throw new Error('MCP WebSocket did not upgrade');
            }
            expect(request.url).toBe('/mcp?fixture=1');
            expect(request.headers.authorization).toBe('Bearer selected-device');
            expect(request.headers['sec-websocket-protocol']).toBe('fixture-mcp');
            expect(await pipe.read()).toEqual({
                jsonrpc: '2.0',
                method: 'notifications/tools/list_changed',
            });
            await pipe.send({
                jsonrpc: '2.0',
                id: 4,
                method: 'tools/call',
                params: { name: 'describe' },
            });
            expect(await pipe.read()).toEqual({
                jsonrpc: '2.0',
                id: 4,
                result: {
                    resultType: 'complete',
                    content: [{ type: 'text', text: 'approved café' }],
                },
            });
            expect(methods).toEqual(['tools/call']);
            await fixture.host.input(start.processId, Buffer.alloc(0), true);
            expect(
                await Promise.race([closed.promise, wait(5000, 'open', { ref: false })]),
            ).toBeUndefined();
            await fixture.host.release(start.processId);
        } finally {
            for (const socket of endpoint.clients) {
                socket.terminate();
            }
            await new Promise<void>((resolve: () => void): void => {
                endpoint.close((): void => resolve());
            });
        }
    },
    15000,
);
