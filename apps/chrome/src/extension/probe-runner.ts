import type { ProbeInput, ProbeResult } from "../shared/protocol";
import { probeDocument } from "./probe-entry";

/**
 * Replaced at build time by scripts/build.mjs with a self-contained function
 * bundling probe-entry.ts and @nckrtl/annotator/web-anchor (zero outer-scope
 * references), so chrome.scripting.executeScript runs in a single isolated call.
 */
export function runDomHitTest(input: ProbeInput): ProbeResult {
    return probeDocument(input);
}
