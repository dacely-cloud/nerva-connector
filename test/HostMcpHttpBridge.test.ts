// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { HostWorkspaceFixture } from './support/HostWorkspaceFixture.js';
import type { HostProcessSnapshot } from '../src/host/HostWorkspaceTypes.js';

class HostBridgeTestPipe {
    #cursor: bigint = 0n;
    #output: string = '';

    public constructor(
        public readonly fixture: HostWorkspaceFixture,
        public readonly processId: string,
    ) {}

    public async send(frame: Readonly<Record<string, unknown>>): Promise<void> {
        await this.fixture.host.input(
            this.processId,
            Buffer.from(JSON.stringify(frame) + '\n'),
            false,
        );
    }

    public async receive(): Promise<Readonly<Record<string, unknown>>> {
        for (let attempt: number = 0; attempt < 150; attempt++) {
            const newline: number = this.#output.indexOf('\n');
            if (newline >= 0) {
                const raw: unknown = JSON.parse(this.#output.slice(0, newline));
                this.#output = this.#output.slice(newline + 1);
                return Boundary.record(raw, [
                    'id',
                    'kind',
                    'status',
                    'headers',
                    'body',
                    'data',
                    'code',
                ]);
            }
            const snapshot: HostProcessSnapshot = await this.fixture.host.output(
                this.processId,
                this.#cursor,
                0n,
                32768,
            );
            expect(snapshot.stdout.truncated).toBe(false);
            this.#cursor = snapshot.stdout.nextOffset;
            this.#output += snapshot.stdout.bytes.toString('utf8');
            await wait(10);
        }
        throw new Error('Missing native MCP HTTP response');
    }
}

it('uses the retained host process for concurrent HTTP, bounds pulls, and cancels the exact SSE response', async (): Promise<void> => {
    const streamClosed: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
    const body: string = 'x'.repeat(24000);
    const listener: Server = createServer(
        (request: IncomingMessage, reply: ServerResponse): void => {
            if (request.url === '/events') {
                reply.once('close', (): void => streamClosed.resolve(undefined));
                reply.writeHead(200, { 'content-type': 'text/event-stream' });
                reply.write(': open\n\n');
            } else {
                reply.setHeader('x-received-token', request.headers.authorization ?? '');
                reply.end(body);
            }
        },
    );
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    try {
        await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
        const origin: string =
            'http://127.0.0.1:' + (listener.address() as AddressInfo).port.toString();
        const start: HostProcessSnapshot = await fixture.host.start({
            executable: 'nerva-connector:mcp-http',
            arguments: [origin],
            shell: null,
            command: null,
            directory: null,
            environment: { NERVA_MCP_FIXTURE_TOKEN: 'selected-connector' },
            timeoutMs: 10000,
        });
        const pipe: HostBridgeTestPipe = new HostBridgeTestPipe(fixture, start.processId);
        await pipe.send({
            id: 1,
            kind: 'open',
            url: origin + '/events',
            method: 'GET',
            headers: [],
            body: null,
        });
        expect(await pipe.receive()).toMatchObject({
            id: 1,
            kind: 'head',
            status: 200,
            body: true,
        });
        await pipe.send({
            id: 2,
            kind: 'open',
            url: origin + '/call',
            method: 'POST',
            headers: [['authorization', 'Bearer {env:NERVA_MCP_FIXTURE_TOKEN}']],
            headerEnvironment: {
                authorization: ['Bearer ', { name: 'NERVA_MCP_FIXTURE_TOKEN' }],
            },
            body: '{}',
        });
        const head: Readonly<Record<string, unknown>> = await pipe.receive();
        expect(head).toMatchObject({
            id: 2,
            kind: 'head',
            status: 200,
        });
        expect(head['headers']).toContainEqual(['x-received-token', 'Bearer selected-connector']);
        let text: string = '';
        for (;;) {
            await pipe.send({ id: 2, kind: 'pull' });
            const response: Readonly<Record<string, unknown>> = await pipe.receive();
            expect(response['id']).toBe(2);
            if (response['kind'] === 'end') {
                break;
            }
            const data: unknown = response['data'];
            if (typeof data !== 'string') {
                throw new Error('Missing HTTP response data');
            }
            const bytes: Buffer = Buffer.from(data, 'base64');
            expect(bytes.length).toBeLessThanOrEqual(16384);
            text += bytes.toString('utf8');
        }
        expect(text).toBe(body);
        await pipe.send({
            id: 3,
            kind: 'open',
            url: origin + '/call',
            method: 'GET',
            headers: [['authorization', '{env:NERVA_NOT_SET_IN_MCP_FIXTURE}']],
            body: null,
            headerEnvironment: {
                authorization: [{ name: 'NERVA_NOT_SET_IN_MCP_FIXTURE' }],
            },
        });
        expect(await pipe.receive()).toEqual({ id: 3, kind: 'error', code: 'environment' });
        await pipe.send({ id: 1, kind: 'cancel' });
        await streamClosed.promise;
        await fixture.host.stop(start.processId);
        await fixture.host.release(start.processId);
    } finally {
        listener.closeAllConnections();
        await new Promise<void>((resolve: () => void): void => {
            listener.close((): void => resolve());
        });
    }
}, 15000);

it('keeps one bridge serving every agent request beyond thirty-two open streams instead of ending it', async (): Promise<void> => {
    let open: number = 0;
    const listener: Server = createServer(
        (request: IncomingMessage, reply: ServerResponse): void => {
            if (request.url === '/events') {
                open += 1;
                reply.once('close', (): void => {
                    open -= 1;
                });
                reply.writeHead(200, { 'content-type': 'text/event-stream' });
                reply.write(': open\n\n');
            } else {
                reply.end('{}');
            }
        },
    );
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    try {
        await using fixture: HostWorkspaceFixture = await HostWorkspaceFixture.create();
        const origin: string =
            'http://127.0.0.1:' + (listener.address() as AddressInfo).port.toString();
        const start: HostProcessSnapshot = await fixture.host.start({
            executable: 'nerva-connector:mcp-http',
            arguments: [origin],
            shell: null,
            command: null,
            directory: null,
            environment: {},
            timeoutMs: 10000,
        });
        const pipe: HostBridgeTestPipe = new HostBridgeTestPipe(fixture, start.processId);
        const streams: number = 40;
        for (let id: number = 1; id <= streams; id += 1) {
            await pipe.send({
                id,
                kind: 'open',
                url: origin + '/events',
                method: 'GET',
                headers: [],
                body: null,
            });
        }
        const heads: Set<unknown> = new Set();
        for (let index: number = 0; index < streams; index += 1) {
            const head: Readonly<Record<string, unknown>> = await pipe.receive();
            expect(head).toMatchObject({ kind: 'head', status: 200, body: true });
            heads.add(head['id']);
        }
        expect(heads.size).toBe(streams);
        expect(open).toBe(streams);
        await pipe.send({
            id: streams + 1,
            kind: 'open',
            url: origin + '/call',
            method: 'POST',
            headers: [],
            body: '{}',
        });
        expect(await pipe.receive()).toMatchObject({ id: streams + 1, kind: 'head', status: 200 });
        for (let id: number = 1; id <= streams; id += 1) {
            await pipe.send({ id, kind: 'cancel' });
        }
        await expect.poll((): number => open).toBe(0);
        await fixture.host.stop(start.processId);
        await fixture.host.release(start.processId);
    } finally {
        listener.closeAllConnections();
        await new Promise<void>((resolve: () => void): void => {
            listener.close((): void => resolve());
        });
    }
}, 30000);
