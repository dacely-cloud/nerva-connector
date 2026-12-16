// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 1016 KiB budget includes the MCP setup wizard, its JSONC and TOML parsers, its check diagnostics, the host-operation diagnostics with connector log retrieval, the degraded-path latency watch that reconnects at once, single-window listing and capture, signed folder permissions, the Linux user private group check and the signed streaming stdio channel with its protocol codec. */
    public static readonly applicationBytes: number = 1016 * 1024;
}
