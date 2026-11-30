// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { ConnectorMcpWizard, type ConnectorMcpQuestions } from '../src/cli/ConnectorMcpWizard.js';
import {
    ConnectorMcpCatalog,
    type ConnectorMcpEntries,
} from '../src/runtime/ConnectorMcpCatalog.js';
import { ConnectorMcpCheck } from '../src/host/ConnectorMcpCheck.js';
import {
    HostMcpProtocol,
    HostMcpRevision,
    type HostJsonObject,
    type HostMcpRequest,
} from '../src/host/HostMcpProtocol.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import {
    ConnectorPromptAction,
    type ConnectorPromptPanel,
    type ConnectorPromptResult,
    type ConnectorPromptSelect,
} from '../src/cli/ConnectorPromptTypes.js';

/** Drive the same typed prompt controls as the native console. */
class McpQuestions implements ConnectorMcpQuestions {
    public readonly signal: AbortSignal = new AbortController().signal;
    public readonly panels: ConnectorPromptPanel[] = [];
    public readonly choices: ConnectorPromptSelect[] = [];
    #index: number = 0;

    public constructor(public readonly answers: readonly ConnectorPromptResult[]) {}

    public show(panel: ConnectorPromptPanel): void {
        this.panels.push(panel);
    }
    public text(): Promise<ConnectorPromptResult> {
        return Promise.resolve(this.#next());
    }
    public select(question: ConnectorPromptSelect): Promise<ConnectorPromptResult> {
        this.choices.push(question);
        const answer: ConnectorPromptResult = this.#next();
        if (answer.action === ConnectorPromptAction.Submit) {
            expect(question.choices.some((choice): boolean => choice.value === answer.value)).toBe(
                true,
            );
        }
        return Promise.resolve(answer);
    }
    public confirm(): Promise<ConnectorPromptResult> {
        throw new Error('Unexpected confirmation control');
    }
    public async wait(
        _question: Parameters<ConnectorMcpQuestions['wait']>[0],
        release: AbortSignal,
    ): Promise<ConnectorPromptResult> {
        if (!release.aborted) {
            await new Promise<void>((resolve: () => void): void =>
                release.addEventListener('abort', resolve, { once: true }),
            );
        }
        return submit('');
    }
    #next(): ConnectorPromptResult {
        const answer: ConnectorPromptResult | undefined = this.answers[this.#index++];
        if (answer === undefined) {
            throw new Error('Unexpected MCP screen');
        }
        return answer;
    }
}

function submit(value: string): ConnectorPromptResult {
    return { action: ConnectorPromptAction.Submit, value };
}

it('imports the published JSONC catalog shape without changing literal arguments or credentials', (): void => {
    const input: string = `// import with its defaults
        { "$schema": "https://opencode.ai/config.json",
          "mcp": { "timeout": { "startup": 15000 }, "servers": {
            "local": { "type": "local", "command": ["node", "with spaces.mjs", "https://literal/*x*/", "",],
              "environment": {"TOKEN": "{env:KEY}"}, "cwd": ".", "disabled": true, },
            "remote": { "type": "remote", "url": "https://example.invalid/mcp", "protocol": "legacy", },
          }, }, }
    `;
    const result: ConnectorMcpEntries = ConnectorMcpCatalog.parse(input);
    expect(result).toEqual({
        local: {
            command: 'node',
            args: ['with spaces.mjs', 'https://literal/*x*/', ''],
            env: { TOKEN: '{env:KEY}' },
            cwd: '.',
            disabled: true,
            timeout: { startup: 15000 },
        },
        remote: {
            url: 'https://example.invalid/mcp',
            transport: 'http',
            protocol: 'legacy',
            timeout: { startup: 15000 },
        },
    });
    expect(ConnectorMcpCatalog.parse(JSON.stringify({ mcpServers: result }))).toEqual(result);
    for (const invalid of [
        '{"__proto__": "value", "mcpServers":{"a":{"command":"node"}}}',
        '{"servers":{"a":{"command":"node","args":[,]}}}',
        '{"servers":{"a":{"command":"node","args":["one",,]}}}',
        '{"servers":{"a":{"url":"https://example.invalid/","headers":{"Authorization":"${input:secret}"}}}}',
        '{"servers":{"a":{"command":"node"}}} /* unterminated',
    ]) {
        expect((): ConnectorMcpEntries => ConnectorMcpCatalog.parse(invalid)).toThrow();
    }
});

async function readRequest(request: IncomingMessage): Promise<HostMcpRequest> {
    const chunks: Buffer[] = [];
    for await (const part of request) {
        if (!Buffer.isBuffer(part)) {
            throw new Error('Expected fixture request bytes');
        }
        chunks.push(part);
    }
    const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
    return HostMcpProtocol.request(raw);
}

async function respond(
    request: IncomingMessage,
    response: ServerResponse,
    methods: string[],
): Promise<void> {
    if (request.method === 'DELETE') {
        methods.push('delete');
        response.writeHead(204).end();
        return;
    }
    const frame: HostMcpRequest = await readRequest(request);
    methods.push(frame.method);
    if (frame.method === HostMcpRevision.Discover) {
        response.writeHead(400).end('Legacy endpoint requires initialization');
        return;
    }
    if (frame.notification) {
        response.writeHead(202).end();
        return;
    }
    const result: unknown =
        frame.method === 'initialize'
            ? {
                  protocolVersion: '2025-06-18',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'fixture', version: '1' },
              }
            : { tools: [{ name: 'inspect', inputSchema: { type: 'object' } }] };
    response
        .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'test-session' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
}

it.skipIf(process.platform !== 'linux')(
    'adds, verifies, disables, edits and removes persisted MCP servers from the manager',
    async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        await fixture.persist();
        await expect(ConnectorMcpCatalog.open(fixture.identity.configurationFile)).rejects.toThrow(
            'Full computer',
        );
        await fixture.grant();
        const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
            fixture.identity.configurationFile,
        );
        const methods: string[] = [];
        await using server: Server = createServer(
            (request: IncomingMessage, response: ServerResponse): void => {
                void respond(request, response, methods).catch((): void => {
                    response.destroy();
                });
            },
        );
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address: string | AddressInfo | null = server.address();
        if (address === null || typeof address === 'string') {
            throw new Error('Missing fixture address');
        }
        const url: string = `http://127.0.0.1:${address.port.toString()}/mcp`;
        const backupUrl: string = url + '-backup';
        const config: string = `// paste the whole MCP section
            { "mcp": { "servers": {
                "tools": { "url": ${JSON.stringify(url)} },
                "backup": { "url": ${JSON.stringify(backupUrl)} },
            }, }, }
        `;
        const wizard: ConnectorMcpWizard = new ConnectorMcpWizard();
        const question: McpQuestions = new McpQuestions([
            submit(config),
            submit('tools'),
            submit('test'),
            { action: ConnectorPromptAction.Back },
            submit('tools'),
            submit('toggle'),
            { action: ConnectorPromptAction.Back },
        ]);
        await wizard.run(store, question);
        expect(
            question.choices.flatMap((screen): readonly string[] =>
                screen.choices.map((choice): string => choice.badge ?? ''),
            ),
        ).toEqual(expect.arrayContaining(['Not tested', 'Working (1 tool)', 'Disabled']));
        expect(methods).toEqual([
            HostMcpRevision.Discover,
            'initialize',
            'notifications/initialized',
            'tools/list',
            'delete',
        ]);
        const disabled: ConnectorMcpEntries = await store.list();
        expect(disabled).toEqual({ tools: { url, disabled: true }, backup: { url: backupUrl } });
        await expect(store.save({}, {}, question.signal)).rejects.toThrow('another window');
        const manage: McpQuestions = new McpQuestions([
            submit('tools'),
            submit('edit'),
            submit(url + '-changed'),
            submit('tools'),
            submit('remove'),
            submit('keep'),
            submit('remove'),
            submit('remove'),
            { action: ConnectorPromptAction.Back },
        ]);
        await wizard.run(store, manage);
        expect(
            manage.panels.some(
                (panel: ConnectorPromptPanel): boolean => panel.title === 'Edit tools',
            ),
        ).toBe(true);
        expect(await store.list()).toEqual({ backup: { url: backupUrl } });
        const previous: ConnectorMcpEntries = await store.list();
        const incompatible: HostJsonObject = { command: 'node', unsupportedOption: true };
        await store.save(previous, { ...previous, older: incompatible }, question.signal);
        const saved: ConnectorMcpEntries = await store.list();
        expect(saved['older']).toEqual(incompatible);
        expect((): HostJsonObject => ConnectorMcpCatalog.forCheck(incompatible)).toThrow();
        await store.save(saved, previous, question.signal);
        expect(await store.list()).toEqual(previous);
    },
);

it.each([200, 400, 401])(
    'checks an unpinned stateless HTTP server with discovery status %s',
    async (status: number): Promise<void> => {
        const calls: string[] = [];
        await using http: Server = createServer(
            async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
                try {
                    const frame: HostMcpRequest = await readRequest(request);
                    calls.push(frame.method);
                    const {
                        Modern,
                        Discover,
                        Version,
                        ClientCapabilities,
                    }: typeof HostMcpRevision = HostMcpRevision;
                    const meta: unknown = frame.params['_meta'];
                    expect(request.method).toBe('POST');
                    expect(request.headers['mcp-protocol-version']).toBe(Modern);
                    expect(request.headers['mcp-method']).toBe(frame.method);
                    expect(request.headers['mcp-session-id']).toBeUndefined();
                    expect(meta).toMatchObject({ [Version]: Modern, [ClientCapabilities]: {} });
                    expect([Discover, 'tools/list']).toContain(frame.method);
                    if (status !== 200) {
                        response.writeHead(status, { 'content-type': 'application/json' }).end(
                            JSON.stringify({
                                jsonrpc: '2.0',
                                id: frame.id,
                                error: { code: -32020, message: 'Header mismatch' },
                            }),
                        );
                        return;
                    }
                    const result =
                        frame.method === Discover
                            ? { supportedVersions: [Modern], capabilities: { tools: {} } }
                            : { tools: [{ name: 'inspect' }] };
                    response
                        .writeHead(200, { 'content-type': 'application/json' })
                        .end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
                } catch (error: unknown) {
                    response.destroy(error instanceof Error ? error : undefined);
                }
            },
        );
        http.listen(0, '127.0.0.1');
        await once(http, 'listening');
        const address: string | AddressInfo | null = http.address();
        if (address === null || typeof address === 'string') {
            throw new Error('Missing fixture address');
        }
        const check: ReturnType<typeof ConnectorMcpCheck.run> = ConnectorMcpCheck.run(
            process.cwd(),
            { url: `http://127.0.0.1:${address.port.toString()}/mcp` },
            new AbortController().signal,
        );
        if (status === 200) {
            await expect(check).resolves.toMatchObject({ tools: 1 });
            expect(calls).toEqual([HostMcpRevision.Discover, 'tools/list']);
        } else {
            await expect(check).rejects.toThrow(
                status === 400 ? 'refused discovery' : 'check failed',
            );
            expect(calls).toEqual([HostMcpRevision.Discover]);
        }
    },
);

it.skipIf(process.platform === 'win32').each(['modern', 'exit', 'ignore'])(
    'checks the %s stdio peer without calling tools',
    async (mode: string): Promise<void> => {
        const { ClientCapabilities, Discover, Modern, Version }: typeof HostMcpRevision =
            HostMcpRevision;
        const program: string = `
        const readline = require('node:readline');
        const mode = process.argv[1];
        let ready = false;
        if (process.env.MCP_FIXTURE_TARGET !== process.env.MCP_FIXTURE_SOURCE
            || process.env.MCP_FIXTURE_TARGET === undefined) process.exit(5);
        readline.createInterface({ input: process.stdin }).on('line', (line) => {
            const frame = JSON.parse(line);
            const modern = mode === 'modern';
            if (modern && (frame.params?._meta?.[${JSON.stringify(Version)}] !== ${JSON.stringify(Modern)}
                || typeof frame.params?._meta?.[${JSON.stringify(ClientCapabilities)}] !== 'object')) process.exit(7);
            let result;
            if (frame.method === ${JSON.stringify(Discover)}) {
                if (mode === 'exit') process.exit(4);
                if (mode === 'ignore') return;
                ready = true;
                result = { supportedVersions: [${JSON.stringify(Modern)}], capabilities: { tools: {} } };
            } else if (!modern && frame.method === 'initialize') {
                result = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };
            } else if (!modern && frame.method === 'notifications/initialized') {
                ready = true;
                return;
            } else if (ready && frame.method === 'tools/list') {
                result = { tools: [{ name: 'inspect' }] };
            } else {
                process.exit(6);
            }
            console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
        });`;
        vi.stubEnv('MCP_FIXTURE_SOURCE', 'local diagnostic fixture');
        try {
            await expect(
                ConnectorMcpCheck.run(
                    process.cwd(),
                    {
                        command: process.execPath,
                        args: ['-e', program, mode],
                        env: { MCP_FIXTURE_TARGET: '${env:MCP_FIXTURE_SOURCE}' },
                    },
                    new AbortController().signal,
                ),
            ).resolves.toMatchObject({ tools: 1 });
        } finally {
            vi.unstubAllEnvs();
        }
    },
);
