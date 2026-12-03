// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 960 KiB budget includes the MCP setup wizard, its JSONC and TOML parsers, its check diagnostics, the host-operation diagnostics with connector log retrieval and the degraded-path latency watch that reconnects at once. */
    public static readonly applicationBytes: number = 960 * 1024;
}
