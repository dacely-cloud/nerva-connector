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

/** Remembers which request a check was waiting on and the program it started, to explain a failure. */
export class ConnectorMcpCheckTrace {
    #stage: ConnectorMcpCheckStage = ConnectorMcpCheckStage.Start;
    #program: ConnectorMcpCheckStdio | null = null;

    /** The step in progress. */
    public get stage(): ConnectorMcpCheckStage {
        return this.#stage;
    }

    /** What the last started stdio program showed, or null when none started. */
    public get program(): ConnectorMcpCheckProgram | null {
        return this.#program?.program ?? null;
    }

    /** A new connection attempt starts with no program and no request in progress. */
    public begin(): void {
        this.#stage = ConnectorMcpCheckStage.Start;
        this.#program = null;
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
                this.#stage = ConnectorMcpCheckTrace.#stageOf(message, this.#stage);
                return peer.send(message, signal, version);
            },
            [Symbol.asyncDispose]: async (): Promise<void> => {
                await peer[Symbol.asyncDispose]();
            },
        };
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
