// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { McpStdioLaunch } from 'nerva-connector-protocol/protocol/McpStdioLaunch.js';
import { HostMcpFrames, mcpRecord } from '../src/host/HostMcpFrames.js';
import type { HostJsonObject } from '../src/host/HostMcpProtocol.js';
import { HostWindowsBuild } from '../src/host/HostWindowsBuild.js';
import { HostWorkspace } from '../src/host/HostWorkspace.js';
import { HostStdinError, HostStdinFailure } from '../src/host/HostStdinError.js';
import type { HostProcessSnapshot, HostStdioProcess } from '../src/host/HostWorkspaceTypes.js';

/** An actual server keeps calls open until a client releases them and emits late replies on cancellation. */
const server: string = `
const { createInterface } = require('node:readline');
const generation = require('node:crypto').randomUUID(), held = new Map(), cancelled = [];
let hellos = 0, ready = 0;
function send(packet) { process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...packet})+'\\n'); }
createInterface({input:process.stdin}).on('line', (line) => {
    const {method,id,params = {}} = JSON.parse(line);
    if (method === 'initialize') return send({id, result:{pid:process.pid, generation, hellos:++hellos}});
    if (method === 'notifications/initialized') { ready++; return; }
    if (method === 'notifications/cancelled') {
        if (held.has(params.requestId)) {
            cancelled.push(held.get(params.requestId));
            held.delete(params.requestId);
            send({id:params.requestId, result:{late:true}});
        }
        return;
    }
    if (params._meta) send({method:'notifications/progress',params:{progressToken:params._meta.progressToken, message:params.name}});
    if (params.name === 'drop') return process.exit(13);
    if (params.name?.startsWith('hold-')) { held.set(id,params.name); return; }
    if (params.name === 'finish') for (const [key,value] of held) { held.delete(key); send({id:key, result:{value}}); }
    if (params.name === 'stall') { const until = Date.now() + 1500; while (Date.now() < until); }
    send({id, result:{generation, ready, pid:process.pid, cancelled, name:params.name, size:params.data?.length}});
});
`;

class Peer {
    readonly #frames: HostMcpFrames = new HostMcpFrames();
    readonly #packets: HostJsonObject[] = [];
    #stdout: bigint = 0n;
    #stderr: bigint = 0n;
    private constructor(
        public readonly host: HostWorkspace,
        public readonly id: string,
    ) {}

    public static async open(
        host: HostWorkspace,
        environment: Readonly<Record<string, string>> = {},
        timeoutMs: number = 60000,
    ): Promise<Peer> {
        const launch = McpStdioLaunch.deviceEnvelope(
            { command: process.execPath, args: ['-e', server], env: environment, cwd: null },
            host.directory,
        );
        const state: HostProcessSnapshot = await host.start({
            executable: launch.command,
            arguments: launch.args,
            directory: launch.cwd,
            environment: launch.env,
            shell: null,
            command: null,
            timeoutMs,
        });
        return new Peer(host, state.processId);
    }

    /** This caller's stdio handle, which writes stdin by its own absolute offsets. */
    public stdio(): HostStdioProcess {
        const stdio: HostStdioProcess | null = this.host.stdio(this.id);
        if (stdio === null) {
            throw new Error('A started MCP caller has a stdio handle');
        }
        return stdio;
    }

    public send(frame: HostJsonObject): Promise<void> {
        return this.host.input(this.id, HostMcpFrames.bytes({ jsonrpc: '2.0', ...frame }), false);
    }

    /** Delivers one frame larger than a single input chunk as consecutive bounded writes. */
    public async sendChunked(frame: HostJsonObject): Promise<void> {
        const bytes: Buffer = HostMcpFrames.bytes({ jsonrpc: '2.0', ...frame });
        for (let offset: number = 0; offset < bytes.length; offset += 1048576) {
            await this.host.input(this.id, bytes.subarray(offset, offset + 1048576), false);
        }
    }

    public async next(): Promise<HostJsonObject> {
        const signal: AbortSignal = AbortSignal.timeout(5000);
        while (this.#packets.length === 0) {
            const state: HostProcessSnapshot = await this.host.awaitOutput(
                this.id,
                this.#stdout,
                this.#stderr,
                32768,
                1000,
                signal,
            );
            this.#stdout = state.stdout.nextOffset;
            this.#stderr = state.stderr.nextOffset;
            this.#packets.push(...this.#frames.read(state.stdout.bytes));
            if (!state.running && this.#packets.length === 0) {
                throw new Error('MCP fixture closed before its reply');
            }
        }
        const packet: HostJsonObject | undefined = this.#packets.shift();
        if (packet === undefined) {
            throw new Error('Missing MCP frame');
        }
        return packet;
    }

    public async hello(client: string = 'nexa'): Promise<HostJsonObject> {
        await this.send({
            id: 1,
            method: 'initialize',
            params: {
                protocolVersion: '2025-11-25',
                clientInfo: { name: client, version: '1' },
                capabilities: {},
            },
        });
        const result: HostJsonObject = await this.next();
        await this.send({ method: 'notifications/initialized' });
        return result;
    }

    public call(id: number | string, name: string): Promise<void> {
        return this.send({
            id,
            method: 'tools/call',
            params: { name, _meta: { progressToken: 'same-token' } },
        });
    }
}

async function workspace(): Promise<HostWorkspace> {
    return HostWorkspace.create({
        directory: tmpdir(),
        authorization: { authorize: (): Promise<void> => Promise.resolve() },
        shareMcp: true,
        ...(process.platform === 'win32'
            ? { windowsLauncher: await HostWindowsBuild.verifiedExecutable() }
            : {}),
    });
}

it('two agents use one real MCP connection, overlap calls and cancel only their own work', async (): Promise<void> => {
    await using host: HostWorkspace = await workspace();
    const [a, b]: readonly [Peer, Peer] = await Promise.all([Peer.open(host), Peer.open(host)]);
    const [helloA, helloB]: readonly [HostJsonObject, HostJsonObject] = await Promise.all([
        a.hello(),
        b.hello(),
    ]);
    expect(a.id).not.toBe(b.id);
    expect(helloA).toMatchObject({
        id: 1,
        result: { hellos: 1 },
    });
    const native = helloA['result'];
    if (!mcpRecord(native)) {
        throw new Error('Missing native identity');
    }
    expect(typeof native['pid']).toBe('number');
    expect(typeof native['generation']).toBe('string');
    expect(helloB).toEqual(helloA);
    await a.call(7, 'hold-a');
    expect(await a.next()).toMatchObject({
        method: 'notifications/progress',
        params: { progressToken: 'same-token', message: 'hold-a' },
    });
    await b.call(7, 'fast-b');
    expect(await b.next()).toMatchObject({
        method: 'notifications/progress',
        params: { progressToken: 'same-token', message: 'fast-b' },
    });
    expect(await b.next()).toMatchObject({ id: 7, result: { name: 'fast-b', ready: 1 } });
    await b.call('7', 'hold-b');
    expect(await b.next()).toMatchObject({
        method: 'notifications/progress',
        params: { message: 'hold-b' },
    });
    await host.stop(a.id);
    await host.release(a.id);
    await b.send({ id: 8, method: 'tools/call', params: { name: 'finish' } });
    expect(await b.next()).toMatchObject({ id: '7', result: { value: 'hold-b' } });
    expect(await b.next()).toMatchObject({ id: 8, result: { cancelled: ['hold-a'] } });
    const c: Peer = await Peer.open(host);
    expect(await c.hello()).toEqual(helloB);
    await host.release(b.id);
    await host.release(c.id);
    const fresh: Peer = await Peer.open(host);
    const next: HostJsonObject = await fresh.hello();
    expect(next).not.toEqual(helloA);
    expect(next).toMatchObject({ result: { hellos: 1 } });
});

it('isolates different launch credentials and independently approved host grants', async (): Promise<void> => {
    await using first: HostWorkspace = await workspace();
    await using other: HostWorkspace = await workspace();
    const peers: readonly Peer[] = await Promise.all([
        Peer.open(first),
        Peer.open(first, { NERVA_MCP_TEST: 'different' }),
        Peer.open(other),
    ]);
    const answers: readonly HostJsonObject[] = await Promise.all(
        peers.map((peer: Peer): Promise<HostJsonObject> => peer.hello()),
    );
    expect(
        new Set(answers.map((answer: HostJsonObject): string => JSON.stringify(answer['result'])))
            .size,
    ).toBe(3);
});

it('a broken shared connection drops its pool entry and a fresh caller can immediately initialize', async (): Promise<void> => {
    await using host: HostWorkspace = await workspace();
    const [a, b]: readonly [Peer, Peer] = await Promise.all([Peer.open(host), Peer.open(host)]);
    const [original]: readonly HostJsonObject[] = await Promise.all([a.hello(), b.hello()]);
    await a.send({ id: 2, method: 'tools/call', params: { name: 'drop' } });
    await expect
        .poll((): Promise<HostProcessSnapshot> => host.output(b.id, 0n, 0n, 1))
        .toMatchObject({ running: false, exitCode: 13 });
    const replacement: Peer = await Peer.open(host);
    expect(await replacement.hello()).not.toEqual(original);
    await host.release(a.id);
    await host.release(b.id);
    await replacement.send({ id: 3, method: 'tools/call', params: { name: 'after-close' } });
    expect(await replacement.next()).toMatchObject({ id: 3, result: { name: 'after-close' } });
});

it('shares each compatible negotiation while keeping a different client handshake independent', async (): Promise<void> => {
    await using host: HostWorkspace = await workspace();
    const [a, b, c] = await Promise.all([Peer.open(host), Peer.open(host), Peer.open(host)]);
    const first = await a.hello('primary');
    const [second, third] = await Promise.all([b.hello('alternate'), c.hello('alternate')]);
    expect(second).not.toEqual(first);
    expect(third).toEqual(second);
    await host.stop(b.id);
    await c.send({ id: 3, method: 'tools/call', params: { name: 'after-detach' } });
    expect(await c.next()).toMatchObject({ id: 3, result: { name: 'after-detach' } });
});

it('a frame that would overfill the shared pipe backlog waits for it to drain instead of being refused', async (): Promise<void> => {
    await using host: HostWorkspace = await workspace();
    const [a, b]: readonly [Peer, Peer] = await Promise.all([Peer.open(host), Peer.open(host)]);
    await Promise.all([a.hello(), b.hello()]);
    await a.call(2, 'stall');
    const data: string = 'x'.repeat(20 * 1024 * 1024);
    await Promise.all([
        a.sendChunked({ id: 3, method: 'tools/call', params: { name: 'large-a', data } }),
        b.sendChunked({ id: 3, method: 'tools/call', params: { name: 'large-b', data } }),
    ]);
    const answers: Map<unknown, HostJsonObject> = new Map();
    while (answers.size < 2) {
        const packet: HostJsonObject = await a.next();
        if (packet['method'] === undefined) {
            answers.set(packet['id'], packet);
        }
    }
    expect(answers.get(2)).toMatchObject({ result: { name: 'stall' } });
    expect(answers.get(3)).toMatchObject({ result: { name: 'large-a', size: data.length } });
    let answer: HostJsonObject = await b.next();
    while (answer['method'] !== undefined) {
        answer = await b.next();
    }
    expect(answer).toMatchObject({ id: 3, result: { name: 'large-b', size: data.length } });
}, 30000);

it('each caller of a shared connection writes stdin exactly once by its own offsets', async (): Promise<void> => {
    await using host: HostWorkspace = await workspace();
    const [a, b]: readonly [Peer, Peer] = await Promise.all([Peer.open(host), Peer.open(host)]);
    const hello: Buffer = HostMcpFrames.bytes({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
            protocolVersion: '2025-11-25',
            clientInfo: { name: 'nexa', version: '1' },
            capabilities: {},
        },
    });
    const ready: Buffer = HostMcpFrames.bytes({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
    });
    const handshake: bigint = BigInt(hello.length + ready.length);
    for (const peer of [a, b]) {
        const stdio: HostStdioProcess = peer.stdio();
        const half: number = Math.floor(hello.length / 2);
        expect(await stdio.inputAt(0n, hello.subarray(0, half), false)).toBe(BigInt(half));
        expect(await stdio.inputAt(BigInt(half - 3), hello.subarray(half - 3), false)).toBe(
            BigInt(hello.length),
        );
        expect(await stdio.inputAt(0n, hello, false)).toBe(BigInt(hello.length));
        expect(await stdio.inputAt(BigInt(hello.length), ready, false)).toBe(handshake);
        expect(stdio.stdinOffset).toBe(handshake);
    }
    const [first, second]: readonly HostJsonObject[] = await Promise.all([a.next(), b.next()]);
    expect(first).toMatchObject({ id: 1, result: { hellos: 1 } });
    expect(second).toEqual(first);
    const call: Buffer = HostMcpFrames.bytes({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'once' },
    });
    const after: bigint = handshake + BigInt(call.length);
    expect(await a.stdio().inputAt(handshake, call, false)).toBe(after);
    expect(await a.stdio().inputAt(handshake, call, false)).toBe(after);
    expect(await a.stdio().inputAt(handshake + 1n, call.subarray(1), false)).toBe(after);
    expect(await a.next()).toMatchObject({ id: 2, result: { name: 'once', ready: 1 } });
    let refusal: HostStdinFailure | null = null;
    try {
        void a.stdio().inputAt(after + 1n, call, false);
    } catch (caught: unknown) {
        refusal = caught instanceof HostStdinError ? caught.failure : null;
    }
    expect(refusal).toBe(HostStdinFailure.Gap);
    await a.send({ id: 3, method: 'tools/call', params: { name: 'next' } });
    expect(await a.next()).toMatchObject({ id: 3, result: { name: 'next' } });
    expect(a.stdio().stdinOffset).toBe(after);
    expect(b.stdio().stdinOffset).toBe(handshake);
    await host.release(a.id);
    await host.release(b.id);
});
