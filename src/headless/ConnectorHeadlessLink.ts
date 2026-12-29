// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { setTimeout as delay } from 'node:timers/promises';
import type { ConnectorConsoleLocation } from '../cli/ConnectorConsoleLocation.js';
import {
    ConnectorFailure,
    ConnectorFailureRecovery,
    type ConnectorFailureReason,
} from '../cli/ConnectorFailure.js';
import type { ConnectorSetupSession } from '../cli/ConnectorSetupSession.js';
import { ConnectorLogout } from '../runtime/ConnectorLogout.js';
import {
    ConnectorPairClient,
    ConnectorPairEventKind,
    ConnectorPairIntent,
    type ConnectorPairCompleted,
    type ConnectorPairEvent,
} from '../runtime/ConnectorPairClient.js';
import {
    ConnectorStartupStage,
    type ConnectorStartupProgress,
} from '../runtime/ConnectorStartup.js';
import { ConnectorHeadlessError, ConnectorHeadlessUnlinked } from './ConnectorHeadlessError.js';

/** What plain-text linking needs from its owner. */
export interface ConnectorHeadlessLinkOptions {
    readonly location: ConnectorConsoleLocation;
    readonly setup: ConnectorSetupSession;
    /** Writes one line of text. */
    readonly print: (line: string) => void;
    /** Someone is reading, so an expired code is replaced and a refused link is started over. */
    readonly attended: boolean;
}

/** Facts gathered during one pairing attempt. */
interface ConnectorHeadlessAttempt {
    completed: ConnectorPairCompleted | null;
    event: ConnectorPairEventKind | null;
    stage: ConnectorStartupStage | null;
    httpStatus: number | null;
    codeShown: boolean;
}

/** Links a computer that has no screen: prints the page and code, then waits for approval in any browser. */
export class ConnectorHeadlessLink {
    #code: string | null = null;

    /** The same saved identity and setup choices as the interactive console are used. */
    public constructor(public readonly options: ConnectorHeadlessLinkOptions) {}

    /**
     * Returns the saved link, or waits until the account approves this computer.
     *
     * @throws {@link ConnectorHeadlessUnlinked} when the code expired or was declined and nobody asked for another
     * @throws {@link ConnectorHeadlessError} when something on this computer must be fixed first
     */
    public async run(signal: AbortSignal): Promise<ConnectorPairCompleted> {
        let intent: ConnectorPairIntent = ConnectorPairIntent.Resume;
        let retries: number = 0;
        for (;;) {
            signal.throwIfAborted();
            const attempt: ConnectorHeadlessAttempt = {
                completed: null,
                event: null,
                stage: null,
                httpStatus: null,
                codeShown: false,
            };
            const reason: ConnectorFailureReason | null = await this.#attempt(
                attempt,
                intent,
                signal,
            );
            if (attempt.completed !== null) {
                return attempt.completed;
            }
            signal.throwIfAborted();
            if (reason === null) {
                throw new ConnectorHeadlessError('Linking ended without an answer. Try again.');
            }
            if (reason.recovery === ConnectorFailureRecovery.Automatic) {
                retries += 1;
                const wait: number = ConnectorFailure.backoffMs(retries);
                this.options.print(
                    `${reason.title}. ${reason.detail} Retrying in ${(wait / 1000).toString()}s…`,
                );
                await delay(wait, undefined, { signal });
                intent = ConnectorPairIntent.Resume;
                continue;
            }
            retries = 0;
            if (reason.recovery === ConnectorFailureRecovery.Manual) {
                throw new ConnectorHeadlessError(`${reason.title}. ${reason.detail}`);
            }
            if (
                !this.options.attended ||
                (attempt.codeShown && reason.recovery === ConnectorFailureRecovery.StartOver)
            ) {
                throw new ConnectorHeadlessUnlinked(`${reason.title}.`);
            }
            if (reason.recovery === ConnectorFailureRecovery.NewCode) {
                intent = ConnectorPairIntent.RenewExpired;
            } else {
                await ConnectorLogout.run(
                    await this.options.location.pairingFile(signal, this.options.setup),
                    signal,
                );
                intent = ConnectorPairIntent.Resume;
            }
        }
    }

    async #attempt(
        attempt: ConnectorHeadlessAttempt,
        intent: ConnectorPairIntent,
        signal: AbortSignal,
    ): Promise<ConnectorFailureReason | null> {
        try {
            await ConnectorPairClient.run(
                await this.options.location.pairingFile(signal, this.options.setup),
                signal,
                (event: ConnectorPairEvent): void => this.#observe(attempt, event),
                intent,
                (progress: ConnectorStartupProgress): void => {
                    if (progress.stage !== ConnectorStartupStage.Retry) {
                        attempt.stage = progress.stage;
                        attempt.httpStatus = progress.httpStatus ?? null;
                    }
                },
            );
            return null;
        } catch (caught: unknown) {
            return ConnectorFailure.classify({
                error: caught,
                stage: attempt.stage,
                httpStatus: attempt.httpStatus,
                event: attempt.event,
                codeShown: attempt.codeShown,
            });
        }
    }

    #observe(attempt: ConnectorHeadlessAttempt, event: ConnectorPairEvent): void {
        if (event.state === ConnectorPairEventKind.Paired) {
            attempt.completed = event;
        } else if (event.state === ConnectorPairEventKind.Waiting) {
            attempt.codeShown = true;
            if (event.code !== this.#code) {
                this.#code = event.code;
                for (const line of [
                    '',
                    'Link this computer to your Nerva account:',
                    '',
                    `  1. Open ${event.verificationUri} in any browser and choose Add machine.`,
                    `  2. Enter this code: ${event.code}`,
                    '',
                    'Waiting for your approval…',
                ]) {
                    this.options.print(line);
                }
            }
        } else if (event.state !== ConnectorPairEventKind.Reconnecting) {
            attempt.event = event.state;
        }
    }
}
