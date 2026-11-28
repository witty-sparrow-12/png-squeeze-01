# Squeeze screenshots into the smallest PNG

A lossless PNG re-encoder for make.fun's bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127).

`main.ts` (Node 22, no dependencies — only `node:zlib`, `node:fs`, `node:path`) reads each
`/input/<id>/image.png`, a stored unfiltered RGBA screenshot of 1280x720, and writes the same
image to `/output/<id>/image.png` in as few bytes as it can. Every pixel — including a fully
transparent pixel's colour — decodes back exactly.

How it compresses:

- **Colour-type reduction** — palette (type 3, +tRNS) when the image holds at most 256
  colours, grey (0), grey+alpha (4), RGB (2), or a tRNS colour key instead of an alpha channel.
- **Palette orders** — by count, by luminance, by first occurrence; transparent entries first
  so tRNS stays short.
- **Per-row filter search** — the five fixed filters, the minimum-sum heuristic, the
  fewest-distinct-pairs heuristic, and a brute-force choice that deflates each row trial
  against the 32 KiB before it.
- **Deflate screening** — every candidate is weighed by a real zlib run at level 6, the
  finalists are re-weighed at level 9, and the winner is retried with `Z_FILTERED` and
  memLevel 9 settings. The smallest valid file wins.

The candidate list is fixed — never cut by the clock — so two runs on the same set write
byte-identical outputs, well inside the 60-second wall for a set of 8.

Local run on the kit's practice set:

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

On the practice set it writes 557,542 bytes in total against the house fixed-paeth
baseline's 708,151 (checker points 5,643.6 against 3,363.2 of 8,000), in about 17 seconds.
