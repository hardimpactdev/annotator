import { execFile } from "node:child_process";
import type { Rect } from "../shared/sanitize";

const JXA_WINDOW_LOOKUP = `
function run(argv) {
  ObjC.import("CoreGraphics");
  var pid = Number(argv[0]);
  var tx = Number(argv[1]), ty = Number(argv[2]), tw = Number(argv[3]), th = Number(argv[4]);
  if (!pid || !isFinite(tx) || !isFinite(ty) || !isFinite(tw) || !isFinite(th)) return "";
  var ref = $.CGWindowListCopyWindowInfo(1 | 16, 0);
  if (!ref) return "";
  var list = ObjC.deepUnwrap(ObjC.castRefToObject(ref)) || [];
  var best = null;
  var bestScore = Infinity;
  for (var i = 0; i < list.length; i++) {
    var w = list[i];
    if (!w || w.kCGWindowOwnerPID !== pid) continue;
    var layer = w.kCGWindowLayer;
    if (typeof layer !== "number" || layer < 0 || layer >= 20) continue;
    if (typeof w.kCGWindowAlpha === "number" && w.kCGWindowAlpha <= 0) continue;
    var b = w.kCGWindowBounds;
    if (!b) continue;
    var dx = Math.abs((b.X || 0) - tx);
    var dy = Math.abs((b.Y || 0) - ty);
    var dw = Math.abs((b.Width || 0) - tw);
    var dh = Math.abs((b.Height || 0) - th);
    if (dx <= 6 && dy <= 6 && dw <= 6 && dh <= 6) {
      var score = dx + dy + dw + dh;
      if (score < bestScore) {
        bestScore = score;
        best = w.kCGWindowNumber;
        if (score === 0) break;
      }
    }
  }
  return best ? String(best) : "";
}
`;

export type WindowIdResolver = (chromePid: number, bounds: Rect) => Promise<number | undefined>;

/**
 * Resolves the topmost CoreGraphics CGWindowID for `chromePid` matching `bounds`.
 * Reads only PID, layer, alpha, bounds, and window number (never window titles).
 * Returns undefined cleanly outside macOS or when headless/unavailable.
 */
export const resolveChromeWindowId: WindowIdResolver = async (chromePid, bounds) => {
    if (process.platform !== "darwin") return undefined;
    if (process.env.ANNOTATOR_DISABLE_CGWINDOW_LOOKUP === "1") return undefined;
    if (!Number.isInteger(chromePid) || chromePid <= 0) return undefined;

    return await new Promise<number | undefined>((resolve) => {
        execFile(
            "/usr/bin/osascript",
            [
                "-l",
                "JavaScript",
                "-e",
                JXA_WINDOW_LOOKUP,
                "--",
                String(chromePid),
                String(bounds.x),
                String(bounds.y),
                String(bounds.width),
                String(bounds.height),
            ],
            { timeout: 500, maxBuffer: 4096 },
            (error, stdout) => {
                if (error) {
                    resolve(undefined);
                    return;
                }
                const parsed = Number.parseInt(stdout.trim(), 10);
                resolve(Number.isInteger(parsed) && parsed > 0 ? parsed : undefined);
            },
        );
    });
};
