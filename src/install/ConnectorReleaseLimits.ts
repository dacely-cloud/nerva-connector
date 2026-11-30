// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 936 KiB budget includes the MCP setup wizard, its JSONC and TOML parsers and its failure diagnostics. */
    public static readonly applicationBytes: number = 936 * 1024;
}
