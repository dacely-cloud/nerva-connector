// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { setTimeout as delay } from 'node:timers/promises';

/**
 * Repeats one idempotent build step only after a failure whose reported reason its tool documents as transient.
 *
 * @remarks
 * A successful first attempt never waits. Every other failure, and the last transient one, is rethrown unchanged so
 * the build stops with the tool's own reason.
 */
export class ConnectorBuildRetry {
    /**
     * Runs `step` at most `pauses.length + 1` times, waiting the next pause in milliseconds after each transient failure.
     *
     * @param step - Idempotent work that restores its own preconditions on every attempt
     * @param transient - Matches the failure reason of a refusal that is safe to try again
     * @param pauses - Bounded waits between attempts, in milliseconds
     * @param report - Receives each retried failure's reason and the wait that follows it
     * @param signal - Cancels the build during a wait as well as during the step
     * @throws The last failure, or the first one that is not transient
     */
    public static async run(
        step: () => Promise<void>,
        transient: RegExp,
        pauses: readonly number[],
        report: (line: string) => void,
        signal: AbortSignal,
    ): Promise<void> {
        for (let attempt: number = 0; ; attempt++) {
            signal.throwIfAborted();
            try {
                await step();
                return;
            } catch (error: unknown) {
                const pause: number | undefined = pauses[attempt];
                const reason: string = ConnectorBuildRetry.#reason(error);
                if (pause === undefined || signal.aborted || !transient.test(reason)) {
                    throw error;
                }
                report(
                    `Attempt ${(attempt + 1).toString()} of ${(pauses.length + 1).toString()} failed: ${reason}; retrying in ${pause.toString()} ms`,
                );
                await delay(pause, undefined, { signal });
            }
        }
    }

    static #reason(error: unknown): string {
        return (error instanceof Error ? error.message : String(error)).trim();
    }
}
