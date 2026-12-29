// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorFileDownloadProof } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadProof.js';
import {
    ConnectorFileDownloadProtocol,
    type ConnectorFileDownloadPermit,
} from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import type { ConnectorDeviceLease } from 'nerva-connector-protocol/protocol/ConnectorDevice.js';
import { ConnectorHostStdioLimits } from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import { SigningKey } from '../identity/SigningKey.js';
import { ConnectorSocket } from '../networking/ConnectorSocket.js';
import { ConnectorTransportLimits } from '../protocol/ConnectorTransport.js';
import type { ConnectorClientIdentity } from './ConnectorClientConfiguration.js';
import type { ConnectorFileTransfer } from './ConnectorDownloadRead.js';
import { ConnectorFileDownloadChannel } from './ConnectorFileDownloadChannel.js';

/** An invitation on a renewed primary lease belongs to the existing child connection. */
interface ConnectorRunningTransfer {
    readonly channel: ConnectorFileDownloadChannel;
    readonly task: Promise<void>;
}

/** One authenticated primary socket owns every preparation, lease and private data connection. */
export class ConnectorFileDownloads implements AsyncDisposable {
    /** An unclaimed preparation has no file or network resources and lasts as long as its primary. */
    readonly #pending: Map<string, ConnectorFileTransfer> = new Map();
    readonly #running: Map<string, ConnectorRunningTransfer> = new Map();
    readonly #leases: Map<string, bigint> = new Map();
    #primary: string | null = null;
    readonly #stop: AbortController = new AbortController();
    readonly #identity: ConnectorClientIdentity;
    readonly #endpoint: string;

    /**
     * Use the same authenticated destination and trust configuration as the primary connection.
     *
     * @param identity - Borrowed device key, enrollment and authority pin
     * @param endpoint - Device tunnel URL selected by the primary connection
     */
    public constructor(identity: ConnectorClientIdentity, endpoint: string) {
        this.#identity = identity;
        this.#endpoint = endpoint;
    }

    /** The current workspace activation ends as soon as the primary starts its renewal. */
    public hold(): void {
        this.#primary = null;
    }

    /** Keep an unexpired predecessor for renewal messages that cross the primary lease change. */
    public bind(lease: ConnectorDeviceLease): void {
        const now: bigint = BigInt(Date.now());
        for (const [id, expiresAtMs] of this.#leases) {
            if (expiresAtMs <= now) {
                this.#leases.delete(id);
            }
        }
        this.#leases.set(lease.leaseId, lease.expiresAtMs);
        this.#primary = lease.leaseId;
    }

    /**
     * Called once from a fresh journal claim. Recovered completions cannot recreate permission.
     *
     * @remarks
     * The signed offer that consumes a preparation carries its own live authorization. Its delay
     * after the approval depends on the load of both sides, so no deadline runs in between.
     */
    public prepare(transfer: ConnectorFileTransfer): void {
        this.#stop.signal.throwIfAborted();
        if (this.#pending.has(transfer.transferId) || this.#running.has(transfer.transferId)) {
            throw new Error('Connector file preparation already in use');
        }
        this.#pending.set(transfer.transferId, transfer);
    }

    /**
     * Consume a preparation once for a signed offer naming this job, direction and file.
     *
     * @remarks
     * Before the first proof identifies the data socket, a lease change can deliver a
     * renewed invitation on the primary connection. Reuse the existing transfer for it.
     * An offer without a preparation gets a signed refusal, because nobody else can tell the
     * sender that this device no longer holds it. An offer that this device reads only after
     * its expiry grants nothing and leaves the preparation for the next one.
     * The connection joins all remaining transfers during disposal.
     *
     * @throws If the offer fails the authority, lease, job or source checks.
     */
    public offer(permit: ConnectorFileDownloadPermit): void {
        if (permit.expiresAtMs <= BigInt(Date.now())) {
            return;
        }
        this.#verify(permit);
        const running: ConnectorRunningTransfer | undefined = this.#running.get(permit.transferId);
        if (running !== undefined) {
            if (this.#primary === permit.leaseId) {
                running.channel.invite(permit);
            }
            return;
        }
        const prepared: ConnectorFileTransfer | undefined = this.#pending.get(permit.transferId);
        const transfer: ConnectorFileTransfer = prepared ?? this.#refusal(permit);
        if (
            transfer.jobId !== permit.jobId ||
            (prepared !== undefined &&
                (transfer.write?.size !== permit.request.write?.size ||
                    transfer.write?.sha256 !== permit.request.write?.sha256 ||
                    transfer.write?.replaces !== permit.request.write?.replaces)) ||
            ConnectorFileDownloadProof.requestHash({
                ...permit.request,
                source: transfer.source,
            }) !== ConnectorFileDownloadProof.requestHash(permit.request)
        ) {
            throw new Error('Connector transfer does not match its approved file operation');
        }
        this.#pending.delete(permit.transferId);
        const channel: ConnectorFileDownloadChannel = new ConnectorFileDownloadChannel(
            this.#identity.key,
            permit,
            transfer,
            (next: ConnectorFileDownloadPermit): void => this.#verify(next),
            (leaseId: string): boolean =>
                (!transfer.joint && !transfer.write) || this.#primary === leaseId,
        );
        const task: Promise<void> = this.#run(channel, transfer.signal);
        this.#running.set(permit.transferId, { channel, task });
        void task.finally((): void => {
            this.#running.delete(permit.transferId);
            if (prepared !== undefined && !channel.answered && !this.#stop.signal.aborted) {
                this.#pending.set(permit.transferId, prepared);
            }
        });
    }

    /** Cancellation immediately interrupts blocked data writes and reads on every child socket. */
    public close(): void {
        this.#stop.abort();
        this.#pending.clear();
        this.#leases.clear();
        this.#primary = null;
    }

    /** Join all transfers and their staging cleanup before discarding device state. */
    public async [Symbol.asyncDispose](): Promise<void> {
        this.close();
        await Promise.allSettled(
            Array.from(
                this.#running.values(),
                (item: ConnectorRunningTransfer): Promise<void> => item.task,
            ),
        );
    }

    /** A stand-in whose reader fails, so that the channel signs its ordinary refusal. */
    #refusal(permit: ConnectorFileDownloadPermit): ConnectorFileTransfer {
        return {
            transferId: permit.transferId,
            jobId: permit.jobId,
            source: permit.request.source,
            signal: this.#stop.signal,
            authorize: (): Promise<void> => Promise.resolve(),
            stream: (): Promise<void> =>
                Promise.reject(new Error('This device holds no preparation for the transfer')),
        };
    }

    #verify(permit: ConnectorFileDownloadPermit): void {
        this.#stop.signal.throwIfAborted();
        const identity: ConnectorClientIdentity = this.#identity;
        const expiresAtMs: bigint | undefined = this.#leases.get(permit.leaseId);
        if (
            permit.authorityId !== identity.authority.authorityId ||
            permit.request.environmentId !== identity.settings.environmentId ||
            permit.enrollmentId !== identity.settings.enrollmentId ||
            permit.slot !== identity.settings.slot ||
            permit.devicePublicKey !== identity.publicKey ||
            expiresAtMs === undefined ||
            permit.expiresAtMs > expiresAtMs
        ) {
            throw new Error('Connector download authorization does not match this connection');
        }
        ConnectorFileDownloadProof.verifyPermit(
            SigningKey,
            identity.authority.publicKey,
            permit,
            BigInt(Date.now()),
        );
    }

    /**
     * Run one transfer independently of other operations on the same primary connection.
     *
     * @remarks
     * A failed child connection ends only its own transfer. The receiver requires a signed
     * completion receipt, so a disconnect cannot acknowledge partial data. File and socket
     * diagnostics stay local. A transfer whose connection failed before the device answered
     * is still prepared for the next invitation.
     */
    async #run(channel: ConnectorFileDownloadChannel, signal: AbortSignal): Promise<void> {
        try {
            await channel.run(
                (): ConnectorSocket =>
                    new ConnectorSocket(this.#endpoint, ConnectorFileDownloadProtocol.Device, {
                        ca: this.#identity.ca,
                        maximumPayload: ConnectorHostStdioLimits.frameBytes,
                        backlogBytes: ConnectorTransportLimits.hostBacklogBytes,
                        handshakeMs: ConnectorTransportLimits.handshakeMs,
                    }),
                AbortSignal.any([this.#stop.signal, signal]),
            );
        } catch {
            return;
        }
    }
}
