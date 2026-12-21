# Solana 1H Core + Momentum Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/wantakimax6/solana-1h-core-momentum/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/wantakimax6/solana-1h-core-momentum/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`), entered in
[Solana 1H Bar Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d).
Paper money only; no real funds are traded.

## Strategy

The final window is 72 hourly bars with no warm-up history, long-only, at
most 25% of equity per symbol, 10 bps fee + 5 bps slippage per side, and a
prize only for beating the equal-weight buy-and-hold baseline. The bot is
built around that shape:

1. **Core probe (first tradable bar).** Invest 21% of equity equally across
   five lower-beta symbols (WETH, SOL, JITOSOL, RAY, WIF). This keeps some
   upside participation if the window pumps before any signal exists, risks
   only a fifth of capital before evidence arrives, and guarantees the
   8-trade minimum guardrail (five core buys plus their exits) even if
   momentum never fires.
2. **Momentum sleeve (bar 18, then every 6 bars).** Rank all seven symbols
   by trailing 18-bar close-to-close return. Hold the top five whose 18h
   return exceeds +0.85% — a real trend rather than noise — equal-weighted,
   each capped at 25% of equity (one qualifier = 25% invested, four or five
   = fully invested). If nothing qualifies, hold cash: in a falling window
   cash beats buy-and-hold by a wide margin, and the threshold avoids
   chasing weak bounces that round-trip through fees.
3. **Two-step rebalancing.** Sell proceeds cannot fund a buy in the same
   reply, so a rebalance first sells everything above target, then buys the
   deficits on the following bars (retrying up to 3 bars if a fill is
   refused), sized by live cash and the per-symbol weight cap. Adjustments
   under 0.5% of equity are skipped to avoid churn.

Parameters came from a coarse grid over the kit's dev window plus its
sign-mirrored copy, so the choice is not fitted to a downtrend: 18h lookback
/ 6h rebalance / top-5 / +0.85% threshold was the robust middle of its
neighbourhood. Shorter lookbacks (3–12h) whipsawed in both directions; 24h
reacted too slowly for a 72-bar window. The bot is fully deterministic — no
clock, no randomness, no environment reads; ties break by symbol order —
so the harness's two executions produce identical action logs.

## Run

Requires Node 22.18+ (TypeScript runs as-is). The bot speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored
SDK in `vendor/makefun-bars.ts`:

```sh
node main.ts
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repository> --driver process
```

## Measured dev results

Measured with the competition kit's `grade-local` (process driver) on the
published dev window (136 hourly bars, 10,000 USDC paper capital). The
harness runs the bot twice and the two action logs matched byte for byte
(`l1.reproduced: true`).

| Metric | This bot | Buy-and-hold baseline |
| --- | ---: | ---: |
| Net PnL | **+72.05 USDC** (+72,046,715 micro-USDC) | −869.34 USDC (−869,338,396 micro-USDC) |
| Return | +0.7205% | −8.6934% |
| Max drawdown | 2.8373% | 10.9183% |
| Trades | 38 | 7 |
| Distinct symbols | 7 | 7 |
| Fees paid | 72.93 USDC | 19.14 USDC |
| Net PnL at 2× fees | +0.003 USDC | — |

Guardrails on the dev window: trades ≥ 8 ✓, max drawdown ≤ 25% ✓
(`compliant: true`). Dev performance is not a promise about the unseen
72-hour final window; it only shows the bot beats the baseline it must
beat, with controlled drawdown, on the one window that can be measured.

## License

MIT — see [LICENSE](LICENSE).
