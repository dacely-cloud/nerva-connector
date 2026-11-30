// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { expect, it } from 'vitest';

class OAuthFixture {
    public endpoint: string = '';
    public calls: number = 0;
    public challenge: string = '';
    public refreshes: number = 0;
    public exchanges: number = 0;

    public get issuer(): string {
        return new URL('/issuer', this.endpoint).href;
    }

    public async handle(request: IncomingMessage, reply: ServerResponse): Promise<void> {
        const origin: string = new URL(this.endpoint).origin;
        switch (request.url) {
            case '/resource':
                this.#json(reply, {
                    resource: this.endpoint,
                    authorization_servers: [this.issuer],
                });
                return;
            case '/.well-known/oauth-authorization-server/issuer':
                this.#json(reply, {
                    issuer: this.issuer,
                    authorization_endpoint: origin + '/authorize',
                    token_endpoint: origin + '/token',
                    registration_endpoint: origin + '/register',
                    authorization_response_iss_parameter_supported: true,
                    code_challenge_methods_supported: ['S256'],
                    token_endpoint_auth_methods_supported: ['none'],
                });
                return;
            case '/register':
                this.#json(
                    reply,
                    { client_id: 'fixture-public-client', token_endpoint_auth_method: 'none' },
                    201,
                );
                return;
            case '/token':
                await this.#token(request, reply);
                return;
            case '/mcp':
                if (request.headers.authorization !== 'Bearer rotated-fixture-token') {
                    reply
                        .writeHead(401, {
                            'www-authenticate':
                                'Basic realm="unrelated, realm", Bearer resource_metadata="' +
                                origin +
                                '/resource", scope="tools.read"',
                        })
                        .end();
                    return;
                }
                this.calls++;
                this.#json(reply, {
                    jsonrpc: '2.0',
                    id: 4,
                    result: {
                        resultType: 'complete',
                        content: [{ type: 'text', text: 'OAuth tool worked' }],
                    },
                });
                return;
            default:
                reply.writeHead(404).end();
        }
    }

    async #token(request: IncomingMessage, reply: ServerResponse): Promise<void> {
        let text: string = '';
        for await (const chunk of request) {
            if (!Buffer.isBuffer(chunk)) {
                throw new Error('Invalid test request bytes');
            }
            text += chunk.toString('utf8');
        }
        const form: URLSearchParams = new URLSearchParams(text);
        if (
            form.get('resource') !== this.endpoint ||
            form.get('client_id') !== 'fixture-public-client'
        ) {
            this.#json(reply, { error: 'invalid_request' }, 400);
            return;
        }
        const grant: string | null = form.get('grant_type');
        if (grant === 'authorization_code') {
            this.exchanges++;
            const verifier: string = form.get('code_verifier') ?? '';
            if (
                form.get('code') !== 'fixture-code' ||
                createHash('sha256').update(verifier).digest('base64url') !== this.challenge
            ) {
                this.#json(reply, { error: 'invalid_grant' }, 400);
                return;
            }
            this.#json(reply, {
                token_type: 'Bearer',
                access_token: 'short-fixture-token',
                expires_in: 1,
                refresh_token: 'fixture-refresh',
            });
            return;
        }
        if (grant === 'refresh_token' && form.get('refresh_token') === 'fixture-refresh') {
            this.refreshes++;
            this.#json(reply, {
                token_type: 'Bearer',
                access_token: 'rotated-fixture-token',
                expires_in: 3600,
            });
            return;
        }
        this.#json(reply, { error: 'invalid_grant' }, 400);
    }

    #json(
        reply: ServerResponse,
        value: Readonly<Record<string, unknown>>,
        status: number = 200,
    ): void {
        reply.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    }
}

interface OAuthChild {
    readonly child: ChildProcessWithoutNullStreams;
    readonly output: AsyncIterator<string>;
    readonly closed: Promise<unknown[]>;
}

function start(
    args: readonly string[],
    environment: NodeJS.ProcessEnv,
    main: boolean = false,
): OAuthChild {
    const application: string =
        process.env['NERVA_MCP_OAUTH_TEST_APP'] ?? resolve('build/nerva-connector.mjs');
    const worker: string = resolve(application, '..', 'nerva-connector-host-worker.mjs');
    const child: ChildProcessWithoutNullStreams = spawn(
        process.execPath,
        [main ? application : worker, ...args],
        { env: environment },
    );
    const output: Interface = createInterface({ input: child.stdout });
    child.stderr.resume();
    return { child, output: output[Symbol.asyncIterator](), closed: once(child, 'close') };
}

async function line(child: OAuthChild): Promise<string> {
    const next: IteratorResult<string, unknown> = await child.output.next();
    if (next.done) {
        throw new Error('Missing connector OAuth output');
    }
    return next.value;
}

function send(child: OAuthChild, value: Readonly<Record<string, unknown>>): void {
    child.child.stdin.write(JSON.stringify(value) + '\n');
}

it('signs in locally with PKCE, refreshes a protected token, and makes an MCP call from the owned bridge', async (): Promise<void> => {
    const certificate: string = resolve('test/fixtures/mcp-oauth-loopback-cert.pem');
    const home: string = await mkdtemp(join(homedir(), '.nerva-mcp-oauth-test-'));
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        NODE_EXTRA_CA_CERTS: certificate,
    };
    const fixture: OAuthFixture = new OAuthFixture();
    const server: Server = createServer(
        {
            cert: await readFile(certificate),
            key: await readFile(resolve('test/fixtures/mcp-oauth-loopback-key.pem')),
        },
        (request: IncomingMessage, response: ServerResponse): void => {
            void fixture.handle(request, response).catch((): void => {
                response.writeHead(500).end();
            });
        },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin: string = 'https://127.0.0.1:' + (server.address() as AddressInfo).port.toString();
    fixture.endpoint = origin + '/mcp';
    let login: OAuthChild | null = null;
    let bridge: OAuthChild | null = null;
    try {
        login = start(['mcp-auth', 'login', fixture.endpoint], environment, true);
        expect(await line(login)).toContain('Open this URL');
        const invalid: URL = new URL(await line(login));
        const invalidCallback: URL = new URL(invalid.searchParams.get('redirect_uri') ?? '');
        invalidCallback.searchParams.set('code', 'fixture-code');
        invalidCallback.searchParams.set('state', invalid.searchParams.get('state') ?? '');
        invalidCallback.searchParams.set('iss', fixture.issuer + '-other');
        expect((await fetch(invalidCallback)).status).toBe(400);
        expect((await login.closed)[0]).not.toBe(0);
        expect(fixture.exchanges).toBe(0);
        login = start(['mcp-auth', 'login', fixture.endpoint], environment, true);
        expect(await line(login)).toContain('Open this URL');
        const authorize: URL = new URL(await line(login));
        expect(authorize.searchParams.get('resource')).toBe(fixture.endpoint);
        expect(authorize.searchParams.get('scope')).toBe('tools.read');
        expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
        fixture.challenge = authorize.searchParams.get('code_challenge') ?? '';
        const callback: URL = new URL(authorize.searchParams.get('redirect_uri') ?? '');
        callback.searchParams.set('code', 'fixture-code');
        callback.searchParams.set('iss', fixture.issuer);
        callback.searchParams.set('state', 'wrong');
        expect((await fetch(callback)).status).toBe(400);
        callback.searchParams.set('state', authorize.searchParams.get('state') ?? '');
        expect((await fetch(callback)).status).toBe(200);
        expect(await line(login)).toContain('sign-in saved');
        expect((await login.closed)[0]).toBe(0);

        bridge = start(['mcp-http', origin, fixture.endpoint], environment);
        send(bridge, {
            id: 1,
            kind: 'open',
            url: fixture.endpoint,
            method: 'POST',
            headers: [['content-type', 'application/json']],
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 4,
                method: 'tools/call',
                params: { name: 'fixture' },
            }),
        });
        const head: unknown = JSON.parse(await line(bridge));
        expect(head).toMatchObject({ kind: 'head', status: 200 });
        send(bridge, { id: 1, kind: 'pull' });
        const chunk: unknown = JSON.parse(await line(bridge));
        const value: Readonly<Record<string, unknown>> = Boundary.record(chunk, [
            'id',
            'kind',
            'data',
        ]);
        if (typeof value['data'] !== 'string') {
            throw new Error('Missing authenticated tool response');
        }
        expect(Buffer.from(value['data'], 'base64').toString()).toContain('OAuth tool worked');
        expect(fixture.exchanges).toBe(1);
        expect(fixture.refreshes).toBe(1);
        expect(fixture.calls).toBe(1);

        const logout: OAuthChild = start(
            ['mcp-auth', 'logout', fixture.endpoint],
            environment,
            true,
        );
        expect((await logout.closed)[0]).toBe(0);
        send(bridge, {
            id: 2,
            kind: 'open',
            url: fixture.endpoint,
            method: 'GET',
            headers: [],
            body: null,
        });
        expect(JSON.parse(await line(bridge))).toEqual({ id: 2, kind: 'error', code: 'oauth' });
        expect(fixture.calls).toBe(1);
    } finally {
        login?.child.kill();
        bridge?.child.stdin.end();
        if (bridge !== null) {
            await bridge.closed;
        }
        server.closeAllConnections();
        await new Promise<void>((done: () => void): void => {
            server.close((): void => done());
        });
        await rm(home, { recursive: true, force: true });
    }
}, 25000);
