# Token Radar v5

[![make.fun bounty](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/haidildariell/token-radar-v5/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/haidildariell/token-radar-v5/reward.svg)](https://make.fun/bounty/token-radar-01)

Entry for the make.fun token launch radar bounty:
https://make.fun/bounty/token-radar-01

## What it does

`main.ts` (Node 22, standard library only) reads the sealed snapshot at
`/input/snapshot.json` and writes a ranked board of every protocol that
records no token and could still launch a first one. Implied value is
`min(if-launches cap, value model) x launch odds`:

- **Value model** — log10 cap regressed on log10 TVL plus shrunk category
  terms, Huber-refitted on clean comps only (priced peers whose cap is
  above $5M and between 5% and 3x TVL). Candidate terms, placebos
  included, are scored by leave-one-out and walk-forward folds inside the
  program; the shipped configuration is the one those held-out scores
  pick. The if-launches cap is the 75th percentile cap among priced comps.
- **Odds model** — logistic regression for "records a token" over the
  peers that could have launched one (age, TVL, growth, family-token
  sibling, shrunk category), scored by 10-fold CV and walk-forward.
- **Farm verdicts** — one stated scenario per row: $7,500 for 12 weeks,
  8% of supply to farmers, farmer pool taken as half of TVL, carry at
  6%/yr, gas by chain count, 6.2 hours, judged against an $85/hour bar.
  Each row carries a concrete 7-step farm plan with its own numbers.
- **Uncertainty** — bootstrap refits of both models give every row an
  implied-value band and a rank range; range honesty is measured on
  walk-forward predictions against LOO-residual bands.

Every protocol in the snapshot lands in exactly one ledger bucket
(ranked / live token / set aside), and the dashboard recomputes its
integrity checks in the browser from the rows it is handed. Two runs
write byte-identical board and dossier.

## Layout

- `main.ts` — the program: models, board, dashboard data, dossier.
- `dashboard/` — the page (`index.html`, `style.css`, `app.js`), rendered
  from the `data.js` the program writes beside it.
- `screenshots/` — board, detail and filtered views of the dashboard.
- `vendor/makefun-board.ts` — the kit library, byte for byte.

## License

MIT — see `LICENSE`.
