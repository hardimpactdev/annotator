#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(rootDir, "..", "..");
const distDir = join(rootDir, "dist");
const buildTmpDir = join(distDir, ".build");
const extensionDistDir = join(distDir, "extension");
const companionDistDir = join(distDir, "companion");

const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
const version = pkg.version;
const packageName = `annotator-chrome-v${version}`;
const packagesDir = join(distDir, "packages");
const packageDir = join(packagesDir, packageName);
const packageZip = join(packagesDir, `${packageName}.zip`);

const sharedWebAnchor = join(repoRoot, "packages", "annotator", "dist", "web-anchor.js");
if (!existsSync(sharedWebAnchor)) {
    throw new Error(
        `Missing shared @nckrtl/annotator web-anchor build at ${sharedWebAnchor}. Run "bun run --cwd packages/annotator build" first.`,
    );
}

function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
        crc ^= buf[i];
        for (let b = 0; b < 8; b += 1) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a crisp minimal monochrome Annotator pin/crosshair PNG icon
 * without external image tooling.
 */
function renderIconPng(size) {
    const raw = Buffer.alloc((size * 4 + 1) * size);
    const center = (size - 1) / 2;
    const outerRadius = size * 0.44;
    const innerRadius = size * 0.16;
    const stroke = Math.max(1.2, size * 0.085);

    for (let y = 0; y < size; y += 1) {
        const rowOffset = y * (size * 4 + 1);
        raw[rowOffset] = 0;
        for (let x = 0; x < size; x += 1) {
            const dx = x - center;
            const dy = y - center;
            const dist = Math.hypot(dx, dy);
            const inRoundedSquare =
                Math.abs(dx) <= outerRadius &&
                Math.abs(dy) <= outerRadius &&
                (Math.abs(dx) <= outerRadius * 0.72 ||
                    Math.abs(dy) <= outerRadius * 0.72 ||
                    Math.hypot(
                        Math.abs(dx) - outerRadius * 0.72,
                        Math.abs(dy) - outerRadius * 0.72,
                    ) <=
                        outerRadius * 0.28);

            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;

            if (inRoundedSquare) {
                // Dark neutral rounded tile with crisp white pin dot and ring.
                r = 24;
                g = 24;
                b = 27;
                a = 255;

                const onRing = Math.abs(dist - size * 0.25) <= stroke * 0.6;
                const onDot = dist <= innerRadius * 0.65;
                if (onRing || onDot) {
                    r = 250;
                    g = 250;
                    b = 250;
                }
            }

            const idx = rowOffset + 1 + x * 4;
            raw[idx] = r;
            raw[idx + 1] = g;
            raw[idx + 2] = b;
            raw[idx + 3] = a;
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", deflateSync(raw, { level: 9 })),
        pngChunk("IEND", Buffer.alloc(0)),
    ]);
}

function runBunBuild(args) {
    execFileSync("bun", ["build", ...args], {
        cwd: rootDir,
        stdio: "inherit",
    });
}

function collectChecksums(dir, baseDir = dir, out = {}) {
    for (const entry of readdirSync(dir).sort()) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
            collectChecksums(full, baseDir, out);
        } else if (st.isFile()) {
            const rel = relative(baseDir, full);
            const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
            out[rel] = hash;
        }
    }
    return out;
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(buildTmpDir, { recursive: true });
mkdirSync(extensionDistDir, { recursive: true });
mkdirSync(companionDistDir, { recursive: true });

// 1. Bundle pure-DOM probe (importing @nckrtl/annotator/web-anchor) and wrap it inside
// a single self-contained function with ZERO outer-scope references for executeScript.
const probeEsmPath = join(buildTmpDir, "probe-esm.js");
runBunBuild([
    "src/extension/probe-entry.ts",
    "--outfile",
    probeEsmPath,
    "--target=browser",
    "--format=esm",
    "--minify",
]);
let probeBody = readFileSync(probeEsmPath, "utf8").trim();
const exportMatch =
    probeBody.match(/export\s*\{\s*([A-Za-z0-9_$]+)\s+as\s+probeDocument\s*\}\s*;?\s*$/) ??
    probeBody.match(/export\s*\{\s*(probeDocument)\s*\}\s*;?\s*$/);
if (!exportMatch) {
    throw new Error("Could not locate probeDocument export in bundled probe-esm.js");
}
const exportedFnName = exportMatch[1];
probeBody = probeBody.slice(0, exportMatch.index).trim();

const generatedRunnerPath = join(buildTmpDir, "probe-runner.js");
const generatedRunnerSource = `export function runDomHitTest(input) {\n"use strict";\n${probeBody}\nreturn ${exportedFnName}(input);\n}\n`;
writeFileSync(generatedRunnerPath, generatedRunnerSource, "utf8");

// Sanity-check that runDomHitTest is 100% self-contained (valid JS function with zero free imports).
new Function(`return (${generatedRunnerSource.replace(/^export\s+/, "")})`);

// 2. Build background.js pointing directly to our self-contained probe-runner.
const tmpBgPath = join(buildTmpDir, "background-entry.ts");
const rewrittenBg = readFileSync(join(rootDir, "src/extension/background.ts"), "utf8")
    .replace('from "./probe-runner"', `from ${JSON.stringify(generatedRunnerPath)}`)
    .replaceAll(
        'from "../shared/protocol"',
        `from ${JSON.stringify(join(rootDir, "src/shared/protocol.ts"))}`,
    )
    .replaceAll(
        'from "../shared/sanitize"',
        `from ${JSON.stringify(join(rootDir, "src/shared/sanitize.ts"))}`,
    )
    .replaceAll(
        'from "../shared/viewport"',
        `from ${JSON.stringify(join(rootDir, "src/shared/viewport.ts"))}`,
    )
    .replaceAll(
        'from "../shared/window-selection"',
        `from ${JSON.stringify(join(rootDir, "src/shared/window-selection.ts"))}`,
    );
writeFileSync(tmpBgPath, rewrittenBg, "utf8");

runBunBuild([
    tmpBgPath,
    "--outfile",
    join(extensionDistDir, "background.js"),
    "--target=browser",
    "--format=esm",
]);

// 3. Build popup.js.
runBunBuild([
    "src/extension/popup.ts",
    "--outfile",
    join(extensionDistDir, "popup.js"),
    "--target=browser",
    "--format=esm",
]);

// 4. Copy static extension assets, sync version, and generate crisp PNG icons.
const iconsDir = join(extensionDistDir, "icons");
mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
    writeFileSync(join(iconsDir, `icon-${size}.png`), renderIconPng(size));
}

const manifest = JSON.parse(readFileSync(join(rootDir, "extension/manifest.json"), "utf8"));
manifest.version = version;
manifest.icons = {
    "16": "icons/icon-16.png",
    "32": "icons/icon-32.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png",
};
manifest.action.default_icon = {
    "16": "icons/icon-16.png",
    "32": "icons/icon-32.png",
};
writeFileSync(join(extensionDistDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
cpSync(join(rootDir, "extension/popup.html"), join(extensionDistDir, "popup.html"));
cpSync(join(rootDir, "extension/popup.css"), join(extensionDistDir, "popup.css"));

// 5. Build standalone Node >=22 companion host & CLI (zero runtime node_modules needed).
runBunBuild([
    "src/companion/host.ts",
    "--outfile",
    join(companionDistDir, "host.mjs"),
    "--target=node",
    "--format=esm",
]);
runBunBuild([
    "src/companion/cli.ts",
    "--outfile",
    join(companionDistDir, "cli.mjs"),
    "--target=node",
    "--format=esm",
]);

// Also export self-contained probe function for unit tests.
cpSync(generatedRunnerPath, join(distDir, "probe-runner.mjs"));
rmSync(buildTmpDir, { recursive: true, force: true });

// 6. Assemble versioned package directory & zip archive.
mkdirSync(packageDir, { recursive: true });
cpSync(extensionDistDir, join(packageDir, "extension"), { recursive: true });
cpSync(companionDistDir, join(packageDir, "companion"), { recursive: true });
cpSync(join(repoRoot, "LICENSE"), join(packageDir, "LICENSE"));
if (existsSync(join(rootDir, "README.md"))) {
    cpSync(join(rootDir, "README.md"), join(packageDir, "README.md"));
}

const packagedInstall = `#!/usr/bin/env bash
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
exec node "$dir/companion/cli.mjs" install --source-dir "$dir" "$@"
`;
const packagedUninstall = `#!/usr/bin/env bash
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
exec node "$dir/companion/cli.mjs" uninstall "$@"
`;
writeFileSync(join(packageDir, "install.sh"), packagedInstall, { mode: 0o755 });
chmodSync(join(packageDir, "install.sh"), 0o755);
writeFileSync(join(packageDir, "uninstall.sh"), packagedUninstall, { mode: 0o755 });
chmodSync(join(packageDir, "uninstall.sh"), 0o755);

const meta = {
    name: "annotator-chrome",
    version,
    nativeHostName: "com.nckrtl.annotator.chrome",
    files: collectChecksums(packageDir),
};
writeFileSync(join(packageDir, "package-meta.json"), `${JSON.stringify(meta, null, 2)}\n`);

try {
    execFileSync("/usr/bin/zip", ["-rq", packageZip, packageName], { cwd: packagesDir });
} catch {
    // zip is optional on minimal environments; directory package is always created.
}

console.log(`Built extension:  ${extensionDistDir}`);
console.log(`Built companion:  ${companionDistDir}`);
console.log(`Versioned package: ${packageDir}`);
if (existsSync(packageZip)) {
    console.log(`Versioned archive: ${packageZip}`);
}
