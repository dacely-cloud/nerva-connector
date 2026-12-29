// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { setTimeout as delay } from 'node:timers/promises';
import {
    ConnectorConsoleLocation,
    ConnectorConsoleSourceKind,
} from '../cli/ConnectorConsoleLocation.js';
import { ConnectorFailure, type ConnectorFailureReason } from '../cli/ConnectorFailure.js';
import { ConnectorSetupSession } from '../cli/ConnectorSetupSession.js';
import { ConnectorUpdateChannel } from '../cli/ConnectorUpdateChannel.js';
import { ConnectorUpdateWait } from '../cli/ConnectorUpdateWait.js';
import { ConnectorCommandName } from '../install/ConnectorCommandName.js';
import { ConnectorActivityFeed } from '../runtime/ConnectorActivityFeed.js';
import { ConnectorClient } from '../runtime/ConnectorClient.js';
import { ConnectorClientState } from '../runtime/ConnectorClientState.js';
import { ConnectorConnectionLog } from '../runtime/ConnectorConnectionLog.js';
import type { ConnectorPairCompleted } from '../runtime/ConnectorPairClient.js';
import {
    ConnectorStartupStage,
    type ConnectorStartupProgress,
} from '../runtime/ConnectorStartup.js';
import { ConnectorHeadlessError, ConnectorHeadlessUnlinked } from './ConnectorHeadlessError.js';
import { ConnectorHeadlessLink } from './ConnectorHeadlessLink.js';

/**
 * Keeps an installed connector online without a terminal, as a background service or a container's main program.
 *
 * @remarks
 * It uses the link and the signed access grant already saved on this computer and never creates a grant. Without a
 * link it prints one code and waits for that approval. Failures are retried with capped delays, and a ready update
 * installs once nothing has run for a short while.
 */
export class ConnectorHeadlessRunner {
    /** Exit status for a computer that is not linked; a service manager must not restart after it. */
    public static readonly unlinkedStatus: number = 78;
    readonly #activity: ConnectorActivityFeed = new ConnectorActivityFeed();
    readonly #log: ConnectorConnectionLog = new ConnectorConnectionLog(
        ConnectorConnectionLog.location(),
    );
    readonly #stop: AbortController = new AbortController();
    readonly #location: ConnectorConsoleLocation;
    readonly #setup: ConnectorSetupSession;
    #session: AbortController = new AbortController();
    #resumed: PromiseWithResolvers<undefined> | null = null;
    #client: ConnectorClient | null = null;
    #wait: ConnectorUpdateWait | null = null;
    #stage: ConnectorStartupStage | null = null;
    #httpStatus: number | null = null;
    #retries: number = 0;
    #last: string = '';

    /**
     * @param directory - The connector's private state directory, or empty for this account's own
     * @param print - Writes one line of text
     */
    public constructor(
        public readonly directory: string,
        public readonly print: (line: string) => void,
    ) {
        this.#location = new ConnectorConsoleLocation({
            kind: ConnectorConsoleSourceKind.Cloud,
            path: directory,
        });
        this.#setup = new ConnectorSetupSession(
            (): Promise<string> => this.#location.directory(),
            this.#stop.signal,
        );
    }

    /**
     * Runs until `signal` aborts, the supervisor closes or the computer is not linked any more.
     *
     * @returns The process exit status
     */
    public async run(signal: AbortSignal): Promise<number> {
        const abort: () => void = (): void => this.#stop.abort();
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
            abort();
        }
        using updates: ConnectorUpdateChannel = new ConnectorUpdateChannel({
            report: (rows: readonly string[]): void => rows.forEach(this.print),
            waiting: (waiting: boolean): void => this.#updateReady(waiting, updates),
            release: (): void => {
                this.#resumed = Promise.withResolvers<undefined>();
                this.#session.abort();
            },
            resume: (): void => this.#resumed?.resolve(undefined),
            closed: abort,
        });
        try {
            while (!this.#stop.signal.aborted) {
                try {
                    await this.#connect(updates);
                } catch (caught: unknown) {
                    if (caught instanceof ConnectorHeadlessUnlinked) {
                        this.print(
                            `${caught.message} ${ConnectorCommandName.run('headless setup to link this computer.')}`,
                        );
                        return ConnectorHeadlessRunner.unlinkedStatus;
                    }
                    await this.#failed(caught);
                }
                if (this.#resumed !== null) {
                    await this.#released(this.#resumed.promise);
                    this.#resumed = null;
                }
            }
            return 0;
        } finally {
            this.#stop.abort();
            this.#wait?.[Symbol.dispose]();
            await this.#log.flush();
            signal.removeEventListener('abort', abort);
        }
    }

    async #connect(updates: ConnectorUpdateChannel): Promise<void> {
        this.#session = new AbortController();
        const signal: AbortSignal = AbortSignal.any([this.#stop.signal, this.#session.signal]);
        this.#stage = null;
        this.#httpStatus = null;
        await this.#setup.load();
        const linked: ConnectorPairCompleted = await new ConnectorHeadlessLink({
            location: this.#location,
            setup: this.#setup,
            print: this.print,
            attended: false,
        }).run(signal);
        if ((await this.#setup.hostReview(linked.configurationFile)) !== null) {
            this.#say(
                'Full computer access needs your approval on this computer. ' +
                    ConnectorCommandName.run('headless setup to review it.'),
            );
        }
        let revoked: boolean = false;
        await using client: ConnectorClient = await ConnectorClient.load(
            linked.configurationFile,
            (state: ConnectorClientState): void => {
                if (state === ConnectorClientState.Authenticated) {
                    this.#retries = 0;
                    this.#say('Connected. Nexa can use this computer.');
                } else if (state === ConnectorClientState.Disconnected) {
                    this.#say('Connection lost. Reconnecting…');
                } else if (state === ConnectorClientState.Revoked) {
                    revoked = true;
                }
            },
            (progress: ConnectorStartupProgress): void => {
                if (progress.stage !== ConnectorStartupStage.Retry) {
                    this.#stage = progress.stage;
                    this.#httpStatus = progress.httpStatus ?? null;
                }
            },
            signal,
            this.#activity,
            this.#log,
            undefined,
            updates.available ? updates : null,
        );
        this.#client = client;
        try {
            await client.run(signal);
        } finally {
            this.#client = null;
        }
        if (revoked) {
            throw new ConnectorHeadlessUnlinked(
                'This computer was disconnected from your Nerva account.',
            );
        }
    }

    /** Local problems are retried too: nobody is at this computer to press a key. */
    async #failed(caught: unknown): Promise<void> {
        if (this.#stop.signal.aborted || this.#session.signal.aborted) {
            return;
        }
        const reason: ConnectorFailureReason = ConnectorFailure.classify({
            error: caught,
            stage: this.#stage,
            httpStatus: this.#httpStatus,
            event: null,
            codeShown: false,
        });
        const message: string =
            caught instanceof ConnectorHeadlessError
                ? caught.message
                : `${reason.title}. ${reason.detail}`;
        this.#retries += 1;
        this.#log.record('startup-failed', { error: message });
        this.#say(message);
        await this.#released(
            delay(ConnectorFailure.backoffMs(this.#retries), undefined, {
                signal: this.#session.signal,
            }),
        );
    }

    /** Waits for `ready` or the end of this program. */
    async #released(ready: Promise<undefined>): Promise<void> {
        const ended: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        const end: () => void = (): void => ended.resolve(undefined);
        this.#stop.signal.addEventListener('abort', end, { once: true });
        if (this.#stop.signal.aborted) {
            end();
        }
        try {
            await Promise.race([Promise.allSettled([ready]), ended.promise]);
        } finally {
            this.#stop.signal.removeEventListener('abort', end);
        }
    }

    #updateReady(waiting: boolean, updates: ConnectorUpdateChannel): void {
        this.#wait?.[Symbol.dispose]();
        this.#wait = waiting
            ? new ConnectorUpdateWait({
                  activity: this.#activity,
                  busy: (): boolean => this.#client?.busy === true,
                  whenIdle: async (take: () => boolean): Promise<boolean> =>
                      this.#client === null ? take() : await this.#client.whenIdle(take),
                  install: (): void => updates.install(),
              })
            : null;
    }

    /** A state that lasts is written once, so a long outage does not fill the service journal. */
    #say(line: string): void {
        if (line !== this.#last) {
            this.#last = line;
            this.print(line);
        }
    }
}
