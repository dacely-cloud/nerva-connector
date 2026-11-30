// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { HostMcpInputStore, type HostMcpInputRecord } from '../src/host/HostMcpInputStore.js';
import { expect, it, vi } from 'vitest';
import { ConnectorMcpWizard } from '../src/cli/ConnectorMcpWizard.js';
import {
    ConnectorMcpCatalog,
    type ConnectorMcpEntries,
    type ConnectorMcpImport,
} from '../src/runtime/ConnectorMcpCatalog.js';
import type { ConnectorMcpInputPrompt } from '../src/runtime/ConnectorMcpInputPlan.js';
import { ConnectorMcpCheck } from '../src/host/ConnectorMcpCheck.js';
import type { ConnectorMcpCheckProgress } from '../src/host/ConnectorMcpCheckTrace.js';
import { ConnectorMcpCheckStdio } from '../src/host/ConnectorMcpCheckStdio.js';
import {
    ConnectorDirectoryPurpose,
    ConnectorPrivateDirectory,
} from '../src/runtime/ConnectorPrivateDirectory.js';
import { HostMcpHeaderEnvironment } from '../src/host/HostMcpHeaderEnvironment.js';
import { McpConfigHeaderEnvironment } from 'nerva-connector-protocol/protocol/McpConfigHeaderEnvironment.js';
import {
    McpConfigInput,
    type McpConfigServer,
    type McpConfigStdio,
} from 'nerva-connector-protocol/protocol/McpConfigInput.js';
import {
    HostMcpProtocol,
    HostMcpRevision,
    type HostJsonObject,
    type HostJsonValue,
    type HostMcpRequest,
} from '../src/host/HostMcpProtocol.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';
import {
    ConnectorPromptAction,
    type ConnectorPromptDetail,
    type ConnectorPromptPanel,
    type ConnectorPromptResult,
} from '../src/cli/ConnectorPromptTypes.js';
import { McpQuestions, submit } from './support/ConnectorMcpQuestions.js';

it.skipIf(process.platform !== 'linux')(
    'prompts for imported inputs and resolves them only on their saved MCP targets',
    async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        await fixture.persist();
        await fixture.grant();
        const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
            fixture.identity.configurationFile,
        );
        const secret: string = 'local credential fixture';
        const commitment: string = createHash('sha256').update(secret).digest('hex');
        const endpoint: string = 'https://example.invalid/mcp';
        const program: string = `
      const { createHash } = require('node:crypto');
      const digest = createHash('sha256').update(process.env.FIXTURE_KEY ?? '').digest('hex');
      if (digest !== ${JSON.stringify(commitment)} || process.env.FIXTURE_MODE !== 'dev') process.exit(6);
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const frame = JSON.parse(line);
        if (frame.id === undefined) return;
        const result = frame.method === 'initialize'
          ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
          : { tools: [{ name: 'inspect' }] };
        console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
      });`;
        const input: string = JSON.stringify({
            inputs: [
                {
                    id: 'api-key',
                    type: 'promptString',
                    description: 'Service API key',
                    password: true,
                },
                {
                    id: 'mode',
                    type: 'pickString',
                    description: 'Service mode',
                    options: [{ label: 'Development', value: 'dev' }],
                    default: 'dev',
                },
            ],
            servers: {
                local: {
                    command: process.execPath,
                    args: ['-e', program],
                    env: { FIXTURE_KEY: '${input:api-key}', FIXTURE_MODE: '${input:mode}' },
                    protocol: 'legacy',
                },
                remote: { url: endpoint, headers: { authorization: 'Bearer ${input:api-key}' } },
            },
        });
        const wizard: ConnectorMcpWizard = new ConnectorMcpWizard();
        vi.stubEnv('HOME', fixture.directory);
        try {
            await wizard.run(
                store,
                new McpQuestions([submit(input), { action: ConnectorPromptAction.Back }]),
            );
            expect(await store.list()).toEqual({});
            const questions: McpQuestions = new McpQuestions([
                submit(input),
                submit(secret),
                submit('dev'),
                submit('local'),
                submit('test'),
                { action: ConnectorPromptAction.Back },
                { action: ConnectorPromptAction.Back },
            ]);
            await wizard.run(store, questions);
            expect(questions.fields.at(1)).toMatchObject({ masked: true });
            expect(questions.choices.at(0)).toMatchObject({ initialValue: 'dev' });
            expect(
                questions.choices.flatMap((screen): readonly string[] =>
                    screen.choices.map((choice): string => choice.badge ?? ''),
                ),
            ).toContain('Working (1 tool)');
            const saved: ConnectorMcpEntries = await store.list();
            expect(JSON.stringify(saved)).not.toContain(secret);
            const local: HostJsonObject | undefined = saved['local'];
            const remote: HostJsonObject | undefined = saved['remote'];
            if (local === undefined || remote === undefined) {
                throw new Error('Missing imported configuration');
            }
            await expect(
                ConnectorMcpCheck.run(
                    store.directory,
                    { ...local, args: ['-e', 'process.exit(1)'] },
                    questions.signal,
                ),
            ).rejects.toThrow('different server');
            await expect(
                ConnectorMcpCheck.run(fixture.directory, local, questions.signal),
            ).rejects.toThrow('different server');
            const region: HostJsonValue | undefined = remote['headers'];
            const raw: unknown =
                region !== null && typeof region === 'object'
                    ? Reflect.get(region, 'authorization')
                    : undefined;
            if (typeof raw !== 'string') {
                throw new Error('Missing authorization template');
            }
            const headers: Headers = new Headers({ authorization: raw });
            const environment = { authorization: McpConfigHeaderEnvironment.parts(raw) };
            await expect(
                HostMcpHeaderEnvironment.apply(
                    headers,
                    environment,
                    new URL('https://other.invalid/mcp'),
                ),
            ).rejects.toThrow('different server');
            await HostMcpHeaderEnvironment.apply(headers, environment, new URL(endpoint));
            expect(headers.get('authorization')).toBe('Bearer ' + secret);
            await store.save(saved, {}, questions.signal);
            await expect(
                HostMcpHeaderEnvironment.apply(headers, environment, new URL(endpoint)),
            ).rejects.toThrow();
        } finally {
            vi.unstubAllEnvs();
        }
    },
);

it('imports Codex TOML and applies stdio inheritance and literal argument values', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    const program: string = `
        const key = Object.keys(process.env).find(name => name.toUpperCase() === 'MCP_KEEP');
        if (process.env[key] !== 'allowed' || process.env.MCP_HIDDEN !== undefined ||
            process.argv[1] !== ('$' + '{MCP_KEEP}') ||
            process.env.MCP_LITERAL !== ('$' + '{MCP_KEEP}')) process.exit(12);
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
            const request = JSON.parse(line);
            if (request.id === undefined) return;
            let result;
            if (request.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };
            else if (request.method === 'tools/list') result = { tools: [{ name: 'inspect' }] };
            console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
        });
    `;
    const literal: string = '$' + '{MCP_KEEP}';
    const source: string = [
        'unrelated_setting = 9223372036854775807',
        '[mcp_servers.fixture]',
        'command = ' + JSON.stringify(process.execPath),
        'args = ' + JSON.stringify(['-e', program, literal]),
        'env_vars = ["MCP_KEEP"]',
        '[mcp_servers.fixture.env]',
        'MCP_LITERAL = ' + JSON.stringify(literal),
    ].join('\n');
    const entry: HostJsonObject | undefined = ConnectorMcpCatalog.parse(source)['fixture'];
    if (entry === undefined) {
        throw new Error('Missing Codex MCP fixture');
    }
    expect(entry['inheritEnvironment']).toEqual(['MCP_KEEP']);
    vi.stubEnv(process.platform === 'win32' ? 'mcp_keep' : 'MCP_KEEP', 'allowed');
    vi.stubEnv('MCP_HIDDEN', 'never inherited');
    try {
        await expect(
            ConnectorMcpCheck.run(
                fixture.directory,
                { ...entry, protocol: 'legacy' },
                AbortSignal.timeout(6000),
            ),
        ).resolves.toMatchObject({ tools: 1 });
    } finally {
        vi.unstubAllEnvs();
    }
});

it('loads, overrides, removes and rotates variables through the owned stdio launch', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    await fixture.persist();
    await fixture.grant();
    const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
        fixture.identity.configurationFile,
    );
    const dotenv: string = 'fixture.env';
    const signal: AbortSignal = AbortSignal.timeout(15000);
    const back: ConnectorPromptResult = { action: ConnectorPromptAction.Back };
    const literal: string = '$' + '{HOME}';
    const program: string = `
        const { createHash } = require('node:crypto');
        const key = Object.keys(process.env).find(key => key.toUpperCase() === 'MCP_ENV_MODE');
        if (process.env[key] !== 'explicit' || process.env.MCP_LITERAL !== ('$' + '{HOME}')) process.exit(7);
        if (process.env.MCP_ENV_PORT !== '0' || process.env.MCP_ENV_EMPTY !== '') process.exit(9);
        if (Object.keys(process.env).some(key => ['MCP_ENV_FROM_PARENT', 'MCP_ENV_FROM_FILE'].includes(key.toUpperCase()))) process.exit(10);
        if (Object.hasOwn(process.env, 'NERVA_CONNECTOR_MCP_ENV_FILE')) process.exit(8);
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
            const request = JSON.parse(line);
            if (request.id === undefined) return;
            let result;
            if (request.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };
            else if (request.method === 'tools/list') result = { tools: [{ name: 'check' }] };
            else if (request.method === 'tools/call' && request.params.name === 'check') {
                const hash = createHash('sha256').update(process.env.MCP_ENV_SECRET).digest('hex');
                result = { content: [{ type: 'text', text: hash }] };
            }
            console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
        });`;
    const pasted: string = JSON.stringify({
        servers: {
            fixture: {
                type: 'stdio',
                command: process.execPath,
                args: ['-e', program],
                envFile: '$' + '{workspaceFolder}/' + dotenv,
                env: {
                    MCP_ENV_MODE: 'explicit',
                    MCP_ENV_PORT: 0,
                    MCP_ENV_EMPTY: '',
                    MCP_ENV_FROM_PARENT: null,
                    MCP_ENV_FROM_FILE: null,
                },
                protocol: 'legacy',
            },
        },
    });
    const write: (secret: string, initialize: boolean) => Promise<void> = async (
        secret: string,
        initialize: boolean,
    ): Promise<void> => {
        await using owner: ConnectorPrivateDirectory = await ConnectorPrivateDirectory.open(
            store.directory,
            ConnectorDirectoryPurpose.Installation,
        );
        const mode: string = process.platform === 'win32' ? 'mcp_env_mode' : 'MCP_ENV_MODE';
        const removed: string =
            process.platform === 'win32' ? 'mcp_env_from_file' : 'MCP_ENV_FROM_FILE';
        await owner.write(
            dotenv,
            Buffer.from(
                'MCP_ENV_SECRET="' +
                    secret +
                    '"\r\n' +
                    mode +
                    '=file\r\nMCP_LITERAL="' +
                    literal +
                    '"\r\n' +
                    removed +
                    '=should-not-reach-child\r\n',
            ),
            65536,
            initialize,
        );
    };
    const invoke: (entry: McpConfigStdio, secret: string) => Promise<void> = async (
        entry: McpConfigStdio,
        secret: string,
    ): Promise<void> => {
        await using peer: ConnectorMcpCheckStdio = await ConnectorMcpCheckStdio.open(
            store.directory,
            entry,
            signal,
            30000,
        );
        const result: unknown = await peer.send(
            {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'check', arguments: {} },
            },
            signal,
        );
        expect(result).toMatchObject({
            result: {
                content: [
                    { type: 'text', text: createHash('sha256').update(secret).digest('hex') },
                ],
            },
        });
    };
    vi.stubEnv('HOME', fixture.directory);
    vi.stubEnv(
        process.platform === 'win32' ? 'mcp_env_from_parent' : 'MCP_ENV_FROM_PARENT',
        'should-not-reach-child',
    );
    try {
        const original: string = 'test secret # original';
        const rotated: string = 'test secret # rotated';
        await write(original, true);
        const questions: McpQuestions = new McpQuestions(
            [submit(pasted), submit('fixture'), submit('test'), back, back],
            signal,
        );
        await new ConnectorMcpWizard().run(store, questions);

        const saved: ConnectorMcpEntries = await store.list();
        const entry: HostJsonObject | undefined = saved['fixture'];
        if (entry === undefined) {
            throw new Error('Missing saved MCP server');
        }
        const configuration: McpConfigServer = McpConfigInput.server(entry);
        if ('url' in configuration) {
            throw new Error('Expected the saved MCP server to use stdio');
        }
        const catalog: string = await readFile(
            join(store.directory, '.nerva-connector', 'mcp.json'),
            'utf8',
        );
        expect(catalog).not.toContain(original);
        expect(catalog).not.toContain(dotenv);
        await invoke(configuration, original);
        expect(
            questions.choices.flatMap((screen) => screen.choices.map((choice) => choice.badge)),
        ).toContain('Working (1 tool)');
        await write(rotated, false);
        await invoke(configuration, rotated);
        await expect(
            ConnectorMcpCheckStdio.open(fixture.directory, configuration, signal, 30000),
        ).rejects.toThrow('different server');
        await expect(
            ConnectorMcpCheckStdio.open(
                store.directory,
                { ...configuration, args: ['-e', program + ' '] },
                signal,
                30000,
            ),
        ).rejects.toThrow('different server');
        await store.save(saved, {}, signal);
        await expect(
            ConnectorMcpCheckStdio.open(store.directory, configuration, signal, 30000),
        ).rejects.toThrow();
    } finally {
        vi.unstubAllEnvs();
    }
});

const packagedMcp: string | undefined = process.env['NERVA_MCP_TEST_APP'];

it.skipIf(packagedMcp === undefined)(
    'resolves a saved input in the shipped HTTP worker',
    async (): Promise<void> => {
        if (packagedMcp === undefined) {
            throw new Error('Packaged Connector entry is required');
        }
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        const received: PromiseWithResolvers<string | undefined> = Promise.withResolvers<
            string | undefined
        >();
        await using http: Server = createServer(
            (request: IncomingMessage, reply: ServerResponse): void => {
                received.resolve(request.headers.authorization);
                reply.writeHead(204).end();
            },
        );
        http.listen(0, '127.0.0.1');
        await once(http, 'listening');
        const address: string | AddressInfo | null = http.address();
        if (address === null || typeof address === 'string') {
            throw new Error('Missing local MCP server');
        }
        const origin: string = `http://127.0.0.1:${address.port.toString()}`;
        const parsed: ConnectorMcpImport = ConnectorMcpCatalog.prepare(
            JSON.stringify({
                inputs: [{ id: 'token', type: 'promptString', description: 'Fixture token' }],
                servers: {
                    fixture: {
                        url: origin + '/mcp',
                        headers: { authorization: 'Bearer ${input:token}' },
                    },
                },
            }),
            fixture.tasks,
        );
        const prompt: ConnectorMcpInputPrompt | undefined = parsed.inputPlan?.prompts[0];
        const entry: HostJsonObject | undefined = parsed.entries['fixture'];
        if (prompt === undefined || entry === undefined) {
            throw new Error('Missing saved MCP input');
        }
        const secret: string = 'native-worker-input';
        const record: HostMcpInputRecord | undefined = parsed.inputPlan?.record(
            new Map([[prompt.name, secret]]),
        );
        const rawHeaders: HostJsonValue | undefined = entry['headers'];
        const authorization: unknown =
            rawHeaders !== null && typeof rawHeaders === 'object'
                ? Reflect.get(rawHeaders, 'authorization')
                : undefined;
        if (record === undefined || typeof authorization !== 'string') {
            throw new Error('Missing stored worker configuration');
        }
        vi.stubEnv('HOME', fixture.directory);
        try {
            await HostMcpInputStore.write(record);
            const worker: string = resolve(dirname(packagedMcp), 'nerva-connector-host-worker.mjs');
            const child: ChildProcessWithoutNullStreams = spawn(
                process.execPath,
                [worker, 'mcp-http', origin],
                { stdio: ['pipe', 'pipe', 'pipe'] },
            );
            const lines: Interface = createInterface({ input: child.stdout, crlfDelay: Infinity });
            try {
                const line: Promise<unknown[]> = once(lines, 'line', {
                    signal: AbortSignal.timeout(4500),
                });
                child.stdin.write(
                    JSON.stringify({
                        id: 1,
                        kind: 'open',
                        method: 'GET',
                        url: origin + '/mcp',
                        body: null,
                        headers: [['authorization', authorization]],
                        headerEnvironment: {
                            authorization: McpConfigHeaderEnvironment.parts(authorization),
                        },
                    }) + '\n',
                );
                const [response]: unknown[] = await line;
                expect(JSON.parse(typeof response === 'string' ? response : '')).toMatchObject({
                    id: 1,
                    kind: 'head',
                    status: 204,
                });
                await expect(received.promise).resolves.toBe('Bearer ' + secret);
                child.stdin.end();
                if (child.exitCode === null && child.signalCode === null) {
                    await once(child, 'exit', { signal: AbortSignal.timeout(3500) });
                }
                expect(child.exitCode).toBe(0);
            } finally {
                lines.close();
                child.stdin.end();
                if (child.exitCode === null && child.signalCode === null) {
                    const stopped: Promise<unknown[]> = once(child, 'exit');
                    child.kill();
                    await stopped;
                }
            }
        } finally {
            try {
                await HostMcpInputStore.remove(record.ticket);
            } finally {
                vi.unstubAllEnvs();
            }
        }
    },
);

it('saves a larger imported catalog and keeps all entries editable', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    await fixture.persist();
    await fixture.grant();
    const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
        fixture.identity.configurationFile,
    );
    const input: string = JSON.stringify({
        mcpServers: Object.fromEntries(
            Array.from(
                { length: 6 },
                (_entry: undefined, index: number): [string, HostJsonObject] => [
                    'server-' + index.toString(),
                    { command: 'node' },
                ],
            ),
        ),
    });
    const back: ConnectorPromptResult = { action: ConnectorPromptAction.Back };
    const wizard: ConnectorMcpWizard = new ConnectorMcpWizard();
    await wizard.run(store, new McpQuestions([submit(input), back]));
    const catalog: ConnectorMcpEntries = await store.list();
    expect(Object.keys(catalog)).toHaveLength(6);
    const questions: McpQuestions = new McpQuestions([back]);
    await wizard.run(store, questions);
    expect(questions.choices[0]?.choices).toHaveLength(7);
});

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
    'checks a Gemini Streamable HTTP server with discovery status %s',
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
                            : Reflect.get(frame.params ?? {}, 'cursor') === 'next-page'
                              ? { tools: [{ name: 'inspect' }] }
                              : {
                                    tools: [{ name: 'Inspect' }, { name: 'other' }],
                                    nextCursor: 'next-page',
                                };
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
            {
                httpUrl: `http://127.0.0.1:${address.port.toString()}/mcp`,
                includeTools: ['Inspect', 'inspect'],
                excludeTools: ['Inspect'],
            },
            new AbortController().signal,
        );
        if (status === 200) {
            await expect(check).resolves.toMatchObject({ tools: 1 });
            expect(calls).toEqual([HostMcpRevision.Discover, 'tools/list', 'tools/list']);
        } else {
            await expect(check).rejects.toThrow(
                status === 400 ? 'refused discovery' : 'The MCP server returned HTTP 401.',
            );
            expect(calls).toEqual([HostMcpRevision.Discover]);
        }
    },
);

it.each([false, true])(
    'uses an SSE endpoint for a plain URL and preserves an explicit HTTP transport (explicit: %s)',
    async (explicit: boolean): Promise<void> => {
        let stream: ServerResponse | undefined;
        const requests: string[] = [];
        await using http: Server = createServer(
            async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
                try {
                    if (request.method === 'GET') {
                        requests.push('open stream');
                        stream = response.writeHead(200, { 'content-type': 'text/event-stream' });
                        stream.write('event: endpoint\ndata: /messages\n\n');
                        return;
                    }
                    const frame: HostMcpRequest = await readRequest(request);
                    requests.push(`${request.url ?? ''}: ${frame.method}`);
                    if (request.url !== '/messages') {
                        response.writeHead(405).end();
                        return;
                    }
                    response.writeHead(202).end();
                    if (frame.id !== undefined) {
                        const result =
                            frame.method === 'initialize'
                                ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
                                : { tools: [{ name: 'inspect' }] };
                        stream?.write(
                            `data: ${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result })}\n\n`,
                        );
                    }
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
        try {
            const result: ReturnType<typeof ConnectorMcpCheck.run> = ConnectorMcpCheck.run(
                process.cwd(),
                {
                    url: `http://127.0.0.1:${address.port.toString()}/rpc`,
                    ...(explicit ? { transport: 'http' } : {}),
                },
                AbortSignal.timeout(5000),
            );
            if (explicit) {
                await expect(result).rejects.toThrow();
                expect(requests).toEqual(['/rpc: server/discover', '/rpc: initialize']);
            } else {
                await expect(result).resolves.toMatchObject({ tools: 1 });
                expect(requests).toEqual([
                    '/rpc: server/discover',
                    '/rpc: initialize',
                    'open stream',
                    '/messages: initialize',
                    '/messages: notifications/initialized',
                    '/messages: tools/list',
                ]);
            }
        } finally {
            stream?.end();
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
                result = { tools: [{ name: 'inspect' }, { name: 'Inspect' }, { name: 'other' }] };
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
                        tools: ['inspect'],
                    },
                    new AbortController().signal,
                ),
            ).resolves.toMatchObject({ tools: 1 });
        } finally {
            vi.unstubAllEnvs();
        }
    },
);

it('a failed check names the exit code, the step, the program output and the start error', async (): Promise<void> => {
    const signal: AbortSignal = new AbortController().signal;
    const exiting: string =
        "process.stderr.write('studio is not running\\nlast line from stderr\\n'); process.exit(3);";
    await expect(
        ConnectorMcpCheck.run(
            process.cwd(),
            { command: process.execPath, args: ['-e', exiting], protocol: 'legacy' },
            signal,
        ),
    ).rejects.toMatchObject({
        name: 'ConnectorMcpCheckFailure',
        message: 'The MCP program exited with code 3 before answering the initialize request.',
        details: ['studio is not running', 'last line from stderr'],
    });
    const chatty: string =
        "process.stdout.write('C:\\\\Roblox>StudioMCP.exe\\n'); setInterval(() => {}, 1000);";
    await expect(
        ConnectorMcpCheck.run(
            process.cwd(),
            { command: process.execPath, args: ['-e', chatty], protocol: 'legacy' },
            signal,
        ),
    ).rejects.toThrow(
        'The MCP program printed text that is not a JSON-RPC message: "C:\\Roblox>StudioMCP.exe"',
    );
    await expect(
        ConnectorMcpCheck.run(
            process.cwd(),
            { command: 'nerva-missing-mcp-program-for-test', args: [], protocol: 'legacy' },
            signal,
        ),
    ).rejects.toThrow(/^Could not start the MCP program/u);
    const silent: string =
        "process.stderr.write('waiting for studio\\n'); setInterval(() => {}, 1000);";
    await expect(
        ConnectorMcpCheck.run(
            process.cwd(),
            {
                command: process.execPath,
                args: ['-e', silent],
                protocol: 'legacy',
                timeout: { startup: 2000 },
            },
            signal,
        ),
    ).rejects.toMatchObject({
        message: 'No answer to the initialize request within 2 seconds.',
        details: ['waiting for studio'],
    });
}, 30000);

it.skipIf(process.platform !== 'linux')(
    'the MCP manager shows why a test failed instead of a generic notice',
    async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        await fixture.persist();
        await fixture.grant();
        const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
            fixture.identity.configurationFile,
        );
        const back: ConnectorPromptResult = { action: ConnectorPromptAction.Back };
        const questions: McpQuestions = new McpQuestions([
            submit(
                JSON.stringify({
                    mcpServers: {
                        studio: {
                            command: process.execPath,
                            args: ['-e', "console.error('Studio is closed'); process.exit(2)"],
                            protocol: 'legacy',
                        },
                    },
                }),
            ),
            submit('studio'),
            submit('test'),
            back,
            back,
        ]);
        await new ConnectorMcpWizard().run(store, questions);
        const shown: ConnectorPromptPanel | undefined = questions.panels.findLast(
            (panel: ConnectorPromptPanel): boolean => panel.title === 'studio',
        );
        expect(shown?.description[0]).toBe(
            'Connection failed: The MCP program exited with code 2 before answering the initialize request.',
        );
        expect(shown?.details).toEqual([{ label: 'Program output', value: 'Studio is closed' }]);
        expect(
            questions.choices.flatMap((screen) => screen.choices.map((choice) => choice.badge)),
        ).toContain('Connection failed');
    },
    30000,
);

/** A stdio MCP fixture that answers initialize at once and tools/list after a delay, or never. */
function slowCatalog(delayMs: number | null, tools: readonly string[]): string {
    return `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const frame = JSON.parse(line);
        if (frame.id === undefined) return;
        const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
        if (frame.method === 'initialize') {
            reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} } });
        } else if (frame.method === 'tools/list' && ${JSON.stringify(delayMs)} !== null) {
            setTimeout(() => reply({ tools: ${JSON.stringify(tools)}.map(name => ({ name })) }), ${JSON.stringify(delayMs ?? 0)});
        }
    });`;
}

it('a slow tool list gets its own catalog deadline, reported progress and an empty-catalog result', async (): Promise<void> => {
    const signal: AbortSignal = new AbortController().signal;
    const progress: ConnectorMcpCheckProgress[] = [];
    await expect(
        ConnectorMcpCheck.run(
            process.cwd(),
            {
                command: process.execPath,
                args: ['-e', slowCatalog(2500, [])],
                protocol: 'legacy',
                timeout: { startup: 1500 },
            },
            signal,
            (step: ConnectorMcpCheckProgress): void => {
                progress.push(step);
            },
        ),
    ).resolves.toMatchObject({ tools: 0, offered: 0, names: [] });
    expect(progress).toEqual([
        { stage: 'start', timeoutMs: 1500 },
        { stage: 'initialize', timeoutMs: 1500 },
        { stage: 'list', timeoutMs: 120000 },
    ]);
    await expect(
        ConnectorMcpCheck.run(
            process.cwd(),
            {
                command: process.execPath,
                args: ['-e', slowCatalog(null, [])],
                protocol: 'legacy',
                timeout: { startup: 5000, catalog: 1000 },
            },
            signal,
        ),
    ).rejects.toMatchObject({
        message: 'No answer to the tools/list request within 1 second.',
    });
    await expect(
        ConnectorMcpCheck.run(
            process.cwd(),
            {
                command: process.execPath,
                args: ['-e', slowCatalog(0, ['inspect', 'write', 'other'])],
                protocol: 'legacy',
                tools: ['inspect', 'other'],
            },
            signal,
        ),
    ).resolves.toMatchObject({ tools: 2, offered: 3, names: ['inspect', 'other'] });
}, 30000);

it.skipIf(process.platform !== 'linux')(
    'the MCP manager explains an empty tool list and names the tools of a working server',
    async (): Promise<void> => {
        await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
        await fixture.persist();
        await fixture.grant();
        const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
            fixture.identity.configurationFile,
        );
        const back: ConnectorPromptResult = { action: ConnectorPromptAction.Back };
        const entry = (tools: readonly string[]): HostJsonObject => ({
            command: process.execPath,
            args: ['-e', slowCatalog(0, tools)],
            protocol: 'legacy',
        });
        const questions: McpQuestions = new McpQuestions([
            submit(
                JSON.stringify({
                    mcpServers: { bridge: entry([]), working: entry(['inspect', 'write']) },
                }),
            ),
            submit('bridge'),
            submit('test'),
            back,
            submit('working'),
            submit('test'),
            back,
            back,
        ]);
        await new ConnectorMcpWizard().run(store, questions);
        const last = (title: string): ConnectorPromptPanel | undefined =>
            questions.panels.findLast(
                (panel: ConnectorPromptPanel): boolean => panel.title === title,
            );
        expect(last('bridge')?.description[0]).toBe(
            'Connected, but the server lists no tools yet. If it bridges an application (for example Roblox Studio), open that application, sign in, open a place/project and enable its MCP server, then test again.',
        );
        expect(last('working')?.description[0]).toBe('Working (2 tools)');
        expect(
            last('working')?.details?.map((detail: ConnectorPromptDetail): string => detail.label),
        ).toEqual(['Last checked', 'Tools']);
        expect(last('working')?.details?.[1]?.value).toBe('inspect, write');
        expect(
            questions.panels
                .filter((panel: ConnectorPromptPanel): boolean => panel.title === 'Testing working')
                .map((panel: ConnectorPromptPanel): string | undefined => panel.status?.text),
        ).toEqual([
            'Starting the check…',
            'Starting the server (up to 30 s)…',
            'Waiting for the server to initialize (up to 30 s)…',
            "Waiting for the server's tool list (up to 120 s)…",
        ]);
        expect(
            questions.choices.flatMap((screen) => screen.choices.map((choice) => choice.badge)),
        ).toEqual(expect.arrayContaining(['Connected, no tools', 'Working (2 tools)']));
    },
    30000,
);
