// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 872 KiB budget includes setup, the MCP manager, JSONC parsing and the connection log. */
    public static readonly applicationBytes: number = 872 * 1024;
}
