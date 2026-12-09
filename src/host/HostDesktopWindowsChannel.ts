// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { HostDesktopLimits } from './HostDesktopTypes.js';
import { HostTurnQueue } from './HostTurnQueue.js';
import {
    HostDesktopWindowsHelper,
    type HostDesktopWindowsRequest,
} from './HostDesktopWindowsHelper.js';

/**
 * The one Windows desktop helper of a desktop session, started on first use and reused for every operation.
 *
 * @remarks
 * Starting a .NET helper costs about 100 ms, more than most desktop operations themselves, so one helper answers
 * them all. Operations run one at a time in first-in, first-out order. A helper that stops, misses a deadline or
 * replies out of protocol fails the operation in flight and is replaced by a fresh helper for the next one. Only a
 * read, which has no input effect, is sent again, once, and only when its helper stopped before any of its reply
 * arrived; an operation that may have clicked, typed, focused or launched something is never replayed. A helper
 * left idle for {@link HostDesktopWindowsChannel.idleMs} exits, and closing the channel stops its helper.
 */
export class HostDesktopWindowsChannel implements AsyncDisposable {
    /** Milliseconds without a desktop operation after which the helper exits; the next operation starts another. */
    public static readonly idleMs: number = 60000;
    readonly #turns: HostTurnQueue = new HostTurnQueue();
    #helper: HostDesktopWindowsHelper | null = null;
    #idle: NodeJS.Timeout | undefined;
    #closed: boolean = false;
    #disposal: Promise<void> | null = null;
    #stopFailure: Error | null = null;

    /**
     * Creates the channel; no helper starts until the first operation.
     *
     * @param program - The verified helper executable, or the runtime that loads it
     * @param arguments_ - Fixed helper arguments; requests travel only as pipe data
     * @param environment - The desktop session environment every helper starts with
     * @param idleMs - Milliseconds an unused helper stays running
     */
    public constructor(
        public readonly program: string,
        public readonly arguments_: readonly string[],
        public readonly environment: NodeJS.ProcessEnv,
        public readonly idleMs: number = HostDesktopWindowsChannel.idleMs,
    ) {}

    /**
     * Runs one desktop operation after every earlier one has finished.
     *
     * @returns The operation's output
     * @throws {HostDesktopError} The helper's failure record for the operation, or why the helper could not answer
     */
    public async request(request: HostDesktopWindowsRequest): Promise<Buffer> {
        if (
            !Number.isSafeInteger(request.maximum) ||
            request.maximum < 1 ||
            request.maximum > HostDesktopLimits.imageBytes ||
            !Number.isSafeInteger(request.timeoutMs) ||
            request.timeoutMs < 1 ||
            Buffer.byteLength(request.json) > HostDesktopLimits.inputBytes
        ) {
            throw new Error('Desktop command exceeds pipe limits');
        }
        this.#open();
        clearTimeout(this.#idle);
        return await this.#turns.run(async (): Promise<Buffer> => {
            clearTimeout(this.#idle);
            try {
                return await this.#exchange(request);
            } finally {
                if (!this.#closed && this.#helper !== null) {
                    this.#idle = setTimeout((): void => {
                        void this.#retire();
                    }, this.idleMs).unref();
                }
            }
        });
    }

    /** Waits for the operations already admitted, then stops the helper and joins its exit. */
    public async [Symbol.asyncDispose](): Promise<void> {
        this.#disposal ??= this.#dispose();
        await this.#disposal;
    }

    async #dispose(): Promise<void> {
        this.#closed = true;
        clearTimeout(this.#idle);
        await this.#turns.run((): Promise<void> => this.#stop());
        if (this.#stopFailure !== null) {
            throw this.#stopFailure;
        }
    }

    async #exchange(request: HostDesktopWindowsRequest): Promise<Buffer> {
        const helper: HostDesktopWindowsHelper = await this.#live();
        try {
            return await helper.exchange(request);
        } catch (error: unknown) {
            if (!helper.broken) {
                throw error;
            }
            await this.#stop();
            if (!request.read || !helper.stoppedBeforeReply) {
                throw error;
            }
        }
        const retry: HostDesktopWindowsHelper = await this.#live();
        try {
            return await retry.exchange(request);
        } catch (error: unknown) {
            if (retry.broken) {
                await this.#stop();
            }
            throw error;
        }
    }

    /** The running helper; one that stopped while idle is reaped and replaced first. */
    async #live(): Promise<HostDesktopWindowsHelper> {
        if (this.#helper?.broken === true) {
            await this.#stop();
        }
        this.#helper ??= new HostDesktopWindowsHelper(
            this.program,
            this.arguments_,
            this.environment,
        );
        return this.#helper;
    }

    /** Stops an idle helper in its own turn, so no operation is in flight when it exits. */
    async #retire(): Promise<void> {
        await this.#turns.run((): Promise<void> => this.#stop());
    }

    /**
     * Stops the current helper and joins its exit.
     *
     * @remarks
     * Runs only in a turn of its own or of the failed operation. A helper whose exit cannot be confirmed is still
     * dropped, so the next operation gets a fresh one; closing the channel reports it.
     */
    async #stop(): Promise<void> {
        const helper: HostDesktopWindowsHelper | null = this.#helper;
        this.#helper = null;
        try {
            await helper?.[Symbol.asyncDispose]();
        } catch (error: unknown) {
            this.#stopFailure ??=
                error instanceof Error ? error : new Error('Windows desktop helper did not stop');
        }
    }

    #open(): void {
        if (this.#closed) {
            throw new Error('Desktop session closed');
        }
    }
}
