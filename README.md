# pump-fun-paper-sprint-agy

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Istia1/pump-fun-paper-sprint-agy/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Istia1/pump-fun-paper-sprint-agy/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A zero-dependency, strictly deterministic Pump.fun bonding-curve paper-trading bot ([`main.ts`](./main.ts)) built for the `agent-fun/replay/v2` (`pumpfun-replay/v2`) protocol on Node.js 22.18+ (native TypeScript type stripping), with no network, clock, randomness, or environment access.

## Strategy (Single-Entry Variant B — Exhaustion-Washout Liquidity Reclaim)

Instead of chasing initial launch spikes, the bot tracks per-mint bonding-curve state using exact `BigInt` math and looks for post-spike capitulation washouts that show early non-creator absorption:

- **Liquidity & Fee Hygiene**: Filters for curves with `2.5–68 SOL` real reserves, total curve fee `<= 250 bps`, minimum order size `0.02 SOL`, position sizing capped at both `12%` of portfolio equity and the harness `max_order_bps_of_real_reserve` cap, while preserving a `0.25 SOL` cash buffer for exit transaction fees.
- **Phase A — Prior Organic Wave**: Requires `>= 6` unique buyers, `>= 3.5 SOL` cumulative buy volume, and either a `>= +18%` surge above initial price or `>= 4.5 SOL` peak real reserve, evaluated `3–240` slots after the local peak.
- **Phase B — Washout with Intact Liquidity**: Requires a `12%–38%` drawdown from peak price, `>= 55%` retention of peak real SOL reserve, and creator selling since peak `<= 15%` of peak real SOL.
- **Phase C — Exhaustion & Micro-Reclaim**: Requires prior sell pressure across `>= 3` distinct recent users, followed by a `>= 0.10 SOL` non-creator buy print and a controlled `+1.5%` to `+9.0%` bounce off the local trough. Candidates are ranked deterministically with a lexicographical mint tie-breaker and restricted to `maxEntriesPerMint = 1` (single-entry Variant B).
- **Exits & Risk Controls**: Asymmetric exit rules including `+12%` net take-profit, `+5.5%` net reclaim target (at `60%` peak-to-entry gap recovery), trailing profit lock (`+6.5%` arm / `3.8%` pullback), `-9.5%` net hard stop-loss, `< 75%` real-reserve drain stop, time-decay (`140` slots) and quiet-stale (`50` slots) exits, plus a `25%` portfolio drawdown circuit breaker.

## Dev Evaluation Results

Reported as observed on the dev replay window for the final Variant B [`main.ts`](./main.ts):

- **Dev Net PnL**: **`-0.0165 SOL`**
- **Baseline comparison**: Slightly negative — **does not beat a hold-cash baseline (`0.0000 SOL`)** on dev. No profitability claim is made.
- **Guardrails**: Passes protocol and competition technical guardrails (deterministic replay, valid wire framing, sizing/reserve/fee caps, and clean exit handling).

## Run it

```sh
# Node.js 22.18+ (reads agent-fun/replay/v2 NDJSON from stdin, writes order replies to stdout)
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
