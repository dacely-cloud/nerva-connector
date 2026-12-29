// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

/** An explained reason why a headless command could not finish; its message is written for the terminal. */
export class ConnectorHeadlessError extends Error {}

/** The computer has no account link and nobody is there to approve one, so restarting cannot help. */
export class ConnectorHeadlessUnlinked extends ConnectorHeadlessError {}
