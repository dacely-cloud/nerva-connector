// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Socket } from 'node:net';
import { HostDesktopError } from './HostDesktopError.js';

/** One desktop operation for the Windows helper, already validated and bounded by its caller. */
export interface HostDesktopWindowsRequest {
    /** The strict JSON request; its `operation` names what the helper does. */
    readonly json: string;
    /** Most output bytes this operation may reply with. */
    readonly maximum: number;
    /** Milliseconds the helper has to reply before it is stopped and the operation fails. */
    readonly timeoutMs: number;
    /** A read has no input effect, so a helper that stopped before replying to it may be asked again once. */
    readonly read: boolean;
}

/** Reply kinds the helper writes before each reply payload. */
const HostDesktopWindowsReply = {
    Output: 0,
    Failure: 1,
} as const;

/** The reply being read for the one request in flight. */
interface HostDesktopWindowsPending {
    readonly maximum: number;
    readonly deferred: PromiseWithResolvers<Buffer>;
    readonly header: Buffer;
    headerBytes: number;
    payload: Buffer | null;
    payloadBytes: number;
}

/**
 * One running `nerva-connector-host.exe --desktop` process answering framed requests one at a time.
 *
 * @remarks
 * A request is a little-endian 32-bit length followed by its UTF-8 JSON. A reply is a kind byte (0 for the output,
 * 1 for the helper's fixed failure record), a little-endian 32-bit length and that many bytes. A reply that is late,
 * larger than its operation allows, out of protocol, or cut off because the helper stopped breaks the helper: the
 * request in flight fails and the owner must replace the helper. Neither the process nor its pipes keep the
 * connector running on their own; only the deadline of a request in flight does. Closing standard input makes the
 * helper exit once it has answered.
 */
export class HostDesktopWindowsHelper implements AsyncDisposable {
    /** A failure record is one short fixed line; anything longer is out of protocol. */
    static readonly #failureBytes: number = 8192;
    /** Milliseconds a closing helper may take to exit before it is killed, and then again to be reaped. */
    static readonly #exitMs: number = 5000;
    static readonly #headerBytes: number = 5;
    readonly #child: ChildProcessWithoutNullStreams;
    readonly #closed: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
    #pending: HostDesktopWindowsPending | null = null;
    #failure: HostDesktopError | null = null;
    #stoppedBeforeReply: boolean = false;
    #ended: boolean = false;
    #disposal: Promise<void> | null = null;

    /**
     * Starts the helper in the connector's own session, without a console window.
     *
     * @param program - The verified helper executable, or the runtime that loads it
     * @param arguments_ - Fixed arguments; requests travel only as pipe data
     * @param environment - The desktop session environment
     */
    public constructor(
        program: string,
        arguments_: readonly string[],
        environment: NodeJS.ProcessEnv,
    ) {
        this.#child = spawn(program, arguments_, {
            env: environment,
            stdio: 'pipe',
            windowsHide: true,
        });
        this.#child.stdout.on('data', (chunk: Buffer): void => this.#output(chunk));
        this.#child.stderr.resume();
        for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr]) {
            stream.on('error', (): void => this.#break(HostDesktopWindowsHelper.#stopped()));
        }
        this.#child.on('error', (): void => this.#break(HostDesktopWindowsHelper.#stopped()));
        this.#child.once('close', (): void => {
            this.#ended = true;
            this.#break(HostDesktopWindowsHelper.#stopped());
            this.#closed.resolve(undefined);
        });
        this.#child.unref();
        for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr]) {
            if (stream instanceof Socket) {
                stream.unref();
            }
        }
    }

    /** Whether the helper stopped, timed out or broke protocol and must be replaced. */
    public get broken(): boolean {
        return this.#failure !== null;
    }

    /** Whether the helper stopped while a request was in flight and before any byte of its reply arrived. */
    public get stoppedBeforeReply(): boolean {
        return this.#stoppedBeforeReply;
    }

    /**
     * Sends one request and reads its whole reply.
     *
     * @returns The operation's output, at most `request.maximum` bytes
     * @throws {HostDesktopError} The helper's own failure record, which leaves it usable, or `helper-exited`,
     * `helper-reply-invalid` or `timeout`, after which it is {@link HostDesktopWindowsHelper.broken}
     */
    public async exchange(request: HostDesktopWindowsRequest): Promise<Buffer> {
        if (this.#failure !== null) {
            throw this.#failure;
        }
        if (this.#pending !== null || this.#disposal !== null) {
            throw new Error('Windows desktop helper is busy or closing');
        }
        const body: Buffer = Buffer.from(request.json, 'utf8');
        const frame: Buffer = Buffer.allocUnsafe(4 + body.length);
        frame.writeUInt32LE(body.length, 0);
        body.copy(frame, 4);
        const pending: HostDesktopWindowsPending = {
            maximum: request.maximum,
            deferred: Promise.withResolvers<Buffer>(),
            header: Buffer.alloc(HostDesktopWindowsHelper.#headerBytes),
            headerBytes: 0,
            payload: null,
            payloadBytes: 0,
        };
        this.#pending = pending;
        const timer: NodeJS.Timeout = setTimeout(
            (): void => this.#break(new HostDesktopError('unknown', 'timeout', null)),
            request.timeoutMs,
        );
        try {
            this.#child.stdin.write(frame, (error?: Error | null): void => {
                if (error !== null && error !== undefined) {
                    this.#break(HostDesktopWindowsHelper.#stopped());
                }
            });
            return await pending.deferred.promise;
        } finally {
            clearTimeout(timer);
            if (this.#pending === pending) {
                this.#pending = null;
            }
        }
    }

    /** Lets an idle helper exit on its own, kills a broken or unresponsive one, and joins its exit. */
    public async [Symbol.asyncDispose](): Promise<void> {
        this.#disposal ??= this.#dispose();
        await this.#disposal;
    }

    async #dispose(): Promise<void> {
        if (!this.#ended) {
            if (this.#failure === null) {
                this.#child.stdin.end();
            } else {
                this.#child.kill('SIGKILL');
            }
        }
        if (await this.#exited()) {
            return;
        }
        this.#child.kill('SIGKILL');
        if (!(await this.#exited())) {
            throw new Error('Windows desktop helper termination could not be confirmed');
        }
    }

    async #exited(): Promise<boolean> {
        const deadline: PromiseWithResolvers<boolean> = Promise.withResolvers<boolean>();
        const timer: NodeJS.Timeout = setTimeout(
            (): void => deadline.resolve(false),
            HostDesktopWindowsHelper.#exitMs,
        );
        try {
            return await Promise.race([
                this.#closed.promise.then((): boolean => true),
                deadline.promise,
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    #break(error: HostDesktopError): void {
        if (this.#failure !== null) {
            return;
        }
        this.#failure = error;
        const pending: HostDesktopWindowsPending | null = this.#pending;
        this.#stoppedBeforeReply =
            pending !== null && pending.headerBytes === 0 && error.reason === 'helper-exited';
        pending?.deferred.reject(error);
        if (!this.#ended) {
            this.#child.kill('SIGKILL');
        }
    }

    #output(chunk: Buffer): void {
        if (this.#failure !== null) {
            return;
        }
        const pending: HostDesktopWindowsPending | null = this.#pending;
        if (pending === null) {
            this.#break(HostDesktopWindowsHelper.#invalid());
            return;
        }
        let offset: number = 0;
        if (pending.headerBytes < HostDesktopWindowsHelper.#headerBytes) {
            const count: number = Math.min(
                HostDesktopWindowsHelper.#headerBytes - pending.headerBytes,
                chunk.length,
            );
            chunk.copy(pending.header, pending.headerBytes, 0, count);
            pending.headerBytes += count;
            offset = count;
            if (pending.headerBytes < HostDesktopWindowsHelper.#headerBytes) {
                return;
            }
            const kind: number = pending.header.readUInt8(0);
            const length: number = pending.header.readUInt32LE(1);
            if (
                (kind !== HostDesktopWindowsReply.Output || length > pending.maximum) &&
                (kind !== HostDesktopWindowsReply.Failure ||
                    length > HostDesktopWindowsHelper.#failureBytes)
            ) {
                this.#break(HostDesktopWindowsHelper.#invalid());
                return;
            }
            pending.payload = Buffer.allocUnsafe(length);
        }
        const payload: Buffer | null = pending.payload;
        if (payload === null) {
            this.#break(HostDesktopWindowsHelper.#invalid());
            return;
        }
        const count: number = Math.min(
            payload.length - pending.payloadBytes,
            chunk.length - offset,
        );
        chunk.copy(payload, pending.payloadBytes, offset, offset + count);
        pending.payloadBytes += count;
        offset += count;
        if (pending.payloadBytes < payload.length) {
            return;
        }
        if (offset !== chunk.length) {
            this.#break(HostDesktopWindowsHelper.#invalid());
            return;
        }
        this.#pending = null;
        if (pending.header.readUInt8(0) === HostDesktopWindowsReply.Output) {
            pending.deferred.resolve(payload);
        } else {
            pending.deferred.reject(HostDesktopError.read(payload, false));
        }
    }

    static #stopped(): HostDesktopError {
        return new HostDesktopError('unknown', 'helper-exited', null);
    }

    static #invalid(): HostDesktopError {
        return new HostDesktopError('unknown', 'helper-reply-invalid', null);
    }
}
