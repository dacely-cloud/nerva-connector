// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Starts and stops the installed connector in the background, independently of any terminal. */
export interface ConnectorHeadlessService {
    /** What keeps the connector running, in plain words. */
    readonly description: string;
    /** How to read what the background connector printed. */
    readonly logs: string;
    /** Whether this service was set up before. */
    readonly installed: () => Promise<boolean>;
    /** Whether the connector runs in the background now. */
    readonly running: (signal: AbortSignal) => Promise<boolean>;
    /** Sets the service up, or updates its definition, and starts it. */
    readonly install: (signal: AbortSignal) => Promise<readonly string[]>;
    /** Starts the service that is set up. */
    readonly start: (signal: AbortSignal) => Promise<void>;
    /** Stops it and waits until it ended. */
    readonly stop: (signal: AbortSignal) => Promise<void>;
    /** Stops it and removes its definition; the link and settings stay. */
    readonly remove: (signal: AbortSignal) => Promise<void>;
}
