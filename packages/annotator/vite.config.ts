import { defineConfig } from "vite-plus";
import tailwindcss from "@tailwindcss/vite";

const target =
    process.env.ANNOTATION_TARGET ?? (process.env.ANNOTATION_INJECT === "1" ? "inject" : "index");
const inject = target === "inject";
const webAnchor = target === "web-anchor";

export default defineConfig({
    plugins: webAnchor ? [] : [tailwindcss()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    test: { include: ["tests/unit/**/*.test.ts"], environment: "node" },
    build: {
        emptyOutDir: target === "index",
        lib: {
            entry: inject ? "src/inject.ts" : webAnchor ? "src/web-anchor.ts" : "src/index.ts",
            name: "AgentAnnotationBundle",
            formats: inject ? ["iife"] : ["es"],
            fileName: () => (inject ? "inject.js" : webAnchor ? "web-anchor.js" : "index.js"),
        },
    },
});
