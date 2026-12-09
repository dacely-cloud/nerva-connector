// SPDX-FileCopyrightText: 2026 Dacely <business@dacely.com>
// SPDX-License-Identifier: LicenseRef-Proprietary

import { ConnectorHostLimits } from 'nerva-connector-protocol/protocol/ConnectorHost.js';
import {
    ConnectorHostKeyAction,
    ConnectorHostPointerAction,
    ConnectorHostPointerButton,
} from 'nerva-connector-protocol/protocol/ConnectorHostArgumentChoices.js';

/** Desktop backends describe actual session mechanisms, without assuming every machine has a GUI. */
export const HostDesktopBackend = {
    X11: 'x11',
    Windows: 'win32',
    WaylandPortal: 'wayland-portal',
    MacOs: 'macos',
    Unavailable: 'unavailable',
} as const;
/** Runtime-accessible backend names. */
export type HostDesktopBackend = (typeof HostDesktopBackend)[keyof typeof HostDesktopBackend];

/** Explicit unavailable states let agents select another linked computer. */
export const HostDesktopUnavailable = {
    NoDisplay: 'no-display',
    MissingTools: 'missing-tools',
    Unavailable: 'unavailable',
    Unsupported: 'unsupported',
    ConsentRequired: 'consent-required',
    ConsentDenied: 'consent-denied',
    SessionClosed: 'session-closed',
} as const;
/** Runtime-accessible desktop availability reasons. */
export type HostDesktopUnavailable =
    (typeof HostDesktopUnavailable)[keyof typeof HostDesktopUnavailable];

/** Portal sharing covers the exact selected monitor rather than an assumed entire Wayland desktop. */
export const HostDesktopScope = {
    Desktop: 'desktop',
    SelectedMonitor: 'selected-monitor',
} as const;
/** Runtime scope values describe the coordinate surface and never grant additional authority. */
export type HostDesktopScope = (typeof HostDesktopScope)[keyof typeof HostDesktopScope];

/** Physical desktop coordinates are bounded integers and may include negative monitor origins. */
export interface HostDesktopInfo {
    readonly platform: NodeJS.Platform;
    readonly backend: HostDesktopBackend;
    readonly scope: HostDesktopScope;
    readonly prerequisites: readonly string[];
    readonly available: boolean;
    readonly reason: HostDesktopUnavailable | null;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

/** A rectangle in physical desktop coordinates. */
export interface HostDesktopRectangle {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

/** One top-level application window, as a listing reports it and a window capture describes what it shows. */
export interface HostDesktopWindow {
    /** Opaque identity that selects this window again; on Windows it is also the input `target`. */
    readonly target: string;
    /** The program that owns the window: its executable, window class or application name. Untrusted metadata. */
    readonly application: string;
    /** The window title, bounded and without control characters. Untrusted metadata. */
    readonly title: string;
    /** Physical desktop rectangle of the visible frame; all zero while minimized. */
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    /** Whether the window has keyboard focus. */
    readonly foreground: boolean;
    /** Minimized or otherwise hidden windows are listed but cannot be captured. */
    readonly minimized: boolean;
}

/** A driver's listed window with the extra names an `application` selector also matches. */
export interface HostDesktopWindowEntry {
    readonly window: HostDesktopWindow;
    /** Program names besides `application`, such as an X11 instance or process name. */
    readonly aliases: readonly string[];
}

/** Desktop availability with the visible application windows, front to back. */
export interface HostDesktopWindowListing extends HostDesktopInfo {
    readonly windows: readonly HostDesktopWindow[];
}

/** How a capture names the one application window it shows instead of the whole desktop. */
export const HostDesktopWindowSelectorKind = {
    Target: 'target',
    Application: 'application',
    Active: 'active',
} as const;
/** Runtime-accessible selector kinds. */
export type HostDesktopWindowSelectorKind =
    (typeof HostDesktopWindowSelectorKind)[keyof typeof HostDesktopWindowSelectorKind];

/** The window a listing or an earlier capture identified. */
export interface HostDesktopWindowByTarget {
    readonly kind: typeof HostDesktopWindowSelectorKind.Target;
    readonly target: string;
}

/** The frontmost window of a program, matched by program name and then by title text. */
export interface HostDesktopWindowByApplication {
    readonly kind: typeof HostDesktopWindowSelectorKind.Application;
    readonly application: string;
}

/** The window that has keyboard focus. */
export interface HostDesktopActiveWindow {
    readonly kind: typeof HostDesktopWindowSelectorKind.Active;
}

/** One application window to capture. */
export type HostDesktopWindowSelector =
    HostDesktopWindowByTarget | HostDesktopWindowByApplication | HostDesktopActiveWindow;

/** An intentional PNG artifact is read through existing bounded file operations. */
export interface HostDesktopScreenshot {
    readonly path: string;
    readonly width: number;
    readonly height: number;
    readonly sizeBytes: bigint;
    /** Desktop geometry observed immediately before capture; desktop resize remains an external event. */
    readonly desktop: HostDesktopInfo;
    /** The captured window, when the screenshot shows one window; its rectangle is the part the image shows. */
    readonly window?: HostDesktopWindow;
}

/** Pointer coordinates refer to the reported physical scope, independent of screenshot scaling. */
export interface HostDesktopPointerRequest {
    readonly x: number;
    readonly y: number;
    readonly action: ConnectorHostPointerAction;
    readonly button: ConnectorHostPointerButton | null;
}

/** Image pixels and the physical desktop they depict must be supplied together when clicking a scaled screenshot. */
export interface HostDesktopViewport {
    readonly width: number;
    readonly height: number;
    readonly sourceX: number;
    readonly sourceY: number;
    readonly sourceWidth: number;
    readonly sourceHeight: number;
}

/** Keys accept ASCII letters/digits, F1-F12 and named navigation/modifier keys; Unicode uses text entry. */
export interface HostDesktopKeyRequest {
    readonly key: string;
    readonly action: ConnectorHostKeyAction;
    /** Windows fresh input requires a signed launch/snapshot window selector. */
    readonly target?: string;
}

/** Explicit replacement targets one unique editable accessibility field in the selected Windows application. */
export interface HostDesktopTextField {
    readonly field: string;
    readonly replace: true;
}

/** Desktop commands inherit the connector session unless an explicit local session environment is supplied. */
export interface HostDesktopOptions {
    readonly windowsLauncher?: string;
    readonly environment?: Readonly<Record<string, string>>;
}

/** Capture and command bounds constrain the connector's own buffers and native image allocations. */
export class HostDesktopLimits {
    /** UTF-8 JSON accommodates the bounded text payload even when every character requires escaping. */
    public static readonly inputBytes: number = 128 * 1024;
    /** Native source captures fit within a bounded 64 MiB pixel allocation. */
    public static readonly sourcePixels: number = 16 * 1024 * 1024;
    /** Image output never exceeds sixteen MiB plus bounded PNG framing. */
    public static readonly imageBytes: number = 16 * 1024 * 1024 + 65536;
    /** A window listing reports at most this many windows. */
    public static readonly windows: number = 64;
    /** Longest window title or application name a listing reports. */
    public static readonly windowText: number = 256;
    /** Images retain native pixels up to 4096 pixels on either axis. */
    public static readonly dimension: number = 4096;
    /** Inline JPEG images have a finite signed-receipt budget independent of PNG artifact size. */
    public static readonly inlineBytes: number = 640000;
    /** Canonical base64 encoding of the inline JPEG byte bound. */
    public static readonly inlineBase64: number = 853336;
    /** One native JSON callback includes its image plus bounded application metadata. */
    public static readonly resultBytes: number = ConnectorHostLimits.resultBytes;
    /** Desktop program invocations have a finite wall deadline. */
    public static readonly timeoutMs: number = 10000;
    /** Budget per typed UTF-16 unit: the helper's 30 ms pause between units plus its send, focus and held-key checks. */
    public static readonly textUnitMs: number = 40;

    /**
     * The deadline for typing one text, which grows with its length.
     *
     * @remarks
     * Windows typing paces each UTF-16 unit so the target translates it before the next arrives. The largest
     * accepted text (16384 UTF-8 bytes, at most 16384 units) gets 10 seconds plus about 11 minutes.
     *
     * @param text - The text to type
     * @returns Milliseconds the desktop helper may run
     */
    public static textTimeoutMs(text: string): number {
        return HostDesktopLimits.timeoutMs + text.length * HostDesktopLimits.textUnitMs;
    }
}

/** Platform drivers perform fixed desktop commands after the workspace owner authorizes an operation. */
export interface HostDesktopDriver {
    /** Discovery never opens a chooser; an authorized operation may explicitly request local portal consent. */
    info(allowConsent?: boolean): Promise<HostDesktopInfo>;
    /** Return bounded PNG bytes without retaining intermediate files. */
    capture(maximumWidth: number, maximumHeight: number): Promise<Buffer>;
    /** The visible top-level application windows, front to back, bounded to {@link HostDesktopLimits.windows}. */
    windows(): Promise<readonly HostDesktopWindowEntry[]>;
    /**
     * Bounded PNG bytes of one listed window, scaled to fit, without retaining intermediate files.
     *
     * @param source - The part of the window inside the desktop; the image shows exactly this rectangle
     */
    captureWindow(
        window: HostDesktopWindow,
        source: HostDesktopRectangle,
        maximumWidth: number,
        maximumHeight: number,
    ): Promise<Buffer>;
    /** Apply an already validated pointer action. */
    pointer(request: HostDesktopPointerRequest): Promise<void>;
    /** Release an owned held button without moving the user's current pointer. */
    releaseButton(button: ConnectorHostPointerButton): Promise<void>;
    /** Apply an already validated key action. */
    key(request: HostDesktopKeyRequest): Promise<void>;
    /** Apply bounded text as foreground data or one explicitly selected field replacement. */
    text(text: string, target?: string, field?: HostDesktopTextField): Promise<void>;
    /**
     * Whether closing the backend itself releases every key and button the session holds.
     *
     * @remarks
     * A portal session releases its own input when it closes, so the session closes it first. Otherwise the session
     * sends each release before it closes the backend.
     */
    readonly closeReleasesInput: boolean;
    /** Persistent backends stop their helper or close their portal/session and join pending work before returning. */
    [Symbol.asyncDispose]?(): Promise<void>;
}
