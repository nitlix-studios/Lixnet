# Cold start

_2026-12-03 · Apple M5 Pro, 18 cores, 48GB RAM, darwin arm64, Bun 1.4.4_

Lower is better. Median of 15 fresh `bun` processes per cell. "import" loads the framework's adapter module (server + client + zod), "first request" is the first call after building the router.

## Total (import + build router + first request)

| framework | import | first request | total @ 25 routes | total @ 50 routes | total @ 100 routes | total @ 200 routes | total @ 500 routes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| lixnet | 7.90 ms | 0.76 ms | 8.76 ms | 8.75 ms | 8.80 ms | 8.81 ms | 8.91 ms |
| trpc | 9.19 ms | 1.54 ms | 12 ms | 12 ms | 12 ms | 12 ms | 13 ms |
| orpc | 9.51 ms | 1.45 ms | 11 ms | 11 ms | 11 ms | 12 ms | 12 ms |
| hono | 8.67 ms | 1.35 ms | 10 ms | 10 ms | 11 ms | 11 ms | 12 ms |
| raw fetch | 7.27 ms | 0.55 ms | 7.85 ms | 7.90 ms | 7.88 ms | 7.88 ms | 7.90 ms |

## Router build time

| framework | 25 routes | 50 routes | 100 routes | 200 routes | 500 routes |
| --- | --- | --- | --- | --- | --- |
| lixnet | 0.10 ms | 0.12 ms | 0.14 ms | 0.19 ms | 0.27 ms |
| trpc | 0.82 ms | 1.01 ms | 1.28 ms | 1.63 ms | 2.48 ms |
| orpc | 0.31 ms | 0.39 ms | 0.50 ms | 0.62 ms | 0.84 ms |
| hono | 0.21 ms | 0.25 ms | 0.31 ms | 0.37 ms | 0.51 ms |
| raw fetch | 0.03 ms | 0.04 ms | 0.04 ms | 0.06 ms | 0.11 ms |
