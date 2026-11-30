// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 888 KiB budget includes the MCP setup wizard and browser sign-in controls. */
    public static readonly applicationBytes: number = 888 * 1024;
}
