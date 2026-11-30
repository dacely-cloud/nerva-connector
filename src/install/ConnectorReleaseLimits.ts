// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** One finite application bound is shared by the source builder and signed-release installer. */
export class ConnectorReleaseLimits {
    /** Finite 896 KiB budget includes the MCP setup wizard and portable configuration import. */
    public static readonly applicationBytes: number = 896 * 1024;
}
