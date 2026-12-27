// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { FileHandle } from 'node:fs/promises';
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import {
    ConnectorFileLimits,
    ConnectorFileMode,
    type ConnectorFileReceive,
} from 'nerva-connector-protocol/protocol/ConnectorFiles.js';
import { ConnectorUploadLimits } from 'nerva-connector-protocol/protocol/ConnectorUpload.js';
import type { ConnectorFileRootCapability } from './ConnectorFileRoots.js';
import { Writable } from 'node:stream';
import type { Stream } from 'node:stream';
import type { ConnectorNativeFileEffect } from './ConnectorEffectContext.js';
import { ConnectorEffectContextCodec } from './ConnectorEffectContextCodec.js';
import type { ConnectorDownloadSink, ConnectorUploadSource } from './ConnectorDownloadRead.js';
import { ConnectorFilesystemReceiver } from './ConnectorFilesystemReceiver.js';

/** A failed process has no fabricated successful native response. */
export interface ConnectorNativeFailure {
    /** The helper produced no validated response. */
    readonly ok: false;
}
/** The operation decoder validates one bounded native response after the actual child closes. */
export interface ConnectorNativeSuccess<T> {
    /** The helper exited cleanly and the decoder accepted its response. */
    readonly ok: true;
    /** The decoded response can still report a filesystem error. */
    readonly value: T;
}
/** Typed process outcomes keep native failure independent of filesystem operation failure. */
export type ConnectorNativeOutcome<T> = ConnectorNativeFailure | ConnectorNativeSuccess<T>;
/** Only an owned process and its terminal close hold a child slot. */
interface ConnectorNativeChild {
    readonly process: ChildProcess;
    readonly closed: Promise<boolean>;
}

/** Runs the pinned audited native helper with only selected directory descriptors and finite I/O. */
export class ConnectorFilesystemProcess implements AsyncDisposable {
    /** Binary stream version one is distinct from a JSON error or a bare signed file size. */
    static readonly #streamVersion: number = 0x81;
    readonly #children: Set<ConnectorNativeChild> = new Set();
    readonly #waiting: Set<() => void> = new Set();
    #closed: boolean = false;
    /**
     * Manage native children on behalf of one filesystem.
     *
     * @param executable - Borrowed handle that the filesystem closes after all children exit.
     * @param mode - File access mode allowed by the active policy.
     */
    public constructor(
        public readonly executable: FileHandle,
        public readonly mode: ConnectorFileMode,
    ) {}

    /** No queue, inherited secrets, shell, caller environment or ambient file descriptor crosses this boundary. */
    public async run<T>(
        root: ConnectorFileRootCapability,
        payload: string,
        decode: (raw: unknown) => T,
        writable: boolean = false,
        effect?: ConnectorNativeFileEffect,
    ): Promise<ConnectorNativeOutcome<T>> {
        const record: ConnectorNativeChild | null = this.#start(
            root,
            payload,
            writable,
            effect,
            false,
        );
        if (record === null) {
            return { ok: false };
        }
        const output: Buffer[] = [];
        let size: number = 0;
        record.process.stdout?.on('data', (chunk: Buffer): void => {
            size += chunk.byteLength;
            if (size > 65536) {
                record.process.kill('SIGKILL');
            } else {
                output.push(chunk);
            }
        });
        if (!(await record.closed) || size > 65536) {
            return { ok: false };
        }
        try {
            const raw: unknown = JSON.parse(
                new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(output, size)),
            );
            return { ok: true, value: decode(raw) };
        } catch {
            return { ok: false };
        }
    }

    /**
     * Forward a whole file from the verified helper, awaiting the consumer after each write.
     *
     * @remarks
     * Both protocols share child slots. A waiting download holds no child descriptor
     * and can be canceled. The helper sends a version marker and a big-endian unsigned
     * 64-bit byte count before the payload. Success requires the exact byte count and
     * a clean exit after the helper rechecks the source.
     *
     * @param root - Retained directory capability for this read.
     * @param payload - Encoded request identifier and relative path.
     * @param effect - Original file authority passed to the pinned helper.
     * @param sink - Consumer that enforces transfer credit.
     * @param signal - Cancels the wait or stops the child when transfer authority ends.
     */
    public async stream(
        root: ConnectorFileRootCapability,
        payload: string,
        effect: ConnectorNativeFileEffect,
        sink: ConnectorDownloadSink,
        signal: AbortSignal,
    ): Promise<void> {
        await this.#transfer(root, payload, effect, sink, signal);
    }

    /**
     * Deliver a verified private stream under the captured writable descriptors.
     *
     * @param root - Borrowed root and private staging capabilities.
     * @param request - Admitted destination and byte commitment.
     * @param effect - Original physical identities for the native child to verify.
     * @param source - Pulls ordered bytes and authorizes a single publication.
     * @param signal - Cancels either the wait or the running helper.
     */
    public async receive(
        root: ConnectorFileRootCapability,
        request: ConnectorFileReceive,
        effect: ConnectorNativeFileEffect,
        source: ConnectorUploadSource,
        signal: AbortSignal,
    ): Promise<void> {
        const payload: string = JSON.stringify({
            requestId: request.requestId,
            path: request.path,
            size: request.write.size,
            sha256: request.write.sha256,
        });
        await this.#transfer(
            root,
            payload,
            effect,
            new ConnectorFilesystemReceiver(source, BigInt(request.write.size)),
            signal,
        );
    }

    async #transfer(
        root: ConnectorFileRootCapability,
        payload: string,
        effect: ConnectorNativeFileEffect,
        endpoint: ConnectorDownloadSink | ConnectorFilesystemReceiver,
        signal: AbortSignal,
    ): Promise<void> {
        signal.throwIfAborted();
        while (!this.#closed && this.#children.size >= ConnectorFileLimits.children) {
            const room: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
            const wake: () => void = (): void => {
                this.#waiting.delete(wake);
                room.resolve(undefined);
            };
            this.#waiting.add(wake);
            signal.addEventListener('abort', wake, { once: true });
            await room.promise;
            signal.removeEventListener('abort', wake);
            if (signal.aborted && this.#children.size < ConnectorFileLimits.children) {
                this.#waiting.values().next().value?.();
            }
            signal.throwIfAborted();
        }
        const record: ConnectorNativeChild | null = this.#start(
            root,
            payload,
            endpoint instanceof ConnectorFilesystemReceiver,
            effect,
            true,
        );
        if (record === null) {
            throw new Error('Native file stream unavailable');
        }
        const child: ChildProcess = record.process;
        const abort: () => void = (): void => {
            child.kill('SIGKILL');
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
            if (child.stdout === null || child.stdin === null) {
                throw new Error('Native file stream missing');
            }
            if (endpoint instanceof ConnectorFilesystemReceiver) {
                await endpoint.receive(child.stdin, child.stdout, signal);
            } else {
                await this.#read(child.stdout, endpoint, signal);
            }
            if (!(await record.closed)) {
                throw new Error('Native file stream incomplete');
            }
            signal.throwIfAborted();
        } finally {
            signal.removeEventListener('abort', abort);
            if (child.exitCode === null && child.signalCode === null) {
                abort();
            }
            await record.closed;
        }
    }

    async #read(
        output: AsyncIterable<unknown>,
        sink: ConnectorDownloadSink,
        signal: AbortSignal,
    ): Promise<void> {
        const header: Buffer = Buffer.alloc(1 + BigUint64Array.BYTES_PER_ELEMENT);
        let used: number = 0;
        let remaining: bigint | null = null;
        for await (const raw of output) {
            signal.throwIfAborted();
            if (!Buffer.isBuffer(raw) || !(raw.buffer instanceof ArrayBuffer)) {
                throw new Error('Invalid native file stream');
            }
            let offset: number = 0;
            if (remaining === null) {
                offset = raw.copy(header, used, 0, header.length - used);
                used += offset;
                if (used !== header.length) {
                    continue;
                }
                if (header[0] !== ConnectorFilesystemProcess.#streamVersion) {
                    throw new Error('Native connector does not support this file stream');
                }
                remaining = header.readBigUInt64BE(1);
                await sink.open(remaining);
            }
            if (offset !== raw.length) {
                const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(
                    raw.buffer,
                    raw.byteOffset + offset,
                    raw.length - offset,
                );
                remaining -= BigInt(bytes.length);
                if (remaining < 0n) {
                    throw new Error('Excess native file data');
                }
                await sink.write(bytes);
            }
        }
        if (remaining !== 0n) {
            throw new Error('Native file stream incomplete');
        }
    }

    #start(
        root: ConnectorFileRootCapability,
        payload: string,
        writable: boolean,
        effect: ConnectorNativeFileEffect | undefined,
        streaming: boolean,
    ): ConnectorNativeChild | null {
        if (
            this.#closed ||
            this.#children.size >= ConnectorFileLimits.children ||
            Buffer.byteLength(payload) > ConnectorUploadLimits.requestBytes ||
            (writable && this.mode !== ConnectorFileMode.ReadWrite) ||
            (effect !== undefined &&
                ((writable && effect.staging === null) || (!writable && effect.staging !== null)))
        ) {
            return null;
        }
        const context: string | null =
            effect === undefined ? null : ConnectorEffectContextCodec.encode(effect);
        if (context !== null && Buffer.byteLength(context) > 4096) {
            return null;
        }
        const descriptors: StdioOptions = [
            'pipe',
            'pipe',
            'pipe',
            this.executable.fd,
            root.directory.fd,
        ];
        if (effect === undefined) {
            if (writable && root.staging !== null) {
                descriptors.push(root.staging.fd);
            }
        } else {
            descriptors.push(
                writable && root.staging !== null ? root.staging.fd : 'ignore',
                'pipe',
            );
        }
        const args: string[] = streaming ? [writable ? '--receive-file' : '--stream-file'] : [];
        const child: ChildProcess = spawn('/proc/self/fd/3', args, {
            env: {
                LANG: 'C',
                LC_ALL: 'C',
                NERVA_CONNECTOR_PARENT_PID: process.pid.toString(),
                NERVA_CONNECTOR_FILE_MODE: writable
                    ? ConnectorFileMode.ReadWrite
                    : ConnectorFileMode.ReadOnly,
                ...(effect === undefined ? {} : { NERVA_CONNECTOR_FILE_EFFECT: 'required' }),
            },
            stdio: descriptors,
        });
        const closed: PromiseWithResolvers<boolean> = Promise.withResolvers<boolean>();
        const record: ConnectorNativeChild = { process: child, closed: closed.promise };
        this.#children.add(record);
        const contextPipe: Stream | null | undefined = child.stdio.at(6);
        let errors: number = 0;
        let invalid: boolean = false;
        if (context !== null) {
            if (contextPipe instanceof Writable) {
                contextPipe.once('error', (): void => {
                    invalid = true;
                    child.kill('SIGKILL');
                });
                contextPipe.end(context);
            } else {
                invalid = true;
                child.kill('SIGKILL');
            }
        }
        const timeout: NodeJS.Timeout | undefined = streaming
            ? undefined
            : setTimeout((): void => {
                  invalid = true;
                  child.kill('SIGKILL');
              }, 2500);
        child.stderr?.on('data', (chunk: Buffer): void => {
            errors += chunk.byteLength;
            if (streaming || errors > 4096) {
                invalid = true;
                child.kill('SIGKILL');
            }
        });
        child.once('error', (): void => {
            invalid = true;
        });
        child.stdin?.once('error', (): void => {
            invalid = true;
            child.kill('SIGKILL');
        });
        child.once('close', (code: number | null, signal: NodeJS.Signals | null): void => {
            clearTimeout(timeout);
            this.#children.delete(record);
            this.#waiting.values().next().value?.();
            closed.resolve(!invalid && signal === null && code === 0);
        });
        if (child.stdin === null) {
            invalid = true;
            child.kill('SIGKILL');
        } else if (streaming && writable) {
            child.stdin.write(payload + '\n');
        } else {
            child.stdin.end(payload);
        }
        return record;
    }

    /** Shutdown joins real kernel child termination before the surrounding owner closes borrowed capabilities. */
    public async [Symbol.asyncDispose](): Promise<void> {
        this.#closed = true;
        for (const wake of this.#waiting) {
            wake();
        }
        for (const child of this.#children) {
            child.process.kill('SIGKILL');
        }
        await Promise.allSettled(
            [...this.#children].map(
                (child: ConnectorNativeChild): Promise<boolean> => child.closed,
            ),
        );
    }
}
