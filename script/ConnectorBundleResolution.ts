// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { resolve } from 'node:path';

/** Module resolution every bundle of the Connector CLI applies so the output runs without a dependency tree. */
export class ConnectorBundleResolution {
    /**
     * Aliases from the package specifiers the application imports to the self-contained files that replace them.
     *
     * @remarks
     * jsonc-parser's package entry is a UMD loader that requires its formatter and editor siblings at run time;
     * the pinned ESM parser behind `visit()` bundles on its own.
     */
    public static aliases(): Readonly<Record<string, string>> {
        return { 'jsonc-parser': resolve('node_modules/jsonc-parser/lib/esm/impl/parser.js') };
    }
}
