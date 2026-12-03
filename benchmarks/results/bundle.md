# Bundle size

_2026-12-03 · Apple M5 Pro, 18 cores, 48GB RAM, darwin arm64, Bun 1.4.4_

Smaller is better. `Bun.build --minify`; client targets the browser, server targets Bun with zod external. Entries live in `bundle/entries`.

## client

| framework | minified | gzip | brotli | vs smallest |
| --- | --- | --- | --- | --- |
| lixnet | 2.69 KB | 1.32 KB | 1.15 KB | 1.0x |
| hono | 4.82 KB | 2.04 KB | 1.84 KB | 1.5x |
| trpc | 17.33 KB | 6.07 KB | 5.39 KB | 4.6x |
| orpc | 21.95 KB | 8.09 KB | 7.26 KB | 6.1x |

## server

| framework | minified | gzip | brotli | vs smallest |
| --- | --- | --- | --- | --- |
| lixnet | 14.17 KB | 4.89 KB | 4.37 KB | 1.0x |
| hono | 22.19 KB | 8.95 KB | 8.21 KB | 1.8x |
| orpc | 34.52 KB | 11.36 KB | 10.20 KB | 2.3x |
| trpc | 42.63 KB | 14.00 KB | 12.48 KB | 2.9x |
