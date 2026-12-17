# MemeScan — decisions and spec departures (pure mode)

Purpose: judge the new spec "purely on its own merit". Anything below that is not the spec's own text is listed here,
so a bad result can be traced to the spec or to a choice made in code.
Spec sources: Master Technical Reference v1.0 (+ v0.7), Parameter Registry v1.0, Master Configuration v1.0 JSON. Paper mode only.

Principle (owner): the bot is designed to make profits, not losses.
Security rule (owner): private keys and API keys only as Fly secrets; never in Firestore, logs or Telegram.

## A. Decisions by the owner (Manny)

| Date | Decision |
|---|---|
| Dec-14 | Test the spec with no extra rules. Plumbing (scan, Firestore, Telegram, execution) stays; old decision layers are set aside for pure trades. Old code stays in the file; `/purenew off` restores old entry logic. |
| Dec-14 | No slot cap in pure mode. The report shows the peak number of positions open at once. |
| Dec-14 | Position size = 1–2% of pool liquidity at entry, by direction / momentum / trend strength. No $100 ceiling, no market-cap multiplier. Minimum $1. |
| Dec-14 | Daily loss limit stays at 30% of the day start balance (closes everything, halts the day). |
| Dec-14 | New EPS only for the entry gate (measured against the new TA). |
| Dec-14 | OPEN MODE is set aside for pure trades (it has no effect on them). |
| Dec-14 | The "10% slippage = rug, block 6 h" rule is removed. A coin re-enters on merit. |
| Dec-14 | Stop dynamics are built from the spec's EPS score. |
| Dec-14 | No re-entry watch expiry. |
| Dec-14 | Helius is not added as a coin source for now (credit cost; TA needs ~22 candles anyway). |
| Dec-14 | Re-entry dynamics (adverse velocity, acceleration) use the EPS score, as the spec defines them — not price. |
| Dec-14 | Paper mode uses the spec's basic gates instead of the old ones. Real mode is NOT being changed now. When the owner says "go real", everything from the spec goes with it, including the dynamic sizing and the spec gates — no mixing of old and new. |
| Dec-14 | Paper balance $5,000 (display only; positions size by liquidity). |
| Dec-14 | Daily loss limit 30% of the capital of the FIRST 30 ENTRIES of the day (sum of their sizes; before 30 entries, the entries so far). |

## B. Spec numbers used as written

- TA 0–100 (D20 / M20 / S15 / B25 / T20); entry TA >= 70, category floors D>=10, M>=10, S>=6, B>=12.5, T>=10.
- EPS 0–100, smoothing 0.60 up / 0.25 down, stage up bounds 10/20/40/60/80, down hysteresis 7/16/34/52; stage 5 latches on an open position and forces the exit.
- Entry: EPS stage 0–1 and raw below 20.
- Stop DYNAMIC4: multipliers 4/3.5/3/2/1, floors 8/6/4/2.5/1 %, caps 25/20/15/10/5 %; F = 1 + 0.5v + 0.75a + 0.5q + 0.25c; d = max(floor, clip(ATR% x mult, floor, cap) / F); H = running peak; stop = max(previous, initial, H x (1 - d)). Never loosens.
- Initial stop = stage-0 distance: clip(4 x ATR%, 8, 25) % below entry (8% if no ATR).
- Dynamics (registry DYNAMICS.*): velocity lag 3, acceleration lag 3, velocity bounds 0–8, acceleration bounds 0–3, duration bars per stage 0/12/8/5/2/0, CPE baseline 20, tau 10, scale 40.
- Re-entry quality score RQS = 25 N(TA;60,85) + 20 N(20-EPS raw;0,20) + 20 N(BVI;0,0.5) + 20 structure factor [0,0.4,0.7,1] + 10 N(recovery bars;0,5) + 5 N(liquidity growth;-0.1,0). Balanced profile: TA >= 70, RQS >= 75, EPS stage 0–1 and raw < 20, adverse velocity <= 0, acceleration <= 0.5.
- Two losing cycles raise the requirement; three suspend re-entry for the coin that day.

## C. Gap-fills and departures (not spec text) — flagged for audit

1. **Execution bar = 5 seconds.** The spec says "equally spaced execution bars" but gives no length. 5 s matches the existing EPS smoothing step.
2. **Stop dynamics definitions** (spec gives the formula F and the registry numbers, but not the exact normalisation):
   - v = N(max(V,0); 0, 8), V = (EPS[t] - EPS[t-3]) / 3, points per bar of the smoothed EPS (rising EPS = adverse).
   - a = N(max(A,0); 0, 3), A = (V[t] - V[t-3]) / 3.
   - q = min(1, bars spent in the current stage / DURATION.BARS[stage]); 0 for stage 0.
   - c = CPE / (40 x tau), CPE = decayed integral of max(EPS - 20, 0) over seconds, tau = 10 s.
   - Until enough EPS history exists, v and a are 0 (no extra tightening).
   - The spec says duration and CPE "may duplicate information; test both" — both are included.
3. **Re-entry dynamics use the EPS score** (smoothed EPS of the watched coin, sampled per 5 s bar). Check: v = N(max(V,0);0,8) must be 0 (V <= 0) and a = N(max(A,0);0,3) must be <= 0.5. I read REENTRY.VELOCITY.MAX = 0 and REENTRY.ACCELERATION.MAX = 0.5 as limits on the NORMALISED terms (the registry says "dimensionless"). Needs 4 bars of history for V and 7 for A; until then the coin is rejected as "nodyn". A literal "V <= 0" can be strict when EPS is noisy.
4. **Cooldown = fixed 3 bars.** The spec formula `Cooldown = clip(T0 (1 + alpha F + beta R) / (1 + gamma Q), Tmin, Tmax)` has no coefficient values.
5. **Confirmation = 3 bars.** A candle bar counts when the re-entry conditions held at a 15-second check inside it (this includes the still-forming bar).
6. **Whipsaw tightening (two losses): TA >= 80 and RQS >= 85.** My reading of "raise requirements"; spec gives no numbers.
7. **RQS structure factor** is mapped from higher-high, higher-low and price above EMA9 (0–3 conditions).
8. **Re-entry watch has no expiry.** Cap of 30 coins (oldest dropped) only to protect the API budget. The watch is in memory, so a restart clears it.
9. **Buying pressure** uses buy/sell transaction COUNTS (DexScreener), not dollar volume. Unique buyers, large-wallet selling and dollar CVD are unavailable and score 0, so the maximum TA is below 100.
10. **Position size rule** (spec has none; modules 4A–4L are listed without numbers): size % = 1 + average of (D, M, T) each scaled from its entry floor (10) to its maximum (20). Result is always 1–2% of pool liquidity. Applied in paper mode only; real mode keeps the old sizing.
11. **Safety exits kept from the old bot** (not spec text): RUG_DETECTED (price falls 40% from a peak above +15%), LIQ_DRAINED (pool under $2,500), GRADUATED, daily loss limit 30%, manual close. The 7-day EXPIRED close is switched off for pure trades.
12. **Basic gates, paper pure mode = the spec's:** liquidity at or above the profile minimum by age (post-graduation table), sellability (at least 1 sell for coins under 90 min, otherwise 3 — a proxy for the spec's "confirmed unsellability"), supported pools only (Raydium, PumpSwap, Meteora, Orca; bonding curves need data we do not have), fresh pool data re-read right before entry (a failed re-read blocks the entry; spec: stale data blocks entry), Helius mint check. **The spec leaves the profile open ("no production threshold selected"); I chose RELAXED** (liquidity 10k under 1h, 15k 1–24h, 20k 1–3 days, 30k over 3 days; cost cap 5%). Real mode still uses the old gates until the switch. Old gates (below) apply to real mode only: valid address, price > 0, at least 1 sell (coins under 90 min) or 3 sells, age >= 1 min, liquidity >= $3,000, market cap / liquidity <= 40x, a trade in the last 5 min, graduated pools only (Raydium, PumpSwap, Meteora, Orca), FDV <= $10M in the candidate pool. These apply in pure mode whatever OPEN MODE says. The spec's own versions (liquidity profile by age, 3% cost gate, vault-excluded holder concentration, Token-2022 transfer fee) are NOT built yet.
12b. **Round-trip cost gate is computed and logged, NOT enforced.** The spec caps round-trip cost at 5% (relaxed) / 3% (baseline) at the intended size. With the owner's 1–2% of pool sizing, the paper cost model gives about 6.4% (3.3% per leg: 0.3% fee plus slippage capped at 3%), so enforcing the cap would reject every coin. Needs an owner decision: smaller size, a looser cap, or a better cost model (live Jupiter quotes).
12c. **Holder concentration, holder counts, creator and insider caps are not enforced** (vault exclusion and wallet data are unavailable). Helius top-1/top-10 shares are recorded only.
13. **Helius security check** (mint and freeze authority revoked, Token-2022 danger extensions; top-1/top-10 holder share recorded only). Fails closed. Re-checked before every re-entry.
14. **Real rug blocks only:** a RUG_DETECTED exit blocks the coin for 6 hours. A failed Helius check blocks that entry or re-entry. Nothing else blocks a coin.
15. **Stop fills can be worse than the stop price** (thin pools). Paper exits include simulated slippage. This is reported, not hidden.
16. **Old layers set aside for pure trades** (Option 1 inventory, Dec-14): strategy bands and strategy score threshold, old TA bonus, trending discount, price-quality gate, range-top guard, RSI above 85 / below 25 block, 20% swing cooldown, tier age gate, SL re-entry cooldown, re-entry block table, once-per-day lock, 30-minute alert cooldown, slot caps, old EPS entry gate and its fallback to the old EPS, 7-day expiry. Strategy label (always "AM"/"PS" by pool type) is kept only for old reports.

17. **Daily loss limit base:** the first 30 entries of the day set the capital (sum of their sizes). Early in the day this base is small, so one bad trade can reach 30% of it sooner than later in the day. Realised P&L of all trades (manual, old, pure) counts against it.
18. **Paper balance $5,000** is a display/start-balance figure only. Sizes follow liquidity, and total open size can exceed it; it is not enforced.
19. **Real mode** (not active): keeps the old sizing and old gates until the owner switches it, then everything from the spec moves over together.
20. **Price history compaction (Dec-15, bug fix, no trading rule):** the last 300 snapshots (~60 min) stay in full; older ones are squeezed into 1-min buckets (5-min after 6 h) keeping first/low/high/last, so candles of every size rebuild exactly. Cap 3,000 points per coin; coins silent for 6 h are dropped from memory. Fixes coins older than ~1 h being unscorable ("nodata") for entry and re-entry.
21. **Restart persistence (Dec-15, owner decision):** candle history of scored/open/watched coins is saved to Firestore (`ta_history`, every 10 min and on shutdown) and reloaded if its last point is <= 15 min old. The re-entry watch list, loss streaks and suspended-for-today coins are saved to `paper_config/pure_state` (every 60 s when changed, and on shutdown). 3-bar confirmation counters restart from zero after a restart; cooldown uses the real exit time. Also: SIGTERM/SIGINT now run the shutdown save on every deploy (the old handler existed only in the fatal-error path).
22. **Entry bar changed (Dec-15, owner decision, DEPARTS FROM SPEC):** first entries no longer need TA >= 70. They need only the five category floors (D>=10, M>=10, S>=6, B>=12.5, T>=10, which sum to 48.5) plus EPS stage <= 1 and raw < 20. The spec lists 60-80 as thresholds to compare; 48.5 is outside that range. Every trade is tagged with its entry TA band (floor-59 / 60-69 / 70+) and /purenew and the trade report show results per band, so the spec's 70 bar can be judged on its own. Re-entry stays TA >= 70, RQS >= 75. Paper only. Also fixed: the old scan gate (TA >= 65) sat in front of the pure gate and hid every coin below 65 from it.
23. **Candle backfill fix (Dec-15):** a failed/empty GeckoTerminal call retries after 60 s (doubling to 10 min) instead of waiting 10 min; calls pause 45 s after a 429. /newta shows backfill tries/ok/empty/rate-limited and distinct coins without enough history.
24. **Candle backfill source (Dec-15):** the first fix still returned 0 successes in 157 calls on api.coingecko.com (52 rate-limited, 105 errors). Moved to the public GeckoTerminal API (api.geckoterminal.com), own budget 20 calls/min, status codes recorded and shown in /newta. Not testable from the build sandbox; the first /newta after the restart shows whether it works.
24. **Floor diagnostics (Dec-15, no rule change):** /purenew now shows, for every scored evaluation, how each category floor does on its own (pass rates, average scores, spread of the buying-pressure score B and its parts, momentum parts, highest B per coin). Finding behind it: in 3.2 h no coin passed the B >= 12.5 floor (1,021 of 1,021 that passed D/M/S failed it). B is built from transaction counts (not buy volume) and has no unique-buyers data (5 of 25 points), so the floor is likely unreachable. Options once data is in: scale the floor to the 20 points we can score, or add better buyer data.
25. **Old-TA leak audit (Dec-15):** checked every old decision layer against pure trades. Old pullback/momentum re-entries, the old TA bonus, old entry gates and all old exit logic are already skipped for pure trades. What leaked was (a) the exit message's "TA 8 -> 7" (the new TA divided by 10, a legacy 0-10 field), (b) the old strategy label/score/badges/description in the entry message, and (c) the old LP-lock gate, which applied to pure trades whenever OPEN MODE was off. Fixed: exit message shows the real 0-100 TA; entry message shows only the pure/TA/EPS lines; LP lock is off for paper pure trades. The old strategy labels remain only as tags in the daily tier P&L.

## D. Spec items not implemented (so far)

EPS overrides with numbers (severe selling, structural breakdown, severe liquidity, critical events); rapid-escalation rule (ΔEPS >= 20 over 2 bars, "corroboration" undefined); stage persistence (ESCALATE/RECOVER bars); confidence score; round-trip cost gate; liquidity-by-age profile; holder concentration with pool vaults excluded; transfer-fee check; stale-data guard; multi-timeframe TA/EPS; creator-wallet and insider checks; wallet-level data (unique buyers, whales); bonding-curve qualification; pullback score (PRS) and partial exits; profit lock; report metrics (profit factor, expectancy, drawdown). A component-by-component audit of TA/EPS against the registry has not been done.

## E. Success criteria for the test (to agree before reading results)

About 50 pure trades without rule changes. Net positive after fees and slippage, and average win larger than average loss. If it fails, change the spec's calibration (registry) — not the code — and re-run.

26. **Floors lowered (Dec 16, Manny):** category floors D 6 / M 6 / S 4 / B 8 / T 6 (were 10 / 10 / 6 / 12.5 / 10). They add up to **30**, so TA_MIN = 30 (Manny said 34; the five numbers he gave sum to 30 — floors as written were applied). Departs from the spec's 60-80 thresholds (as in item 22). Entry bands tagged 30-39 / 40-49 / 50-59 / 60-69 / 70+.
27. **Floors-by-TA-band probe (Dec 16):** `/purenew` shows, per TA band, how often each floor passes, all-five count, coins short by exactly one floor (which) and average points short. Diagnostics only.
28. **Diagnostics bundle (Dec 16, no trading rule changed):** (a) `/purenew` watch-list table (minutes since exit, age, liquidity vs required minimum, TA, RQS, last block reason); (b) peak EPS stage now recorded for pure trades (it showed 0 because the old exit code was skipped); (c) per-trade EPS path sampled every 30 s / on stage change, stored in the trade record (`pureDbg`) and shown in the stop message with stop level, price seen and fill price; (d) entry context stored on each pure trade (`pureInfo.ctx`: price change 15/30/60 min before entry, % above VWAP and EMA21, ATR%); (e) `/diagreport` splits pure trades by entry EPS stage, 30-min run-up and distance above VWAP; (f) `/purenew` sent in chunks (it exceeded one Telegram message).
29. **Dead coins leave the re-entry watch list (Dec 17, Manny: 2 hours):** a watched coin whose liquidity stays below 25% of the required minimum for 2 hours is dropped (the 25% line is my gap-fill; the 2-hour length is Manny's). The old 2-hour *time* expiry stays removed; this only drops coins that can no longer be traded.
30. **More diagnostics (Dec 17, no entry/exit rule changed):** B-floor what-if counts per TA band; `/purenew` shows floors-cleared vs actually-opened with the later gate that stopped the rest; `/diagreport` shows the three biggest pure trades by dollars (with size and liquidity) and pure net without the biggest; trade records now store position size.
31. **Peak-after-entry tracking (Dec 17, Manny):** every position (pure and old) now records its highest and lowest price after entry; the trade record stores `peakGainPct`, `lowGainPct`, `minsToPeak`, `heldMins`, and `/diagreport` shows how many losing trades first reached +2/+5/+10/+20/+30%. Entry context also stores how far below the coin's own recent high it entered (`belowHigh`). Only trades closed after this build have the data. Diagnostics only.
32. **/setsize now caps pure paper trades (Dec 17, Manny):** pure paper size = the spec size (1–2% of pool liquidity by D/M/T strength) but never above the `/setsize` value. Set 50 → every trade is $50 (spec size on any tradable coin is at least $100); set above the spec size → the spec size is used. Lets the paper test show real fees at the size he will use in real mode. No fixed cap in the code; `/setsize` is the only control. Real mode unchanged.
33. **Stop-hit message fixes (Dec 17):** the EPS path line always showed n/a because the trade record cleared it before the message was built (my bug) — now read first. The message also shows the previous price reading and how long before it was taken, the number of readings, and the longest gap between readings, to test whether the price reached the bot too late. Trade record stores `ticks`, `maxTickGapSec`, `prevPrice`, `prevAgeSec`. Diagnostics only.
34. **EPS diagnostics (Dec 17, Manny asked to look into EPS first):** per-trade EPS samples every 10 s (and on every stage change) now carry the raw score and its five parts (exhaustion, momentum decay, selling pressure, divergence, reversal); the stop message prints the path and the last parts. No EPS rule changed. Finding recorded: price history for open positions is stored at most every 12 s, so EPS candles update at that pace (the stop itself reads price every 0.5 s); and the buy/sell counts feeding the selling-pressure part are DexScreener's rolling 5-minute totals, so that part reacts slowly to a fast dump.
