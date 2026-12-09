// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import {
    createServer as createTcpServer,
    type AddressInfo,
    type Server as TcpServer,
} from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import {
    McpOAuthClientAuth,
    McpOAuthGrant,
} from 'nerva-connector-protocol/protocol/McpConfigOAuth.js';
import type { HostMcpOAuthLogin } from '../src/host/HostMcpOAuthOptions.js';
import type {
    HostMcpOAuthProvider,
    HostMcpOAuthSecretMethod,
} from '../src/host/HostMcpOAuthApproval.js';
import { expect, it, vi } from 'vitest';
import { ConnectorMcpOAuthPrompts } from '../src/cli/ConnectorMcpOAuthPrompts.js';
import { ConnectorMcpWizard } from '../src/cli/ConnectorMcpWizard.js';
import { ConnectorPromptScreen } from '../src/cli/ConnectorPromptScreen.js';
import {
    ConnectorPromptAction,
    type ConnectorPromptPanel,
    type ConnectorPromptResult,
} from '../src/cli/ConnectorPromptTypes.js';
import { ConnectorMcpOAuthProcess } from '../src/host/ConnectorMcpOAuthProcess.js';
import {
    ConnectorMcpCatalog,
    type ConnectorMcpEntries,
} from '../src/runtime/ConnectorMcpCatalog.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import { McpQuestions, submit } from './support/ConnectorMcpQuestions.js';
import { HomeScratch } from './support/HomeScratch.js';

const application: string =
    process.env['NERVA_MCP_OAUTH_TEST_APP'] ?? resolve('build/nerva-connector.mjs');
const worker: string = resolve(application, '..', 'nerva-connector-host-worker.mjs');

class OAuthFixture {
    public endpoint: string = '';
    public calls: number = 0;
    public challenge: string = '';
    public refreshes: number = 0;
    public exchanges: number = 0;
    public registrations: number = 0;
    public clientId: string = 'fixture-public-client';
    public redirectUri: string | null = null;
    public secret: string | undefined;
    public method: HostMcpOAuthSecretMethod | undefined;
    public accountGrants: number = 0;
    public tokenPath: string = '/token';
    public changedEndpointRequests: number = 0;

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
                    ...(this.secret === undefined || this.redirectUri !== null
                        ? {
                              authorization_endpoint: origin + '/authorize',
                              code_challenge_methods_supported: ['S256'],
                          }
                        : {}),
                    token_endpoint: origin + this.tokenPath,
                    registration_endpoint: origin + '/register',
                    authorization_response_iss_parameter_supported: true,
                    token_endpoint_auth_methods_supported: [this.method ?? 'none'],
                });
                return;
            case '/register':
                this.registrations++;
                this.#json(
                    reply,
                    { client_id: 'fixture-public-client', token_endpoint_auth_method: 'none' },
                    201,
                );
                return;
            case '/token':
                await this.#token(request, reply);
                return;
            case '/changed-token':
                this.changedEndpointRequests++;
                reply.writeHead(400).end();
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
        if (form.get('resource') !== this.endpoint || !this.#authenticate(request, form)) {
            this.#json(reply, { error: 'invalid_request' }, 400);
            return;
        }
        const grant: string | null = form.get('grant_type');
        if (
            grant === McpOAuthGrant.Client &&
            this.secret !== undefined &&
            this.redirectUri === null
        ) {
            if (
                form.get('scope') !== 'tools.read' ||
                form.has('redirect_uri') ||
                form.has('code_verifier')
            ) {
                this.#json(reply, { error: 'invalid_request' }, 400);
                return;
            }
            this.accountGrants++;
            this.#json(reply, {
                token_type: 'Bearer',
                access_token:
                    this.accountGrants === 1 ? 'short-fixture-token' : 'rotated-fixture-token',
                expires_in: this.accountGrants === 1 ? 1 : 3600,
            });
            return;
        }
        if (grant === 'authorization_code') {
            this.exchanges++;
            const verifier: string = form.get('code_verifier') ?? '';
            if (
                form.get('code') !== 'fixture-code' ||
                form.get('redirect_uri') !== this.redirectUri ||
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

    #authenticate(request: IncomingMessage, form: URLSearchParams): boolean {
        if (this.method === McpOAuthClientAuth.Basic) {
            const header: string | undefined = request.headers.authorization;
            if (!header?.startsWith('Basic ') || form.has('client_secret')) {
                return false;
            }
            const decoded: string = Buffer.from(header.slice(6), 'base64').toString('utf8');
            const [client, secret]: readonly string[] = decoded.split(':');
            return (
                new URLSearchParams('value=' + client).get('value') === this.clientId &&
                new URLSearchParams('value=' + secret).get('value') === this.secret
            );
        }
        return (
            request.headers.authorization === undefined &&
            form.get('client_id') === this.clientId &&
            form.get('client_secret') === (this.secret ?? null)
        );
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

interface OAuthCase {
    readonly name: string;
    readonly browser: boolean;
    readonly method?: HostMcpOAuthSecretMethod;
}

const cases: readonly OAuthCase[] = [
    { name: 'public browser sign-in', browser: true },
    {
        name: 'confidential browser sign-in with Basic authentication',
        browser: true,
        method: McpOAuthClientAuth.Basic,
    },
    {
        name: 'client credentials with Post authentication',
        browser: false,
        method: McpOAuthClientAuth.Post,
    },
];

it.each(cases)(
    'uses saved settings for $name, token renewal and a protected call',
    async (mode: OAuthCase): Promise<void> => {
        const certificate: string = resolve('test/fixtures/mcp-oauth-loopback-cert.pem');
        const home: string = await HomeScratch.create('nerva-mcp-oauth-test');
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
        const origin: string =
            'https://127.0.0.1:' + (server.address() as AddressInfo).port.toString();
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
            expect(fixture.registrations).toBe(1);
            const callbackPort: TcpServer = createTcpServer();
            callbackPort.listen(0, '127.0.0.1');
            await once(callbackPort, 'listening');
            const port: number = (callbackPort.address() as AddressInfo).port;
            callbackPort.close();
            await once(callbackPort, 'close');
            const clientId: string = 'fixture-editor-client';
            const redirectUri: string = 'http://127.0.0.1:' + port.toString();
            fixture.clientId = clientId;
            fixture.redirectUri = mode.browser ? redirectUri : null;
            fixture.method = mode.method;
            const secret: string | undefined =
                mode.method === undefined ? undefined : 'fixture-secret:&+% value';
            fixture.secret = secret;
            await using connector: ConnectorHostFixture = await ConnectorHostFixture.create();
            await connector.persist();
            await connector.grant();
            const initial: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
                connector.identity.configurationFile,
            );
            const active: AbortController = new AbortController();
            const back: ConnectorPromptResult = { action: ConnectorPromptAction.Back };
            const settings: HostMcpOAuthLogin = {
                clientId,
                scope: 'tools.write',
                ...(mode.browser ? { redirectUri } : { grantType: McpOAuthGrant.Client }),
                ...(mode.method === undefined
                    ? {}
                    : {
                          clientAuth: mode.browser ? mode.method : McpOAuthClientAuth.Secret,
                      }),
            };
            const description: Readonly<Record<string, unknown>> = mode.browser
                ? { type: 'http', url: fixture.endpoint, oauth: settings }
                : {
                      type: 'http',
                      url: fixture.endpoint,
                      tools: ['*'],
                      oauthClientId: clientId,
                      oauthPublicClient: false,
                      oauthGrantType: McpOAuthGrant.Client,
                      oauthScopes: ['tools.write'],
                  };
            await new ConnectorMcpWizard().run(
                initial,
                new McpQuestions([
                    submit(
                        JSON.stringify({
                            servers: {
                                fixture: description,
                            },
                        }),
                    ),
                    back,
                ]),
            );
            const projection: unknown = JSON.parse(
                await readFile(join(initial.directory, '.nerva-connector', 'mcp.json'), 'utf8'),
            );
            expect(projection).toEqual({
                mcpServers: { fixture: { url: fixture.endpoint, transport: 'http', oauth: true } },
            });
            const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
                connector.identity.configurationFile,
            );
            expect(await store.list()).toMatchObject({ fixture: { oauth: settings } });
            const owned: ConnectorMcpOAuthProcess = new ConnectorMcpOAuthProcess(worker);
            let browserAttempts: number = 0;
            const wizard: ConnectorMcpWizard = new ConnectorMcpWizard(
                new ConnectorMcpOAuthPrompts(owned, (): Promise<boolean> => {
                    browserAttempts++;
                    return Promise.resolve(false);
                }),
            );
            vi.stubEnv('HOME', home);
            vi.stubEnv('NODE_EXTRA_CA_CERTS', certificate);
            if (!mode.browser && secret !== undefined) {
                const target: URL = new URL(fixture.endpoint);
                const deadline: AbortSignal = AbortSignal.timeout(10000);
                const provider: HostMcpOAuthProvider = await owned.provider(
                    target,
                    settings,
                    deadline,
                );
                expect(provider.tokenEndpoint).toBe(origin + '/token');
                fixture.tokenPath = '/changed-token';
                await expect(
                    owned.login(
                        target,
                        settings,
                        (): void => {
                            throw new Error('Unexpected browser');
                        },
                        deadline,
                        { provider, secret },
                    ),
                ).rejects.toThrow();
                expect(fixture.changedEndpointRequests).toBe(0);
                fixture.tokenPath = '/token';
            }
            const questions: McpQuestions = new McpQuestions(
                [
                    submit('fixture'),
                    submit('sign-in'),
                    ...(secret === undefined ? [] : [submit(secret)]),
                    back,
                    back,
                ],
                AbortSignal.any([active.signal, AbortSignal.timeout(15000)]),
            );
            const consent: Promise<void> = mode.browser
                ? (async (): Promise<void> => {
                      await expect
                          .poll((): string | undefined => questions.panels.at(-1)?.link, {
                              timeout: 8000,
                          })
                          .toBeDefined();
                      const panel: ConnectorPromptPanel | undefined = questions.panels.at(-1);
                      if (panel?.link === undefined) {
                          throw new Error('Missing manual browser entry');
                      }
                      const local: URL = new URL(panel.link);
                      expect(local.hostname).toBe('127.0.0.1');
                      expect(
                          ConnectorPromptScreen.render(panel, null, 52, 12).rows.join('\n'),
                      ).toContain(local.href);
                      const forged: URL = new URL(local);
                      forged.searchParams.set('target', 'https://example.invalid');
                      const request: RequestInit = { redirect: 'manual', signal: active.signal };
                      expect((await fetch(forged, request)).status).toBe(400);
                      expect((await fetch(local, { ...request, method: 'POST' })).status).toBe(400);
                      const entry: Response = await fetch(local, request);
                      expect(entry.status).toBe(303);
                      expect(entry.headers.get('cache-control')).toBe('no-store');
                      expect(entry.headers.get('referrer-policy')).toBe('no-referrer');
                      const authorize: URL = new URL(entry.headers.get('location') ?? '');
                      expect(authorize.href.startsWith(origin + '/authorize?')).toBe(true);
                      expect(authorize.searchParams.get('resource')).toBe(fixture.endpoint);
                      expect(authorize.searchParams.get('scope')).toBe('tools.read');
                      expect(authorize.searchParams.has('client_secret')).toBe(false);
                      expect(authorize.searchParams.get('client_id')).toBe(clientId);
                      expect(authorize.searchParams.get('redirect_uri')).toBe(redirectUri);
                      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
                      fixture.challenge = authorize.searchParams.get('code_challenge') ?? '';
                      const callback: URL = new URL(
                          authorize.searchParams.get('redirect_uri') ?? '',
                      );
                      callback.searchParams.set('code', 'fixture-code');
                      callback.searchParams.set('iss', fixture.issuer);
                      callback.searchParams.set('state', 'wrong');
                      expect((await fetch(callback, request)).status).toBe(400);
                      callback.searchParams.set('state', authorize.searchParams.get('state') ?? '');
                      expect((await fetch(callback, request)).status).toBe(200);
                  })()
                : Promise.resolve();
            try {
                await Promise.all([wizard.run(store, questions), consent]);
            } finally {
                active.abort();
            }
            expect(await store.list()).toMatchObject({
                fixture: { url: fixture.endpoint, oauth: settings },
            });
            expect(browserAttempts).toBe(mode.browser ? 1 : 0);
            if (secret !== undefined) {
                expect(questions.fields).toEqual([
                    expect.objectContaining({
                        id: 'mcp-oauth-secret',
                        masked: true,
                        initialValue: '',
                    }),
                ]);
                expect(questions.panels).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({
                            title: 'OAuth client secret',
                            details: [
                                { label: 'Issuer', value: fixture.issuer },
                                { label: 'Token endpoint', value: origin + '/token' },
                            ],
                        }),
                    ]),
                );
                expect(JSON.stringify(questions.panels)).not.toContain(secret);
                const files: readonly Buffer[] = await Promise.all(
                    ['mcp.json', 'mcp-oauth.json'].map((file: string): Promise<Buffer> =>
                        readFile(join(initial.directory, '.nerva-connector', file)),
                    ),
                );
                expect(Buffer.concat(files).toString('utf8')).not.toContain(secret);
            }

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
            expect(fixture.exchanges).toBe(mode.browser ? 1 : 0);
            expect(fixture.registrations).toBe(1);
            expect(fixture.refreshes).toBe(mode.browser ? 1 : 0);
            expect(fixture.accountGrants).toBe(mode.browser ? 0 : 2);
            expect(fixture.calls).toBe(1);

            const logout: McpQuestions = new McpQuestions([
                submit('fixture'),
                submit('sign-out'),
                back,
                back,
            ]);
            await wizard.run(store, logout);
            expect(
                logout.panels.some(
                    (panel): boolean =>
                        panel.description?.includes('Sign-in cleared on this computer.') ?? false,
                ),
            ).toBe(true);
            const previous: ConnectorMcpEntries = await store.list();
            expect(previous).toMatchObject({ fixture: { oauth: settings } });
            await store.save(
                previous,
                { ...previous, second: { url: origin + '/another' } },
                logout.signal,
            );
            expect(await store.list()).toMatchObject({ fixture: { oauth: settings } });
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
            vi.unstubAllEnvs();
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
    },
    25000,
);
