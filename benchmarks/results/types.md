# Type-check time vs. number of routes

_2026-12-03 · Apple M5 Pro, 18 cores, 48GB RAM, darwin arm64, Bun 1.4.4_

Lower is better. `tsc --noEmit` over a generated server (N routes, each with its own zod schema) and a client that calls every route and asserts its literal return type. Wall time includes compiler startup. Projects are in `types/.generated`.

## TS 5.9 · wall time

| framework | 25 routes | 50 routes | 100 routes | 200 routes | 500 routes |
| --- | --- | --- | --- | --- | --- |
| lixnet (routes) | 0.28s | 0.29s | 0.37s | 0.47s | 0.89s |
| lixnet (.route chain) | 0.26s | 0.28s | 0.40s | 0.76s | 3.48s |
| lixnet (Events contract) | 0.24s | 0.28s | 0.36s | 0.60s | 2.20s |
| trpc | 0.25s | 0.27s | 0.32s | 0.38s | 0.57s |
| orpc | 0.31s | 0.31s | 0.35s | 0.41s | 0.60s |
| hono | 0.34s | 0.42s | 0.54s | 0.92s | 2.86s |

## TS 5.9 · type instantiations

| framework | 25 routes | 50 routes | 100 routes | 200 routes | 500 routes |
| --- | --- | --- | --- | --- | --- |
| lixnet (routes) | 34,007 | 66,707 | 132,107 | 262,907 | 655,307 |
| lixnet (.route chain) | 53,386 | 156,361 | 514,186 | 1,837,336 | 10,666,786 |
| lixnet (Events contract) | 15,102 | 28,677 | 55,827 | 110,127 | 273,027 |
| trpc | 24,166 | 42,641 | 79,591 | 153,491 | 375,191 |
| orpc | 23,645 | 44,470 | 86,120 | 169,420 | 419,320 |
| hono | 213,746 | 297,971 | 498,296 | 1,026,446 | 3,630,896 |

## TS 5.9 · memory

| framework | 25 routes | 50 routes | 100 routes | 200 routes | 500 routes |
| --- | --- | --- | --- | --- | --- |
| lixnet (routes) | 117 MB | 111 MB | 94 MB | 171 MB | 220 MB |
| lixnet (.route chain) | 114 MB | 122 MB | 131 MB | 154 MB | 521 MB |
| lixnet (Events contract) | 111 MB | 104 MB | 100 MB | 141 MB | 207 MB |
| trpc | 116 MB | 93 MB | 103 MB | 111 MB | 178 MB |
| orpc | 101 MB | 132 MB | 145 MB | 181 MB | 208 MB |
| hono | 142 MB | 139 MB | 199 MB | 287 MB | 698 MB |

## TS 7 · wall time

| framework | 25 routes | 50 routes | 100 routes | 200 routes | 500 routes |
| --- | --- | --- | --- | --- | --- |
| lixnet (routes) | 0.15s | 0.08s | 0.10s | 0.16s | 0.35s |
| lixnet (.route chain) | 0.07s | 0.09s | 0.15s | 0.37s | 1.89s |
| lixnet (Events contract) | 0.06s | 0.07s | 0.09s | 0.15s | 0.52s |
| trpc | 0.07s | 0.08s | 0.08s | 0.11s | 0.20s |
| orpc | 0.07s | 0.08s | 0.09s | 0.12s | 0.22s |
| hono | 0.12s | 0.15s | 0.21s | 0.39s | 1.28s |

## TS 7 · type instantiations

| framework | 25 routes | 50 routes | 100 routes | 200 routes | 500 routes |
| --- | --- | --- | --- | --- | --- |
| lixnet (routes) | 62,629 | 122,954 | 243,604 | 484,904 | 1,208,804 |
| lixnet (.route chain) | 76,499 | 207,324 | 637,724 | 2,173,524 | 12,180,924 |
| lixnet (Events contract) | 15,715 | 29,865 | 58,165 | 114,765 | 284,565 |
| trpc | 24,434 | 43,009 | 80,159 | 154,459 | 377,359 |
| orpc | 35,897 | 67,322 | 130,172 | 255,872 | 632,972 |
| hono | 253,871 | 386,221 | 714,671 | 1,626,571 | 6,402,271 |

## TS 7 · memory

| framework | 25 routes | 50 routes | 100 routes | 200 routes | 500 routes |
| --- | --- | --- | --- | --- | --- |
| lixnet (routes) | 42 MB | 47 MB | 59 MB | 82 MB | 151 MB |
| lixnet (.route chain) | 42 MB | 48 MB | 60 MB | 85 MB | 164 MB |
| lixnet (Events contract) | 39 MB | 42 MB | 48 MB | 61 MB | 100 MB |
| trpc | 40 MB | 43 MB | 48 MB | 59 MB | 92 MB |
| orpc | 51 MB | 56 MB | 66 MB | 87 MB | 150 MB |
| hono | 76 MB | 93 MB | 125 MB | 192 MB | 418 MB |
