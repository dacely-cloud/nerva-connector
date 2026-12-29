// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SignaturePurpose } from 'nerva-connector-protocol/identity/IdentityFormat.js';
import type {
    ConnectorDeviceChallenge,
    ConnectorDeviceLease,
} from 'nerva-connector-protocol/protocol/ConnectorDevice.js';
import {
    ConnectorFileDownloadKind as Kind,
    ConnectorFileDownloadProtocol,
    ConnectorFileDownloadSourceKind,
    type ConnectorFileDownloadControl,
    type ConnectorFileDownloadPermit,
    type ConnectorFileDownloadPermitBody,
    type ConnectorFileTransferWrite,
} from 'nerva-connector-protocol/protocol/ConnectorFileDownload.js';
import { ConnectorFileDownloadCodec as Codec } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadCodec.js';
import { ConnectorFileDownloadProof as Proof } from 'nerva-connector-protocol/protocol/ConnectorFileDownloadProof.js';
import {
    ConnectorHostErrorCode,
    ConnectorHostOutcome,
    ConnectorHostTool,
    type ConnectorHostCompletion,
    type ConnectorHostPermit,
} from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import { HostWorkspaceLimits } from '../src/host/HostWorkspaceTypes.js';
import { SigningKey } from '../src/identity/SigningKey.js';
import type { ConnectorClientHost } from '../src/runtime/ConnectorClientHost.js';
import { ConnectorClientSession } from '../src/runtime/ConnectorClientSession.js';
import type {
    ConnectorDownloadRead,
    ConnectorDownloadSink,
    ConnectorFileTransfer,
} from '../src/runtime/ConnectorDownloadRead.js';
import { ConnectorFileDownloads } from '../src/runtime/ConnectorFileDownloads.js';
import type { ConnectorHostLocalGrant } from '../src/runtime/ConnectorHostGrantTypes.js';
import { ConnectorHostProof } from '../src/runtime/ConnectorHostProof.js';
import { ConnectorHostFixture } from './support/ConnectorHostFixture.js';

/** Observe preparation without opening a data socket. */
class PreparedDownloads extends ConnectorFileDownloads {
    /** Fresh readers registered by the signed host job. */
    public readonly reads: ConnectorDownloadRead[] = [];

    /** Preserve the normal duplicate check before recording the reader. */
    public override prepare(read: ConnectorFileTransfer): void {
        if (read.write !== undefined) {
            throw new Error('Expected a read');
        }
        super.prepare(read);
        this.reads.push(read);
    }
}

it('a signed host read prepares one download and refuses a replacement at the same path', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    const grant: ConnectorHostLocalGrant = await fixture.grant();
    const host: ConnectorClientHost = await fixture.open();
    await using downloads: PreparedDownloads = new PreparedDownloads(
        fixture.identity,
        fixture.identity.settings.endpoints[0],
    );
    const path: string = join(fixture.tasks, 'source.bin');
    const bytes: Buffer = randomBytes(HostWorkspaceLimits.digestChunkBytes + 1);
    await writeFile(path, bytes);
    const downloadId: string = randomBytes(32).toString('base64url');
    const permit: ConnectorHostPermit = fixture.permit(
        grant,
        1n,
        ConnectorHostTool.FileRead,
        JSON.stringify({ path, downloadId }),
    );
    const deliver: () => Promise<ConnectorHostCompletion> = (): Promise<ConnectorHostCompletion> =>
        host.complete(host.accept(permit, permit.leaseId, permit.expiresAtMs, downloads));
    const completion: ConnectorHostCompletion = await deliver();
    expect(completion.response.outcome).toBe(ConnectorHostOutcome.Succeeded);
    expect(completion.response.resultJson).toBe(JSON.stringify({ downloadId }));
    expect(
        ConnectorHostProof.verify(
            fixture.identity.publicKey,
            SignaturePurpose.HostResult,
            ConnectorHostProof.completion(completion),
            completion.signature,
        ),
    ).toBe(true);
    expect((await deliver()).response).toEqual(completion.response);
    expect(downloads.reads).toHaveLength(1);
    const read: ConnectorDownloadRead = downloads.reads[0];
    expect(read.transferId).toBe(downloadId);
    expect(read.jobId).toBe(permit.jobId);
    expect(read.source.path).toBe(path);
    const sizes: bigint[] = [];
    const received: Buffer[] = [];
    const sink: ConnectorDownloadSink = {
        open: (size: bigint): Promise<void> => {
            sizes.push(size);
            return Promise.resolve();
        },
        write: (chunk: Uint8Array<ArrayBuffer>): Promise<void> => {
            received.push(Buffer.from(chunk));
            return Promise.resolve();
        },
    };
    await read.stream(sink, read.signal);
    await rename(path, join(fixture.tasks, 'original.bin'));
    await writeFile(path, bytes);
    await expect(read.stream(sink, read.signal)).rejects.toMatchObject({
        code: ConnectorHostErrorCode.SnapshotChanged,
    });
    expect(sizes).toEqual([BigInt(bytes.length)]);
    expect(Buffer.concat(received).equals(bytes)).toBe(true);
});

it('a signed host write requires the sender release before its receipt, and refuses an unknown offer', async (): Promise<void> => {
    await using fixture: ConnectorHostFixture = await ConnectorHostFixture.create();
    const grant: ConnectorHostLocalGrant = await fixture.grant();
    const host: ConnectorClientHost = await fixture.open();
    using session: ConnectorClientSession = new ConnectorClientSession(fixture.identity);
    const authenticate: (now: bigint) => ConnectorDeviceLease = (
        now: bigint,
    ): ConnectorDeviceLease => {
        const challenge: ConnectorDeviceChallenge = fixture.peer.challenge(session.begin(now));
        return session.confirm(
            fixture.peer.confirmation(challenge, session.prove(challenge, now)),
            now,
        );
    };
    const lease: ConnectorDeviceLease = authenticate(fixture.peer.now);
    await using downloads: ConnectorFileDownloads = new ConnectorFileDownloads(
        fixture.identity,
        fixture.identity.settings.endpoints[0],
    );
    downloads.bind(lease);
    const path: string = join(fixture.tasks, 'destination.bin');
    const bytes: Uint8Array<ArrayBuffer> = Uint8Array.from(randomBytes(4096));
    const write: ConnectorFileTransferWrite = {
        size: String(bytes.length),
        sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const nonce: string = randomBytes(32).toString('base64url');
    const transferId: string = Proof.commitHash(nonce);
    const job: ConnectorHostPermit = fixture.permit(
        grant,
        1n,
        ConnectorHostTool.FileWrite,
        JSON.stringify({ path, downloadId: transferId, write }),
        lease.leaseId,
    );
    const result: ConnectorHostCompletion = await host.complete(
        host.accept(job, lease.leaseId, lease.expiresAtMs, downloads),
    );
    expect(result.response.outcome).toBe(ConnectorHostOutcome.Succeeded);
    await host.acknowledge(fixture.acknowledgment(result), lease.leaseId);
    const body: ConnectorFileDownloadPermitBody = {
        authorityId: job.authorityId,
        accountSha256: fixture.peer.digest('account'),
        enrollmentId: lease.enrollmentId,
        slot: lease.slot,
        leaseId: lease.leaseId,
        devicePublicKey: lease.publicKey,
        transferId,
        jobId: job.jobId,
        issuedAtMs: job.issuedAtMs,
        expiresAtMs: job.expiresAtMs,
        request: {
            environmentId: lease.environmentId,
            bindingSha256: fixture.peer.digest('binding'),
            source: {
                kind: ConnectorFileDownloadSourceKind.Host,
                grantId: job.request.grantId,
                grantRevision: String(job.request.grantRevision),
                path,
            },
            write,
        },
    };
    const ready: PromiseWithResolvers<EventTarget> = Promise.withResolvers<EventTarget>();
    const controls: ConnectorFileDownloadControl[] = [];
    const terminal: PromiseWithResolvers<ConnectorFileDownloadControl> =
        Promise.withResolvers<ConnectorFileDownloadControl>();

    /** The device still negotiates its protocol and signs every proof on this in-memory socket. */
    class Peer extends EventTarget {
        /** Native open state used by the socket adapter. */
        public static readonly OPEN: number = WebSocket.OPEN;
        /** Already open once the scheduled event reaches the device. */
        public readonly readyState: number = Peer.OPEN;
        /** The file lane has no compression. */
        public readonly extensions: string = '';
        /** The peer accepts the device file subprotocol. */
        public readonly protocol: string = ConnectorFileDownloadProtocol.Device;
        /** Synchronous delivery leaves no buffered data. */
        public readonly bufferedAmount: number = 0;
        /** Let the device attach its handlers before opening. */
        public constructor() {
            super();
            queueMicrotask((): void => {
                this.dispatchEvent(new Event('open'));
            });
        }
        /** Deliver only device controls and close after the terminal proof. */
        public send(raw: string): void {
            const frame: ConnectorFileDownloadControl = Codec.control(JSON.parse(raw));
            controls.push(frame);
            if (frame.kind === Kind.Credit) {
                ready.resolve(this);
            } else if (frame.kind !== Kind.Opened) {
                ready.resolve(this);
                terminal.resolve(frame);
                this.dispatchEvent(new Event('close'));
            }
        }
    }
    vi.stubGlobal('WebSocket', Peer);
    try {
        downloads.offer(Proof.signPermit(fixture.peer.authority, body));
        downloads.hold();
        const renewed: ConnectorDeviceLease = authenticate(fixture.peer.now + 1n);
        downloads.bind(renewed);
        const permit: ConnectorFileDownloadPermit = Proof.signPermit(fixture.peer.authority, {
            ...body,
            leaseId: renewed.leaseId,
        });
        downloads.offer(permit);
        const socket: EventTarget = await ready.promise;
        const opened: ConnectorFileDownloadControl = controls[0];
        if (opened.kind !== Kind.Opened) {
            throw new Error('Expected a signed opening');
        }
        Proof.verifyOpened(SigningKey, permit, opened);
        expect(opened.size).toBe(BigInt(bytes.length));
        expect(controls[1]).toEqual({ kind: Kind.Credit, transferId, offset: opened.size });
        socket.dispatchEvent(new MessageEvent('message', { data: bytes.buffer }));
        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
        const data: string = Codec.encode({ kind: Kind.Commit, transferId, nonce });
        socket.dispatchEvent(new MessageEvent('message', { data }));
        const receipt: ConnectorFileDownloadControl = await terminal.promise;
        if (receipt.kind !== Kind.Receipt) {
            throw new Error('Expected a signed receipt');
        }
        Proof.verifyReceipt(SigningKey, permit, receipt);
        expect(receipt.sha256).toBe(write.sha256);
        expect(receipt.size).toBe(opened.size);
        expect((await readFile(path)).equals(bytes)).toBe(true);
        const unknown: ConnectorFileDownloadPermit = Proof.signPermit(fixture.peer.authority, {
            ...body,
            leaseId: renewed.leaseId,
            transferId: Proof.commitHash(randomBytes(32).toString('base64url')),
        });
        downloads.offer(unknown);
        await vi.waitFor((): void => {
            expect(controls.at(-1)).toMatchObject({
                kind: Kind.Failed,
                transferId: unknown.transferId,
            });
        });
    } finally {
        vi.unstubAllGlobals();
    }
});
