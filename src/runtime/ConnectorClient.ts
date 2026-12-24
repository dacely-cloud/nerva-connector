// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { setTimeout as delay } from 'node:timers/promises';
import { ConnectorDisconnect } from './ConnectorDisconnect.js';
import { ConnectorConnectionLatency } from './ConnectorConnectionLatency.js';
import { ConnectorConnectionLog } from './ConnectorConnectionLog.js';
import { ConnectorClientState } from './ConnectorClientState.js';
import { ConnectorReconnect } from './ConnectorReconnect.js';
import { ConnectorRevocation } from './ConnectorRevocation.js';
import type { ConnectorUnpair } from 'nerva-connector-protocol/protocol/ConnectorUnpair.js';
import type { ConnectorHostLocalGrant } from './ConnectorHostGrantTypes.js';
import { ConnectorClientHost } from './ConnectorClientHost.js';
import {
    ConnectorClientConfiguration,
    type ConnectorClientIdentity,
} from './ConnectorClientConfiguration.js';
import { ConnectorClientConnection } from './ConnectorClientConnection.js';
import { ConnectorClientExecution } from './ConnectorClientExecution.js';
import { ConnectorClientFiles } from './ConnectorClientFiles.js';
import { ConnectorClientWorkspaces } from './ConnectorClientWorkspaces.js';
import { dirname } from 'node:path';
import { ConnectorStartupStage, type ConnectorStartupObserver } from './ConnectorStartup.js';
import type { ConnectorPairCompleted } from './ConnectorPairClient.js';
import type { ConnectorActivitySink } from './ConnectorActivity.js';
import { ConnectorHistoryMigration } from './ConnectorHistoryMigration.js';
import { ConnectorLane, ConnectorLaneFailure } from './ConnectorLaneFailure.js';
import {
    ConnectorPrivateDirectory,
    ConnectorDirectoryPurpose,
} from './ConnectorPrivateDirectory.js';

/** One current standalone device owner retains local capability state across authenticated socket replacement. */
export class ConnectorClient implements AsyncDisposable {
    #connection: ConnectorClientConnection | null = null;
    #running: boolean = false;
    /** Sign-in round trips across this client's sockets, so a socket on a slow path is replaced. */
    readonly #latency: ConnectorConnectionLatency = new ConnectorConnectionLatency();
    readonly #stop: AbortController = new AbortController();
    readonly #done: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
    readonly #files: ConnectorClientFiles | null;
    readonly #execution: ConnectorClientExecution | null;
    readonly #workspaces: ConnectorClientWorkspaces | null;
    readonly #host: ConnectorClientHost | null;
    readonly #observe: (state: ConnectorClientState) => void;
    readonly #resources: AsyncDisposableStack;
    readonly #capabilities: AsyncDisposableStack;
    readonly #log: ConnectorConnectionLog | null;
    /** Reports verified local full-computer consent, independently from server scope and online publication. */
    public get hostEnabled(): boolean {
        return this.hostDirectory !== null && !this.#host?.grant.folders;
    }
    /** Report live saved launches for local desktop inspection only. */
    public async runningServers(): Promise<readonly string[]> {
        return (await this.#host?.runningServers()) ?? [];
    }
    /** Whether a file operation, a command or host work runs; terminals are asked separately. */
    public get busy(): boolean {
        return this.#lanesBusy || this.#host?.busy === true;
    }
    /**
     * Calls `take` in the same step in which nothing runs on this computer, terminals included.
     *
     * @param take - Ends the admission of new work, or refuses
     * @returns What `take` returned, or false while something runs
     */
    public async whenIdle(take: () => boolean): Promise<boolean> {
        const idle: () => boolean = (): boolean => !this.#lanesBusy && take();
        return this.#host === null ? idle() : await this.#host.whenIdle(idle);
    }
    get #lanesBusy(): boolean {
        return this.#files?.busy === true || this.#execution?.busy === true;
    }
    public get hostGrant(): ConnectorHostLocalGrant | null {
        return this.#host?.grant ?? null;
    }
    /** The task directory of the verified active approval, independent of saved preferences. */
    public get hostDirectory(): string | null {
        return this.#host?.grant.profile.enabled === true
            ? this.#host.grant.profile.directory
            : null;
    }
    private constructor(
        public readonly identity: ConnectorClientIdentity,
        files: ConnectorClientFiles | null,
        execution: ConnectorClientExecution | null,
        workspaces: ConnectorClientWorkspaces | null,
        host: ConnectorClientHost | null,
        observe: (state: ConnectorClientState) => void,
        resources: AsyncDisposableStack,
        capabilities: AsyncDisposableStack,
        log: ConnectorConnectionLog | null,
        public readonly progress?: ConnectorStartupObserver,
        public readonly update: ConnectorUpdateOwner | null = null,
    ) {
        this.#log = log;
        this.#files = files;
        this.#execution = execution;
        this.#workspaces = workspaces;
        this.#host = host;
        this.#observe = observe;
        this.#resources = resources;
        this.#capabilities = capabilities;
    }
    /**
     * Dedicated communication code loads neither Nexa source nor controller signing/SSH/account credentials.
     *
     * @param activity - Receives every request the file, command and host lanes are about to run, for the local
     * activity screen only; recording never changes, delays or fails a request
     * @param log - Records each connection, why it ended and each retry; `null` records nothing
     * @param desktop - For the desktop shell only, bind the verified device and open only its user-controlled
     * host grant. Separate file, execution and workspace policies stay with their standalone CLI owners.
     * @param update - The installed updater, for the server's request and the inventory; `null` without one
     */
    public static async load(
        path: string,
        observe: (state: ConnectorClientState) => void,
        progress?: ConnectorStartupObserver,
        signal: AbortSignal = new AbortController().signal,
        activity: ConnectorActivitySink | null = null,
        log: ConnectorConnectionLog | null = null,
        desktop?: ConnectorPairCompleted,
        update: ConnectorUpdateOwner | null = null,
    ): Promise<ConnectorClient> {
        signal.throwIfAborted();
        progress?.({ stage: ConnectorStartupStage.Identity });
        const identity: ConnectorClientIdentity = await ConnectorClientConfiguration.load(path);
        await using resources: AsyncDisposableStack = new AsyncDisposableStack();
        resources.use(identity.key);
        if (
            desktop !== undefined &&
            (desktop.configurationFile !== identity.configurationFile ||
                desktop.publicKey !== identity.publicKey ||
                desktop.enrollmentId !== identity.settings.enrollmentId ||
                identity.settings.slot !== 0)
        ) {
            throw new Error('Desktop pairing changed before the device connected');
        }
        resources.use(
            await ConnectorPrivateDirectory.open(
                dirname(identity.settings.privateKeyFile),
                ConnectorDirectoryPurpose.Runtime,
            ),
        );
        await ConnectorLogout.requireActive(dirname(identity.settings.privateKeyFile));
        await ConnectorHistoryMigration.requireComplete(identity);
        const capabilities: AsyncDisposableStack = resources.use(new AsyncDisposableStack());
        let files: ConnectorClientFiles | null = null;
        let execution: ConnectorClientExecution | null = null;
        let workspaces: ConnectorClientWorkspaces | null = null;
        if (desktop === undefined) {
            if (identity.settings.files !== null) {
                progress?.({ stage: ConnectorStartupStage.FileAccess });
                files = capabilities.use(await ConnectorClientFiles.load(identity, activity));
            }
            if (identity.settings.execution !== null) {
                progress?.({ stage: ConnectorStartupStage.CommandAccess });
                execution = capabilities.use(
                    await ConnectorClientExecution.load(identity, activity),
                );
            }
            workspaces = await ConnectorClientWorkspaces.load(
                identity,
                files,
                execution,
                signal,
                progress,
            );
            if (workspaces !== null) {
                capabilities.use(workspaces);
                if (files === null || execution === null) {
                    throw new Error(
                        'Joint workspace admission requires both existing capability owners',
                    );
                }
                files.bindJointAdmission(workspaces);
                execution.bindJointAdmission(workspaces);
            }
        }
        if (desktop !== undefined) {
            progress?.({ stage: ConnectorStartupStage.LocalSecurity });
        }
        const host: ConnectorClientHost | null = await ConnectorClientHost.load(
            identity,
            null,
            activity,
            log,
        );
        if (host !== null) {
            capabilities.use(host);
        }
        const client: ConnectorClient = new ConnectorClient(
            identity,
            files,
            execution,
            workspaces,
            host,
            observe,
            resources.move(),
            capabilities,
            log,
            progress,
            update,
        );
        return client;
    }

    /**
     * Endpoint rotation and capped jittered backoff always start a new key proof; no execution is replayed.
     *
     * @throws {@link ConnectorLaneFailure} When a capability owner retired itself; the caller loads a new client
     */
    public async run(signal: AbortSignal): Promise<void> {
        if (this.#running) {
            throw new Error('Connector client already running');
        }
        this.#running = true;
        const stopped: AbortSignal = AbortSignal.any([signal, this.#stop.signal]);
        let attempt: number = 0;
        const reconnect: ConnectorReconnect = new ConnectorReconnect();
        let revoked: boolean = false;
        using _stalls: Disposable | null = this.#log?.watchStalls() ?? null;
        this.#log?.record('started', {
            platform: process.platform,
            node: process.versions.node,
            host: this.#host !== null,
            files: this.#files !== null,
            execution: this.#execution !== null,
        });
        try {
            while (!stopped.aborted) {
                const endpoint: string | undefined =
                    this.identity.settings.endpoints[
                        attempt % this.identity.settings.endpoints.length
                    ];
                if (endpoint === undefined) {
                    throw new Error('Missing connector endpoint');
                }
                this.#observe(ConnectorClientState.Connecting);
                this.#log?.record('connecting', {
                    endpoint: new URL(endpoint).host,
                    attempt: attempt + 1,
                });
                const started: number = performance.now();
                const connection: ConnectorClientConnection = new ConnectorClientConnection(
                    this.identity,
                    this.#files,
                    this.#execution,
                    this.#observe,
                    this.progress,
                    this.#workspaces,
                    this.#host,
                    this.#log,
                    async (receipt: ConnectorUnpair): Promise<void> => {
                        try {
                            await ConnectorRevocation.record(this.identity, receipt);
                            revoked = true;
                        } finally {
                            await this.#capabilities[Symbol.asyncDispose]();
                        }
                    },
                    this.#latency,
                    this.update,
                );
                this.#connection = connection;
                const disconnect: ConnectorDisconnect = await connection.run(endpoint, stopped);
                this.#connection = null;
                if (connection.revocation !== null) {
                    await this.#resources[Symbol.asyncDispose]();
                    break;
                }
                const failed: readonly ConnectorLane[] = this.#failedLanes();
                if (failed.length > 0) {
                    throw new ConnectorLaneFailure(failed);
                }
                if (stopped.aborted) {
                    break;
                }
                this.#observe(ConnectorClientState.Disconnected);
                attempt = (attempt + 1) % (this.identity.settings.endpoints.length * 1000000);
                const now: number = performance.now();
                const backoff: number = reconnect.next(
                    {
                        signedIn: connection.signedIn,
                        away: connection.away,
                        degraded: disconnect === ConnectorDisconnect.Degraded,
                        lastedMs: now - started,
                    },
                    now,
                );
                this.#log?.record('retry', {
                    reason: disconnect,
                    inMs: backoff,
                    failures: reconnect.failures,
                });
                this.progress?.({
                    stage: ConnectorStartupStage.Retry,
                    attempt: attempt + 1,
                    retryAfterMs: backoff,
                    disconnect,
                });
                try {
                    await delay(backoff, undefined, {
                        signal: stopped,
                    });
                } catch {
                    if (!stopped.aborted) {
                        throw new Error('Connector reconnect timer failed');
                    }
                }
            }
        } catch (caught: unknown) {
            this.#log?.record('failed', { error: ConnectorConnectionLog.error(caught) });
            throw caught;
        } finally {
            this.#connection?.terminate();
            this.#log?.record('stopped');
            try {
                this.#observe(
                    revoked ? ConnectorClientState.Revoked : ConnectorClientState.Stopped,
                );
                this.progress?.({ stage: ConnectorStartupStage.Stopped });
            } finally {
                this.#done.resolve(undefined);
            }
        }
    }
    /** The capability owners that retired themselves, in a fixed order. */
    #failedLanes(): readonly ConnectorLane[] {
        return [
            ...(this.#host?.failed === true ? [ConnectorLane.Host] : []),
            ...(this.#files?.failed === true ? [ConnectorLane.Files] : []),
            ...(this.#execution?.failed === true ? [ConnectorLane.Execution] : []),
            ...(this.#workspaces?.failed === true ? [ConnectorLane.Workspaces] : []),
        ];
    }
    /** Explicit shutdown terminates the exact owned socket and joins its reconnect loop. */
    public async [Symbol.asyncDispose](): Promise<void> {
        this.#stop.abort();
        this.#connection?.terminate();
        if (this.#running) {
            await this.#done.promise;
        }
        await this.#resources[Symbol.asyncDispose]();
    }
}
import { ConnectorLogout } from './ConnectorLogout.js';
import type { ConnectorUpdateOwner } from '../update/ConnectorUpdateOwner.js';
