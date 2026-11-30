// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 952 KiB budget includes the MCP setup wizard, its JSONC and TOML parsers, its check diagnostics and the host-operation diagnostics with connector log retrieval. */
    public static readonly applicationBytes: number = 952 * 1024;
}
