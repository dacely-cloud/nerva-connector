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

/** One connection to the data lane, from its dial to its loss. */
interface ConnectorDataLink {
    readonly socket: ConnectorSocket;
    /** Settles when the connection is open or lost. */
    readonly opened: PromiseWithResolvers<undefined>;
}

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
    #dial: (() => ConnectorSocket) | null = null;
    #link: ConnectorDataLink | null = null;
    #answered: boolean = false;
    #unreachable: boolean = false;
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

    /** A signed opening or refusal left this device, so its preparation is used up. */
    public get answered(): boolean {
        return this.#answered;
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
     * Receiver credit counts bytes from the beginning of the file. Data, publication and the
     * final receipt need a live permit. When one expires before its successor was read, they
     * wait for it: the service closes this connection if it stopped renewing the transfer. The
     * connection is dialed at once and again when the file is ready, if it was lost by then.
     *
     * @param dial - Opens the dedicated data connection owned and terminated by this channel
     * @param parent - Cancellation from the primary connection or local file owner
     * @throws If the channel closes before a terminal proof can be sent.
     */
    public async run(dial: () => ConnectorSocket, parent: AbortSignal): Promise<void> {
        const closed: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        const abort: () => void = (): void => this.#stop.abort();
        const signal: AbortSignal = this.#stop.signal;
        const interrupt: () => void = (): void => {
            this.#waiting?.resolve(undefined);
            this.#receiver?.wake();
            this.#replacement?.resolve(undefined);
            closed.resolve(undefined);
            this.#link?.opened.resolve(undefined);
            this.#link?.socket.terminate();
        };
        parent.addEventListener('abort', abort, { once: true });
        signal.addEventListener('abort', interrupt, { once: true });
        try {
            parent.throwIfAborted();
            this.#dial = dial;
            this.#connect(dial);
            let receipt: ConnectorFileDownloadDeviceFrame | null = null;
            let conflict: ConnectorUploadConflict | null = null;
            try {
                receipt = await this.#stream();
            } catch (error: unknown) {
                this.#active();
                conflict = error instanceof ConnectorUploadConflict ? error : null;
                if (this.#unreachable || (this.#publishing && conflict === null)) {
                    throw error;
                }
            }
            const socket: ConnectorSocket = await this.#writable();
            const terminal: ConnectorFileDownloadDeviceFrame =
                receipt ??
                ConnectorFileDownloadProof.signFailed(this.#signer, {
                    ...this.#identity,
                    kind: ConnectorFileDownloadKind.Failed,
                    ...(conflict === null ? {} : { reason: conflict.reason }),
                });
            this.#answered = true;
            socket.send(ConnectorFileDownloadCodec.encode(terminal));
            await closed.promise;
        } finally {
            parent.removeEventListener('abort', abort);
            abort();
            await this.#renewing;
        }
    }

    #connect(dial: () => ConnectorSocket): ConnectorDataLink {
        const socket: ConnectorSocket = dial();
        const opened: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        const link: ConnectorDataLink = { socket, opened };
        this.#link = link;
        const lost: () => void = (): void => {
            opened.resolve(undefined);
            if (this.#answered) {
                this.#stop.abort();
            } else if (this.#link === link) {
                this.#link = null;
                socket.terminate();
            }
        };
        socket.once('open', (): void => opened.resolve(undefined));
        socket.once('close', lost);
        socket.on('error', lost);
        socket.on('message', (data: Buffer<ArrayBuffer>, binary: boolean): void => {
            try {
                this.#message(data, binary);
            } catch {
                this.#stop.abort();
            }
        });
        return link;
    }

    /** One more dial replaces a connection that was lost before this device answered. */
    async #connected(): Promise<ConnectorSocket> {
        this.#active();
        for (const link of [this.#link, null]) {
            if (this.#dial === null) {
                break;
            }
            const current: ConnectorDataLink = link ?? this.#connect(this.#dial);
            await current.opened.promise;
            this.#active();
            if (this.#link === current) {
                return current.socket;
            }
        }
        this.#unreachable = true;
        throw new Error('Connector data connection unavailable');
    }

    #message(data: Buffer<ArrayBuffer>, binary: boolean): void {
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
    }

    /** A successful writer has durably published before its signed receipt can be returned. */
    async #stream(): Promise<ConnectorFileDownloadDeviceFrame> {
        await this.#authorize();
        let sha256: string;
        if (this.#transfer.write !== undefined) {
            await this.#receive(this.#transfer);
            sha256 = this.#transfer.write.sha256;
        } else {
            await this.#transfer.stream(
                {
                    open: (size: bigint): Promise<void> => this.#open(size),
                    write: (bytes: Uint8Array<ArrayBuffer>): Promise<void> => this.#write(bytes),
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
        return ConnectorFileDownloadProof.signReceipt(this.#signer, {
            ...this.#identity,
            kind: ConnectorFileDownloadKind.Receipt,
            size: this.#size,
            sha256,
        });
    }

    async #open(size: bigint): Promise<void> {
        if (size < 0n || this.#size !== null) {
            throw new Error('Invalid file transfer size');
        }
        await this.#authorize();
        const socket: ConnectorSocket = await this.#writable();
        this.#size = size;
        this.#answered = true;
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
    async #receive(transfer: ConnectorUploadWrite): Promise<void> {
        const receiver: ConnectorFileDownloadReceiver = new ConnectorFileDownloadReceiver();
        this.#receiver = receiver;
        await transfer.receive(
            {
                open: (): Promise<void> => this.#open(BigInt(transfer.write.size)),
                chunks: receiver.chunks(
                    transfer.write,
                    this.#hash,
                    this.#stop.signal,
                    async (): Promise<void> => {
                        await this.#writable();
                    },
                    (offset: bigint): void => {
                        if (this.#size === null || this.#link === null) {
                            throw new Error('File transfer did not open');
                        }
                        this.#link.socket.send(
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

    async #write(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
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
            const socket: ConnectorSocket = await this.#writable();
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

    /** Returns the open connection once local transport space and a usable permit are at hand. */
    async #writable(): Promise<ConnectorSocket> {
        for (;;) {
            const socket: ConnectorSocket = await this.#connected();
            if (this.#answered) {
                await socket.writable(this.#stop.signal);
            }
            if (this.#usable()) {
                return socket;
            }
            await this.#waitForReplacement();
            this.#active();
        }
    }

    #control(frame: ConnectorFileDownloadControl): void {
        this.#active();
        if (frame.kind === ConnectorFileDownloadKind.Permit) {
            if (frame.permit.expiresAtMs > BigInt(Date.now())) {
                this.#verify(frame.permit);
                this.#replace(frame.permit);
            }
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
                this.#replacement?.resolve(undefined);
                this.#replacement = null;
            }
        } catch {
            this.#stop.abort();
        } finally {
            this.#renewing = null;
        }
    }

    /**
     * Check the local approval now and hold a usable permit when that check returns.
     *
     * @remarks
     * A renewal that is still being checked does not have to finish first: the present permit is
     * valid until it expires, and a refused renewal aborts this channel. Waiting for a moment
     * without a renewal would never end on a computer whose checks take longer than their interval.
     */
    async #authorize(): Promise<void> {
        do {
            await this.#waitForReplacement();
            this.#active();
            await this.#transfer.authorize(this.#current, this.#stop.signal);
            this.#active();
        } while (!this.#usable());
    }

    /**
     * The service checks the opening against its own live permit, so a slow device may still open
     * under the offer it received. Everything after that needs a permit that is live here too.
     */
    #usable(): boolean {
        return (
            this.#currentLease(this.#current.leaseId) &&
            (this.#size === null || this.#current.expiresAtMs > BigInt(Date.now()))
        );
    }

    /** The service or the primary connection ends a transfer that gets no successor. */
    async #waitForReplacement(): Promise<void> {
        while (!this.#usable()) {
            this.#active();
            this.#replacement ??= Promise.withResolvers<undefined>();
            await this.#replacement.promise;
            this.#active();
        }
    }

    #active(): void {
        this.#stop.signal.throwIfAborted();
    }
}
