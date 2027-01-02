import { useViewNavigation } from "./navigation/use-view-navigation.js";
import { CompactViewNavigation } from "./navigation/CompactViewNavigation.jsx";
import { useMoa } from "./moa/use-moa.js";
import React from "react";

const LazyMoaWorkspace = React.lazy(() => import("./moa/MoaWorkspace.jsx").then((m) => ({ default: m.MoaWorkspace })));
const LazyMobileZen = React.lazy(() => import("./moa/MoaWorkspace.jsx").then((m) => ({ default: m.MobileZen })));
import { createPortal, flushSync } from "react-dom";
import { createWebPilotSwarmController, PilotSwarmWebApp, LazySurfaceErrorBoundary, CogGlyph, setPortalLinkOrigins, setPortalWorkspaceFiles, themeSoundPlayer, attachComposerCompositionTracker, requestComposerCaretResync } from "pilotswarm/ui-react";
import { jsonMergePatch } from "pilotswarm-sdk/api";
import { getTheme, matchesMobileViewport } from "pilotswarm/ui-core";
import { selectSessionFilterExceptionNotice, selectStatusBar } from "pilotswarm/ui-core";
import { BrowserPortalTransport } from "./browser-transport.js";
import { createSentPromptStore } from "./lib/sent-prompt-store.js";
import { usePortalAuth } from "./auth-client.js";
import { SignInAgainBar } from "./auth/sign-in-again.js";
import { PILOTSWARM_PORTAL_VERSION_LABEL } from "./version.js";
import { createHeaderAccent } from "./header-accent.js";
import {
    DEEP_LINK_SESSION_STORAGE_KEY,
    parseStashedDeepLinkTarget,
    readDeepLinkTargetFromUrl,
    writeShowChromeParam,
} from "./lib/deep-link.js";
import {
    VISUAL_VIEWPORT_SCALE_EPSILON,
    mayHoldKeyboardFocus,
    readBrowserViewportSample,
    reconcileVisualViewport,
} from "./lib/visual-viewport.js";

const DEFAULT_PORTAL_LOGO_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect width="64" height="64" rx="14" fill="#111827"/>
  <path d="M32 9.5C44.4264 9.5 54.5 19.5736 54.5 32C54.5 44.4264 44.4264 54.5 32 54.5C19.5736 54.5 9.5 44.4264 9.5 32C9.5 19.5736 19.5736 9.5 32 9.5Z" stroke="#7dd3fc" stroke-width="3" opacity="0.46"/>
  <path d="M32 17L32 47" stroke="#7dd3fc" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M19 24L45 40" stroke="#7dd3fc" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M19 40L45 24" stroke="#7dd3fc" stroke-width="2.5" stroke-linecap="round"/>
  <circle cx="32" cy="32" r="6" fill="#38bdf8"/>
  <circle cx="32" cy="17" r="4" fill="#86efac"/>
  <circle cx="45" cy="24" r="4" fill="#60a5fa"/>
  <circle cx="45" cy="40" r="4" fill="#d8b4fe"/>
  <circle cx="32" cy="47" r="4" fill="#86efac"/>
  <circle cx="19" cy="40" r="4" fill="#60a5fa"/>
  <circle cx="19" cy="24" r="4" fill="#d8b4fe"/>
</svg>
`.trim();

const DEFAULT_PORTAL_FAVICON_URL = `data:image/svg+xml,${encodeURIComponent(DEFAULT_PORTAL_LOGO_SVG)}`;
const GENERIC_SIGN_IN_MESSAGE = "Use your organization's identity provider to open the browser-native PilotSwarm workspace.";

function stashDeepLinkTarget() {
    const target = readDeepLinkTargetFromUrl();
    if (!target) return;
    try {
        window.sessionStorage.setItem(DEEP_LINK_SESSION_STORAGE_KEY, JSON.stringify(target));
    } catch {
        // Session storage unavailable; the URL params still cover non-redirect sign-ins.
    }
}

// Consumed at most once per page load (StrictMode double-invokes render-phase
// callers, and clearing the stash twice would lose a redirect-restored target).
let consumedDeepLinkTarget = null;
let deepLinkConsumed = false;

function consumeDeepLinkTarget() {
    if (deepLinkConsumed) return consumedDeepLinkTarget;
    deepLinkConsumed = true;
    let stashed = null;
    try {
        stashed = window.sessionStorage.getItem(DEEP_LINK_SESSION_STORAGE_KEY);
        window.sessionStorage.removeItem(DEEP_LINK_SESSION_STORAGE_KEY);
    } catch {
        // ignore
    }
    consumedDeepLinkTarget = readDeepLinkTargetFromUrl() || parseStashedDeepLinkTarget(stashed);
    return consumedDeepLinkTarget;
}

const DEFAULT_PORTAL_CONFIG = {
    portal: {
        branding: {
            title: "PilotSwarm",
            pageTitle: "PilotSwarm",
            splash: "{bold}{cyan-fg}PilotSwarm{/cyan-fg}{/bold}",
            logoUrl: null,
            faviconUrl: null,
        },
        ui: {
            loadingMessage: "Preparing your workspace",
            loadingCopy: "Connecting the shared workspace and live session feeds...",
        },
        auth: {
            signInTitle: "Sign in to PilotSwarm",
            signInMessage: null,
            signInLabel: "Sign In",
        },
    },
    auth: {
        enabled: false,
        provider: "none",
        displayName: "No auth",
        client: null,
    },
};

function getWorkspaceTitle(branding) {
    return branding?.title || "PilotSwarm";
}

function getDefaultSignInMessage({ providerId, branding }) {
    if (providerId === "entra") {
        return `Use Entra ID authentication with your Microsoft work account to open the browser-native ${getWorkspaceTitle(branding)} workspace.`;
    }
    return GENERIC_SIGN_IN_MESSAGE;
}

function resolveSignInMessage({ authUi, authConfig, branding, error }) {
    if (error) return error;
    if (typeof authUi?.signInMessage === "string" && authUi.signInMessage.trim()) {
        return authUi.signInMessage;
    }
    return getDefaultSignInMessage({
        providerId: authConfig?.provider,
        branding,
    });
}

function ensureFaviconLink(href) {
    if (typeof document === "undefined") return;
    const resolvedHref = href || DEFAULT_PORTAL_FAVICON_URL;
    let link = document.querySelector("link[rel~='icon']");
    if (!link) {
        link = document.createElement("link");
        link.setAttribute("rel", "icon");
        document.head.appendChild(link);
    }
    link.setAttribute("href", resolvedHref);
}

async function fetchPortalConfig() {
    const response = await fetch("/api/portal-config");
    if (!response.ok) {
        throw new Error(`Failed to load portal config (${response.status})`);
    }
    const payload = await response.json();
    if (payload?.ok === false) {
        throw new Error(payload.error || "Failed to load portal config");
    }
    return {
        portal: payload?.portal || DEFAULT_PORTAL_CONFIG.portal,
        auth: payload?.auth || DEFAULT_PORTAL_CONFIG.auth,
    };
}

function usePortalPublicConfig() {
    const [state, setState] = React.useState({
        loading: true,
        error: null,
        config: DEFAULT_PORTAL_CONFIG,
    });

    React.useEffect(() => {
        let active = true;
        fetchPortalConfig()
            .then((config) => {
                if (!active) return;
                // Before the workspace renders: the side pane reads it on its first render.
                setPortalWorkspaceFiles(config.portal?.workspaceFiles !== false);
                setState({
                    loading: false,
                    error: null,
                    config,
                });
            })
            .catch((error) => {
                if (!active) return;
                setState({
                    loading: false,
                    error: error?.message || String(error),
                    config: DEFAULT_PORTAL_CONFIG,
                });
            });
        return () => {
            active = false;
        };
    }, []);

    React.useEffect(() => {
        if (typeof document === "undefined") return;
        document.title = state.config?.portal?.branding?.pageTitle || state.config?.portal?.branding?.title || "PilotSwarm";
    }, [state.config?.portal?.branding?.pageTitle, state.config?.portal?.branding?.title]);

    React.useEffect(() => {
        ensureFaviconLink(state.config?.portal?.branding?.faviconUrl || state.config?.portal?.branding?.logoUrl || DEFAULT_PORTAL_FAVICON_URL);
    }, [state.config?.portal?.branding?.faviconUrl, state.config?.portal?.branding?.logoUrl]);

    return state;
}

function useVisualViewportHeight() {
    const readViewport = () => {
        if (typeof window === "undefined") return null;
        return reconcileVisualViewport(
            readBrowserViewportSample(window, typeof document === "undefined" ? null : document),
        );
    };
    const [viewport, setViewport] = React.useState(readViewport);
    const lastViewportRef = React.useRef(viewport);
    lastViewportRef.current = viewport;
    React.useLayoutEffect(() => {
        if (typeof window === "undefined") return undefined;
        let frame = 0;
        let settleTimer = 0;
        let microtaskQueued = false;
        let disposed = false;
        const clearSettle = () => {
            if (settleTimer) {
                clearTimeout(settleTimer);
                settleTimer = 0;
            }
        };
        const isSameViewport = (previous, next) => (
            previous?.height === next?.height
            && previous?.top === next?.top
            && previous?.unscaled === next?.unscaled
        );
        const commitViewport = (sync = false) => {
            if (frame) {
                cancelAnimationFrame(frame);
                frame = 0;
            }
            const next = readViewport();
            if (isSameViewport(lastViewportRef.current, next)) return;
            lastViewportRef.current = next;
            const apply = () => setViewport((previous) => (isSameViewport(previous, next) ? previous : next));
            if (sync) flushSync(apply);
            else apply();
        };
        const update = () => commitViewport(false);
        const scheduleMicrotaskUpdate = () => {
            if (microtaskQueued) return;
            microtaskQueued = true;
            queueMicrotask(() => {
                microtaskQueued = false;
                if (!disposed) commitViewport(true);
            });
        };
        const visual = window.visualViewport;
        // Coalesce synchronous resize + scroll bursts on unscaled phone
        // viewports in one microtask (committed via flushSync before the first
        // rAF / paint so --ps-app-top/height and body.ps-kb-takeover stay in
        // lockstep); coalesce via rAF on desktop and during pinch-zoom.
        const onViewportEvent = () => {
            const scale = visual?.scale ?? 1;
            const unscaledMobile = matchesMobileViewport()
                && Math.abs(scale - 1) <= VISUAL_VIEWPORT_SCALE_EPSILON;
            if (unscaledMobile) scheduleMicrotaskUpdate();
            else if (!frame) frame = requestAnimationFrame(update);
        };
        const onFocusIn = () => {
            clearSettle();
            onViewportEvent();
        };
        const onFocusOut = () => {
            if (!frame) frame = requestAnimationFrame(update);
            clearSettle();
            settleTimer = setTimeout(() => {
                settleTimer = 0;
                if (typeof document !== "undefined" && !mayHoldKeyboardFocus(document.activeElement)) {
                    const residualScrollY = window.scrollY ?? window.pageYOffset ?? 0;
                    if (residualScrollY !== 0) {
                        try { window.scrollTo(0, 0); } catch { /* noop */ }
                    }
                }
                update();
            }, 150);
        };
        update();
        window.addEventListener("resize", onViewportEvent);
        window.addEventListener("scroll", onViewportEvent, { passive: true });
        window.addEventListener("focusin", onFocusIn);
        window.addEventListener("focusout", onFocusOut);
        visual?.addEventListener("resize", onViewportEvent);
        visual?.addEventListener("scroll", onViewportEvent, { passive: true });
        return () => {
            disposed = true;
            if (frame) cancelAnimationFrame(frame);
            clearSettle();
            window.removeEventListener("resize", onViewportEvent);
            window.removeEventListener("scroll", onViewportEvent);
            window.removeEventListener("focusin", onFocusIn);
            window.removeEventListener("focusout", onFocusOut);
            visual?.removeEventListener("resize", onViewportEvent);
            visual?.removeEventListener("scroll", onViewportEvent);
        };
    }, []);
    return viewport;
}

function derivePortalStatusText(state) {
    // The transient deep-link filter-exception notice shares the header status
    // surface — unobtrusive, ahead of the regular status text when both exist.
    const notice = selectSessionFilterExceptionNotice(state);
    const left = selectStatusBar(state).left || "";
    if (!notice) return left;
    return left ? `${notice} · ${left}` : notice;
}

const EPHEMERAL_MOBILE_STATUS_MS = 3_200;

export function isStickyPortalStatus(text) {
    if (!text) return false;
    return /\b(?:fail(?:ed|ure)?|error|refus(?:ed|al)|denied|forbidden|unauthorized|offline|disconnect(?:ed)?|reconnect(?:ing)?|unable|cannot|could not|timed?\s*out|invalid|missing|blocked|warning|unconfirmed|unavailable|http\s*[45]\d\d|not\s+(?:delivered|deleted|supported|saved|sent|found|allowed|authorized))\b/i.test(text);
}

function usePortalControllerStatus(controller) {
    const [status, setStatus] = React.useState(() => {
        const initial = controller.getState();
        return { text: derivePortalStatusText(initial), seq: initial?.ui?.statusSeq || 0 };
    });

    React.useEffect(() => controller.subscribe((nextState) => {
        const nextText = derivePortalStatusText(nextState);
        const nextSeq = nextState?.ui?.statusSeq || 0;
        setStatus((current) => (current.text === nextText && current.seq === nextSeq ? current : { text: nextText, seq: nextSeq }));
    }), [controller]);

    return status;
}

/**
 * The active theme's brand mark, or null.
 *
 * A theme may carry its own icon. When it does it OUTRANKS the deployment's
 * logo — a theme that restyles the entire shell and then leaves a foreign logo
 * in the corner reads as broken, and the icon is the one piece of branding the
 * theme is entitled to speak for.
 *
 * The deployment's TITLE is untouched: a layered app is still Waldemort, and
 * renaming it would be a lie. Only the mark follows the theme.
 */
function useThemeIcon(controller) {
    const read = React.useCallback(
        () => getTheme(controller.getState()?.ui?.themeId)?.icon || null,
        [controller],
    );
    const [icon, setIcon] = React.useState(read);
    React.useEffect(() => controller.subscribe(() => {
        const next = read();
        setIcon((current) => (current === next ? current : next));
    }), [controller, read]);
    return icon;
}

// Small named movements a theme mark may ask for. The stylesheet owns how
// each one moves and stops them all when motion is reduced. Anything else is
// ignored, so a theme cannot put an arbitrary class into the header.
const THEME_ICON_MOTIONS = new Set(["flame", "flame-core", "glow"]);

function ThemeIconMark({ icon, className = "portal-logo" }) {
    return React.createElement("svg", {
        className: `${className} portal-logo-theme`,
        viewBox: icon.viewBox,
        "aria-hidden": "true",
    }, icon.paths.map((path, index) => React.createElement("path", {
        key: index,
        d: path.d,
        fill: path.fill,
        className: THEME_ICON_MOTIONS.has(path.motion) ? `ps-icon-motion-${path.motion}` : undefined,
    })));
}

function DefaultPortalLogo({ className = "portal-logo" }) {
    return React.createElement("svg", {
        className,
        viewBox: "0 0 64 64",
        fill: "none",
    },
    React.createElement("path", {
        className: "portal-logo-ring",
        d: "M32 9.5C44.4264 9.5 54.5 19.5736 54.5 32C54.5 44.4264 44.4264 54.5 32 54.5C19.5736 54.5 9.5 44.4264 9.5 32C9.5 19.5736 19.5736 9.5 32 9.5Z",
    }),
    React.createElement("path", { className: "portal-logo-link", d: "M32 17L32 47" }),
    React.createElement("path", { className: "portal-logo-link", d: "M19 24L45 40" }),
    React.createElement("path", { className: "portal-logo-link", d: "M19 40L45 24" }),
    React.createElement("circle", { className: "portal-logo-core", cx: "32", cy: "32", r: "6" }),
    React.createElement("circle", { className: "portal-logo-node portal-logo-node-a", cx: "32", cy: "17", r: "4" }),
    React.createElement("circle", { className: "portal-logo-node portal-logo-node-b", cx: "45", cy: "24", r: "4" }),
    React.createElement("circle", { className: "portal-logo-node portal-logo-node-c", cx: "45", cy: "40", r: "4" }),
    React.createElement("circle", { className: "portal-logo-node portal-logo-node-d", cx: "32", cy: "47", r: "4" }),
    React.createElement("circle", { className: "portal-logo-node portal-logo-node-e", cx: "19", cy: "40", r: "4" }),
    React.createElement("circle", { className: "portal-logo-node portal-logo-node-f", cx: "19", cy: "24", r: "4" }),
    );
}

function PortalBrandMark({ branding, size = "compact", themeIcon = null }) {
    // Precedence: the theme's own mark, then the deployment's logo, then the
    // built-in swarm. The theme wins because it owns every other pixel of the
    // shell; the deployment still owns the name beside it.
    const logoUrl = !themeIcon && branding?.logoUrl ? branding.logoUrl : null;
    const frameClassName = `portal-logo-frame${size === "large" ? " is-large" : ""}${logoUrl ? " has-image" : ""}${themeIcon ? " has-theme-icon" : ""}`;
    return React.createElement("div", {
        className: frameClassName,
        "aria-hidden": "true",
    },
    themeIcon
        ? React.createElement(ThemeIconMark, { icon: themeIcon })
        : logoUrl
            ? React.createElement("img", {
                className: "portal-logo-image",
                src: logoUrl,
                alt: "",
            })
            : React.createElement(DefaultPortalLogo, {
                className: "portal-logo",
            }));
}

function PortalLoadingScreen({ branding, ui, shellStyle, error = null }) {
    return React.createElement("div", { className: "portal-gate", style: shellStyle },
        React.createElement("div", { className: "portal-gate-card" },
            React.createElement("div", { className: "portal-gate-brand" },
                React.createElement(PortalBrandMark, { branding, size: "large" }),
                React.createElement("div", { className: "portal-gate-kicker" }, getWorkspaceTitle(branding))),
            React.createElement("h1", { className: "portal-gate-title" }, error ? "Portal startup failed" : (ui?.loadingMessage || "Preparing your workspace")),
            React.createElement("p", { className: "portal-gate-copy" }, error || ui?.loadingCopy || "Connecting the shared workspace and live session feeds..."),
        ));
}

function DevPersonaPicker({ authConfig, onSignIn }) {
    const users = authConfig?.client?.users || [];
    return React.createElement("div", { className: "portal-dev-persona-list" },
        users.map((user) => React.createElement("button", {
            key: user.id,
            type: "button",
            className: "portal-dev-persona-button",
            onClick: () => onSignIn(user.id).catch(() => {}),
        },
        React.createElement("span", { className: "portal-dev-persona-initials" },
            (user.displayName || user.id).split(/\s+/).map((part) => part.charAt(0)).join("").slice(0, 2).toLowerCase()),
        React.createElement("span", { className: "portal-dev-persona-name" }, user.displayName || user.id),
        React.createElement("span", { className: `portal-dev-persona-role is-${user.role}` }, user.role),
        )));
}

function PortalSignedOut({ branding, authUi, authConfig, error, onSignIn, shellStyle }) {
    const providerDisplayName = authConfig?.displayName || branding?.title || "Authentication";
    const isDevProvider = authConfig?.provider === "dev";
    return React.createElement("div", { className: "portal-gate", style: shellStyle },
        React.createElement("div", { className: "portal-gate-card" },
            isDevProvider
                ? React.createElement("div", { className: "portal-dev-banner" }, authConfig?.banner || "DEV AUTH — not for production")
                : null,
            React.createElement("div", { className: "portal-gate-brand" },
                React.createElement(PortalBrandMark, { branding, size: "large" }),
                React.createElement("div", { className: "portal-gate-kicker" }, providerDisplayName)),
            React.createElement("h1", { className: "portal-gate-title" }, isDevProvider
                ? `Sign in to ${getWorkspaceTitle(branding)} as…`
                : (authUi?.signInTitle || `Sign in to ${getWorkspaceTitle(branding)}`)),
            React.createElement("p", { className: "portal-gate-copy" }, isDevProvider
                ? (error || "Pick a test persona. Each browser tab can sign in as a different persona.")
                : resolveSignInMessage({
                    authUi,
                    authConfig,
                    branding,
                    error,
                })),
            isDevProvider
                ? React.createElement(DevPersonaPicker, { authConfig, onSignIn })
                : React.createElement("button", {
                    type: "button",
                    className: "portal-primary-button",
                    onClick: () => onSignIn().catch(() => {}),
                }, authUi?.signInLabel || "Sign In"),
        ));
}

function PortalForbidden({ branding, authUi, authConfig, error, onSignOut, shellStyle }) {
    const providerDisplayName = authConfig?.displayName || branding?.title || "Authentication";
    return React.createElement("div", { className: "portal-gate", style: shellStyle },
        React.createElement("div", { className: "portal-gate-card" },
            React.createElement("div", { className: "portal-gate-brand" },
                React.createElement(PortalBrandMark, { branding, size: "large" }),
                React.createElement("div", { className: "portal-gate-kicker" }, providerDisplayName)),
            React.createElement("h1", { className: "portal-gate-title" }, `Access denied for ${getWorkspaceTitle(branding)}`),
            React.createElement("p", { className: "portal-gate-copy" }, error || "This signed-in account is not authorized to access this workspace."),
            React.createElement("button", {
                type: "button",
                className: "portal-primary-button",
                onClick: () => onSignOut().catch(() => {}),
            }, "Sign Out"),
        ));
}

/**
 * This tab's build id: the hash Vite baked into the chunk this module lives
 * in. Compared against what the server currently serves so a stale tab can
 * offer a reload. Not displayed — it is a diagnostic, not product copy.
 */
/**
 * This tab's own bundle filename, e.g. "index-B-TEKrRB.js".
 *
 * The WHOLE filename, deliberately. This used to parse the content hash out
 * and compare six characters of it, with one regex for our own filename and a
 * different one for the hashes in index.html — and the two disagreed whenever
 * the hash itself contained a hyphen, which Vite's base64url alphabet emits
 * routinely. For "index-B-TEKrRB.js" the self-regex matched from the FIRST
 * hyphen ("B-TEKr") while the served-regex backtracked to the LAST ("TEKrRB"),
 * so the tab could never find itself in the served list and every user saw
 * "New build — reload" forever, on a build that was already current. Reloading
 * could not clear it, because the next load hit the same mismatch.
 *
 * Comparing filenames needs no hash grammar at all, so no alphabet change can
 * reintroduce this.
 */
const BUILD_FILE = (() => {
    try {
        const file = new URL(import.meta.url).pathname.split("/").pop() || "";
        return /\.js$/.test(file) ? file : "dev";
    } catch {
        return "dev";
    }
})();

/**
 * A long-lived tab keeps running the JS it loaded, so a deploy is invisible
 * until a reload — which reads as "the fix didn't ship". index.html is
 * served no-store, so its current asset hashes are the truth: poll it and
 * offer a reload when they no longer match this tab's.
 */
function useBuildFreshness() {
    const [stale, setStale] = React.useState(false);
    React.useEffect(() => {
        if (BUILD_FILE === "dev" || typeof window === "undefined") return undefined;
        let cancelled = false;
        let lastCheckedAt = Date.now();
        const check = async () => {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
            lastCheckedAt = Date.now();
            try {
                const response = await fetch("/", { cache: "no-store", headers: { accept: "text/html" } });
                if (!response.ok) return;
                const html = await response.text();
                // Entry filenames only — same shape as BUILD_FILE, no hash parsing.
                const served = [...html.matchAll(/assets\/([A-Za-z0-9_.-]+\.js)/g)]
                    .map((match) => match[1]);
                // Only ever ADVERTISE staleness, never retract it: a flaky poll
                // that briefly returns a partial document must not flip the
                // banner off while the tab really is behind.
                if (!cancelled && served.length > 0 && !served.includes(BUILD_FILE)) setStale(true);
            } catch { /* offline or blocked — try again next tick */ }
        };
        const onVisibilityChange = () => {
            if (document.visibilityState === "visible" && Date.now() - lastCheckedAt >= 60_000) {
                void check();
            }
        };
        const timer = window.setInterval(check, 60_000);
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
            if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, []);
    return stale;
}

function PortalHeaderIconButton({ toolbar = false, ...props }) {
    return React.createElement("button", {
        ...props, type: "button",
        className: toolbar ? "ps-toolbar-button ps-icon-button" : "portal-secondary-button is-icon",
    });
}

function PortalHeaderAccent({ controller }) {
    const ref = React.useRef(null);
    React.useEffect(() => {
        const element = ref.current;
        const header = element.closest(".portal-header");
        const isHeaderRendered = () => Boolean(header?.getClientRects().length);
        let headerVisible = isHeaderRendered();
        const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
        const accent = createHeaderAccent({
            start: () => {
                if (!element.getClientRects().length) return;
                element.dataset.active = "true";
                themeSoundPlayer().cue("accent");
            },
            stop: () => { element.dataset.active = "false"; },
        });
        const sync = () => {
            const enabled = controller.getState().ui?.themeId === "horizon-dawn"
                && headerVisible && !motion.matches && document.visibilityState === "visible";
            const value = String(enabled);
            if (element.dataset.enabled !== value) element.dataset.enabled = value;
            accent.setEnabled(enabled);
        };
        const resize = new ResizeObserver(() => {
            headerVisible = isHeaderRendered();
            sync();
        });
        if (header) resize.observe(header);
        const unsubscribe = controller.subscribe(sync);
        motion.addEventListener("change", sync);
        document.addEventListener("visibilitychange", sync);
        sync();
        return () => {
            accent.dispose();
            resize.disconnect();
            unsubscribe();
            motion.removeEventListener("change", sync);
            document.removeEventListener("visibilitychange", sync);
        };
    }, [controller]);
    return React.createElement("div", {
        className: "portal-header-accent",
        ref,
        "data-active": "false",
        "aria-hidden": "true",
    }, React.createElement("span", { className: "portal-header-accent-pass" },
        React.createElement("span", { className: "portal-header-accent-trail" }),
        React.createElement("span", { className: "portal-header-accent-dot" })));
}

function PortalHeader({ account, authEnabled, isAdmin = false, branding, onSignOut, controller, versionLabel = null, statusText = "", themeIcon = null }) {
    const buildStale = useBuildFreshness();
    const [consoleOpen, setConsoleOpen] = React.useState(() => Boolean(controller.getState().admin?.visible));
    const [profileAdmin, setProfileAdmin] = React.useState(() => controller.getState().admin?.profile?.isAdmin === true);
    React.useEffect(() => controller.subscribe(() => {
        const state = controller.getState();
        setConsoleOpen(Boolean(state.admin?.visible));
        setProfileAdmin(state.admin?.profile?.isAdmin === true);
    }), [controller]);
    const adminUser = isAdmin || profileAdmin;
    // The desktop toolbar (portalled into this header) exposes two slots so
    // the right side reads as ONE cluster: version/status · bug · settings ·
    // sign-out. Found after mount — the toolbar renders in the same commit
    // cycle — and re-sought while absent (mobile has no slots; fall back to
    // the inline layout below).
    const [metaSlot, setMetaSlot] = React.useState(null);
    const [signOutSlot, setSignOutSlot] = React.useState(null);
    React.useEffect(() => {
        let raf = 0;
        const find = () => {
            const m = document.getElementById("ps-toolbar-meta-slot");
            const o = document.getElementById("ps-toolbar-signout-slot");
            setMetaSlot(m || null);
            setSignOutSlot(o || null);
            if (!m || !o) raf = requestAnimationFrame(find);
        };
        find();
        return () => cancelAnimationFrame(raf);
    });
    // Admins are marked with a leading "(*)" so elevated rights are visible at a glance.
    const workspaceTitle = getWorkspaceTitle(branding);
    const baseName = account?.name || account?.username || "Signed in";
    const name = adminUser ? `(*) ${baseName}` : baseName;
    const email = account?.username || account?.idTokenClaims?.preferred_username || "";
    return React.createElement("header", { className: "portal-header" },
        React.createElement(PortalHeaderAccent, { controller }),
        React.createElement("div", { className: "portal-header-brand" },
            React.createElement(PortalBrandMark, { branding, themeIcon }),
            React.createElement("div", { className: "portal-header-brand-copy" },
                React.createElement("span", { className: "portal-header-kicker", title: workspaceTitle }, workspaceTitle),
                authEnabled
                    ? React.createElement("div", { className: "portal-header-identity-stack" },
                        React.createElement("span", { className: "portal-header-name", title: name }, name),
                        email && email !== name
                            ? React.createElement("span", { className: "portal-header-email", title: email }, email)
                            : null)
                    : React.createElement("span", { className: "portal-header-identity is-muted" }, "Auth disabled"))),
        // Slot the workspace toolbar portals into when the rich UI is on, so
        // the app has ONE top bar instead of a header plus a button strip.
        // Always rendered (empty otherwise) so the portal target is stable.
        React.createElement("div", { className: "portal-header-slot", id: "ps-header-toolbar-slot" }),
        (() => {
            const metaNode = (versionLabel || statusText || buildStale)
                ? React.createElement("div", { className: "portal-header-meta" },
                    versionLabel
                        ? React.createElement("span", { className: "portal-header-version" }, versionLabel)
                        : null,
                    buildStale
                        ? React.createElement("button", {
                            type: "button",
                            className: "portal-header-refresh",
                            title: "A newer build is deployed — this tab is still running the one it loaded",
                            "aria-label": "New build — reload",
                            onClick: () => window.location.reload(),
                        },
                            React.createElement("span", { className: "portal-header-refresh__full" }, "↻ New build — reload"),
                            React.createElement("span", { className: "portal-header-refresh__compact", "aria-hidden": "true" }, "↻ Reload"))
                        : null,
                    // The header cuts a long status off; the tooltip shows all
                    // of it (a failed workspace change names its reason last).
                    statusText
                        ? React.createElement("span", { className: "portal-header-status", title: statusText }, statusText)
                        : null)
                : null;
            const signOutNode = authEnabled
                ? React.createElement(PortalHeaderIconButton, {
                    toolbar: Boolean(signOutSlot),
                    onClick: () => onSignOut().catch(() => {}),
                    title: "Sign out",
                    "aria-label": "Sign out",
                }, React.createElement("svg", { viewBox: "0 0 20 20", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
                    React.createElement("path", { d: "M12.5 3.5H5.5a1.5 1.5 0 0 0-1.5 1.5v10a1.5 1.5 0 0 0 1.5 1.5h7" }),
                    React.createElement("path", { d: "M13.5 6.8 16.7 10l-3.2 3.2M16.5 10H8" })))
                : null;
            if (metaSlot || signOutSlot) {
                return React.createElement(React.Fragment, null,
                    metaSlot && metaNode ? createPortal(metaNode, metaSlot) : null,
                    signOutSlot && signOutNode ? createPortal(signOutNode, signOutSlot) : null,
                    // Anything the slots could not take stays inline.
                    (!metaSlot && metaNode) || (!signOutSlot && signOutNode)
                        ? React.createElement("div", { className: "portal-header-user" },
                            !metaSlot ? metaNode : null,
                            !signOutSlot ? signOutNode : null)
                        : null);
            }
            return React.createElement("div", { className: "portal-header-user" }, metaNode,
                    React.createElement(PortalHeaderIconButton, { "data-mobile-settings": true,
                        title: adminUser ? "Admin Console" : "Settings", "aria-label": adminUser ? "Admin Console" : "Settings",
                        "aria-expanded": consoleOpen, onClick: () => {
                            if (consoleOpen) controller.closeAdminConsole();
                            else void controller.openAdminConsole();
                        } },
                        React.createElement(CogGlyph)),
                    signOutNode)
        })(),
    );
}

// On narrow screens the header can't fit the identity, version, and a
// transient status message on one line, so the status is lifted into its own
// dismissible row between the header and the toolbar (CSS hides this on
// desktop, where the header placement is fine).
function PortalMobileStatus({ statusText, onDismiss }) {
    if (!statusText) return null;
    return React.createElement("div", { className: "portal-mobile-status" },
        React.createElement("span", { className: "portal-mobile-status-text" }, statusText),
        React.createElement("button", {
            type: "button",
            className: "portal-mobile-status-dismiss",
            "aria-label": "Dismiss message",
            title: "Dismiss",
            onClick: onDismiss,
        }, "✕"));
}

/**
 * The bare strip that stands in for the portal header when a link asked for
 * `show_chrome=false`.
 *
 * It names the deployment through the SAME `getWorkspaceTitle` the real header
 * kicker uses, so the two can never disagree: a stock deployment reads
 * "PilotSwarm", and one whose plugin sets `portal.title` reads that instead.
 *
 * The restore control is deliberately recessed — near-invisible until hovered
 * or focused — because the whole point of this mode is that nothing competes
 * with the canvas. It stays a real <button> with a visible focus ring so
 * keyboard users can still reach it.
 */
function PortalChromelessStrip({ branding, onShowChrome, viewNavigation }) {
    return React.createElement("div", { className: "portal-chromeless-strip" },
        React.createElement("span", { className: "portal-chromeless-strip-label" },
            `${getWorkspaceTitle(branding)} · Live canvas`),
        React.createElement("div", { className: "portal-chromeless-strip-actions" },
        React.createElement(CompactViewNavigation, { navigation: viewNavigation }),
        React.createElement("button", {
            type: "button",
            className: "portal-chromeless-strip-restore",
            onClick: onShowChrome,
            title: "Show the header and workspace chrome",
        }, "Show chrome")));
}

function PortalWorkspace({ auth, portal, shellStyle }) {
    const transport = React.useMemo(() => new BrowserPortalTransport({
        getAccessToken: auth.getAccessToken,
        getResourceToken: auth.getResourceToken,
        onUnauthorized: auth.handleUnauthorized,
        onForbidden: auth.handleForbidden,
    }), [auth.getAccessToken, auth.getResourceToken, auth.handleForbidden, auth.handleUnauthorized]);
    const controller = React.useMemo(() => createWebPilotSwarmController({
        transport,
        mode: "remote",
        branding: {
            title: portal?.branding?.title || "PilotSwarm",
            splash: portal?.branding?.splash || "{bold}{cyan-fg}PilotSwarm{/cyan-fg}{/bold}",
            splashMobile: portal?.branding?.splashMobile || null,
        },
        // A layered deployment ships its own agent-authoring guide; the link
        // in the Add/Update package dialog follows it.
        docs: portal?.docs || null,
        // This controller only: panels mirror its waiting prompts.
        sentPrompts: createSentPromptStore(),
    }), [portal?.branding?.splash, portal?.branding?.splashMobile, portal?.branding?.title, portal?.docs, transport]);
    const moa = useMoa(controller);
    const [moaEverActive, setMoaEverActive] = React.useState(() => Boolean(moa.active));
    React.useEffect(() => {
        if (moa.active) setMoaEverActive(true);
    }, [moa.active]);
    // A workflow has no mobile zen (batch 6, f-02): opening one, from zen or otherwise, closes it, so the workflow shows in
    // the normal layout. It is not opened again afterwards.
    const closeMobileZenRef = React.useRef(moa.closeMobileZen);
    closeMobileZenRef.current = moa.closeMobileZen;
    React.useEffect(() => {
        if (!moa.mobileZen) return undefined;
        const check = state => {
            if (state?.sessions?.byId?.[state?.sessions?.activeSessionId]?.sessionKind === "workflow") closeMobileZenRef.current();
        };
        check(controller.getState());
        return controller.subscribe(check);
    }, [controller, moa.mobileZen]);
    const viewNavigation = useViewNavigation(controller, moa);
    const createPanelTransport = React.useCallback(() => new BrowserPortalTransport({
        getAccessToken: auth.getAccessToken, getResourceToken: auth.getResourceToken,
        onUnauthorized: auth.handleUnauthorized,
    }), [auth.getAccessToken, auth.getResourceToken, auth.handleUnauthorized]);
    const { text: statusText, seq: statusSeq } = usePortalControllerStatus(controller);
    const themeIcon = useThemeIcon(controller);
    // Routine confirmations ("Steer accepted", "Copied...", "Cancelled...", etc.)
    // auto-dismiss after 3.2s so mobile users never have to tap ✕ to reclaim space,
    // while errors/refusals/connection warnings stay sticky until dismissed or cleared.
    const statusKey = statusText ? `${statusSeq}:${statusText}` : "";
    const [dismissedStatusKey, setDismissedStatusKey] = React.useState("");
    const mobileStatusText = statusText && statusKey !== dismissedStatusKey ? statusText : "";
    React.useEffect(() => {
        if (!mobileStatusText || isStickyPortalStatus(mobileStatusText)) return undefined;
        // The page moves up when the notice goes: never while a finger or a button is down.
        let timer = 0;
        const hold = () => clearTimeout(timer);
        const restart = () => {
            hold();
            timer = setTimeout(() => setDismissedStatusKey(statusKey), EPHEMERAL_MOBILE_STATUS_MS);
        };
        // A scroll by touch ends the pointer early, so the end of a touch counts and not pointercancel.
        const ends = ["pointerup", "touchend", "touchcancel"];
        restart();
        window.addEventListener("pointerdown", hold, { capture: true, passive: true });
        for (const type of ends) window.addEventListener(type, restart, { capture: true, passive: true });
        return () => {
            hold();
            window.removeEventListener("pointerdown", hold, { capture: true });
            for (const type of ends) window.removeEventListener(type, restart, { capture: true });
        };
    }, [mobileStatusText, statusKey]);
    const deepLinkTarget = React.useMemo(() => consumeDeepLinkTarget(), []);
    const initialSessionId = deepLinkTarget?.sessionId || null;
    // State rather than a bare read of the target, so "Show chrome" can put the
    // header back without a reload (which would re-consume nothing — the deep
    // link is consumed once per page load — and lose the open canvas).
    const [chromeHidden, setChromeHidden] = React.useState(() => Boolean(deepLinkTarget?.hideChrome));

    React.useEffect(() => {
        let active = true;
        let startupRetry;
        const start = () => controller.start({ initialSessionId })
            .then(() => {
                // An artifact deep link opens the chat AND the artifact, side by
                // side — the transcript is the context that makes the artifact
                // mean something, so landing on the file alone loses half of
                // what was shared. Runs AFTER start() so the session is loaded
                // and its artifact list is reachable.
                //
                // A phone has no room for both and gets the full-viewport
                // overlay instead.
                if (!active || !initialSessionId) return null;
                // ?view=canvas: land with the canvas up. Desktop flips the
                // right column; the phone follows the flip tick into its
                // canvas tab (the same path an agent-driven flip takes).
                if (deepLinkTarget?.canvas) {
                    controller.dispatch({
                        type: "canvas/flip",
                        sessionId: initialSessionId,
                        // Undefined/invalid falls back to slot 1 inside the
                        // reducer, which is the behavior every link had before
                        // this value was read at all.
                        slot: deepLinkTarget?.slot ?? undefined,
                    });
                    if (deepLinkTarget?.max) {
                        controller.dispatch({ type: "ui/canvasMaximized", on: true });
                    }
                    return null;
                }
                if (!deepLinkTarget?.artifact) return null;
                const isPhone = matchesMobileViewport();
                return controller.revealArtifact(initialSessionId, deepLinkTarget.artifact, isPhone
                    ? { fullscreen: true }
                    : { pane: true }).catch(() => null);
            })
            .catch((error) => {
                if (!active) return;
                // A rejected bootstrap leaves no running controller to resume.
                if (error.code === "SIGN_IN_NETWORK") {
                    startupRetry = setTimeout(start, 4000);
                    return;
                }
                if (auth.provider === "entra" && (error.status === 401 || error.code === "SIGN_IN_TIMEOUT")) {
                    auth.handleUnauthorized(start);
                    return;
                }
                controller.dispatch({
                    type: "connection/error",
                    error: error?.message || String(error),
                    statusText: `Startup failed: ${error?.message || String(error)}`,
                });
            });
        const landing = start();
        // The view history records a deep link's view once it has landed:
        // the session, and its artifact or canvas when the link names one.
        if (initialSessionId) controller.deepLinkLanding = landing.then(() => true, () => false);
        return () => {
            active = false;
            clearTimeout(startupRetry);
            if (controller.deepLinkLanding) delete controller.deepLinkLanding;
            controller.stop().catch(() => {});
            transport.stop().catch(() => {});
        };
    }, [auth.provider, auth.handleUnauthorized, controller, deepLinkTarget, initialSessionId, transport]);

    return React.createElement("div", { className: `portal-app-shell${chromeHidden ? " is-chromeless" : ""}${moa.zen || moa.mobileZen || (moa.active && !moa.desktop) ? " is-moa-zen" : ""}`, style: shellStyle },
        auth.needsSignIn ? React.createElement(SignInAgainBar, { auth }) : null,
        // The dev-auth banner survives chrome hiding on purpose: it warns that
        // the deployment is running an auth mode with no real identity behind
        // it, and a cosmetic display option is not a reason to suppress a
        // security notice.
        auth.provider === "dev"
            ? React.createElement("div", { className: "portal-dev-banner is-fixed" },
                `${auth.config?.banner || "DEV AUTH — not for production"} · signed in as ${auth.account?.name || "?"}`)
            : null,
        chromeHidden
            ? React.createElement(PortalChromelessStrip, {
                branding: portal?.branding,
                viewNavigation: moa.desktop ? viewNavigation : null,
                onShowChrome: () => {
                    setChromeHidden(false);
                    // Keep the address bar honest: a reload, or the URL copied
                    // out of the bar and passed on, must reproduce the view the
                    // person is actually looking at — not the one they left.
                    // Redirect sign-in returns to a bare URL, so hand the
                    // consumed target back to the writer to restore the link's
                    // session/view/slot fields as well as the chrome flag.
                    writeShowChromeParam(true, deepLinkTarget);
                },
            })
            : null,
        // Keep the real header mounted while chromeless. The desktop toolbar
        // discovers its portal target only after mount; removing the target on
        // a chromeless landing made "Show chrome" restore an empty header and
        // leave the toolbar stranded as a second inline row. CSS removes this
        // mounted header from layout, focus order and the accessibility tree.
        React.createElement(PortalHeader, {
            controller,
            account: auth.account,
            authEnabled: auth.authEnabled,
            isAdmin: auth.authorization?.role === "admin",
            branding: portal?.branding,
            onSignOut: auth.signOut,
            versionLabel: PILOTSWARM_PORTAL_VERSION_LABEL,
            statusText,
            themeIcon,
        }),
        chromeHidden
            ? null
            : React.createElement(PortalMobileStatus, {
                statusText: mobileStatusText,
                onDismiss: () => setDismissedStatusKey(statusKey),
            }),
        React.createElement("main", { className: "portal-main" },
            React.createElement(PilotSwarmWebApp, {
                controller,
                suspended: moa.active || moa.mobileZen,
                moa,
                viewNavigation,
                portalIdentity: {
                    workspaceTitle: getWorkspaceTitle(portal?.branding),
                    authEnabled: Boolean(auth.authEnabled),
                    baseName: auth.account?.name || auth.account?.username || "Signed in",
                    email: auth.account?.username || auth.account?.idTokenClaims?.preferred_username || "",
                    isAdmin: Boolean(auth.authorization?.role === "admin"),
                    versionLabel: PILOTSWARM_PORTAL_VERSION_LABEL,
                },
            }),
            moa.mobileZen
                ? React.createElement(
                    LazySurfaceErrorBoundary,
                    { label: "Zen view" },
                    React.createElement(React.Suspense, { fallback: null }, React.createElement(LazyMobileZen, { controller, onClose: moa.closeMobileZen, drafts: moa.zenDrafts, createTransport: createPanelTransport })),
                )
                : null,
            moa.loaded && (moa.desktop || moa.active || moaEverActive)
                ? React.createElement(
                    LazySurfaceErrorBoundary,
                    { label: "Master of Agents" },
                    React.createElement(React.Suspense, { fallback: null }, React.createElement(LazyMoaWorkspace, { controller, moa, viewNavigation, visible: moa.active, createTransport: createPanelTransport })),
                )
                : null),
    );
}

/**
 * The "anyone with link" landing: a full-viewport, read-only canvas viewer.
 * No portal identity, no workspace — the token in the URL is the whole
 * capability, honored by exactly two doors (the share doc/live routes and
 * the share-scoped WebSocket). Steering is impossible by construction:
 * this page holds no authenticated write path at all, and canvas-action
 * postMessages from the page are simply dropped here.
 */
function CanvasShareView({ token }) {
    const [doc, setDoc] = React.useState(null);          // { url, docRev }
    const [status, setStatus] = React.useState("loading"); // loading | live | gone
    const iframeRef = React.useRef(null);
    const mirrorRef = React.useRef({ seq: 0, payload: null });
    const docRevRef = React.useRef(0);

    const postState = React.useCallback((patch) => {
        const frame = iframeRef.current;
        const m = mirrorRef.current;
        if (!frame?.contentWindow || m.payload === null) return;
        try {
            frame.contentWindow.postMessage({ type: "canvas-data", data: m.payload, dataRev: m.seq }, "*");
            if (patch) {
                frame.contentWindow.postMessage({ type: "canvas-patch", patch, dataRev: m.seq }, "*");
            }
        } catch { /* frame mid-load */ }
    }, []);

    const refetchLive = React.useCallback(async () => {
        const response = await fetch(`/api/canvas-share/live?t=${encodeURIComponent(token)}`);
        if (!response.ok) throw new Error("gone");
        const state = await response.json();
        const live = state?.live;
        if (live && typeof live === "object") {
            mirrorRef.current = { seq: Number(live.seq) || 0, payload: live.payload ?? {} };
            postState();
            return Number(live.docRev) || 0;
        }
        return 0;
    }, [token, postState]);

    const refetchDoc = React.useCallback(async () => {
        const response = await fetch(`/api/canvas-share/doc?t=${encodeURIComponent(token)}`);
        if (!response.ok) throw new Error("gone");
        const html = await response.text();
        const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
        setDoc((old) => {
            if (old?.url) window.setTimeout(() => URL.revokeObjectURL(old.url), 1000);
            return { url };
        });
    }, [token]);

    React.useEffect(() => {
        let active = true;
        (async () => {
            try {
                docRevRef.current = await refetchLive();
                await refetchDoc();
                if (active) setStatus("live");
            } catch {
                if (active) setStatus("gone");
            }
        })();
        return () => { active = false; };
    }, [refetchLive, refetchDoc]);

    // The live feed: a share-scoped WebSocket. Contiguous patches merge
    // locally; anything else (gap, pointer-only ping, redraw) refetches the
    // row/doc — the same discipline as the workspace mirror, in miniature.
    React.useEffect(() => {
        if (status !== "live") return undefined;
        let socket = null;
        let closed = false;
        let retryMs = 1000;
        const connect = () => {
            if (closed) return;
            const wsUrl = `${window.location.origin.replace(/^http/, "ws")}/api/v1/ws?canvasShare=${encodeURIComponent(token)}`;
            socket = new WebSocket(wsUrl);
            socket.addEventListener("open", () => {
                retryMs = 1000;
                socket.send(JSON.stringify({ type: "subscribeCanvas" }));
            });
            socket.addEventListener("message", (event) => {
                let message;
                try { message = JSON.parse(String(event.data || "")); } catch { return; }
                if (message.type !== "canvasLive") return;
                if (message.kind === "doc") {
                    refetchDoc().then(() => refetchLive()).catch(() => setStatus("gone"));
                    return;
                }
                if (message.kind === "kv") {
                    const frame = iframeRef.current;
                    const deliver = (entry) => {
                        try { frame?.contentWindow?.postMessage({ type: "canvas-kv-change", key: message.key, rev: message.rev, op: message.op, ...(entry ? { v: entry.v, by: entry.by, at: entry.at } : {}) }, "*"); } catch { /* frame mid-load */ }
                    };
                    if (message.op === "delete") { deliver(null); return; }
                    if (message.value && typeof message.value === "object") { deliver({ v: message.value.v, by: message.value.by, at: message.value.at }); return; }
                    fetch(`/api/canvas-share/kv?t=${encodeURIComponent(token)}&key=${encodeURIComponent(message.key)}`)
                        .then((r) => (r.ok ? r.json() : null))
                        .then((read) => deliver(read?.entries?.[0] ?? null))
                        .catch(() => { /* the page's next list catches up */ });
                    return;
                }
                const m = mirrorRef.current;
                const seq = Number(message.seq);
                if (message.patch && m.payload !== null && seq === m.seq + 1) {
                    mirrorRef.current = { seq, payload: jsonMergePatch(m.payload, message.patch) };
                    postState(message.patch);
                } else if (!Number.isFinite(seq) || seq !== m.seq) {
                    refetchLive().catch(() => { /* next ping retries */ });
                }
            });
            socket.addEventListener("close", () => {
                if (closed) return;
                window.setTimeout(connect, retryMs);
                retryMs = Math.min(retryMs * 2, 15_000);
            });
        };
        connect();
        return () => {
            closed = true;
            try { socket?.close(); } catch { /* going away */ }
        };
    }, [status, token, refetchDoc, refetchLive, postState]);

    // The KV bridge through the link door — READ ONLY (a read/write link is
    // phase 4). The page asks (`canvas-kv` ready/get/list); writes are
    // refused here so the page can lock its UI honestly. Live changes reach
    // the page as `canvas-kv-change` off the same share socket.
    React.useEffect(() => {
        if (status !== "live") return undefined;
        const post = (message) => {
            try { iframeRef.current?.contentWindow?.postMessage(message, "*"); } catch { /* frame mid-load */ }
        };
        const onMessage = (event) => {
            const frame = iframeRef.current;
            if (!frame || !event.source || event.source !== frame.contentWindow) return;
            const payload = event.data;
            if (!payload || typeof payload !== "object" || payload.type !== "canvas-kv") return;
            const id = payload.id;
            const op = String(payload.op || "");
            if (op === "put" || op === "delete") {
                post({ type: "canvas-kv-result", id, ok: false, code: "FORBIDDEN", error: "this link is view-only" });
                return;
            }
            const q = new URLSearchParams({ t: token });
            if (op === "get" && payload.key) q.set("key", String(payload.key));
            if ((op === "list" || op === "ready") && payload.prefix) q.set("prefix", String(payload.prefix));
            if (payload.after) q.set("after", String(payload.after));
            if (payload.limit) q.set("limit", String(payload.limit));
            fetch(`/api/canvas-share/kv?${q.toString()}`)
                .then((r) => (r.ok ? r.json() : Promise.reject(new Error("gone"))))
                .then((read) => {
                    if (op === "get") {
                        post({ type: "canvas-kv-result", id, ok: true, entry: read?.entries?.[0] ?? null });
                        return;
                    }
                    post({
                        type: op === "ready" ? "canvas-kv-ready" : "canvas-kv-result",
                        id, ok: true,
                        entries: read?.entries ?? [], nextAfter: read?.nextAfter ?? null,
                        me: read?.me ?? null, canWrite: false, policy: read?.policy ?? "owner",
                    });
                })
                .catch(() => post({ type: "canvas-kv-result", id, ok: false, code: "UNAVAILABLE", error: "the canvas KV store is not available" }));
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, [status, token]);

    if (status === "gone") {
        return React.createElement("div", { className: "ps-share-view ps-share-view-gone" },
            React.createElement("p", null, "This canvas link is no longer valid."),
            React.createElement("p", { className: "ps-share-view-sub" }, "The owner may have reset or removed it."));
    }
    return React.createElement("div", { className: "ps-share-view" },
        React.createElement("div", { className: "ps-share-view-strip" },
            React.createElement("span", null, "Shared canvas — live, view only")),
        doc
            ? React.createElement("iframe", {
                ref: iframeRef,
                className: "ps-share-view-frame",
                src: doc.url,
                sandbox: "allow-scripts",
                title: "Shared canvas",
                onLoad: () => postState(),
            })
            : React.createElement("div", { className: "ps-share-view-loading" }, "Loading canvas..."));
}

export default function App() {
    const publicConfig = usePortalPublicConfig();
    const canvasShareToken = React.useMemo(() => {
        if (typeof window === "undefined" || !window.location) return null;
        return new URLSearchParams(window.location.search).get("canvasShare");
    }, []);
    const auth = usePortalAuth(publicConfig.loading || publicConfig.error || canvasShareToken ? null : publicConfig.config?.auth);
    const appViewport = useVisualViewportHeight();

    // Stash only while the sign-in gate is up — a signed-in load consumes the
    // URL param directly, and stashing then would leave a stale id behind.
    const showSignInGate = !publicConfig.loading && !auth.loading && !auth.signedIn;
    React.useEffect(() => {
        if (showSignInGate) { stashDeepLinkTarget(); }
    }, [showSignInGate]);
    const shellStyle = appViewport
        ? { "--ps-app-height": `${appViewport.height}px`, "--ps-app-top": `${appViewport.top}px` }
        : undefined;
    const prevAppViewportRef = React.useRef(appViewport);
    React.useEffect(() => attachComposerCompositionTracker(), []);
    // Mirror visual-viewport variables onto :root so overlays portalled to
    // document.body track the same visible rectangle as .portal-app-shell.
    React.useLayoutEffect(() => {
        if (typeof document === "undefined") return undefined;
        const rootStyle = document.documentElement.style;
        if (appViewport) {
            rootStyle.setProperty("--ps-app-height", `${appViewport.height}px`);
            rootStyle.setProperty("--ps-app-top", `${appViewport.top}px`);
        } else {
            rootStyle.removeProperty("--ps-app-height");
            rootStyle.removeProperty("--ps-app-top");
        }
        const prev = prevAppViewportRef.current;
        const changed = Boolean(appViewport && prev && (prev.height !== appViewport.height || prev.top !== appViewport.top));
        prevAppViewportRef.current = appViewport;
        let resyncFrame = 0;
        let settleTimer = 0;
        if (changed && appViewport.unscaled && matchesMobileViewport()) {
            if (typeof requestAnimationFrame === "function") {
                resyncFrame = requestAnimationFrame(() => {
                    resyncFrame = 0;
                    requestComposerCaretResync(document.activeElement);
                });
            } else {
                requestComposerCaretResync(document.activeElement);
            }
            settleTimer = setTimeout(() => {
                settleTimer = 0;
                requestComposerCaretResync(document.activeElement);
            }, 120);
        }
        return () => {
            if (resyncFrame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(resyncFrame);
            if (settleTimer) clearTimeout(settleTimer);
            rootStyle.removeProperty("--ps-app-height");
            rootStyle.removeProperty("--ps-app-top");
        };
    }, [appViewport]);

    // "Anyone with link": the token IS the identity. Render the read-only
    // viewer with none of the auth gating — a bearer needs no account, and
    // showing them a sign-in screen would be wrong twice over.
    // Multi-origin link generation: hand the configured entry points to the
    // link builders as soon as the portal config lands.
    React.useEffect(() => {
        setPortalLinkOrigins(publicConfig.config?.portal?.linkOrigins || []);
    }, [publicConfig.config?.portal?.linkOrigins]);

    if (canvasShareToken) {
        return React.createElement(CanvasShareView, { token: canvasShareToken });
    }

    if (publicConfig.loading || auth.loading) {
        return React.createElement(PortalLoadingScreen, {
            branding: publicConfig.config?.portal?.branding,
            ui: publicConfig.config?.portal?.ui,
            shellStyle,
            error: publicConfig.error,
        });
    }
    if (publicConfig.error) {
        return React.createElement(PortalLoadingScreen, {
            branding: publicConfig.config?.portal?.branding,
            ui: publicConfig.config?.portal?.ui,
            shellStyle,
            error: publicConfig.error,
        });
    }
    if (!auth.signedIn) {
        return React.createElement(PortalSignedOut, {
            branding: publicConfig.config?.portal?.branding,
            authUi: publicConfig.config?.portal?.auth,
            authConfig: publicConfig.config?.auth,
            error: auth.error,
            onSignIn: auth.signIn,
            shellStyle,
        });
    }
    if (auth.forbidden) {
        return React.createElement(PortalForbidden, {
            branding: publicConfig.config?.portal?.branding,
            authUi: publicConfig.config?.portal?.auth,
            authConfig: publicConfig.config?.auth,
            error: auth.error,
            onSignOut: auth.signOut,
            shellStyle,
        });
    }
    return React.createElement(PortalWorkspace, {
        auth,
        portal: publicConfig.config?.portal,
        shellStyle,
    });
}
