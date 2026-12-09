// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import type { ConnectorHostArguments } from 'nerva-connector-protocol/protocol/ConnectorHostArguments.js';
import { HostWorkspaceValidation } from './HostWorkspaceValidation.js';
import { HostDesktopError } from './HostDesktopError.js';
import {
    HostDesktopLimits,
    type HostDesktopInfo,
    type HostDesktopPointerRequest,
    type HostDesktopViewport,
} from './HostDesktopTypes.js';

/** Image-based actions are converted exactly once before reaching any native input driver. */
export class HostDesktopCoordinates {
    /** Screenshot geometry from `desktop_pointer` arguments that already satisfy their contract. */
    public static read(image: ConnectorHostArguments): HostDesktopViewport {
        return {
            width: image.integer('width'),
            height: image.integer('height'),
            sourceX: image.integer('sourceX'),
            sourceY: image.integer('sourceY'),
            sourceWidth: image.integer('sourceWidth'),
            sourceHeight: image.integer('sourceHeight'),
        };
    }

    /**
     * Pixel centers map to physical coordinates through the screenshot's source rectangle.
     *
     * @remarks
     * The source is the whole desktop for a desktop capture and the window frame for a window capture. It must still
     * lie within the current approved scope; a desktop that shrank or moved needs a fresh screenshot.
     */
    public static physical(
        request: HostDesktopPointerRequest,
        desktop: HostDesktopInfo,
        image: HostDesktopViewport | null,
    ): HostDesktopPointerRequest {
        if (image === null) {
            return request;
        }
        HostWorkspaceValidation.count(image.width, 1, HostDesktopLimits.dimension);
        HostWorkspaceValidation.count(image.height, 1, HostDesktopLimits.dimension);
        if (
            image.sourceWidth < 1 ||
            image.sourceHeight < 1 ||
            image.sourceX < desktop.x ||
            image.sourceY < desktop.y ||
            image.sourceX + image.sourceWidth > desktop.x + desktop.width ||
            image.sourceY + image.sourceHeight > desktop.y + desktop.height
        ) {
            throw new HostDesktopError('pointer', 'screenshot-geometry-changed', null);
        }
        if (
            !Number.isSafeInteger(request.x) ||
            !Number.isSafeInteger(request.y) ||
            request.x < 0 ||
            request.y < 0 ||
            request.x >= image.width ||
            request.y >= image.height
        ) {
            throw new HostDesktopError('pointer', 'pointer-outside-image', null);
        }
        return {
            ...request,
            x: image.sourceX + Math.floor(((request.x + 0.5) * image.sourceWidth) / image.width),
            y: image.sourceY + Math.floor(((request.y + 0.5) * image.sourceHeight) / image.height),
        };
    }
}
