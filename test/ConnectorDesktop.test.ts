// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ConnectorMcpCheck } from '../src/host/ConnectorMcpCheck.js';
import {
    mkdir,
    lstat,
    readFile,
    readdir,
    rename,
    rm,
    symlink,
    unlink,
    writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi, type MockInstance } from 'vitest';
import { Boundary } from 'nerva-connector-protocol/protocol/Boundary.js';
import { ConnectorHostTool } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { ConnectorDesktopDisplay } from '../src/desktop/ConnectorDesktopDisplay.js';
import { ConnectorMcpCatalog } from '../src/runtime/ConnectorMcpCatalog.js';
import { McpServerSummaries } from 'nerva-connector-protocol/system/McpServerSummary.js';
import {
    type DesktopMcp,
    type DesktopMcpResult,
    type DesktopStatus,
} from '../src/desktop/ConnectorDesktopProtocol.js';
import { ConnectorDesktop } from '../src/desktop/ConnectorDesktop.js';
import { ConnectorDesktopSettings } from '../src/desktop/ConnectorDesktopSettings.js';
import { desktopCommand, type DesktopCommand } from '../src/desktop/ConnectorDesktopProtocol.js';
import { HostMcpWireLines } from '../src/host/HostMcpWireLines.js';
import { ConnectorClientHost } from '../src/runtime/ConnectorClientHost.js';
import type { ConnectorClientIdentity } from '../src/runtime/ConnectorClientConfiguration.js';
import { ConnectorHostGrant } from '../src/runtime/ConnectorHostGrant.js';
import type { ConnectorHostLocalGrant } from '../src/runtime/ConnectorHostGrantTypes.js';
import { ConnectorPairState } from '../src/runtime/ConnectorPairState.js';
import {
    ConnectorStartupStage,
    type ConnectorStartupObserver,
} from '../src/runtime/ConnectorStartup.js';
import { ConnectorClientConnection } from '../src/runtime/ConnectorClientConnection.js';
import { ConnectorEnrollmentPhase } from 'nerva-connector-protocol/protocol/ConnectorEnrollment.js';
import {
    ConnectorLinkFailure,
    ConnectorLinkLimits,
    ConnectorLinkPhase,
} from 'nerva-connector-protocol/protocol/ConnectorLink.js';
import {
    ConnectorFrameKind,
    type ConnectorLinkIssuedFrame,
    type ConnectorLinkPollFrame,
    type ConnectorLinkStartFrame,
    type ConnectorLinkStatusFrame,
} from '../src/protocol/ConnectorTransport.js';
import { ConnectorClientState } from '../src/runtime/ConnectorClientState.js';
import { ConnectorCloudConfiguration } from '../src/runtime/ConnectorCloudConfiguration.js';
import { ConnectorDarwinStateBusyError } from '../src/runtime/ConnectorDarwinStateLock.js';
import {
    ConnectorDirectoryPurpose,
    ConnectorPrivateDirectory,
} from '../src/runtime/ConnectorPrivateDirectory.js';
import { WindowsStateOwner } from '../src/windows/WindowsStateOwner.js';
import { WindowsStateError, WindowsStateFailure } from '../src/windows/WindowsStateProtocol.js';
import { ConnectorPairTransport } from '../src/runtime/ConnectorPairTransport.js';
import { ConnectorDisconnect } from '../src/runtime/ConnectorDisconnect.js';
import {
    ConnectorPairClient,
    ConnectorPairEventKind,
    ConnectorPairIntent,
    type ConnectorPairEvent,
} from '../src/runtime/ConnectorPairClient.js';
import { ConnectorSetupStore } from '../src/runtime/ConnectorSetupStore.js';
import { ConnectorUnpairTransport } from '../src/runtime/ConnectorUnpairTransport.js';
import { HomeScratch } from './support/HomeScratch.js';

afterEach((): void => {
    vi.restoreAllMocks();
});

type Snapshot = Readonly<Record<string, unknown>>;

/** Own a real private home, signed files and pipes. Only network responses and home resolution are faked. */
class DesktopFixture implements AsyncDisposable {
    public readonly input: PassThrough = new PassThrough();
    public readonly output: PassThrough = new PassThrough();
    public readonly stop: AbortController = new AbortController();
    public readonly task: Promise<void>;
    public readonly folder: string;
    public readonly directory: string;
    readonly #lines: AsyncGenerator<string, void, undefined> = HostMcpWireLines.read(
        this.output,
        65536,
    );

    public constructor(
        public readonly root: string,
        directory: string = join(root, 'connector'),
    ) {
        this.directory = directory;
        this.folder = join(root, 'My tasks 🎵');
        this.task = ConnectorDesktop.run(this.input, this.output, this.stop.signal, this.directory);
    }

    /** Windows protected storage is limited to a verified Known Folder. Use a disposable child. */
    public static async isolated(): Promise<DesktopFixture> {
        const directory: string | undefined =
            process.platform === 'win32'
                ? join(
                      await ConnectorCloudConfiguration.defaultDirectory(),
                      'qualification-' + randomUUID(),
                  )
                : undefined;
        return new DesktopFixture(await HomeScratch.create('desktop-isolated'), directory);
    }

    public async mcp(
        operation: DesktopMcp['operation'],
        revision: string = '',
        value: string = '',
        folder: string = this.folder,
    ): Promise<DesktopMcpResult> {
        const requestId: string = randomUUID();
        this.send({
            action: 'mcp',
            operation,
            revision,
            value,
            requestId,
            environmentId: 'desktop',
            folder,
        });
        const snapshot: Snapshot = await this.next();
        const result: Snapshot = Boundary.record(snapshot['mcp'], [
            'requestId',
            'revision',
            'servers',
            'running',
            'check',
            'error',
        ]);
        expect(result['requestId']).toBe(requestId);
        const error: unknown = result['error'];
        if (
            error !== null &&
            error !== 'access' &&
            error !== 'storage' &&
            error !== 'duplicate' &&
            error !== 'changed' &&
            error !== 'invalid'
        ) {
            throw new Error('Unexpected catalog error');
        }
        const token: unknown = result['revision'];
        if (typeof token !== 'string') {
            throw new Error('Missing revision');
        }
        return {
            requestId,
            revision: token,
            error,
            servers: McpServerSummaries.read(result['servers']),
        };
    }

    /** Read only valid desktop frames. Deny accidental expansion of the outgoing schema. */
    public async next(): Promise<Snapshot> {
        const response: IteratorResult<string, void> = await this.#lines.next();
        if (response.done) {
            throw new Error('Missing desktop snapshot');
        }
        const raw: unknown = JSON.parse(response.value);
        expect(response.value).not.toContain('sensitive');
        return Boundary.record(raw, [
            'state',
            'name',
            'folder',
            'enabled',
            'environmentId',
            'code',
            'expiresAtMs',
            'pairingFingerprint',
            'error',
            'activity',
            'mcp',
            'folderAccess',
        ]);
    }

    public send(command: DesktopCommand): void {
        this.input.write(JSON.stringify(command) + '\n');
    }

    public async settled(): Promise<Snapshot> {
        let snapshot: Snapshot = await this.next();
        while (snapshot['state'] === 'connecting') {
            snapshot = await this.next();
        }
        return snapshot;
    }

    public async online(): Promise<Snapshot> {
        const snapshot: Snapshot = await this.settled();
        expect(snapshot['state']).toBe('online');
        return snapshot;
    }

    /** Link a new local test device, leaving access disabled until its own review. */
    public async link(): Promise<void> {
        vi.spyOn(ConnectorPairTransport.prototype, 'exchange').mockImplementation(approve);
        vi.spyOn(ConnectorClientConnection.prototype, 'run').mockImplementation(connected);
        await this.next();
        this.send({ action: 'setup', name: 'Studio', folder: this.folder });
        await this.next();
        this.send({ action: 'connect' });
        await this.online();
    }

    /** Read the verified grant independently of the last desktop snapshot. */
    public grant(): Promise<ConnectorHostLocalGrant | null> {
        return ConnectorCloudConfiguration.inspect(
            this.directory,
            this.stop.signal,
            (identity: ConnectorClientIdentity): Promise<ConnectorHostLocalGrant | null> =>
                ConnectorHostGrant.read(identity),
        );
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        this.stop.abort();
        await Promise.allSettled([this.task]);
        this.output.destroy();
        await this.#lines.return();
        if (this.directory !== join(this.root, 'connector')) {
            await WindowsStateOwner.close();
            await rm(this.directory, { recursive: true, force: true });
        }
        await rm(this.root, { recursive: true, force: true });
    }
}

it('rejects unknown, malformed and overprivileged requests before any local effects', (): void => {
    for (const line of [
        'null',
        '[{}]',
        '{',
        '{}',
        '{"action":"run"}',
        '{"action":"status","action":"logout"}',
        '{"action":"status","\\u0061ction":"connect"}',
        '{"action":"connect","endpoint":"https://example.org"}',
        '{"action":"status","__proto__":{}}',
        '{"action":"logout","folder":""}',
        '{"action":"setup","name":"Computer","folder":"relative"}',
        '{"action":"enable","folder":"/","environmentId":"bad"}',
        '{"action":"setup","name":"   ","folder":"/workspace"}',
        '{"action":"setup","name":"name\\u0000","folder":"/workspace"}',
        '{"action":"enable","environmentId":"../foo","folder":"/workspace"}',
    ]) {
        expect((): DesktopCommand => desktopCommand(line)).toThrow();
    }
});

it('publishes defaults without creating files, accepts fragmented UTF-8 setup, and never turns setup into consent', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-local'),
    );
    expect(await fixture.next()).toMatchObject({
        state: 'paused',
        enabled: false,
        code: null,
        error: null,
        environmentId: null,
        activity: [],
    });
    expect(await readdir(fixture.root)).toEqual([]);
    fixture.input.write('{"action":"setup","name":"sensitive","folder":"relative"}\n');
    expect((await fixture.next())['error']).toBeTypeOf('string');
    const setup: Buffer = Buffer.from(
        JSON.stringify({ action: 'setup', name: 'Studio', folder: fixture.folder }) + '\n',
    );
    for (const byte of setup) {
        fixture.input.write(Buffer.from([byte]));
    }
    expect(await fixture.next()).toMatchObject({
        state: 'paused',
        name: 'Studio',
        folder: fixture.folder,
        enabled: false,
        error: null,
    });
    expect(await readdir(fixture.directory)).toEqual(['preferences']);
    fixture.send({ action: 'enable', environmentId: 'other', folder: fixture.folder });
    const refused: Snapshot = await fixture.next();
    expect(refused).toMatchObject({ state: 'paused', enabled: false });
    expect(refused['error']).toBeTypeOf('string');
    fixture.send({ action: 'renew' });
    expect((await fixture.next())['error']).toBeTypeOf('string');
    fixture.input.end();
    await fixture.task;
    expect(await readdir(fixture.directory)).toEqual(['preferences']);
});

it('bounds the pipe and refuses bad UTF-8 or truncated commands', async (): Promise<void> => {
    for (const invalid of [
        Buffer.alloc(65537, 32),
        Buffer.from([255, 10]),
        Buffer.from('{"action":"connect"}'),
    ]) {
        await using fixture: DesktopFixture = new DesktopFixture(
            await HomeScratch.create('desktop-bytes'),
        );
        await fixture.next();
        fixture.input.end(invalid);
        await expect(fixture.task).rejects.toThrow();
        expect(await readdir(fixture.root)).toEqual([]);
    }
});

it('binds the temporary desktop code to the local device without exposing its key', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-expired'),
    );
    let joined: boolean = false;
    vi.spyOn(ConnectorPairClient, 'run').mockImplementation(
        async (
            _path: string,
            signal: AbortSignal,
            observe: (event: ConnectorPairEvent) => void,
            intent?: ConnectorPairIntent,
        ): Promise<void> => {
            if (intent === ConnectorPairIntent.Resume) {
                observe({ state: ConnectorPairEventKind.Expired });
                throw new Error('sensitive');
            }
            observe({
                state: ConnectorPairEventKind.Waiting,
                code: 'ABC123',
                expiresAtMs: 1795175533300n,
                linkId: 'a'.repeat(64),
                publicKey: 'sensitive',
                verificationUri: 'https://sensitive.test/',
            });
            await once(signal, 'abort');
            joined = true;
        },
    );
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    fixture.send({ action: 'connect' });
    expect((await fixture.next())['state']).toBe('connecting');
    expect(await fixture.next()).toMatchObject({ state: 'expired', code: null });
    fixture.send({ action: 'renew' });
    await fixture.next();
    expect(await fixture.next()).toMatchObject({
        state: 'pairing',
        code: 'ABC123',
        expiresAtMs: '1795175533300',
        pairingFingerprint: createHash('sha256')
            .update('a'.repeat(64) + '\nsensitive')
            .digest('hex'),
    });
    fixture.input.end();
    await fixture.task;
    expect(joined).toBe(true);
});

/** Simulate a verified transport reply only. Key generation, state persistence and restart checks are real. */
function approve(
    frame: ConnectorLinkPollFrame | ConnectorLinkStartFrame,
): Promise<ConnectorLinkStatusFrame> {
    if (frame.kind !== ConnectorFrameKind.LinkPoll) {
        throw new Error('Unexpected new pairing request');
    }
    const now: bigint = BigInt(Date.now());
    const expiresAtMs: bigint = now + 60000n;
    return Promise.resolve({
        kind: ConnectorFrameKind.LinkStatus,
        receipt: {
            authorityId: frame.proof.authorityId,
            issuedAtMs: now,
            expiresAtMs,
            signature: 'sensitive',
        },
        status: {
            linkId: 'b'.repeat(64),
            publicKey: frame.proof.publicKey,
            phase: ConnectorLinkPhase.Approved,
            expiresAtMs,
            pollIntervalMs: 2000,
            enrollment: {
                id: 'conn_' + 'a'.repeat(64),
                environmentId: 'desktop',
                name: 'Studio',
                phase: ConnectorEnrollmentPhase.EnrolledOffline,
                revision: 1n,
                issuedAtMs: now,
                expiresAtMs,
                enrolledAtMs: now,
                revokedAtMs: null,
            },
        },
    });
}

async function connected(
    this: ConnectorClientConnection,
    _endpoint: string,
    signal: AbortSignal,
): Promise<ConnectorDisconnect> {
    this.observe(ConnectorClientState.Authenticated);
    await once(signal, 'abort');
    return ConnectorDisconnect.Closed;
}

it('desktop storage survives mixed legacy payloads and file manager metadata across reconnects', async (): Promise<void> => {
    await using fixture: DesktopFixture = await DesktopFixture.isolated();
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    expect((await fixture.next())['error']).toBeNull();
    const leftovers: readonly string[] = [
        'node.exe',
        'nerva-connector-host.exe',
        'nerva-connector-state.exe',
        'nerva-connector.mjs',
        'nerva-connector-host-worker.mjs',
        'NODE-LICENSE.txt',
        'THIRD-PARTY-NOTICES.txt',
        'manifest.json',
        'Desktop.ini',
        'Thumbs.db',
        '.DS_Store',
        '.directory',
    ];
    for (const name of leftovers) {
        await writeFile(join(fixture.directory, name), 'untouched', { flag: 'wx' });
    }
    vi.spyOn(ConnectorPairTransport.prototype, 'exchange').mockImplementation(approve);
    vi.spyOn(ConnectorClientConnection.prototype, 'run').mockImplementation(connected);
    fixture.send({ action: 'connect' });
    expect(await fixture.settled()).toMatchObject({
        state: 'online',
        enabled: false,
        error: null,
    });
    fixture.send({ action: 'pause' });
    await fixture.next();
    const history: string = join(fixture.directory, 'state', 'pairing-state');
    const saved: Buffer = await readFile(history);
    await unlink(join(fixture.directory, 'node.exe'));
    fixture.send({ action: 'connect' });
    await fixture.online();
    fixture.send({ action: 'pause' });
    await fixture.next();
    expect(await readFile(history)).toEqual(saved);
    for (const name of leftovers.slice(1)) {
        expect(await readFile(join(fixture.directory, name), 'utf8')).toBe('untouched');
    }
});

it('desktop MCP edits the approved catalog, preserves private values and rejects stale reviews', async (): Promise<void> => {
    await using fixture: DesktopFixture = await DesktopFixture.isolated();
    vi.spyOn(ConnectorPairTransport.prototype, 'exchange').mockImplementation(approve);
    vi.spyOn(ConnectorClientConnection.prototype, 'run').mockImplementation(connected);
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    fixture.send({ action: 'connect' });
    await fixture.online();
    expect((await fixture.mcp('list')).error).toBe('access');
    fixture.send({ action: 'enable', environmentId: 'desktop', folder: fixture.folder });
    expect(await fixture.online()).toMatchObject({ enabled: true });
    expect((await fixture.mcp('list', '', '', fixture.root)).error).toBe('access');
    const empty: DesktopMcpResult = await fixture.mcp('list');
    expect(empty).toMatchObject({ servers: [], error: null });
    expect(await readdir(fixture.folder)).not.toContain('.nerva-connector');
    const input: string = JSON.stringify({
        mcpServers: {
            docs: { url: 'https://example.com/mcp', headers: { 'X-Mock': 'sensitive-value' } },
            local: { command: 'sensitive-program', args: ['sensitive-argument'], disabled: true },
        },
    });
    expect((await fixture.mcp('add', empty.revision, 'sensitive invalid')).error).toBe('invalid');
    const added: DesktopMcpResult = await fixture.mcp('add', empty.revision, input);
    expect(added.error).toBeNull();
    expect(added.servers).toEqual([
        { name: 'docs', transport: 'http', enabled: true },
        { name: 'local', transport: 'stdio', enabled: false },
    ]);
    const probe: MockInstance<typeof ConnectorMcpCheck.run> = vi
        .spyOn(ConnectorMcpCheck, 'run')
        .mockResolvedValue({ tools: 4, offered: 5, names: ['sensitive'], checkedAt: 1 });
    expect((await fixture.mcp('check', added.revision, 'local')).error).toBe('changed');
    expect(probe).not.toHaveBeenCalled();
    fixture.send({
        action: 'mcp',
        operation: 'check',
        requestId: 'probe',
        folder: fixture.folder,
        environmentId: 'desktop',
        revision: added.revision,
        value: 'docs',
    });
    expect(await fixture.next()).toMatchObject({ mcp: { check: { name: 'docs', tools: 4 } } });
    expect(probe).toHaveBeenCalledTimes(1);
    const store: ConnectorMcpCatalog = await ConnectorMcpCatalog.open(
        join(fixture.directory, 'state', 'device.json'),
    );
    expect(await store.list()).toMatchObject({
        docs: { headers: { 'x-mock': 'sensitive-value' } },
    });
    expect((await fixture.mcp('add', added.revision, input)).error).toBe('duplicate');
    expect((await fixture.mcp('remove', empty.revision, 'docs')).error).toBe('changed');
    const extra: DesktopMcpResult = await fixture.mcp(
        'add',
        added.revision,
        'https://example.org/mcp',
    );
    expect(extra.servers).toHaveLength(3);
    fixture.send({ action: 'pause' });
    await fixture.next();
    const paused: DesktopMcpResult = await fixture.mcp('list');
    expect(paused.servers).toEqual(extra.servers);
    const removed: DesktopMcpResult = await fixture.mcp('remove', paused.revision, 'local');
    expect(removed.servers.map((item): string => item.name)).toEqual(['docs', 'example-org']);
    expect(Object.keys(await store.list())).toEqual(['docs', 'example-org']);
    fixture.send({ action: 'disable' });
    expect((await fixture.next())['mcp']).toBeUndefined();
    expect((await fixture.mcp('remove', removed.revision, 'docs')).error).toBe('access');
    expect(Object.keys(await store.list())).toEqual(['docs', 'example-org']);
});

it('desktop reports unexpected installation contents without blaming permissions or exposing file names', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-unrecognized'),
    );
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    const path: string = join(fixture.directory, 'sensitive.unknown');
    await writeFile(path, 'preserve');
    const pairing: MockInstance<typeof ConnectorPairClient.run> = vi.spyOn(
        ConnectorPairClient,
        'run',
    );
    fixture.send({ action: 'connect' });
    const failed: Snapshot = await fixture.settled();
    expect(failed['state']).toBe('error');
    expect(failed['error']).toContain('unrecognized');
    expect(failed['error']).not.toContain('permissions');
    expect(failed['error']).not.toContain(fixture.directory);
    expect(pairing).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe('preserve');
    expect((await readdir(fixture.directory)).sort()).toEqual(['preferences', 'sensitive.unknown']);
});

it('keeps the same signed device across desktop restarts and distinguishes damaged history from a rejected request', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-restart'),
    );
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    const exchange: MockInstance<typeof ConnectorPairTransport.prototype.exchange> = vi
        .spyOn(ConnectorPairTransport.prototype, 'exchange')
        .mockImplementation(approve);
    vi.spyOn(ConnectorClientConnection.prototype, 'run').mockImplementation(connected);
    vi.spyOn(ConnectorPairState.prototype, 'publishConfiguration').mockRejectedValueOnce(
        new Error('sensitive storage failure'),
    );
    fixture.send({ action: 'connect' });
    expect((await fixture.settled())['error']).toContain('save or verify');
    fixture.send({ action: 'connect' });
    await fixture.online();
    fixture.input.end();
    await fixture.task;
    const state: string = join(fixture.directory, 'state');
    const history: string = join(state, 'pairing-state');
    const saved: Buffer = await readFile(history);
    await using restarted: DesktopFixture = new DesktopFixture(fixture.root);
    expect(await restarted.next()).toMatchObject({
        state: 'paused',
        environmentId: 'desktop',
        error: null,
    });
    vi.spyOn(ConnectorClientHost, 'load').mockRejectedValueOnce(new Error('sensitive task folder'));
    restarted.send({ action: 'connect' });
    expect((await restarted.settled())['error']).toContain('computer access');
    restarted.send({ action: 'connect' });
    await restarted.online();
    restarted.send({ action: 'pause' });
    await restarted.next();
    expect(await readFile(history)).toEqual(saved);
    exchange.mockResolvedValueOnce({
        kind: ConnectorFrameKind.LinkError,
        failure: ConnectorLinkFailure.Conflict,
        retryAfterMs: 0,
    });
    restarted.send({ action: 'connect' });
    expect((await restarted.settled())['error']).toContain('conflict');
    await writeFile(history, 'sensitive');
    restarted.send({ action: 'connect' });
    expect((await restarted.settled())['error']).toContain('pairing history');
    expect(await readFile(history, 'utf8')).toBe('sensitive');
    expect(exchange).toHaveBeenCalledTimes(5);
});

it('keeps local, Windows and service failures distinct without exposing the original exception', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-startup'),
    );
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    const pairing: MockInstance<typeof ConnectorPairClient.run> = vi.spyOn(
        ConnectorPairClient,
        'run',
    );
    for (const [stage, expected] of [
        [ConnectorStartupStage.Identity, 'device identity'],
        [ConnectorStartupStage.Verification, 'signed pairing response'],
        [ConnectorStartupStage.Approval, 'waiting for approval'],
        [ConnectorStartupStage.Dns, 'network connection'],
        [ConnectorStartupStage.Tls, 'secure connection'],
    ] as const) {
        pairing.mockImplementationOnce(
            (
                _file: string,
                _signal: AbortSignal,
                _observe: (event: ConnectorPairEvent) => void,
                _intent?: ConnectorPairIntent,
                progress?: ConnectorStartupObserver,
            ): Promise<void> => {
                progress?.({ stage });
                return Promise.reject(new Error('sensitive'));
            },
        );
        fixture.send({ action: 'connect' });
        const diagnostic: unknown = (await fixture.settled())['error'];
        expect(diagnostic).toContain(expected);
        expect(diagnostic).toContain('\n' + stage);
        expect(diagnostic).not.toContain('sensitive');
    }
    pairing.mockRejectedValueOnce(
        new Error('Connector pairing response violates its contract', {
            cause: new Error('Connector pairing authority proof rejected'),
        }),
    );
    fixture.send({ action: 'connect' });
    expect((await fixture.settled())['error']).toContain(
        'Caused by Connector pairing authority proof rejected',
    );
    for (const [failure, expected] of [
        [WindowsStateFailure.Untrusted, 'permissions'],
        [WindowsStateFailure.Stopped, 'storage helper'],
        [WindowsStateFailure.HelperUntrusted, 'Repair'],
        [WindowsStateFailure.Migration, 'older Connector'],
    ] as const) {
        const error: WindowsStateError = new WindowsStateError(failure);
        error.message = 'sensitive';
        pairing.mockRejectedValueOnce(error);
        fixture.send({ action: 'connect' });
        expect((await fixture.settled())['error']).toContain(expected);
    }
});

it('preserves native HTTP status and transport causes during an automatic pairing retry', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-retry'),
    );
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    vi.spyOn(ConnectorPairClient, 'run').mockImplementationOnce(
        async (
            _file: string,
            signal: AbortSignal,
            observe: (event: ConnectorPairEvent) => void,
            _intent?: ConnectorPairIntent,
            progress?: ConnectorStartupObserver,
        ): Promise<void> => {
            progress?.({ stage: ConnectorStartupStage.Rejected, httpStatus: 429 });
            progress?.socketFailure?.(
                Object.assign(new Error('sensitive'), { code: 'ECONNRESET' }),
            );
            observe({ state: ConnectorPairEventKind.Reconnecting });
            progress?.({
                stage: ConnectorStartupStage.Retry,
                linkFailure: ConnectorLinkFailure.RateLimited,
            });
            await once(signal, 'abort');
        },
    );
    fixture.send({ action: 'connect' });
    expect((await fixture.settled())['state']).toBe('reconnecting');
    const message: unknown = (await fixture.next())['error'];
    for (const detail of ['HTTP 429', 'rate-limited', 'ECONNRESET']) {
        expect(message).toContain(detail);
    }
    fixture.send({ action: 'pause' });
    expect((await fixture.next())['error']).toBeNull();
});

it('reports local setup failure before pairing without disclosing private paths', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-storage'),
    );
    await fixture.next();
    const pairing: MockInstance<typeof ConnectorPairClient.run> = vi
        .spyOn(ConnectorPairClient, 'run')
        .mockRejectedValue(new Error('unexpected pairing'));
    vi.spyOn(ConnectorSetupStore, 'save').mockRejectedValueOnce(
        new Error('sensitive private directory ' + fixture.directory),
    );
    fixture.send({ action: 'connect' });
    const failed: Snapshot = await fixture.settled();
    expect(failed['state']).toBe('error');
    expect(failed['error']).toContain('private storage');
    expect(failed['error']).not.toContain(fixture.directory);
    expect(failed['error']).not.toContain('network');
    expect(pairing).not.toHaveBeenCalled();
});

it('reports a real duplicate runtime owner without disclosing the lock or mistaking unrelated failures for it', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-duplicate'),
    );
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    await ConnectorCloudConfiguration.prepare(fixture.directory, fixture.stop.signal);
    vi.spyOn(ConnectorPairTransport.prototype, 'exchange').mockImplementation(approve);
    const pairing: MockInstance<typeof ConnectorPairClient.run> = vi.spyOn(
        ConnectorPairClient,
        'run',
    );
    const socket: MockInstance<typeof ConnectorClientConnection.prototype.run> = vi
        .spyOn(ConnectorClientConnection.prototype, 'run')
        .mockRejectedValue(new Error('sensitive'));
    {
        await using owner: ConnectorPrivateDirectory = await ConnectorPrivateDirectory.open(
            join(fixture.directory, 'state'),
            ConnectorDirectoryPurpose.Runtime,
        );
        fixture.send({ action: 'connect' });
        const busy: Snapshot = await fixture.settled();
        expect(busy['state']).toBe('error');
        expect(busy['error']).toContain('already running');
        expect(busy['error']).toContain('background service');
        expect(busy['error']).not.toContain(owner.directory);
        expect(busy['error']).not.toContain('nerva-state-');
        expect(socket).not.toHaveBeenCalled();
    }
    for (const error of [
        Object.assign(new Error('sensitive already running'), { code: 'EBUSY' }),
        Object.assign(new Error('sensitive'), { code: 'EADDRINUSE', address: '127.0.0.1' }),
    ]) {
        pairing.mockRejectedValueOnce(error);
        fixture.send({ action: 'connect' });
        const failed: Snapshot = await fixture.settled();
        expect(failed['state']).toBe('error');
        expect(failed['error']).toContain('Connection failed');
        expect(failed['error']).not.toContain('already running');
    }
});

it.each([new ConnectorDarwinStateBusyError(), new WindowsStateError(WindowsStateFailure.Busy)])(
    'preserves a typed busy error during the initial device read',
    async (error: Error): Promise<void> => {
        vi.spyOn(ConnectorSetupStore, 'load').mockRejectedValueOnce(error);
        await using fixture: DesktopFixture = new DesktopFixture(
            await HomeScratch.create('desktop-busy-status'),
        );
        const snapshot: Snapshot = await fixture.next();
        expect(snapshot['state']).toBe('error');
        expect(snapshot['error']).toContain('already running');
    },
);

it('checks consent binding, joins the runtime before signed grant changes, revokes offline, and resumes without re-enabling', async (): Promise<void> => {
    await using fixture: DesktopFixture = new DesktopFixture(
        await HomeScratch.create('desktop-access'),
    );
    vi.spyOn(ConnectorPairTransport.prototype, 'exchange').mockImplementation(approve);
    vi.spyOn(ConnectorClientConnection.prototype, 'run').mockImplementation(connected);
    vi.spyOn(ConnectorUnpairTransport, 'run').mockResolvedValue(undefined);
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    fixture.send({ action: 'connect' });
    expect(await fixture.online()).toMatchObject({ environmentId: 'desktop', enabled: false });
    const state: string = join(fixture.directory, 'state');
    const key: string = join(state, 'device-key.json');
    const grant: string = join(state, 'host-access', 'grant.json');
    expect((await lstat(key)).mode & 0o777).toBe(0o600);
    fixture.send({ action: 'enable', environmentId: 'other', folder: fixture.folder });
    expect((await fixture.next())['error']).toBeTypeOf('string');
    fixture.send({ action: 'enable', environmentId: 'desktop', folder: fixture.root });
    expect((await fixture.next())['error']).toBeTypeOf('string');
    expect(await readdir(state)).not.toContain('host-access');
    const moved: string = join(fixture.root, 'changed');
    await rename(fixture.folder, moved);
    await symlink(moved, fixture.folder, 'dir');
    fixture.send({ action: 'enable', environmentId: 'desktop', folder: fixture.folder });
    const invalid: Snapshot = await fixture.next();
    expect(invalid).toMatchObject({ state: 'paused', enabled: false });
    expect(invalid['error']).toBeTypeOf('string');
    expect(await readdir(state)).not.toContain('host-access');
    await unlink(fixture.folder);
    await rename(moved, fixture.folder);
    fixture.send({ action: 'connect' });
    await fixture.online();
    fixture.send({ action: 'enable', environmentId: 'desktop', folder: fixture.folder });
    expect(await fixture.online()).toMatchObject({ enabled: true, error: null });
    const signed: string = await readFile(grant, 'utf8');
    fixture.send({ action: 'pause' });
    expect(await fixture.next()).toMatchObject({ state: 'paused', enabled: true, error: null });
    fixture.send({ action: 'disable' });
    expect(await fixture.next()).toMatchObject({ state: 'paused', enabled: false, error: null });
    expect(await readFile(grant, 'utf8')).not.toBe(signed);
    fixture.send({ action: 'connect' });
    expect(await fixture.online()).toMatchObject({ enabled: false, error: null });
    fixture.send({ action: 'logout' });
    await fixture.next();
    expect(await fixture.next()).toMatchObject({
        state: 'paused',
        enabled: false,
        environmentId: null,
        error: null,
    });
    fixture.input.end();
    await fixture.task;
});

it('coalesces blocked activity snapshots without disclosing arguments, paths or job identifiers', async (): Promise<void> => {
    const output: PassThrough = new PassThrough({ highWaterMark: 1 });
    const status: DesktopStatus = {
        name: 'Studio',
        folder: '/workspace',
        environmentId: 'desktop',
        code: null,
        state: 'online',
        enabled: true,
        error: null,
        expiresAtMs: null,
    };
    using display: ConnectorDesktopDisplay = new ConnectorDesktopDisplay(
        output,
        new AbortController().signal,
        (): DesktopStatus => status,
    );
    const frames: AsyncGenerator<string, void, undefined> = HostMcpWireLines.read(output);
    display.publish();
    for (let index: number = 0; index < 100; index++) {
        display.feed
            .begin({
                jobId: 'sensitive-job',
                toolName: ConnectorHostTool.FileRead,
                argumentsJson: '{"path":"/sensitive-document"}',
            })
            .finish(true, null);
        display.publish();
    }
    await Promise.resolve();
    display.publish();
    expect(output.listenerCount('drain')).toBe(1);
    expect((await frames.next()).value).toContain('"activity":[]');
    const next: IteratorResult<string, void> = await frames.next();
    if (next.done) {
        throw new Error('Missing activity snapshot');
    }
    expect(next.value).not.toContain('sensitive');
    expect(next.value).toContain('"id":100,"title":"Reading a file","state":"done"');
    expect(next.value).not.toContain('"id":1,');
    await frames.return();
});

it('binds folder-only grants to the device, checks edits and preserves revocation offline', async (): Promise<void> => {
    await using fixture: DesktopFixture = await DesktopFixture.isolated();
    vi.spyOn(ConnectorPairTransport.prototype, 'exchange').mockImplementation(approve);
    vi.spyOn(ConnectorClientConnection.prototype, 'run').mockImplementation(connected);
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    fixture.send({ action: 'connect' });
    await fixture.online();
    const extra: string = join(fixture.root, 'shared');
    await mkdir(extra);
    const base = { action: 'folders', environmentId: 'desktop', folder: fixture.folder } as const;
    fixture.send({ ...base, operation: 'start', path: fixture.folder, revision: '' });
    expect(await fixture.online()).toMatchObject({
        enabled: true,
        folderAccess: { revision: '1', roots: [{ path: fixture.folder, writable: true }] },
    });
    expect((await fixture.mcp('list')).error).toBe('access');
    fixture.send({ ...base, operation: 'read', path: extra, revision: '1' });
    expect(await fixture.online()).toMatchObject({
        folderAccess: {
            revision: '2',
            roots: [{ path: fixture.folder }, { path: extra, writable: false }],
        },
    });
    fixture.send({ ...base, operation: 'write', path: extra, revision: '1' });
    const stale: Snapshot = await fixture.next();
    expect(stale['error']).toBeTypeOf('string');
    expect(stale).toMatchObject({
        folderAccess: { revision: '2' },
    });
    fixture.send({ ...base, operation: 'write', path: extra, revision: '2' });
    expect(await fixture.online()).toMatchObject({
        folderAccess: {
            revision: '3',
            roots: [{ path: fixture.folder }, { path: extra, writable: true }],
        },
    });
    fixture.send({ action: 'pause' });
    expect(await fixture.next()).toMatchObject({
        state: 'paused',
        folderAccess: { revision: '3' },
    });
    fixture.send({ ...base, operation: 'remove', path: extra, revision: '3' });
    expect(await fixture.next()).toMatchObject({
        folderAccess: { revision: '4', roots: [{ path: fixture.folder }] },
    });
    fixture.send({ action: 'disable' });
    expect(await fixture.next()).toMatchObject({ state: 'paused', enabled: false, error: null });
});

it('decodes a reviewed folder upgrade separately from an initial full computer approval', (): void => {
    const enable = { action: 'enable', environmentId: 'desktop', folder: process.cwd() } as const;
    const upgrade = { ...enable, revision: '9007199254740993' } as const;
    expect(desktopCommand(JSON.stringify(enable))).toEqual(enable);
    expect(desktopCommand(JSON.stringify(upgrade))).toEqual(upgrade);
    for (const revision of [null, 1, '', '0', '01', '1.0', ' 1']) {
        expect((): DesktopCommand =>
            desktopCommand(JSON.stringify({ ...enable, revision })),
        ).toThrow();
    }
    expect((): DesktopCommand =>
        desktopCommand(JSON.stringify({ ...upgrade, operation: 'start' })),
    ).toThrow();
});

it('requires a current reviewed folder upgrade and signs full access in one change', async (): Promise<void> => {
    await using fixture: DesktopFixture = await DesktopFixture.isolated();
    const binding = { environmentId: 'desktop', folder: fixture.folder } as const;
    const enable = { action: 'enable', ...binding } as const;
    const folders = { action: 'folders', ...binding } as const;
    const signal: AbortSignal = fixture.stop.signal;
    await fixture.link();
    fixture.send({ ...enable, revision: '1' });
    const missing: Snapshot = await fixture.online();
    expect(missing['enabled']).toBe(false);
    expect(missing['error']).toBeTypeOf('string');
    expect(await fixture.grant()).toBeNull();
    fixture.send({ ...folders, operation: 'start', path: fixture.folder, revision: '' });
    expect(await fixture.online()).toMatchObject({ folderAccess: { revision: '1' } });
    const reviewed: ConnectorDesktopSettings = new ConnectorDesktopSettings(fixture.directory);
    await reviewed.load(signal);
    const extra: string = join(fixture.root, 'shared');
    await mkdir(extra);
    fixture.send({ ...folders, operation: 'read', path: extra, revision: '1' });
    expect(await fixture.online()).toMatchObject({ folderAccess: { revision: '2' } });
    const before: ConnectorHostLocalGrant | null = await fixture.grant();
    expect(before?.folders).toHaveLength(2);
    const upgrade = { ...enable, revision: '2' } as const;
    for (const request of [
        enable,
        { ...enable, revision: '1' },
        { ...upgrade, environmentId: 'another' },
        { ...upgrade, folder: extra },
    ]) {
        fixture.send(request);
        const refused: Snapshot = await fixture.online();
        expect(refused).toMatchObject({ folderAccess: { revision: '2' } });
        expect(refused['error']).toBeTypeOf('string');
    }
    fixture.send({ action: 'pause' });
    await fixture.next();
    fixture.send(upgrade);
    const paused: Snapshot = await fixture.next();
    expect(paused['state']).toBe('paused');
    expect(paused['error']).toBeTypeOf('string');
    // This review still matches its local snapshot, but another session changed the signed grant.
    await expect(reviewed.access({ ...enable, revision: '1' }, signal)).rejects.toThrow(
        'Folder approval changed',
    );
    expect(await fixture.grant()).toEqual(before);
    fixture.send({ action: 'connect' });
    await fixture.online();
    fixture.send(upgrade);
    const online: Snapshot = await fixture.online();
    expect(online).toMatchObject({ enabled: true, error: null, ...binding });
    expect(online).not.toHaveProperty('folderAccess');
    const after: ConnectorHostLocalGrant | null = await fixture.grant();
    expect(after).toMatchObject({
        journalId: before?.journalId,
        profile: {
            enabled: true,
            directory: fixture.folder,
            grantId: before?.profile.grantId,
            grantRevision: 3n,
        },
    });
    expect(after).not.toHaveProperty('folders');
    expect(after?.profile.tools).toContain(ConnectorHostTool.FileWrite);
    expect(after?.profile.tools).toContain(ConnectorHostTool.ProcessStart);
    fixture.send({ ...enable, revision: '3' });
    const full: Snapshot = await fixture.online();
    expect(full['enabled']).toBe(true);
    expect(full['error']).toBeTypeOf('string');
    expect(await fixture.grant()).toEqual(after);
});

it('keeps a concurrent local revocation that wins the lock before a reviewed folder upgrade', async (): Promise<void> => {
    await using fixture: DesktopFixture = await DesktopFixture.isolated();
    await fixture.link();
    const target = { environmentId: 'desktop', folder: fixture.folder } as const;
    fixture.send({
        action: 'folders',
        ...target,
        operation: 'start',
        path: fixture.folder,
        revision: '',
    });
    expect(await fixture.online()).toMatchObject({ folderAccess: { revision: '1' } });
    // Both writers use the real installer. The competing local writer finishes first.
    const install: typeof ConnectorHostGrant.install =
        ConnectorHostGrant.install.bind(ConnectorHostGrant);
    vi.spyOn(ConnectorHostGrant, 'install').mockImplementationOnce(
        async (...args: Parameters<typeof install>): Promise<ConnectorHostLocalGrant> => {
            const [identity, directory, , signal] = args;
            await install(identity, directory, false, signal);
            return await install(...args);
        },
    );
    fixture.send({ action: 'enable', ...target, revision: '1' });
    const refused: Snapshot = await fixture.settled();
    expect(refused['error']).toBeTypeOf('string');
    expect(refused).toMatchObject({ state: 'paused', enabled: false });
    expect(await fixture.grant()).toMatchObject({
        profile: { enabled: false, grantRevision: 2n },
    });
    fixture.send({ action: 'connect' });
    await fixture.online();
    fixture.send({ action: 'enable', ...target });
    expect(await fixture.online()).toMatchObject({ enabled: true, error: null });
});

it('keeps polling a late-issued code after the original setup deadline', async (): Promise<void> => {
    await using fixture: DesktopFixture = await DesktopFixture.isolated();
    await fixture.next();
    fixture.send({ action: 'setup', name: 'Studio', folder: fixture.folder });
    await fixture.next();
    const setup: AbortController = new AbortController();
    const timeout: typeof AbortSignal.timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number): AbortSignal =>
        ms === ConnectorLinkLimits.lifetimeMs ? setup.signal : timeout(ms),
    );
    let original: string | null = null;
    const exchange: MockInstance<typeof ConnectorPairTransport.prototype.exchange> = vi
        .spyOn(ConnectorPairTransport.prototype, 'exchange')
        .mockImplementation(
            async (
                frame: ConnectorLinkPollFrame | ConnectorLinkStartFrame,
            ): Promise<ConnectorLinkStatusFrame | ConnectorLinkIssuedFrame> => {
                if (frame.kind === ConnectorFrameKind.LinkStart) {
                    expect(frame.request.requestId).toBe(original);
                    const now: bigint = BigInt(Date.now());
                    return {
                        kind: ConnectorFrameKind.LinkIssued,
                        issued: {
                            code: 'ABCD-EFGH',
                            linkId: createHash('sha256')
                                .update(Buffer.from(frame.request.requestId, 'base64url'))
                                .digest('hex'),
                            expiresAtMs: now + BigInt(ConnectorLinkLimits.lifetimeMs),
                            pollIntervalMs: ConnectorLinkLimits.pollMs,
                        },
                        receipt: {
                            authorityId: frame.request.authorityId,
                            issuedAtMs: now,
                            expiresAtMs: now + 60000n,
                            signature: 'fixture',
                        },
                    };
                }
                const response: ConnectorLinkStatusFrame = await approve(frame);
                if (original !== null) {
                    expect(frame.proof.requestId).toBe(original);
                    return response;
                }
                original = frame.proof.requestId;
                return {
                    ...response,
                    status: {
                        ...response.status,
                        phase: ConnectorLinkPhase.Unregistered,
                        enrollment: null,
                        expiresAtMs: 0n,
                    },
                };
            },
        );
    vi.spyOn(ConnectorClientConnection.prototype, 'run').mockImplementation(connected);
    fixture.send({ action: 'connect' });
    expect(await fixture.settled()).toMatchObject({ state: 'pairing', code: 'ABCD-EFGH' });
    setup.abort(new DOMException('setup deadline', 'TimeoutError'));
    await fixture.online();
    expect(exchange).toHaveBeenCalledTimes(3);
}, 12000);
