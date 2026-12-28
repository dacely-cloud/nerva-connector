// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type {
    ConnectorFileDownloadFailure,
    ConnectorFileDownloadPermit,
    ConnectorFileDownloadSource,
    ConnectorFileTransferWrite,
} from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';

/** Destination for one ordered file read. The source awaits each call before making the next. */
export interface ConnectorDownloadSink {
    /** Announce the opened file's exact byte count once, including for an empty file. */
    readonly open: (size: bigint) => Promise<void>;
    /** Borrow this range until receiver credit and local transport space permit its delivery. */
    readonly write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
}

/** A fresh journal admission binds the file and its authority to the primary connection. */
export interface ConnectorTransferPreparation {
    /** Single-use transfer nonce shared by the admitted job and the signed offer. */
    readonly transferId: string;
    /** Original journal job that prepared this operation. */
    readonly jobId: string;
    /** Unix time in milliseconds after which an unclaimed preparation expires. */
    readonly expiresAtMs: bigint;
    /** Approved path and grant or root descriptor that the offer must match. */
    readonly source: ConnectorFileDownloadSource;
    /** The local owner aborts this signal on retirement or shutdown. */
    readonly signal: AbortSignal;
    /** Joint roots must wait when the primary lease detaches from its workspace publication. */
    readonly joint?: boolean;
    /** Recheck local authority for this permit, rejecting on cancellation or lost consent. */
    readonly authorize: (permit: ConnectorFileDownloadPermit, signal: AbortSignal) => Promise<void>;
}

/** One approved host or scoped read prepared by the original file job. */
export interface ConnectorDownloadRead extends ConnectorTransferPreparation {
    /** A read cannot supply a destination commitment. */
    readonly write?: never;
    /** Read the approved source and settle only after closing the file and checking its generation. */
    readonly stream: (sink: ConnectorDownloadSink, signal: AbortSignal) => Promise<void>;
}

/** A private staging writer pulls credit-controlled bytes and asks before publishing them. */
export interface ConnectorUploadSource {
    /** Announce readiness after opening the private staging file. */
    readonly open: () => Promise<void>;
    /** Ends only after the exact bytes, digest and original sender's commit have been verified. */
    readonly chunks: AsyncIterable<Uint8Array<ArrayBuffer>>;
    /** Recheck live authority immediately before creating the approved destination. */
    readonly commit: () => Promise<void>;
}

/** A signed write job binds a native writer to an exact size and digest. */
export interface ConnectorUploadWrite extends ConnectorTransferPreparation {
    /** Original byte count and digest from the file write job. */
    readonly write: ConnectorFileTransferWrite;
    /** Remove uncommitted staging on failure and resolve only after durable publication. */
    readonly receive: (source: ConnectorUploadSource, signal: AbortSignal) => Promise<void>;
}

/** Only the direction admitted by the local journal may consume a transfer offer. */
export type ConnectorFileTransfer = ConnectorDownloadRead | ConnectorUploadWrite;

/** The destination is not in the expected state and the writer can prove it did not publish the new file. */
export class ConnectorUploadConflict extends Error {
    /**
     * State what the writer found at the destination.
     *
     * @param reason - A taken name for a new file, or other contents where a file was to be replaced
     */
    public constructor(public readonly reason: ConnectorFileDownloadFailure) {
        super('Connector file destination ' + reason);
    }
}
