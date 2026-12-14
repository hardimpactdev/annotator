# Annotator

Point at something on screen, say what to change, and hand it to a coding agent. Each comment becomes a task in a local queue that agents claim, complete, and mark done.

This repository holds three parts:

- [`packages/annotator`](packages/annotator): the npm package [`@nckrtl/annotator`](https://www.npmjs.com/package/@nckrtl/annotator). A browser toolbar for annotations with voice input, and the local task server. Read its [README](packages/annotator/README.md).
- [`apps/mac`](apps/mac): Annotator for macOS, a free menu bar app. Press a hotkey, click any element of any app, and comment. It posts the comment, a screenshot, and the element's accessibility details to the same task server. Read [DEVELOPMENT.md](apps/mac/DEVELOPMENT.md).
- [`apps/chrome`](apps/chrome): optional Chrome MV3 extension and authenticated native companion bridge for exact DOM `webAnchor` v1 capture on ordinary Chrome tabs without DevTools flags. Read its [README](apps/chrome/README.md).

## Development

The root is a bun workspace with one lockfile for all parts.

```sh
bun install
bun run check && bun run build && bun run test   # the npm package
bun run chrome:test                              # optional Chrome extension & native companion
bun run mac:test                                 # the Mac app: Swift, Rust and view tests
```

[AGENTS.md](AGENTS.md) describes the layout, the checks, and the release rules.

## License

[MIT](LICENSE)
