// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 880 KiB budget includes setup, MCP configuration and input management, and the connection log. */
    public static readonly applicationBytes: number = 880 * 1024;
}
