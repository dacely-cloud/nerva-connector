// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, type Hash } from 'node:crypto';
import type { PurposeSigner } from 'nerva-connector-protocol/identity/PurposeSignature.js';
import {
    ConnectorFileDownloadKind,
    type ConnectorFileDownloadControl,
    type ConnectorFileDownloadDeviceFrame,
    type ConnectorFileDownloadIdentity,
    type ConnectorFileDownloadPermit,
} from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorFileDownloadCodec } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadCodec.js';
import { ConnectorFileDownloadProof } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadProof.js';
import { ConnectorHostStdioLimits } from 'nerva-connector-protocol/protocol/ConnectorHostStdio.js';
import type { ConnectorSocket } from '../networking/ConnectorSocket.js';
import {
    ConnectorUploadConflict,
    type ConnectorFileTransfer,
    type ConnectorUploadWrite,
} from './ConnectorDownloadRead.js';
import { ConnectorFileDownloadReceiver } from './ConnectorFileDownloadReceiver.js';

/** One ordered, credit-driven stream. The first signed proof pins the device identity. */
export class ConnectorFileDownloadChannel {
    readonly #signer: PurposeSigner;
    readonly #transfer: ConnectorFileTransfer;
    readonly #verify: (permit: ConnectorFileDownloadPermit) => void;
    readonly #currentLease: (leaseId: string) => boolean;
    #identity: ConnectorFileDownloadIdentity;
    readonly #hash: Hash = createHash('sha256');
    readonly #stop: AbortController = new AbortController();
    #current: ConnectorFileDownloadPermit;
    #latest: ConnectorFileDownloadPermit;
    #renewing: Promise<void> | null = null;
    #timer: NodeJS.Timeout | undefined;
    #size: bigint | null = null;
    #written: bigint = 0n;
    #credit: bigint = 0n;
    #waiting: PromiseWithResolvers<undefined> | null = null;
    #replacement: PromiseWithResolvers<undefined> | null = null;
    #receiver: ConnectorFileDownloadReceiver | undefined;
    #publishing: boolean = false;

    /**
     * Bind a verified offer to its prepared file operation and the device that admitted it.
     *
     * @param signer - Borrowed device key for opening, failure and completion proofs
     * @param permit - Original signed offer binding the job, file and device
     * @param transfer - Local reader or writer authorized by the original journal job
     * @param verify - Verify each renewal against the pinned authority and this connection
     * @param currentLease - Whether workspace activation permits this lease to send data
     */
    public constructor(
        signer: PurposeSigner,
        permit: ConnectorFileDownloadPermit,
        transfer: ConnectorFileTransfer,
        verify: (permit: ConnectorFileDownloadPermit) => void,
        currentLease: (leaseId: string) => boolean,
    ) {
        this.#signer = signer;
        this.#transfer = transfer;
        this.#verify = verify;
        this.#currentLease = currentLease;
        this.#current = this.#latest = permit;
        this.#identity = {
            transferId: permit.transferId,
            enrollmentId: permit.enrollmentId,
            leaseId: permit.leaseId,
            requestHash: ConnectorFileDownloadProof.requestHash(permit.request),
        };
    }

    /** Accept a verified primary invitation on a new lease while the data socket is unpaired. */
    public invite(permit: ConnectorFileDownloadPermit): void {
        if (
            this.#size === null &&
            !this.#stop.signal.aborted &&
            permit.leaseId !== this.#latest.leaseId
        ) {
            this.#replace(permit);
        }
    }

    /**
     * Stream one file, then wait for the receiver to close after the terminal proof.
     *
     * @remarks
     * Receiver credit counts bytes from the beginning of the file. During joint workspace
     * renewal, the previous permit still expires on schedule. Data and the final receipt
     * wait for the replacement permit and durable workspace activation.
     *
     * @param socket - Dedicated data connection owned and terminated by this channel
     * @param parent - Cancellation from the primary connection or local file owner
     * @throws If the channel closes before a terminal proof can be sent.
     */
    public async run(socket: ConnectorSocket, parent: AbortSignal): Promise<void> {
        const connected: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        const closed: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        const abort: () => void = (): void => this.#stop.abort();
        const signal: AbortSignal = this.#stop.signal;
        const interrupt: () => void = (): void => {
            connected.resolve(undefined);
            this.#waiting?.resolve(undefined);
            this.#receiver?.wake();
            this.#replacement?.resolve(undefined);
            closed.resolve(undefined);
            socket.terminate();
        };
        socket.once('open', (): void => connected.resolve(undefined));
        socket.once('close', abort);
        socket.on('error', abort);
        socket.on('message', (data: Buffer<ArrayBuffer>, binary: boolean): void => {
            try {
                if (binary) {
                    this.#active();
                    if (!this.#receiver || this.#size === null) {
                        throw new Error('Unexpected file data');
                    }
                    this.#receiver.push(data);
                    return;
                }
                const raw: unknown = JSON.parse(data.toString('utf8'));
                this.#control(ConnectorFileDownloadCodec.control(raw));
            } catch {
                abort();
            }
        });
        parent.addEventListener('abort', abort, { once: true });
        signal.addEventListener('abort', interrupt, { once: true });
        try {
            parent.throwIfAborted();
            this.#schedule();
            await connected.promise;
            this.#active();
            let terminal: ConnectorFileDownloadDeviceFrame;
            try {
                terminal = await this.#stream(socket);
            } catch (error: unknown) {
                this.#active();
                const conflict: ConnectorUploadConflict | null =
                    error instanceof ConnectorUploadConflict ? error : null;
                if (this.#publishing && conflict === null) {
                    throw error;
                }
                await this.#writable(socket);
                terminal = ConnectorFileDownloadProof.signFailed(this.#signer, {
                    ...this.#identity,
                    kind: ConnectorFileDownloadKind.Failed,
                    ...(conflict === null ? {} : { reason: conflict.reason }),
                });
            }
            socket.send(ConnectorFileDownloadCodec.encode(terminal));
            await closed.promise;
        } finally {
            parent.removeEventListener('abort', abort);
            abort();
            clearTimeout(this.#timer);
            await this.#renewing;
        }
    }

    /** A successful writer has durably published before its signed receipt can be returned. */
    async #stream(socket: ConnectorSocket): Promise<ConnectorFileDownloadDeviceFrame> {
        await this.#authorize();
        let sha256: string;
        if (this.#transfer.write !== undefined) {
            await this.#receive(socket, this.#transfer);
            sha256 = this.#transfer.write.sha256;
        } else {
            await this.#transfer.stream(
                {
                    open: (size: bigint): Promise<void> => this.#open(socket, size),
                    write: (bytes: Uint8Array<ArrayBuffer>): Promise<void> =>
                        this.#write(socket, bytes),
                },
                this.#stop.signal,
            );
            if (this.#written !== this.#size) {
                throw new Error('Incomplete download');
            }
            await this.#authorize();
            sha256 = this.#hash.digest('hex');
        }
        if (this.#size === null) {
            throw new Error('File transfer did not open');
        }
        await this.#writable(socket);
        return ConnectorFileDownloadProof.signReceipt(this.#signer, {
            ...this.#identity,
            kind: ConnectorFileDownloadKind.Receipt,
            size: this.#size,
            sha256,
        });
    }

    async #open(socket: ConnectorSocket, size: bigint): Promise<void> {
        if (size < 0n || this.#size !== null) {
            throw new Error('Invalid file transfer size');
        }
        await this.#authorize();
        await this.#writable(socket);
        this.#size = size;
        socket.send(
            ConnectorFileDownloadCodec.encode(
                ConnectorFileDownloadProof.signOpened(this.#signer, {
                    ...this.#identity,
                    kind: ConnectorFileDownloadKind.Opened,
                    size,
                }),
            ),
        );
    }

    /**
     * Only the staging writer can request publication after consuming the verified stream.
     *
     * @remarks
     * After authorization, a storage error may mean publication already happened. Closing
     * without a receipt leaves that outcome unconfirmed unless the writer proves a conflict.
     */
    async #receive(socket: ConnectorSocket, transfer: ConnectorUploadWrite): Promise<void> {
        const receiver: ConnectorFileDownloadReceiver = new ConnectorFileDownloadReceiver();
        this.#receiver = receiver;
        await transfer.receive(
            {
                open: (): Promise<void> => this.#open(socket, BigInt(transfer.write.size)),
                chunks: receiver.chunks(
                    transfer.write,
                    this.#hash,
                    this.#stop.signal,
                    (): Promise<void> => this.#writable(socket),
                    (offset: bigint): void => {
                        if (this.#size === null) {
                            throw new Error('File transfer did not open');
                        }
                        socket.send(
                            ConnectorFileDownloadCodec.encode({
                                kind: ConnectorFileDownloadKind.Credit,
                                transferId: this.#identity.transferId,
                                offset,
                            }),
                        );
                    },
                ),
                commit: async (): Promise<void> => {
                    if (!receiver.verified || this.#publishing) {
                        throw new Error('Unverified file publication');
                    }
                    await this.#authorize();
                    this.#publishing = true;
                },
            },
            this.#stop.signal,
        );
        if (!this.#publishing) {
            throw new Error('File publication incomplete');
        }
    }

    async #write(socket: ConnectorSocket, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
        this.#active();
        if (this.#size === null || this.#written + BigInt(bytes.length) > this.#size) {
            throw new Error('Unexpected download data');
        }
        this.#hash.update(bytes);
        let start: number = 0;
        while (start < bytes.length) {
            this.#active();
            if (this.#credit === this.#written) {
                this.#waiting = Promise.withResolvers<undefined>();
                await this.#waiting.promise;
                this.#waiting = null;
            }
            await this.#writable(socket);
            const available: bigint = this.#credit - this.#written;
            const frame: number = Math.min(
                bytes.length - start,
                ConnectorHostStdioLimits.frameBytes,
            );
            const count: number = available < BigInt(frame) ? Number(available) : frame;
            socket.send(bytes.subarray(start, start + count));
            this.#written += BigInt(count);
            start += count;
        }
    }

    async #writable(socket: ConnectorSocket): Promise<void> {
        await socket.writable(this.#stop.signal);
        if (this.#renewing !== null) {
            await this.#renewing;
        }
        if (!this.#currentLease(this.#current.leaseId)) {
            await this.#waitForReplacement();
        }
        this.#active();
    }

    #control(frame: ConnectorFileDownloadControl): void {
        this.#active();
        if (frame.kind === ConnectorFileDownloadKind.Permit) {
            this.#verify(frame.permit);
            this.#replace(frame.permit);
            return;
        }
        if (
            frame.kind === ConnectorFileDownloadKind.Commit &&
            this.#receiver &&
            this.#size !== null
        ) {
            this.#receiver.release(this.#current, frame, this.#size);
            return;
        }
        if (
            this.#receiver ||
            frame.kind !== ConnectorFileDownloadKind.Credit ||
            frame.transferId !== this.#identity.transferId ||
            this.#size === null ||
            frame.offset <= this.#credit ||
            frame.offset > this.#size
        ) {
            throw new Error('Unexpected download credit');
        }
        this.#credit = frame.offset;
        this.#waiting?.resolve(undefined);
    }

    #replace(permit: ConnectorFileDownloadPermit): void {
        ConnectorFileDownloadProof.verifyRenewal(this.#latest, permit);
        if (this.#currentLease(permit.leaseId)) {
            this.#latest = permit;
            this.#renewing ??= this.#renew();
        }
    }

    /** A later valid renewal can supersede a waiting one without accumulating work per message. */
    async #renew(): Promise<void> {
        try {
            while (this.#current !== this.#latest) {
                const next: ConnectorFileDownloadPermit = this.#latest;
                await this.#transfer.authorize(next, this.#stop.signal);
                this.#active();
                if (!this.#currentLease(next.leaseId)) {
                    if (next !== this.#latest) {
                        continue;
                    }
                    return;
                }
                this.#current = next;
                if (this.#size === null) {
                    this.#identity = { ...this.#identity, leaseId: next.leaseId };
                }
                this.#schedule();
                this.#replacement?.resolve(undefined);
                this.#replacement = null;
            }
        } catch {
            this.#stop.abort();
        } finally {
            this.#renewing = null;
        }
    }

    async #authorize(): Promise<void> {
        for (;;) {
            this.#active();
            if (this.#renewing !== null) {
                await this.#renewing;
                continue;
            }
            if (!this.#currentLease(this.#current.leaseId)) {
                await this.#waitForReplacement();
                continue;
            }
            const permit: ConnectorFileDownloadPermit = this.#current;
            await this.#transfer.authorize(permit, this.#stop.signal);
            this.#active();
            if (
                permit === this.#current &&
                this.#renewing === null &&
                this.#currentLease(permit.leaseId)
            ) {
                return;
            }
        }
    }

    /** Keep the existing expiry armed until both the new permit and the workspace are verified. */
    async #waitForReplacement(): Promise<void> {
        while (!this.#currentLease(this.#current.leaseId)) {
            this.#active();
            this.#replacement ??= Promise.withResolvers<undefined>();
            await this.#replacement.promise;
            this.#active();
        }
    }

    #schedule(): void {
        this.#active();
        clearTimeout(this.#timer);
        this.#timer = setTimeout(
            (): void => this.#stop.abort(),
            Number(this.#current.expiresAtMs - BigInt(Date.now())),
        );
        this.#timer.unref();
    }

    #active(): void {
        if (BigInt(Date.now()) >= this.#current.expiresAtMs) {
            this.#stop.abort();
        }
        this.#stop.signal.throwIfAborted();
    }
}
