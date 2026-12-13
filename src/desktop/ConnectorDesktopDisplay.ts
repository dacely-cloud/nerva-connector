// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { Writable } from 'node:stream';
import type {
    ConnectorActivityEntry,
    ConnectorActivitySnapshot,
} from '../runtime/ConnectorActivity.js';
import { ConnectorActivityFeed } from '../runtime/ConnectorActivityFeed.js';
import {
    DesktopFrameBytes,
    type DesktopActivity,
    type DesktopStatus,
    type DesktopSnapshot,
} from './ConnectorDesktopProtocol.js';

/** Keep only a dirty flag under backpressure. The newest complete snapshot supersedes older events. */
export class ConnectorDesktopDisplay implements Disposable {
    static readonly #rows = 12;
    #feed: ConnectorActivityFeed = new ConnectorActivityFeed();
    #activity: readonly DesktopActivity[] | null = [];
    #timer: NodeJS.Timeout | null = null;
    #blocked: boolean = false;
    #pending: boolean = false;
    #unsubscribe: () => void;

    public constructor(
        public readonly output: Writable,
        public readonly signal: AbortSignal,
        public readonly status: () => DesktopStatus,
    ) {
        this.#unsubscribe = this.#feed.subscribe(this.#changed);
    }

    public get feed(): ConnectorActivityFeed {
        return this.#feed;
    }

    /** No activity or command subjects survive unlinking an account. */
    public reset(): void {
        this.#unsubscribe();
        this.#feed = new ConnectorActivityFeed();
        this.#activity = [];
        this.#unsubscribe = this.#feed.subscribe(this.#changed);
    }

    public [Symbol.dispose](): void {
        this.#unsubscribe();
        this.output.off('drain', this.#drain);
        this.#cancel();
    }

    /** Coalesce bursts without polling or delaying connection or approval changes. */
    readonly #changed = (): void => {
        this.#activity = null;
        this.#timer ??= setTimeout((): void => this.publish(), 80);
    };

    #cancel(): void {
        if (this.#timer !== null) {
            clearTimeout(this.#timer);
            this.#timer = null;
        }
    }

    readonly #drain = (): void => {
        this.#blocked = false;
        if (this.#pending) {
            this.#pending = false;
            this.publish();
        }
    };

    /** The presentation cache is invalidated by feed changes, never by connection retries. */
    public publish(): void {
        this.#cancel();
        if (this.signal.aborted) {
            return;
        }
        if (this.#blocked) {
            this.#pending = true;
            return;
        }
        if (this.#activity === null) {
            const feed: ConnectorActivitySnapshot = this.#feed.snapshot();
            const entries: readonly ConnectorActivityEntry[] = feed.running
                .slice(0, ConnectorDesktopDisplay.#rows)
                .concat(
                    feed.recent.slice(
                        0,
                        Math.max(0, ConnectorDesktopDisplay.#rows - feed.running.length),
                    ),
                );
            this.#activity = entries.map(
                ({ id, title, state, startedAtMs }: ConnectorActivityEntry): DesktopActivity => ({
                    id,
                    title,
                    state,
                    startedAtMs,
                }),
            );
        }
        const snapshot: DesktopSnapshot = { ...this.status(), activity: this.#activity };
        const wire: string = JSON.stringify(snapshot) + '\n';
        if (Buffer.byteLength(wire) > DesktopFrameBytes) {
            throw new Error('Desktop output exceeded its byte limit');
        }
        if (!this.output.write(wire)) {
            this.#blocked = true;
            this.output.once('drain', this.#drain);
        }
    }
}
