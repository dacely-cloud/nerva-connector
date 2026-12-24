// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { ConnectorUpdateStatus } from './ConnectorUpdateMessage.js';

/** What the console learns from its installed supervisor. */
export interface ConnectorUpdateLinkObserver {
    /** A valid message arrived. */
    readonly received: (status: ConnectorUpdateStatus) => void;
    /** The supervisor can no longer be reached. */
    readonly closed: () => void;
}

/** The private channel between the console and the supervisor that started it. */
export interface ConnectorUpdateLink extends Disposable {
    /** Whether a message can be sent. */
    readonly open: boolean;
    /** Whether the console ends together with its supervisor. */
    readonly bound: boolean;
    /** Sends one message; `failed` runs when it could not be delivered. */
    readonly send: (status: ConnectorUpdateStatus, failed: () => void) => void;
}
