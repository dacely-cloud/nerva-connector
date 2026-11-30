// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 864 KiB budget includes setup, the MCP manager and the connection log. Native helpers and network diagnostics remain separate signed assets. */
    public static readonly applicationBytes: number = 864 * 1024;
}
