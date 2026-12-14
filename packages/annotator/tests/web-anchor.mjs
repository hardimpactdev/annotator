import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const fixtures = JSON.parse(await readFile(new URL("web-anchors.json", import.meta.url), "utf8"));
const browser = await chromium.launch();
try {
    const page = await browser.newPage({
        viewport: { width: 1000, height: 600 },
        deviceScaleFactor: 2,
    });
    await page.route("https://example.test/**", (route) =>
        route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><style>
          body {margin:0;height:2500px;width:1600px}
          #buy {position:absolute;left:100px;top:420px;width:200px;height:40px}
          #card {position:fixed;left:100px;top:120px}
          iframe {position:absolute;left:500px;top:400px;border:2px solid}
        </style>
        <button id="buy">Buy</button><div id="card"></div>
        <div id="list"><button class="same">A</button><button class="same">B</button></div>
        <section id="plans"><my-card></my-card><my-card></my-card></section>
        <iframe id="checkout"></iframe><dialog><button id="confirm">Confirm</button></dialog>`,
        }),
    );
    await page.goto("https://example.test/pricing?tab=plans#top");
    const bundle = await readFile(new URL("../dist/index.js", import.meta.url), "utf8");
    const results = await page.evaluate(
        async ({ bundle, fixtures }) => {
            const url = URL.createObjectURL(new Blob([bundle], { type: "text/javascript" }));
            const api = await import(url);
            URL.revokeObjectURL(url);
            window.api = api;
            document.querySelector("#card").attachShadow({ mode: "open" }).innerHTML =
                '<button id="buy" style="width:200px;height:40px">Buy</button>';
            document.querySelector("iframe").contentDocument.body.innerHTML =
                '<button id="buy" style="position:absolute;top:10px;left:20px;width:100px;height:40px">Buy</button>';
            scrollTo(0, 300);
            const plans = document.querySelector("#plans");
            for (const [i, card] of [...plans.children].entries()) {
                card.attachShadow({
                    mode: "open",
                }).innerHTML = `<button id="buy" style="position:absolute;left:100px;top:420px;width:200px;height:40px">Buy ${i ? "Pro" : "Basic"}</button>`;
            }
            const pro = plans.lastElementChild.shadowRoot.querySelector("#buy");
            const before = api.buildWebAnchor(pro, 150, 150);
            const matched = api.resolveWebAnchor(before).element === pro;
            plans.prepend(plans.lastElementChild);
            const pins = fixtures.map(({ webAnchor }) => {
                const pin = api.resolveWebAnchor(JSON.parse(JSON.stringify(webAnchor)));
                if (pin.quality !== "exact") return { quality: pin.quality, point: [pin.x, pin.y] };
                return {
                    quality: pin.quality,
                    rebuilt: api.buildWebAnchor(pin.element, pin.x, pin.y),
                };
            });
            return { pins, before, matched };
        },
        { bundle, fixtures },
    );
    assert.equal(results.matched, true);
    assert.deepEqual(
        results.before,
        fixtures.find((f) => f.name === "reordered shadow hosts").webAnchor,
    );
    for (const [i, fixture] of fixtures.entries()) {
        const result = results.pins[i];
        assert.equal(result.quality, fixture.quality, fixture.name);
        if (result.quality === "exact") {
            assert.deepEqual(result.rebuilt, fixture.webAnchor);
        } else if (result.quality === "approximate") {
            assert.deepEqual(result.point, fixture.webAnchor.region ? [200, 150] : [150, 150]);
        }
    }

    for (const tag of ["form", "iframe"]) {
        const result = await page.evaluate((tag) => {
            const named = document.createElement(tag);
            named.name = "host";
            document.body.append(named);
            const target = document.querySelector("#buy");
            const anchor = window.api.buildWebAnchor(target, 150, 150);
            const pin = window.api.resolveWebAnchor(anchor);
            named.remove();
            return [anchor.selector, pin.quality, pin.element === target];
        }, tag);
        assert.deepEqual(result, ["#buy", "exact", true], tag);
    }

    const frameResult = await page.evaluate(() => {
        const { buildWebAnchor, resolveWebAnchor } = window.api;
        const frame = document.querySelector("iframe");
        frame.removeAttribute("id");
        const other = document.body.appendChild(document.createElement("iframe"));
        const target = frame.contentDocument.querySelector("#buy");
        const anchor = buildWebAnchor(target, 547, 142);
        frame.before(other);
        // Moving a frame reloads its document.
        other.contentDocument.body.innerHTML = '<button id="buy">Different offer</button>';
        return [anchor.text, resolveWebAnchor(anchor).quality];
    });
    assert.deepEqual(frameResult, ["Buy", "approximate"]);

    await page.setViewportSize({ width: 800, height: 500 });
    const replay = await page.evaluate(({ webAnchor }) => {
        const { buildWebAnchor, resolveWebAnchor } = window.api;
        const point = (a) => {
            const p = resolveWebAnchor(a);
            return p.quality === "unanchored" ? [p.quality] : [p.quality, p.x, p.y];
        };
        scrollTo(50, 350);
        const button = document.querySelector("#buy");
        button.style.zoom = "1.5";
        const moved = point(webAnchor);
        Object.defineProperty(button, "checkVisibility", { value: undefined });
        const olderBrowser = point(webAnchor);
        const other = document.querySelectorAll(".same")[1];
        const rect = other.getBoundingClientRect();
        const repeated = buildWebAnchor(other, rect.left + 5, rect.top + 10);
        const matched = resolveWebAnchor(repeated).element === other;
        other.parentNode.prepend(other);
        const reordered = resolveWebAnchor(repeated).quality;
        const dialog = document.querySelector("dialog");
        dialog.showModal();
        const confirm = dialog.querySelector("button");
        const box = confirm.getBoundingClientRect();
        const modal = buildWebAnchor(confirm, box.x + 2, box.y + 2);
        const opened = resolveWebAnchor(modal).quality;
        const obscured = resolveWebAnchor(webAnchor).quality;
        dialog.close();
        const closed = resolveWebAnchor(modal).quality;
        button.remove();
        return {
            moved,
            olderBrowser,
            matched,
            reordered,
            opened,
            obscured,
            closed,
            removed: point(webAnchor),
            invalid: [
                undefined,
                { ...webAnchor, version: 2 },
                { ...webAnchor, fx: 2 },
                { ...webAnchor, viewportWidth: 0 },
                { ...webAnchor, y: NaN },
                { ...webAnchor, shadowPath: [null] },
            ].map(point),
        };
    }, fixtures[0]);
    assert.deepEqual(replay, {
        moved: ["exact", 175, 325],
        olderBrowser: ["exact", 175, 325],
        matched: true,
        reordered: "approximate",
        opened: "exact",
        obscured: "unanchored",
        closed: "unanchored",
        removed: ["approximate", 70, 100],
        invalid: Array(6).fill(["unanchored"]),
    });
    console.log(
        "Web anchors: shared fixtures, zoom, resize, scroll, shadow roots, frames, modals and DOM changes passed",
    );
} finally {
    await browser.close();
}
