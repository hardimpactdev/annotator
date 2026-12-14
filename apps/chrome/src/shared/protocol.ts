import type { WebAnchor } from "@nckrtl/annotator/web-anchor";
import type { Rect } from "./sanitize";

export const NATIVE_HOST_NAME = "com.nckrtl.annotator.chrome";
export const PROTOCOL_VERSION = 1;
export const MAX_NATIVE_MESSAGE_BYTES = 64 * 1024;
export const SURFACE_ID_PREFIX = "chrome-";

export type CaptureWindowHint = {
    windowId?: number;
    frame: Rect;
    focused?: boolean;
};

export type SurfaceStateDescriptor = {
    surfaceId: string;
    generation: number;
    documentGeneration: number;
    chromeWindowId: number;
    tabId: number;
    origin: string;
    pathname: string;
    documentUrl: string;
    label: string;
    windowBounds: Rect;
    frame: Rect;
    zoom: number;
};

/**
 * SurfaceHit payload returned over the Annotator v2 surface hit-test contract.
 * Intentionally omits `html` so no raw page HTML ever leaves Chrome.
 */
export type ChromeSurfaceHit = {
    tag: string;
    selector?: string;
    elementPath?: string;
    id?: string;
    classes?: string[];
    text?: string;
    a11yId?: string;
    documentUrl: string;
    webAnchor?: WebAnchor;
    frame: Rect;
    frameCoordinateSpace: "surface";
    sessionId?: string;
    generation?: number;
    documentGeneration?: number;
    surfaceKind: "browser";
};

export type HitFailureReason =
    | "stale"
    | "ambiguous_viewport"
    | "miss"
    | "unauthorized"
    | "unsupported"
    | "error";

export type ExtensionToCompanionMessage =
    | {
          type: "hello";
          version: 1;
          extensionVersion: string;
      }
    | {
          type: "capture_activated";
          requestId: string;
          captureId: string;
          active: true;
          surface: SurfaceStateDescriptor;
          matchedWindowId?: number;
      }
    | {
          type: "capture_activated";
          requestId: string;
          captureId: string;
          active: false;
          reason: string;
      }
    | {
          type: "surface_update";
          active: false;
          captureId?: string;
          reason: string;
      }
    | {
          type: "hit_test_response";
          requestId: string;
          ok: true;
          hit: ChromeSurfaceHit;
      }
    | {
          type: "hit_test_response";
          requestId: string;
          ok: false;
          reason: HitFailureReason;
      }
    | {
          type: "pong";
          ts: number;
      };

export type CompanionToExtensionMessage =
    | {
          type: "ready";
          version: 1;
          sessionId: string;
          chromePid: number;
      }
    | {
          type: "capture_activate";
          requestId: string;
          captureId: string;
          targetWindows?: CaptureWindowHint[];
      }
    | {
          type: "capture_deactivate";
          captureId: string;
          reason: string;
      }
    | {
          type: "hit_test_request";
          requestId: string;
          captureId: string;
          surfaceId: string;
          generation: number;
          localX: number;
          localY: number;
          screenX: number;
          screenY: number;
      }
    | {
          type: "ping";
          ts: number;
      };

export type ProbeInput =
    | {
          mode: "measure";
          expectedOrigin: string;
          zoom: number;
          windowBounds?: Rect;
      }
    | {
          mode: "hit";
          expectedOrigin: string;
          expectedPathname: string;
          zoom: number;
          localX: number;
          localY: number;
          windowBounds?: Rect;
          expectedFrame?: Rect;
          documentGeneration: number;
      };

export type ProbeResult =
    | {
          ok: true;
          kind: "measure";
          origin: string;
          pathname: string;
          documentUrl: string;
          viewportFrame: Rect;
          windowBounds: Rect;
          innerWidth: number;
          innerHeight: number;
          visualViewportScale: number;
          chromeTop: number;
          zoom: number;
      }
    | {
          ok: true;
          kind: "hit";
          hit: ChromeSurfaceHit;
      }
    | {
          ok: false;
          reason: HitFailureReason;
          detail?: string;
          viewportFrame?: Rect;
      };
