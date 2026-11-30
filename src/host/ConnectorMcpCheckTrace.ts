// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import {
    HostMcpRevision,
    type HostJsonObject,
    type HostMcpDiagnosticPeer,
} from './HostMcpProtocol.js';
import {
    ConnectorMcpCheckStage,
    type ConnectorMcpCheckProgram,
} from './ConnectorMcpCheckFailure.js';
import { ConnectorMcpCheckStdio } from './ConnectorMcpCheckStdio.js';

/** How long a check waits for each phase. */
export interface ConnectorMcpCheckTimeouts {
    /** Starting or connecting to the server and its discovery or initialize handshake. */
    readonly startupMs: number;
    /** Listing the server's tools, across all pages. */
    readonly catalogMs: number;
}

/** The step a running check is waiting on, for a live status line. */
export interface ConnectorMcpCheckProgress {
    readonly stage: ConnectorMcpCheckStage;
    /** The time limit of the phase this step belongs to. */
    readonly timeoutMs: number;
}

/**
 * Owns a check's phase deadlines and remembers which request it was waiting on and the program it started.
 *
 * @remarks
 * Starting and the handshake share one startup deadline. The tool listing gets its own deadline when the first
 * tools/list request is sent, so a server that answers initialize at once but takes long to list its tools (such as
 * Roblox Studio's bridge while Studio is not ready) is not cut off by the startup limit.
 */
export class ConnectorMcpCheckTrace {
    readonly #signal: AbortSignal;
    readonly #startupTimeout: AbortSignal;
    readonly #progress: (progress: ConnectorMcpCheckProgress) => void;
    #catalogTimeout: AbortSignal | null = null;
    #stage: ConnectorMcpCheckStage = ConnectorMcpCheckStage.Start;
    #program: ConnectorMcpCheckStdio | null = null;
    /** Cancellation for everything the check owns, ending after both phases; it bounds a started program or worker. */
    public readonly lifetime: AbortSignal;
    /** Cancellation for starting, connecting and the handshake. */
    public readonly startup: AbortSignal;

    /**
     * @param signal - The caller's cancellation
     * @param timeouts - The phase limits
     * @param progress - Told each time the check starts waiting on a new step
     */
    public constructor(
        signal: AbortSignal,
        public readonly timeouts: ConnectorMcpCheckTimeouts,
        progress: (progress: ConnectorMcpCheckProgress) => void,
    ) {
        this.#signal = signal;
        this.#progress = progress;
        this.#startupTimeout = AbortSignal.timeout(timeouts.startupMs);
        this.lifetime = AbortSignal.any([
            signal,
            AbortSignal.timeout(timeouts.startupMs + timeouts.catalogMs),
        ]);
        this.startup = AbortSignal.any([signal, this.#startupTimeout]);
    }

    /** The step in progress. */
    public get stage(): ConnectorMcpCheckStage {
        return this.#stage;
    }

    /** What the last started stdio program showed, or null when none started. */
    public get program(): ConnectorMcpCheckProgram | null {
        return this.#program?.program ?? null;
    }

    /** The limit of the phase whose deadline ended the check, or null when none did. */
    public get expiredMs(): number | null {
        if (this.#catalogTimeout !== null) {
            return this.#catalogTimeout.aborted ? this.timeouts.catalogMs : null;
        }
        return this.#startupTimeout.aborted ? this.timeouts.startupMs : null;
    }

    /**
     * Start the listing phase's own deadline on its first request.
     *
     * @returns Cancellation for the whole tool listing
     */
    public catalog(): AbortSignal {
        this.#catalogTimeout ??= AbortSignal.timeout(this.timeouts.catalogMs);
        return AbortSignal.any([this.#signal, this.#catalogTimeout]);
    }

    /** A new connection attempt starts with no program and no request in progress. */
    public begin(): void {
        this.#program = null;
        this.#report(ConnectorMcpCheckStage.Start);
    }

    /**
     * Observe a connected peer's requests.
     *
     * @param peer - A connected network or stdio peer, owned by the caller
     * @returns A peer that forwards to it and records each request's step
     */
    public track(peer: HostMcpDiagnosticPeer): HostMcpDiagnosticPeer {
        this.#program = peer instanceof ConnectorMcpCheckStdio ? peer : null;
        return {
            send: (
                message: HostJsonObject,
                signal: AbortSignal,
                version?: string,
            ): Promise<unknown> => {
                this.#report(ConnectorMcpCheckTrace.#stageOf(message, this.#stage));
                return peer.send(message, signal, version);
            },
            [Symbol.asyncDispose]: async (): Promise<void> => {
                await peer[Symbol.asyncDispose]();
            },
        };
    }

    #report(stage: ConnectorMcpCheckStage): void {
        if (stage === this.#stage && stage !== ConnectorMcpCheckStage.Start) {
            return;
        }
        this.#stage = stage;
        this.#progress({
            stage,
            timeoutMs:
                stage === ConnectorMcpCheckStage.List
                    ? this.timeouts.catalogMs
                    : this.timeouts.startupMs,
        });
    }

    static #stageOf(
        message: HostJsonObject,
        current: ConnectorMcpCheckStage,
    ): ConnectorMcpCheckStage {
        switch (message['method']) {
            case HostMcpRevision.Discover:
                return ConnectorMcpCheckStage.Discover;
            case 'initialize':
                return ConnectorMcpCheckStage.Initialize;
            case 'tools/list':
                return ConnectorMcpCheckStage.List;
            default:
                return current;
        }
    }
}
