// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { mcpId, mcpRecord, type HostMcpId } from './HostMcpFrames.js';
import { HostWorkspaceLimits } from './HostWorkspaceTypes.js';
import type { HostJsonObject, HostJsonValue } from './HostMcpProtocol.js';

const subscriptionId: string = 'io.modelcontextprotocol/subscriptionId';

/** Private addressing for one attached caller. Only complete frames reach this boundary. */
export interface HostMcpRecipient {
    send(packet: HostJsonObject): void;
}

interface HostMcpRoute {
    readonly peer: HostMcpRecipient;
    readonly id: HostMcpId;
    readonly progress: HostMcpId | undefined;
    readonly bytes: number;
}

interface HostMcpPeerRoutes {
    readonly requests: Map<HostMcpId, number>;
    readonly callbacks: Map<HostMcpId, number>;
    negotiating: boolean;
    retainedBytes: number;
}

/** Multiplex requests over one native MCP stream. Each caller retains a distinct JSON-RPC ID space. */
export class HostMcpRouter {
    readonly #pending: Map<number, HostMcpRoute> = new Map();
    readonly #peers: Map<HostMcpRecipient, HostMcpPeerRoutes> = new Map();
    readonly #callbacks: Map<HostMcpId, HostMcpRecipient> = new Map();
    readonly #initializing: Map<HostMcpRecipient, HostMcpId> = new Map();
    #initializeId: number | null = null;
    #initialized: boolean = false;
    #hello: HostJsonObject | null = null;
    #sequence: number = 0;
    #shared: boolean = false;

    public constructor(readonly upstream: (packet: HostJsonObject) => Promise<void>) {}

    public attach(peer: HostMcpRecipient): void {
        this.#shared ||= this.#peers.size !== 0;
        this.#peers.set(peer, {
            requests: new Map(),
            callbacks: new Map(),
            negotiating: true,
            retainedBytes: 0,
        });
    }

    /** Undirected diagnostics and private server callbacks are only unambiguous on a never-shared stream. */
    public get exclusive(): HostMcpRecipient | undefined {
        return this.#shared ? undefined : this.#peers.keys().next().value;
    }

    public pending(peer: HostMcpRecipient): boolean {
        return this.#initializing.has(peer) || (this.#peers.get(peer)?.requests.size ?? 0) > 0;
    }

    public canNegotiate(peer: HostMcpRecipient): boolean {
        return this.#peers.get(peer)?.negotiating === true && !this.#initializing.has(peer);
    }

    #next(): number {
        if (this.#sequence === Number.MAX_SAFE_INTEGER) {
            throw new Error('MCP wire ID exhausted');
        }
        return ++this.#sequence;
    }

    public async input(peer: HostMcpRecipient, packet: HostJsonObject): Promise<void> {
        const routes: HostMcpPeerRoutes | undefined = this.#peers.get(peer);
        if (routes === undefined) {
            throw new Error('MCP caller has detached');
        }
        const method: HostJsonValue | undefined = packet['method'];
        const id: HostJsonValue | undefined = packet['id'];
        const params: HostJsonObject = mcpRecord(packet['params']) ? packet['params'] : {};
        if (typeof method !== 'string') {
            const bytes: number | undefined = mcpId(id) ? routes.callbacks.get(id) : undefined;
            if (!mcpId(id) || bytes === undefined) {
                return;
            }
            routes.callbacks.delete(id);
            routes.retainedBytes -= bytes;
            this.#callbacks.delete(id);
            return this.upstream(packet);
        }
        if (id === undefined) {
            if (method === 'notifications/cancelled') {
                const original: HostJsonValue | undefined = params['requestId'];
                const wire: number | undefined = mcpId(original)
                    ? routes.requests.get(original)
                    : undefined;
                if (wire === undefined) {
                    return;
                }
                this.#forget(wire);
                return this.upstream({ ...packet, params: { ...params, requestId: wire } });
            }
            if (method === 'notifications/initialized') {
                if (this.#initialized) {
                    return;
                }
                this.#initialized = true;
            }
            return this.upstream(packet);
        }
        if (!mcpId(id)) {
            throw new Error('Invalid MCP request ID');
        }
        if (routes.requests.has(id) || this.#initializing.get(peer) === id) {
            throw new Error('MCP caller reused a pending request ID');
        }
        if (method === 'initialize') {
            if (!routes.negotiating || this.#initializing.has(peer)) {
                throw new Error('MCP caller already initialized');
            }
            routes.negotiating = false;
            if (this.#hello !== null) {
                peer.send({ ...this.#hello, id });
                return;
            }
            this.#initializing.set(peer, id);
            if (this.#initializeId !== null) {
                return;
            }
            this.#initializeId = this.#next();
            try {
                return await this.upstream({ ...packet, id: this.#initializeId });
            } catch (error: unknown) {
                this.#initializedCall({
                    jsonrpc: '2.0',
                    error: { code: -32603, message: 'MCP initialize could not be delivered' },
                });
                throw error;
            }
        }
        if (method !== 'server/discover' && method !== 'ping') {
            routes.negotiating = false;
        }
        const wire: number = this.#next();
        const meta: HostJsonObject | undefined = mcpRecord(params['_meta'])
            ? params['_meta']
            : undefined;
        const progress: HostJsonValue | undefined = meta?.['progressToken'];
        const token: HostMcpId | undefined = mcpId(progress) ? progress : undefined;
        const bytes: number =
            256 +
            (typeof id === 'string' ? 2 * id.length : 0) +
            (typeof token === 'string' ? 2 * token.length : 0);
        if (routes.retainedBytes + bytes > HostWorkspaceLimits.streamBytes) {
            throw new Error('Pending MCP calls exceed this caller’s routing budget');
        }
        routes.retainedBytes += bytes;
        routes.requests.set(id, wire);
        this.#pending.set(wire, { peer, id, progress: token, bytes });
        try {
            await this.upstream(
                token === undefined
                    ? { ...packet, id: wire }
                    : {
                          ...packet,
                          id: wire,
                          params: { ...params, _meta: { ...meta, progressToken: wire } },
                      },
            );
        } catch (error: unknown) {
            this.#forget(wire);
            throw error;
        }
    }

    #forget(wire: number): HostMcpRoute | undefined {
        const route: HostMcpRoute | undefined = this.#pending.get(wire);
        if (route !== undefined) {
            this.#pending.delete(wire);
            const routes: HostMcpPeerRoutes | undefined = this.#peers.get(route.peer);
            if (routes !== undefined) {
                routes.requests.delete(route.id);
                routes.retainedBytes -= route.bytes;
            }
        }
        return route;
    }

    #initializedCall(packet: HostJsonObject): void {
        const accepted: boolean = Object.hasOwn(packet, 'result');
        if (accepted) {
            this.#hello = packet;
        }
        this.#initializeId = null;
        for (const [peer, original] of this.#initializing) {
            const routes = this.#peers.get(peer);
            if (!accepted && routes !== undefined) {
                routes.negotiating = true;
            }
            peer.send({ ...packet, id: original });
        }
        this.#initializing.clear();
    }

    public async receive(packet: HostJsonObject): Promise<void> {
        const id: HostJsonValue | undefined = packet['id'];
        const method: HostJsonValue | undefined = packet['method'];
        if (method === undefined) {
            if (typeof id !== 'number') {
                return;
            }
            if (id === this.#initializeId) {
                this.#initializedCall(packet);
                return;
            }
            const route: HostMcpRoute | undefined = this.#forget(id);
            route?.peer.send({ ...packet, id: route.id });
            return;
        }
        const params: HostJsonObject = mcpRecord(packet['params']) ? packet['params'] : {};
        const meta: HostJsonObject = mcpRecord(params['_meta']) ? params['_meta'] : {};
        if (mcpId(id)) {
            const peer: HostMcpRecipient | undefined = this.exclusive;
            if (method === 'ping') {
                return this.upstream({ jsonrpc: '2.0', id, result: {} });
            }
            const routes: HostMcpPeerRoutes | undefined =
                peer === undefined ? undefined : this.#peers.get(peer);
            const bytes: number = 256 + (typeof id === 'string' ? id.length * 2 : 0);
            if (
                peer === undefined ||
                routes === undefined ||
                routes.retainedBytes + bytes > HostWorkspaceLimits.streamBytes ||
                this.#callbacks.has(id)
            ) {
                return this.upstream({
                    jsonrpc: '2.0',
                    id,
                    error: { code: -32601, message: 'Client capability not available' },
                });
            }
            this.#callbacks.set(id, peer);
            routes.callbacks.set(id, bytes);
            routes.retainedBytes += bytes;
            peer.send(packet);
            return;
        }
        const sub: HostJsonValue | undefined = meta[subscriptionId];
        if (typeof sub === 'number') {
            const route: HostMcpRoute | undefined = this.#pending.get(sub);
            route?.peer.send({
                ...packet,
                params: { ...params, _meta: { ...meta, [subscriptionId]: route.id } },
            });
            return;
        }
        if (method === 'notifications/cancelled') {
            // A server can cancel only one of its own client-directed requests.
            const callback: HostJsonValue | undefined = params['requestId'];
            if (mcpId(callback)) {
                this.#callbacks.get(callback)?.send(packet);
            }
            return;
        }
        if (method === 'notifications/progress') {
            const token: HostJsonValue | undefined = params['progressToken'];
            const route: HostMcpRoute | undefined =
                typeof token === 'number' ? this.#pending.get(token) : undefined;
            if (route?.progress !== undefined) {
                route.peer.send({
                    ...packet,
                    params: { ...params, progressToken: route.progress },
                });
            }
            return;
        }
        if (
            method === 'notifications/tools/list_changed' ||
            method === 'notifications/prompts/list_changed' ||
            method === 'notifications/resources/list_changed'
        ) {
            for (const peer of this.#peers.keys()) {
                peer.send({ jsonrpc: '2.0', method });
            }
            return;
        }
        this.exclusive?.send(packet);
    }

    /** Drop routing before sending any cancellations, so even a late reply cannot reach a different caller. */
    public async detach(peer: HostMcpRecipient, cancel: boolean): Promise<void> {
        const routes: HostMcpPeerRoutes | undefined = this.#peers.get(peer);
        if (routes === undefined) {
            return;
        }
        this.#peers.delete(peer);
        this.#initializing.delete(peer);
        const writes: Promise<void>[] = [];
        for (const wire of routes.requests.values()) {
            this.#pending.delete(wire);
            if (cancel) {
                writes.push(
                    this.upstream({
                        jsonrpc: '2.0',
                        method: 'notifications/cancelled',
                        params: { requestId: wire },
                    }),
                );
            }
        }
        for (const id of routes.callbacks.keys()) {
            this.#callbacks.delete(id);
            if (cancel) {
                writes.push(
                    this.upstream({
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32000, message: 'Client detached' },
                    }),
                );
            }
        }
        await Promise.all(writes);
    }
}
