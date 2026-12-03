# HTTP throughput (Bun.serve, real sockets)

_2026-12-03 · Apple M5 Pro, 18 cores, 48GB RAM, darwin arm64, Bun 1.4.4_

Higher req/s is better. 64 concurrent keep-alive connections, 5s per run after 1s warmup. Each server has 500 extra routes registered.

## greet (zod)

| framework | req/s | p50 | p99 | errors |
| --- | --- | --- | --- | --- |
| lixnet | 124,570 | 0.60 ms | 0.81 ms | 0 |
| trpc | 85,150 | 0.68 ms | 1.57 ms | 0 |
| orpc | 106,279 | 0.55 ms | 1.26 ms | 0 |
| hono | 124,963 | 0.59 ms | 0.85 ms | 0 |
| raw fetch | 125,693 | 0.61 ms | 0.86 ms | 0 |

## echo 100 items (zod)

| framework | req/s | p50 | p99 | errors |
| --- | --- | --- | --- | --- |
| lixnet | 25,460 | 2.48 ms | 4.87 ms | 0 |
| trpc | 17,362 | 3.60 ms | 7.16 ms | 0 |
| orpc | 14,064 | 4.48 ms | 8.86 ms | 0 |
| hono | 25,179 | 2.50 ms | 4.93 ms | 0 |
| raw fetch | 25,478 | 2.36 ms | 5.27 ms | 0 |
