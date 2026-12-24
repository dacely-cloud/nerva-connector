// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** What a device connection may know of and ask from the installed updater. */
export interface ConnectorUpdateOwner {
    /** A verified update is ready and waits until the running work is done. */
    readonly waiting: boolean;
    /** Passes on the server's request to look for an update. */
    readonly request: () => void;
}
