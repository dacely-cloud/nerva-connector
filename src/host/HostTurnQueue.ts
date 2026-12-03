// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/**
 * First-in, first-out turns for one owner whose effects must not overlap.
 *
 * @remarks
 * A later caller waits only for the callers admitted before it and is never refused; an idle queue starts the action
 * at once. A caller whose signal aborted while it waited gives up its turn without running, and each waiting caller
 * holds only its own pending call, so the queue is bounded by the callers themselves.
 */
export class HostTurnQueue {
    #tail: Promise<undefined> = Promise.resolve(undefined);

    /** Settles once every admitted action, including any still waiting, has settled. */
    public get idle(): Promise<undefined> {
        return this.#tail;
    }

    /**
     * Runs an action after every earlier admitted action has settled.
     *
     * @param action - The effect to run in its turn; its own outcome is returned unchanged
     * @param signal - Abandons the turn when it has aborted by the time the turn starts; a started action completes
     * @returns What the action returns
     * @throws The signal's reason when it aborted before the turn started, or whatever the action throws
     */
    public async run<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        const previous: Promise<undefined> = this.#tail;
        const turn: PromiseWithResolvers<undefined> = Promise.withResolvers<undefined>();
        this.#tail = turn.promise;
        try {
            await previous;
            signal?.throwIfAborted();
            return await action();
        } finally {
            turn.resolve(undefined);
        }
    }
}
