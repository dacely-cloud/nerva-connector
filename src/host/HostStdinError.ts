// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** Why stdin bytes at an absolute offset were refused or could not be written. */
export const HostStdinFailure = {
    /** The bytes start after the last admitted offset, so bytes between them were never received. */
    Gap: 'gap',
    /** The bytes contradict what was already admitted: input after the end, or an end before admitted bytes. */
    Conflict: 'conflict',
    /** Stdin is closed because the process has ended or is being stopped. */
    Closed: 'closed',
    /** An earlier admitted write failed, so later bytes can no longer follow it exactly. */
    Broken: 'broken',
} as const;

/** Allowed values derive from the runtime mapping. */
export type HostStdinFailure = (typeof HostStdinFailure)[keyof typeof HostStdinFailure];

/** A refusal or failure of offset-exact stdin on one process handle. */
export class HostStdinError extends Error {
    /**
     * @param failure - Why the bytes were refused or not written
     * @param message - Fixed prose without the bytes themselves
     */
    public constructor(
        public readonly failure: HostStdinFailure,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
        this.name = 'HostStdinError';
    }
}
