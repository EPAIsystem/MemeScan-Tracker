const https = require('https');
// Dec-10: build stamp — shown in /status and entry alerts so trades can be tied to the code that made them
const BUILD_TAG = 'dec2base-pure37';
const BUILD_ID  = (() => {
  try { return require('child_process').execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
  catch (_e) { return (process.env.FLY_IMAGE_REF || process.env.FLY_MACHINE_VERSION || 'nogit').split(':').pop().slice(0, 14); }
})();
const BUILD_LABEL = `${BUILD_TAG}@${BUILD_ID}`;

// ─── SOLANA / JUPITER (real trading) ──────────────────────────────────────────
let SolanaWeb3, bs58;
try {
  SolanaWeb3 = require('@solana/web3.js');
  bs58 = require('bs58');
} catch(e) {
  console.warn('[BOT] @solana/web3.js or bs58 not installed — real trading disabled:', e.message);
}

// Wrap firebase-admin requires so a missing module doesn't crash before main()
let initializeApp, cert, getFirestore, FieldValue;
let _requireError = null;
try {
  ({ initializeApp, cert } = require('firebase-admin/app'));
  ({ getFirestore, FieldValue } = require('firebase-admin/firestore'));
} catch(e) {
  _requireError = e.message;
  console.error('[BOT] firebase-admin require failed:', _requireError);
}

// ─── CONFIG ───────────────────────────────────────────────────────────────────
// Try both naming conventions (old code used TELEGRAM_TOKEN, new uses TELEGRAM_BOT_TOKEN)
// .trim() removes accidental whitespace/newlines from copy-pasted Fly.io secrets
const TELEGRAM_TOKEN  = (process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_TOKEN  || '').trim();
const TELEGRAM_CHAT   = (process.env.TELEGRAM_CHAT_ID   || process.env.TELEGRAM_CHAT   || '').trim();
const POSITION_SIZE   = parseFloat(process.env.POSITION_SIZE || '100');
const MAX_POSITIONS   = 20;
const SURGE_RESERVED  = 0;   // Nov-11: removed slot reservation — all strategies compete freely for all 20 global slots
const MIN_SCORE       = 45;  // Nov-11: lowered from 55; GeckoTerminal trending pre-filters the pool so a 55 bar was double-filtering

// ── STRATEGY FILTER SWITCH ────────────────────────────────────────────────────
// true  = all per-strategy filters active (normal operation — Oct-27 baseline)
// false = filters suspended (use only during debugging when strategies don't appear)
// Use /skipstrats command at runtime to toggle — do not change this line manually
let strategyFiltersActive = true;
const DAILY_LOSS_LIMIT= -0.30;

// ── GRADUATION GRACE ──────────────────────────────────────────────────────────
// PumpSwap coins may migrate to Raydium after entry (secondary graduation), causing
// a temporary liq collapse that is NOT a rug. These Maps track the grace state.
const graduationGrace = new Map(); // pos.id → grace-expires timestamp (ms)
const posLastLiq      = new Map(); // pos.id → liquidity seen on the previous monitor tick

// ─── DIAGNOSTIC MODE ──────────────────────────────────────────────────────────
// When on: bypasses all filters (except DIAG_MIN_LIQ), raises slot cap to 100,
// uses 50%-from-ATH SL trail (Phase 2 jumps to 60% gap at +30% ATH gain), and
// logs every closed trade to Firestore 'diagnostic_trades'. Auto-disables +
// sends full analysis report after DIAGNOSTIC_TARGET trades.
let diagnosticMode       = false;
let diagnosticReal       = false;  // Nov-23: true = diagnostic mode uses real funds
let diagnosticTradeCount = 0;
const DIAGNOSTIC_TARGET  = 1000;
const DIAG_MIN_LIQ       = 3000;  // Nov-30: 5k→3k — matches absolute liq floor; HH/HL+RSI own quality control
const DIAG_MAX_POSITIONS = 100;

// ─── SESSION FILTERS ─────────────────────────────────────────────────────────
// User-set restrictions on what coins the bot auto-enters this session.
// All fields null = no restriction on that dimension.
let sessionFilters = { minAgeDays: null, maxAgeDays: null, minMcap: null, maxMcap: null, minVol: null, maxVol: null, minLiq: null, maxLiq: null };

function parseFilterAmount(str) {
  if (!str) return null;
  str = str.toLowerCase().trim();
  const num = parseFloat(str);
  if (isNaN(num)) return null;
  if (str.endsWith('b')) return num * 1e9;
  if (str.endsWith('m')) return num * 1e6;
  if (str.endsWith('k')) return num * 1e3;
  return num;
}
function parseFilterDays(str) {
  // Supports: 30m / 45min / 90mins  →  minutes (stored as fractional days)
  //           2h  / 12hr  / 24hrs   →  hours   (stored as fractional days)
  //           1d  / 7d    / 15d     →  days
  //           1mo / 2mo   / 3month  →  months  (×30 days)
  //           bare number           →  days (default)
  str = (str || '').toLowerCase().trim();
  const num = parseFloat(str);
  if (isNaN(num)) return null;
  if (str.match(/min(s?)?$/) || (str.endsWith('m') && !str.match(/mo(nth)?s?$/)))
                                                          return num / 1440;    // minutes → days
  if (str.match(/h(r?s?)?$/))                             return num / 24;     // hours → days
  if (str.match(/mo(nth)?s?$/))                           return num * 30;     // months → days
  // 'd' or bare number → days
  return num;
}
function parseFilterRange(str, isDays) {
  if (!str || str === 'any' || str === '0') return { min: null, max: null };
  str = str.toLowerCase().trim();
  const parse = isDays ? parseFilterDays : parseFilterAmount;
  if (str.includes('-')) {
    const [a, b] = str.split('-');
    return { min: parse(a), max: parse(b) };
  }
  if (str.endsWith('+')) return { min: parse(str.slice(0, -1)), max: null };
  const v = parse(str);
  return { min: v, max: v }; // exact value
}
function fmtSessionFilters() {
  const f = sessionFilters;
  const fmtAmt = v => v >= 1e9 ? `${(v/1e9).toFixed(1)}B` : v >= 1e6 ? `${(v/1e6).toFixed(1)}M` : v >= 1e3 ? `${(v/1e3).toFixed(0)}K` : `${v}`;
  const fmtDay = v => v >= 30 ? `${(v/30).toFixed(1)}mo` : v >= 1 ? `${v}d` : v >= 1/24 ? `${Math.round(v*24)}h` : `${Math.round(v*1440)}m`;
  const lines = [];
  if (f.minAgeDays !== null || f.maxAgeDays !== null) {
    const lo = f.minAgeDays != null ? fmtDay(f.minAgeDays) : '0';
    const hi = f.maxAgeDays != null ? fmtDay(f.maxAgeDays) : '∞';
    lines.push(`📅 Age: ${lo} – ${hi}`);
  }
  if (f.minMcap !== null || f.maxMcap !== null) {
    const lo = f.minMcap != null ? '$'+fmtAmt(f.minMcap) : '$0';
    const hi = f.maxMcap != null ? '$'+fmtAmt(f.maxMcap) : '∞';
    lines.push(`💰 MCap: ${lo} – ${hi}`);
  }
  if (f.minVol !== null || f.maxVol !== null) {
    const lo = f.minVol != null ? '$'+fmtAmt(f.minVol) : '$0';
    const hi = f.maxVol != null ? '$'+fmtAmt(f.maxVol) : '∞';
    lines.push(`📊 Vol24h: ${lo} – ${hi}`);
  }
  if (f.minLiq !== null || f.maxLiq !== null) {
    const lo = f.minLiq != null ? '$'+fmtAmt(f.minLiq) : '$0';
    const hi = f.maxLiq != null ? '$'+fmtAmt(f.maxLiq) : '∞';
    lines.push(`💧 Liq: ${lo} – ${hi}`);
  }
  return lines.length ? lines.join('\n') : 'None active';
}
function applySessionFilters(coins) {
  const f = sessionFilters;
  if (Object.values(f).every(v => v === null)) return coins;
  return coins.filter(coin => {
    if (f.minAgeDays !== null && (coin.ageDays || 0) < f.minAgeDays) return false;
    if (f.maxAgeDays !== null && (coin.ageDays || 0) > f.maxAgeDays) return false;
    if (f.minMcap    !== null && (coin.mcap    || 0) < f.minMcap)    return false;
    if (f.maxMcap    !== null && (coin.mcap    || 0) > f.maxMcap)    return false;
    if (f.minVol     !== null && (coin.vol24   || 0) < f.minVol)     return false;
    if (f.maxVol     !== null && (coin.vol24   || 0) > f.maxVol)     return false;
    if (f.minLiq     !== null && (coin.liq     || 0) < f.minLiq)     return false;
    if (f.maxLiq     !== null && (coin.liq     || 0) > f.maxLiq)     return false;
    return true;
  });
}
async function saveSessionFilters() {
  try {
    _tradingCfg = null;
    await db.collection('paper_config').doc('control').set({ sessionFilters }, { merge: true });
  } catch(e) { console.warn('[BOT] Could not save session filters:', e.message); }
}

// ── BACKGROUND SLOT TIMING ────────────────────────────────────────────────────
// AM / SC (fast-moving): background after 5h if gain < 25%
// BB / OR (patient):     background after 24h if gain < 10%
// A backgrounded coin regains a visible slot if it jumps +50% within 1 hour
const BG_AMSC_TIMEOUT_MS    = 5  * 60 * 60 * 1000;  // 5 hours
const BG_BBOR_TIMEOUT_MS    = 24 * 60 * 60 * 1000;  // 24 hours
const BG_AMSC_MIN_GAIN      = 0.25;  // 25% — AM/SC must sustain this to stay visible
const BG_BBOR_MIN_GAIN      = 0.10;  // 10% — BB/OR must reach this to stay visible
const BG_REACTIVATE_GAIN    = 0.50;  // +50% in 1h triggers pop-back to visible
const BG_REACTIVATE_WIN_MS  = 60 * 60 * 1000;       // 1-hour rolling window for reactivation

// ── PULLBACK WATCHLIST (Bottom Bounce id=0 + Old Recovery id=3) ───────────────
// BB and OR don't enter immediately — they wait for price to settle at support
// then confirm a 3% bounce before entering. SC and AM still enter immediately.
const PULLBACK_FLAT_MIN    = -0.5;         // m5Ch lower bound for "at support" flat zone
const PULLBACK_FLAT_MAX    =  0.5;         // m5Ch upper bound for "at support" flat zone
const PULLBACK_BOUNCE_PCT  =  0.03;        // 3% bounce from the low to confirm support held
const PULLBACK_EXPIRY_MS   = 25 * 60 * 1000; // 25 min — discard if no clean setup emerges
const PULLBACK_MAX_DROP    =  0.25;        // discard if price drops 25%+ from qualified price

// ── RESISTANCE EXIT ───────────────────────────────────────────────────────────
// At entry we estimate overhead resistance from h1/h6/h24 price changes.
// When live price reaches that level → 50% partial exit, rest rides with SL/trail.
const RESISTANCE_MIN_GAP   =  0.08;        // resistance must be ≥8% above entry to be meaningful
const RESISTANCE_EXIT_FRAC =  0.50;        // take 50% of remaining at resistance
const SCAN_INTERVAL   = 15000;  // 15s — entry scanner
const PRICE_CHECK     =   500;  // 500ms — position monitor (batch fetch: 1 call/tick for all positions)

// ─── SURGE MOMENTUM MODE ──────────────────────────────────────────────────────
// Fast-surging coins skip TP1/TP2, ride to 80%+ then full-exit.
// After exit: 80% of profit split as moon bag (50%) + normal TP position (50%).
const SURGE_M5_ENTRY_TRIGGER = 10;           // m5% ≥ 10 at scan → surge flag at entry
const SURGE_AUTO_GAIN_TRIGGER = 0.40;        // auto-switch if +40% in first 20 min
const SURGE_AUTO_TIME_LIMIT   = 20 * 60 * 1000;
const SURGE_EXIT_AT           = 0.80;        // 80% gain → full exit & reinvest
const SURGE_REINVEST_RATIO    = 0.80;        // reinvest 80% of total profit
const SURGE_MOON_BAG_RATIO    = 0.50;        // 50% of reinvest = moon bag
const MOON_BAG_INITIAL_SL     = 0.25;        // moon bag starts at 25% SL
const MOON_BAG_SL_FLOOR       = 0.05;        // 5% floor — never tighter
// [minGainFromMoonBagEntry, slLevel] — checked largest-gain first
const MOON_BAG_SL_SCHEDULE = [
  [2.50, 0.05],  // +250%+ from moon entry → 5% SL
  [1.50, 0.10],  // +150%+                 → 10% SL
  [1.00, 0.15],  // +100%+                 → 15% SL
  [0.50, 0.20],  //  +50%+                 → 20% SL
  [0.00, 0.25],  //    0%+                 → 25% SL (initial)
];

// ─── GOPLUS LP LOCK CHECK ─────────────────────────────────────────────────────
// GoPlus removed (Nov-11) — Solana security now handled entirely by RugCheck.
const lpLockCache = new Map();   // addr → { locked: bool, ts: number }
const LP_LOCK_TTL = 10 * 60 * 1000; // 10-min cache — recheck often; meme coins can change

// ─── RUGCHECK LP LOCK (Solana) ────────────────────────────────────────────────
// RugCheck API is free, Solana-native, and reliably returns lp_locked status —
// filling the gap GoPlus leaves for Solana pools.
// Rate limit: 1,080 calls/month (free tier) — cache 10 min, probation busts cache.
const rugCheckCache = new Map();      // addr → { lpLocked: bool, riskScore: number, ts: number }
const RUGCHECK_TTL  = 10 * 60 * 1000; // 10-min cache (same as GoPlus)

// ─── LP PROBATION ─────────────────────────────────────────────────────────────
// Solana coins that scored well but have an unlocked LP go here.
// Re-scanned every 5 min; if LP gets locked within 90 min they clear for entry.
const lpProbationCoins        = new Map(); // addr → { symbol, addedAt, lastChecked, rugScore, liq, mcLiqRatio, strategyId }
const LP_PROBATION_MAX_MS     = 90 * 60 * 1000;   // 90-min window
const LP_PROBATION_MAX        = 10;                // cap — oldest dropped when full
const LP_PROBATION_RECHECK_MS =  5 * 60 * 1000;   // recheck RugCheck every 5 min

// ─── WATCHING SNAPSHOT (for /watching command) ────────────────────────────────
let watchingCoinsSnapshot = []; // updated each scan; holds near-miss coins for on-demand reporting

// ─── PRICE HISTORY TRACKER ────────────────────────────────────────────────────
const posEpsLast = new Map(); // pos.id → {score, t} for EPS trace + exit report
const epsTraceLog = [];       // Dec-11: last 15 EPS score changes, shown by /epsdebug
const priceHistory  = new Map(); // addr → [{price, score, ts}, ...]
const coinSwingState = new Map(); // addr → HH/HL swing result (canEnter, peakHigh, hlPrice, rsi)
const hhhlBlacklist  = new Map(); // addr → {blacklistedAt, lastLH} — blocked until new HH/HL forms
// SC rug detection: 15s rolling price window per live position
const scPriceWindow = new Map(); // addr → [{price, ts}, ...]
const scRugSignals  = new Map(); // addr → number of rug signals fired this session
const PRICE_HIST_MAX    = 300;  // raw (full-detail) snapshots kept per coin (~60 min at 12s ticks)
// Dec-15: older snapshots are COMPACTED, not dropped. Each 1-min (older than 6 h: 5-min) bucket keeps its first, lowest, highest and last
// snapshot, so every candle size (1, 5, 50, 60 min) is rebuilt with exact open/high/low/close and last vol/buys/sells/liq.
// The new TA needs 22 candles; at 60-min candles that is 22 h of history, which 300 raw snapshots could never hold.
const PRICE_HIST_TOTAL  = 3000;   // hard ceiling per coin after compaction (memory guard: Fly VM has 512 MB)
const PRICE_HIST_MINB   = 60_000, PRICE_HIST_MAJB = 5 * 60_000, PRICE_HIST_MAJ_AFTER = 6 * 3600_000;
const PRICE_HIST_STALE_MS = 6 * 3600_000;   // coins with no new snapshot for 6 h are dropped from memory (open/watched coins are updated every tick)
const PRICE_HIST_TREND  = 3;    // consecutive rising points = confirmed uptrend
const PRICE_HIST_REBOUND_PCT = 0.05; // 5% recovery from dip = rebound confirmed

// ─── SURGE_CATCH PULLBACK WATCHLIST ──────────────────────────────────────────
// Instead of entering at the peak of a surge, the bot tracks each SURGE_CATCH
// candidate, waits for a pullback (≥5% below peak), then enters when the price
// bounces back ≥3% from its pullback low — catching the second wave.
const surgeWatchlist        = new Map(); // addr → { symbol, peakPrice, pullbackLow, pullbackDetected, watchedSince }
const SURGE_PULLBACK_MIN    = 0.05;     // ≥5% drop from peak = in pullback zone
const SURGE_PULLBACK_MAX    = 0.35;     // >35% drop = dump — abandon watchlist entry
const SURGE_BOUNCE_CONFIRM  = 0.03;     // 3% recovery from pullback low = entry signal
const SURGE_WATCH_EXPIRY_MS = 15 * 60 * 1000; // 15 min — pullback/bounce cycles need time; 5 min was too tight
const SURGE_BUY_RATE_MIN    = 8;        // ≥8 buys/min = confirmed real surge (m5Buys/5)
const SURGE_CONFIRM_MIN_MS  = 60000;    // must watch ≥1 min before buy-rate entry fires
const SURGE_AVG_TRADE_MIN   = 25;       // avg trade ≥$25 — young surging coins trade smaller; still above $20 anti-manip floor

// ─── SC RUG DETECTION ────────────────────────────────────────────────────────
// For Surge Catch (strategy 2) only: young coins can rug in seconds.
// If price drops ≥ 30% vs the price 15s ago (5 ticks at 3s):
//   1st signal → capital protection fires + SL tightened aggressively
//   2nd+ signal → exit ALL positions on this coin immediately
const SC_RUG_DROP_PCT  = 0.30;  // 30% drop in 15s = rug signal
const SC_RUG_WINDOW_MS = 15000; // 15-second rolling price window
const SC_RUG_EXIT_CNT  = 2;     // 2nd signal → emergency exit all positions on coin
const RUG_DETECT_ENABLED = false; // Nov-26: disabled — slow RPC makes rug detection ineffective; re-enable with QuickNode RPC

// ─── CAPITAL FLOOR GRACE PERIOD ──────────────────────────────────────────────
const CAPITAL_FLOOR_GRACE_MS = 2 * 60 * 1000; // 2 min before SL floors at entryPrice
const SL_TIGHTEN_PCT         = 0.85;           // after grace, if still below entry → SL tightens to -15%

// ─── ANTI-MANIPULATION THRESHOLDS ────────────────────────────────────────────
// Applied globally in detectStrategy() before any strategy-specific scoring.
// Catches bot farms (micro-trade spam), thin-pool manipulation, and wash trading.
const ANTI_MANIP_AVG_TRADE_FLOOR  = 8;    // ≥$8 avg trade — filters micro-trade bot spam (restored Nov-14)
const ANTI_MANIP_M5_TXNS_MAX      = 200;  // ≤200 txns/5min — 40/min ceiling catches bot farms (restored Nov-14)
const ANTI_MANIP_MC_LIQ_RATIO_MAX        = 30;   // global: mc/liq > 30× = thin pool (unlocked LP — unchanged)
const ANTI_MANIP_MC_LIQ_RATIO_MAX_LOCKED = 40;   // global: mc/liq > 40× = thin pool (locked LP gate; unlocked LP tightens to 30× in filterByLpLock) (restored Nov-14)
const ANTI_MANIP_SC_AVG_TRADE     = 15;   // Surge Catch own gate: $15 filters micro-spam while allowing young coin activity; SC bypasses the global $20 gate
const ANTI_MANIP_SC_TXNS_MAX      = 150;  // Surge Catch only: 30/min ceiling
// ANTI_MANIP_SC_MC_LIQ_MAX removed Nov-10 — SC now uses ANTI_MANIP_MC_LIQ_RATIO_MAX_LOCKED (40×) same as other strategies

// ─── ALLOWED DEX GATE ────────────────────────────────────────────────────────
// Module-level so both detectStrategy() and scanForEntries() share one definition.
// Only trade coins on established AMMs; ungraduated pump.fun bonding-curve ('pump-fun')
// stays blocked.  PumpSwap variants cover likely DexScreener dexId spellings.
const ALLOWED_DEXES = new Set([
  'raydium',
  'pumpswap', 'pump_amm', 'pump-amm', 'pump_swap', 'pump-swap',
  'meteora',
  'orca',          // Solana AMM — confirmed blocked in logs (should be allowed)
]);
// PumpSwap variants — coins on these may still migrate to Raydium (secondary graduation),
// causing a temporary liq collapse that is NOT a rug. Positions entered via PumpSwap
// receive a 4-min grace window on sudden liq collapse before emergency exit fires.
// Raydium, Meteora, Orca: fully settled — no migration risk — exit immediately on liq drain.
const PUMPSWAP_DEXES = new Set(['pumpswap','pump_amm','pump-amm','pump_swap','pump-swap']);
// ─── DIAGNOSTIC GATE COUNTERS ────────────────────────────────────────────────
// gateStats: per-scan (console only); gatePeriodStats: 20-scan window (sent to Telegram on heartbeat)
const gateStats       = { total:0, chain:0, liqFloor:0, price:0, honey:0, txns:0, avgT:0, ratio:0, young:0, dead:0, noAct:0, dex:0, age:0, mom:0, live:0, noMatch:0, hhhl:0, rsi:0 };
const gatePeriodStats = { total:0, chain:0, liqFloor:0, price:0, honey:0, txns:0, avgT:0, ratio:0, young:0, dead:0, noAct:0, dex:0, age:0, mom:0, live:0, noMatch:0, hhhl:0, rsi:0 };
// LP gate stats — per 20-scan period
const lpPeriodStats   = { checked:0, passed:0, failRisk:0, failLiq:0, failRatio:0, rcFail:0 };
// Strategy distribution — how many matched each strategy per period
const stratPeriodStats = { bb:0, am:0, sc:0, or:0, ps:0 };
// Gate simulation accumulator — per-filter independent rejection counts.
// Runs on ALL coins regardless of bypass flags (pure diagnostic — no early return).
const gateSimStats = {
  total:0,
  // Global gate (independent checks)
  liqFloor:0, honey:0, txns:0, avgT:0, ratio:0,
  youngBuy:0, youngTxns:0, dead:0, noAct:0, dex:0, age:0, mom:0,
  // Strategy gates (per-filter, independent)
  bbAge:0, bbCh24:0, bbCh1:0, bbM5Ch:0, bbBuy:0, bbTxns:0, bbLiq:0,
  amM5Ch:0, amBuy:0, amTxns:0, amLiq:0, amCh1:0,
  scAge:0, scM5Ch:0, scBuy:0, scTxns:0, scLiq:0, scAvgT:0,
  orAge:0, orCh24:0, orCh1:0, orBuy:0, orLiq:0, orBuys24:0,
  psAge:0, psCh1:0, psM5Ch:0, psBuy:0, psTxns:0, psLiq:0,
  // LP gate simulation (liq-floor checks — RugCheck risk can't be simulated here)
  lpBB:0, lpAM:0, lpSC:0, lpOR:0, lpPS:0, lpRatio:0
};

// ─── DYNAMIC POSITION SIZING ─────────────────────────────────────────────────
// Position scales with liquidity (1% of pool ≈ <1% price impact) and market cap.
// POSITION_SIZE env var is now the MAXIMUM cap — not a fixed amount.
// MC sweet spot ($25k–$200k): fast-moving small caps where small traders make the most.
const POS_FLOOR = 1;    // $1 minimum — allows small trial trades for real-mode testing

// ─── RANGE-TRADE MODE (Bottom Bounce id 0, Active Momentum id 1, Old Recovery id 3) ──
// When a position gains <5% in 30 minutes (slow movement), the bot identifies the
// support/resistance range and cycles in/out for consistent small profits.
//   • At resistance + declining momentum → take profit, add to re-entry watchlist
//   • At resistance + still rising       → skip exit, tighten SL to protect gain
//   • TP1/TP2/TP3 remain as guardrails for fast-moving positions
// Surge Catch (id 2) is exempt — it has its own stale-exit logic.
const RANGE_SLOW_MIN_AGE    = 30 * 60 * 1000;  // 30 min minimum hold before range check
const RANGE_SLOW_GAIN_MAX   = 0.05;             // <5% gain in 30 min = slow movement
const RANGE_RESISTANCE_PCT  = 1.02;             // price ≥ 2% above recent high = at resistance
const RANGE_SUPPORT_PCT     = 1.03;             // re-entry when price ≤ support × 1.03 (within 3%)
const RANGE_MIN_EXIT_GAIN   = 0.01;             // need at least 1% gain before range-cycling
const RANGE_REENTRY_BOUNCE  = 0.03;             // 3% bounce from support = re-entry signal
const RANGE_REENTRY_WINDOW  = 2 * 60 * 60 * 1000; // 2h watchlist expiry

// addr → { symbol, strategyId, strategyLabel, supportLevel, exitPrice, exitTime, dexUrl }
const rangeReentryWatchlist = new Map();

// ── MOMENTUM RE-ENTRY (AM id=1, SC id=2, PS id=4) ───────────────────────────
// After an SL close where loss ≤ 10% (or any profit), watch for higher-low reversal.
// Higher low = postExitLow > snapshotLow (structural low recorded at time of exit).
// Entry trigger = 3% bounce from that postExitLow (curve reversing from the dip).
// Window = 30 minutes. Sizing = standard dynamic (1% liq).
const MOMENTUM_REENTRY_STRATEGIES  = new Set([0, 1, 2, 3, 4]); // all strategies; BB+OR have no time limit
const MOMENTUM_REENTRY_BOUNCE_PCT  = 0.03;               // 3% bounce from postExitLow
const MOMENTUM_REENTRY_WINDOW_MS   = 30 * 60 * 1000;     // 30-min watch window
const MOMENTUM_REENTRY_MAX_LOSS    = -0.10;               // ignore if loss > 10% of size

// addr → { symbol, strategyId, strategyLabel, dexUrl, chain, liq, mcap, score,
//           ageMinutes, snapshotLow, postExitLow, exitPrice, exitTime, pnlPct }
const momentumReentryWatch = new Map();

// ── SL RE-ENTRY COOLDOWN (Nov-28) ─────────────────────────────────────────
// After a loss STOP_LOSS exit, blocks same-coin re-entry via regular scan until:
//   (a) Within 15 min: price recovers ABOVE the SL exit price (wick) → allow
//   (b) After  15 min: h1 change > +2% (confirmed upward structure)  → allow
//   (c) After  24h:    record auto-cleared, coin treated as fresh
// momentumReentryWatch entries bypass this gate (they have their own HH/HL logic).
const slReentryCooldown    = new Map();   // address → { exitPrice, exitTime }
const reentryBlock         = new Map();   // address → { unblockAt, reason } — absolute re-entry gate
const SL_REENTRY_H1_PCT    = 2;           // h1 must be > +2% after the 15-min block
const SL_REENTRY_BLOCK_MS  = 15 * 60 * 1000;    // 15-min hard block post-SL
const SL_REENTRY_EXPIRE_MS = 24 * 60 * 60 * 1000; // auto-clear after 24h

// ═════════════════════════════════════════════════════════════════════════════
// ─── CORE OPERATING PRINCIPLE ─────────────────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════
// This bot exists to make profit. Losses are permitted ONLY when unavoidable.
// Every feature — exit timing, entry gates, slot management, TP/SL placement,
// range cycling, trailing SL decisions — must serve this principle.
// Never hold a flat position hoping it recovers; extract value from the range.
// Never accept a loss when a smarter exit or hold could have avoided it.
// ═════════════════════════════════════════════════════════════════════════════

// ─── FIREBASE INIT ────────────────────────────────────────────────────────────
let db;
let firebaseError = null;
try {
  const projectId   = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const rawKey      = process.env.FIREBASE_PRIVATE_KEY || '';
  // Handle both literal \n (pasted from JSON) and actual newlines
  const privateKey  = rawKey.replace(/\\n/g, '\n');

  if (_requireError) throw new Error('firebase-admin module failed to load: ' + _requireError);
  if (!projectId)   throw new Error('FIREBASE_PROJECT_ID missing');
  if (!clientEmail) throw new Error('FIREBASE_CLIENT_EMAIL missing');
  if (!rawKey)      throw new Error('FIREBASE_PRIVATE_KEY missing');
  if (!privateKey.includes('BEGIN')) throw new Error('FIREBASE_PRIVATE_KEY looks wrong — does not contain BEGIN. Raw length: ' + rawKey.length + ', first 30 chars: ' + rawKey.slice(0,30));

  console.log('[BOT] Firebase init — project:', projectId);
  initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
  db = getFirestore();
  console.log('[BOT] Firebase connected ✓');
} catch(e) {
  firebaseError = e.message;
  console.error('[BOT] Firebase init failed:', firebaseError);
  // Do NOT exit — bot stays alive, will report error via Telegram in main()
}

// ═════════════════════════════════════════════════════════════════════════════
// ─── 4-STRATEGY SYSTEM  (20 total slots) ─────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════
const STRATEGIES = [
  {
    id: 0,
    label: '📉 BOTTOM BOUNCE',
    maxSlots: 20, // unlimited — competes openly for global slots with id 1 and id 3
    desc: '1h+ old token caught at the bottom going up',
    // Nov-27: re-enabled — running all 5 strategies to let diagnostic data show which performs best
    // ── Entry criteria ──
    // Nov-30: open-gate observation — age floor removed; liq floor 5k; ceilings off
    // Behavioral signals (bounce thesis) remain; data will show optimal age/liq/mcap
    maxCh24: -5,        // needs some pullback
    minCh24: -85,       // not a dead coin
    maxCh1: 12,
    minCh1: -8,         // h1 turning; not in freefall
    minM5Ch: 0,
    minBuyPct: 52,
    minLiq: 5000,       // Nov-30: 18k→5k — open observation floor
    minLiqLocked: 3000, // Nov-30: 12k→3k — open observation floor
    minM5Txns: 2,       // Nov-30: 3→2 — keep minimal activity signal
    rugCheckMaxRisk: 75,
    rugCheckMaxUnlockedRisk: 60,
    // ── TP / SL (standard 3-step) ──
    tp1x: 1.20, tp2x: 1.45, tp3x: 2.00,
    slx: 0.90,          // –10% SL: if a bounce thesis fails –10%, thesis is wrong
    initialTrailPct: 12,
  },
  {
    id: 1,
    label: '⚡ ACTIVE MOMENTUM',
    maxSlots: 20, // unlimited — competes openly for global slots with id 0 and id 3
    desc: 'Any age trending upward — hours or days of live momentum',
    // ── Entry criteria ──
    // No age cap — AM applies to any coin with active momentum regardless of age
    // (from 1h all the way to multi-day trending coins).
    // SC (id=2) handles the aggressive surge for 1h–24h coins; AM and SC
    // compete on score when both criteria are met and the highest scorer wins.
    // Nov-30: open-gate observation — age/liq/mcap ceilings removed; floors lowered
    // Behavioral signals remain; data will show optimal ranges per strategy
    minM5Ch: 0,
    minM5Txns: 5,
    minBuyPct: 50,
    minCh1: -2,
    maxCh1: 100,
    minMcap: 5000,      // Nov-30: 12k→5k — open floor
    minLiq: 5000,       // Nov-30: 8k→5k — open floor
    minLiqLocked: 3000, // Nov-30: 8k→3k — open floor
    // maxMcap, maxLiq, minAgeMinutes, maxAgeDays: removed for observation run
    // ── TP / SL (partial profit — sell in bits) ──
    tp1x: 1.28, tp2x: 1.70, tp3x: 3.00,  // Nov-9: TP1 at +28% — captures the common 20–40% pop
    slx: 0.80,           // Nov-26: 0.86→0.80 — 20% SL; tighter exit cuts loss per trade
    initialTrailPct: 12, // Nov-9: tighter trail locks in gains faster
    usePartialProfit: true,  // stage-based selling like old Alpha
  },
  {
    id: 2,
    label: '🚀 SURGE CATCH',
    // Nov-27: re-enabled — running all 5 strategies to let diagnostic data show which performs best
    maxSlots: 20, // competes for all global slots — last 5 reserved exclusively via SURGE_RESERVED logic
    desc: '1h to 24h old — surging hard mid-flight, catch it now',
    // ── Entry criteria — use m5 as primary signal, not h1 ──
    // h1 is a lagging indicator — the surge may already be over by then
    // m5 catches it while it's still happening
    // Nov-30: open-gate observation — age/liq/mcap ceilings removed; floors lowered
    minM5Ch: 3,          // surge signal — keep
    minM5Txns: 8,
    minCh1: 0,
    minBuyPct: 52,
    minMcap: 5000,      // Nov-30: 15k→5k — open floor
    minLiq: 5000,       // Nov-30: 10k→5k — open floor
    minLiqLocked: 3000, // Nov-30: 10k→3k — open floor
    // maxMcap, maxLiq, minAgeDays, maxAgeDays: removed for observation run
    // ── TP / SL (quick first profit, trail the rest) ──
    tp1x: 1.30, tp2x: 2.00, tp3x: 4.00,  // Nov-9: genuine surges can run far
    slx: 0.80,           // Nov-26: 0.85→0.80 — 20% SL
    initialTrailPct: 18,
    usePartialProfit: true,  // take bits on the way up
  },
  {
    id: 3,
    label: '📈 OLD RECOVERY',
    maxSlots: 20, // unlimited — competes openly for global slots with id 0 and id 1
    desc: '1 day+ established coin recovering steadily',
    // Nov-27: re-enabled — running all 5 strategies to let diagnostic data show which performs best
    // ── Entry criteria ──
    // Nov-30: open-gate observation — age floor removed; liq floor lowered
    // OR behavioral signals (recovery trend) remain unchanged
    minCh24: 0.5,
    minCh1: 0.5,
    maxCh1: 20,
    minBuyPct: 50,
    minLiq: 5000,       // Nov-30: 28k→5k — open floor
    minLiqLocked: 3000, // Nov-30: 18k→3k — open floor
    minBuys24: 10,      // Nov-30: 15→10 — slightly lower for open run
    // minAgeDays: removed for observation run
    // ── TP / SL (conservative) ──
    tp1x: 1.12, tp2x: 1.30, tp3x: 1.65,
    slx: 0.92,
    initialTrailPct: 8,
  },
  {
    id: 4,
    label: '🎯 PUMP SPEC',
    maxSlots: 20, // Nov-11: removed per-strategy cap — all strategies compete freely for the global 20 slots
    desc: 'pump.fun / PumpSwap < 1 hour old — speculative pullback entry',
    // ── Entry criteria ──
    // Nov-30: open-gate observation — age ceiling/floor removed; liq/mcap ceilings off
    minLiq: 5000,       // Nov-30: 8k→5k — open floor
    minLiqLocked: 3000, // Nov-30: 8k→3k — open floor
    minMcap: 5000,      // Nov-30: 12k→5k — open floor
    minH1Ch: 0,         // Nov-30: 2→0 — observe all; data will show optimal
    // maxAgeDays, minAgeMinutes, maxLiq, maxMcap: removed for observation run
    minM5Ch: -5,         // allow pullback entry — not chasing the top
    maxM5Ch: 4,          // Nov-11: 2→4 — wider pullback window; allows more entry points
    minM5Sells: 1,       // at least one sell — confirms real 2-sided trading
    minBuyPct: 50,       // Nov-11: 55→50 — marginal buyer edge enough for speculative entries
    minM5Txns: 6,        // Nov-11: 10→6 — allow thinner activity
    maxMcLiqRatio: 60,   // more lenient ratio for thin pump pools
    rugCheckMaxRisk: 65, // Nov-13: 50→65 — +25% from prior 50; still below standard 75 (pump.fun is higher risk)
    // ── SL / TP (custom schedule — handled in monitor loop for id=4) ──
    slx: 0.80,           // Nov-26: 0.60→0.80 — 20% SL
    // Nov-12: removed maxPositionSize:50 — now respects /setsize ceiling like all other strategies
    // SL phases (see monitorPositions Strategy 5 block):
    //   0–19%:   flat −40% from entry
    //  20–59%:   break-even lock (SL = entry)
    //  60–79%:   −35% trail from ATH
    //  80–99%:   −30% trail from ATH
    // 100%+:     capital recovery (sell enough to recover invested amount)
    //  post-recovery: −25% → −20% → −15% → −10% floor trail
    //   at 4× (300% gain): profit halving — sell 50% of remaining
    initialTrailPct: 40,  // used for display only; actual trail managed in monitor
  },
];

// ── UNIVERSAL PROGRESSIVE TRAILING SL ────────────────────────────────────────
// All positions use one universal progressive trailing system:
//   • Activates at +25% gain from entry (Nov-9: was +50% — most trades never reached it)
//   • Trail starts at 50% below ATH, tightens 5% per +20% ATH move, floor 10%
//   • SL never within 10% of current price (buffer)
//   • SL never below entryPrice (zero-loss guarantee after +25%)
// See main position loop for the implementation.
// ─────────────────────────────────────────────────────────────────────────────

// Dynamic position size: 1% of pool liquidity × market cap multiplier, capped at ceiling.
// MC sweet spot ($25k–$200k) gets a 1.3× boost — these coins can 2x–5x fast for small traders.
// Large caps (>$2M) are reduced — a $100 position barely moves the needle there.
function calcDynamicPositionSize(liq, mcap, ceiling = POSITION_SIZE) {
  const base = liq * 0.01;  // 1% of pool — keeps price impact under ~1%
  const mcMult =
    mcap < 25000    ? 0.5 :   // ultra-micro — too risky, minimize
    mcap <= 200000  ? 1.3 :   // sweet spot $25k–$200k — size up for fast gains
    mcap <= 2000000 ? 1.0 :   // standard small cap
    mcap <= 20000000? 0.8 :   // mid cap — our $100 barely matters, pull back
                      0.6;    // large cap — we're dust here, don't overexpose
  return Math.max(POS_FLOOR, Math.min(base * mcMult, ceiling));
}

// Moon bag SL: returns the current SL fraction (e.g. 0.20 = 20%) based on
// how much the moon bag position has gained since its own entry price.
function getMoonBagSL(gainFromEntry) {
  for (const [minGain, sl] of MOON_BAG_SL_SCHEDULE) {
    if (gainFromEntry >= minGain) return sl;
  }
  return MOON_BAG_INITIAL_SL;
}

// ── TIER CONFIGURATION ─────────────────────────────────────────────────────
// Three tiers determined by dynamic position size at entry.
//   Tier 1 (Micro, $20–50):   10k–25k liq — volatile, wide SL, quick TP
//   Tier 2 (Small, $50–200):  25k–75k liq — moderate, balanced SL/TP
//   Tier 3 (Medium, $200+):   75k+ liq    — stable, tight SL, patient TP
//
// Milestones: each entry locks a floor at (gainPct × posSize × (1−trailPct)).
// notionalGain = gain × posSize ($ gain on FULL position from entry — used as
// the reference even after partial sells so milestones stay consistent).
// TP1 = capital recovery at tp1GainPct. TP2 = gain share at tp2GainPct.
// ─────────────────────────────────────────────────────────────────────────────
function getTierConfig(tier) {
  const cfgs = {
    1: { // Micro: $20–$50
      entrySLPct: 15, tp1GainPct: 50, tp2GainPct: 200,  // Nov-26: 50→20% SL | Nov-28: 20→15% (RSI/MACD gate earns tighter SL)
      milestones: [
        { gainPct: 0.50, trailPct: 0.30 }, // TP1 trigger  → floor = 35% of posSize
        { gainPct: 0.80, trailPct: 0.25 }, //              → floor = 60% of posSize
        { gainPct: 1.10, trailPct: 0.20 }, //              → floor = 88% of posSize
        { gainPct: 1.40, trailPct: 0.15 }, //              → floor = 119% of posSize
        { gainPct: 1.70, trailPct: 0.10 }, //              → floor = 153% of posSize
      ],
    },
    2: { // Small: $50–$200
      entrySLPct: 15, tp1GainPct: 40, tp2GainPct: 150,  // Nov-26: 40→20% SL | Nov-28: 20→15%
      milestones: [
        { gainPct: 0.40, trailPct: 0.30 }, // TP1 trigger  → floor = 28% of posSize
        { gainPct: 0.65, trailPct: 0.25 }, //              → floor = 48.75% of posSize
        { gainPct: 0.90, trailPct: 0.20 }, //              → floor = 72% of posSize
        { gainPct: 1.15, trailPct: 0.15 }, //              → floor = 97.75% of posSize
        { gainPct: 1.40, trailPct: 0.10 }, //              → floor = 126% of posSize
      ],
    },
    3: { // Medium: $200+
      entrySLPct: 15, tp1GainPct: 30, tp2GainPct: 100,  // Nov-26: 30→20% SL | Nov-28: 20→15%
      milestones: [
        { gainPct: 0.30, trailPct: 0.30 }, // TP1 trigger  → floor = 21% of posSize
        { gainPct: 0.50, trailPct: 0.25 }, //              → floor = 37.5% of posSize
        { gainPct: 0.70, trailPct: 0.20 }, //              → floor = 56% of posSize
        { gainPct: 0.90, trailPct: 0.15 }, //              → floor = 76.5% of posSize
        { gainPct: 1.15, trailPct: 0.10 }, //              → floor = 103.5% of posSize
      ],
    },
  };
  return cfgs[tier] || cfgs[1];
}

// ═════════════════════════════════════════════════════════════════════════════
// ─── STRATEGY DETECTOR ───────────────────────────────────────────────────────
// Returns { strategy, score, ...coin data } or null
// ═════════════════════════════════════════════════════════════════════════════
function detectStrategy(pair, openStrategies) {
  // Dec-14: in pure mode OPEN MODE is set aside — the old strategy bands never apply and the basic safety gates always do.
  const _sfa = strategyFiltersActive && !pureModeEnabled;
  const _ggb = globalGatesBypass && !pureModeEnabled;
  const _psg = pureModeEnabled && pureIsPaper();   // paper pure: the spec's basic gates replace the old ones (liquidity by age, sellability, supported venue)
  const now     = Date.now();
  const created = pair.pairCreatedAt || (now - 86400000 * 30);
  const ageDays    = (now - created) / 86400000;
  const ageMinutes = ageDays * 1440; // Nov-27: moved up — needed by honeyMinSells before line 750
  const liq     = pair.liquidity?.usd || 0;
  const vol24   = pair.volume?.h24 || 0;
  const m5Vol   = pair.volume?.m5  || 0;   // 5-min USD volume (anti-manipulation)
  const mcap    = pair.fdv || pair.marketCap || 1;
  const ch1Raw  = pair.priceChange?.h1;                                 // null = no data
  const ch1     = ch1Raw == null ? null : parseFloat(ch1Raw);
  const ch6     = parseFloat(pair.priceChange?.h6  || 0);  // 6h price change (DexScreener field)
  const ch24    = parseFloat(pair.priceChange?.h24 || 0);
  const m5Ch    = parseFloat(pair.priceChange?.m5  || 0);
  const buys24  = pair.txns?.h24?.buys  || 0;
  const sells24 = pair.txns?.h24?.sells || 0;
  const m5Buys  = pair.txns?.m5?.buys   || 0;
  const m5Sells = pair.txns?.m5?.sells  || 0;
  const m5Txns  = m5Buys + m5Sells;
  const total24 = buys24 + sells24;
  const buyPct  = total24 > 0 ? (buys24 / total24) * 100 : 50;
  const price   = parseFloat(pair.priceUsd || 0);
  const addr    = (pair.baseToken?.address || '').trim();
  const volMcap     = mcap > 0 ? vol24 / mcap : 0;
  // Anti-manipulation derived metrics
  const avgTrade    = m5Txns > 0 && m5Vol > 0 ? m5Vol / m5Txns : null; // null = data missing, skip filter
  const mcLiqRatio  = liq > 0 ? mcap / liq : 999;
  const mcSweetSpot = mcap >= 25000 && mcap <= 200000; // fast-doubling range for small traders
  const m5BuyRate   = m5Buys / 5; // buys per minute (direct from m5 txn data)

  // Universal hard filters
  const isSolana = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
  const isEVM    = /^0x[0-9a-fA-F]{40}$/.test(addr);
  gateStats.total++;
  const rej = gate => { gateStats[gate]++; return null; };
  if (!isSolana && !isEVM) return rej('chain');

  // ── GATE SIMULATION ACCUMULATOR ──────────────────────────────────────────────
  // Runs on ALL coins regardless of bypass flags — no early returns.
  // Shows which individual filters block the most coins independently.
  // Uses same variable values as the real gate (liq, ch1, m5Ch, etc. already computed above).
  {
    const simAgeMin  = (now - created) / 60000;
    const simDexId   = pair.dexId || '';
    const simIsPSwap = ['pumpswap','pump_amm','pump-amm','pump_swap','pump-swap'].includes(simDexId);
    gateSimStats.total++;

    // — Global gate (independent checks — mirrors real gate logic) —
    if (liq < 500)                                                   gateSimStats.liqFloor++;
    if (sells24 === 0 && buys24 > 10)                                gateSimStats.honey++;
    if (m5Txns > ANTI_MANIP_M5_TXNS_MAX)                            gateSimStats.txns++;
    if (avgTrade !== null && avgTrade < ANTI_MANIP_AVG_TRADE_FLOOR)  gateSimStats.avgT++;
    if (mcLiqRatio > ANTI_MANIP_MC_LIQ_RATIO_MAX_LOCKED)            gateSimStats.ratio++;
    if (ageDays < 1) {
      if (buyPct < 10)  gateSimStats.youngBuy++;
      if (m5Txns < 1)   gateSimStats.youngTxns++;
    }
    // Dead coin simulation (mirrors the two branches of the real dead guard)
    {
      let simDeadFail = false;
      if (ch1 === null) {
        const pass = (simAgeMin >= 60 && simAgeMin < 240 && m5Ch >= -20)
                  || (m5Ch >= -20);
        if (!pass) simDeadFail = true;
      } else if (Math.abs(ch1) < 0.5) {
        const pass = (simAgeMin >= 60 && simAgeMin < 240 && m5Ch >= -20)
                  || (ch24 <= 0 && buyPct >= 10 && liq >= 500)
                  || (m5Ch >= -20);
        if (!pass) simDeadFail = true;
      }
      if (simDeadFail) gateSimStats.dead++;
    }
    if (!m5Txns || m5Txns < 1)             gateSimStats.noAct++;
    if (!ALLOWED_DEXES.has(simDexId))      gateSimStats.dex++;
    if (simAgeMin < 1)                     gateSimStats.age++;
    if (m5Ch !== null && m5Ch < -20)       gateSimStats.mom++;

    // — BB strategy gates (independent — reflects NEW thresholds) —
    if (!(ageDays >= 0.042))                           gateSimStats.bbAge++;
    if (!(ch24 <= -5 && ch24 >= -85))                  gateSimStats.bbCh24++;
    if (!(ch1 >= -8 && ch1 <= 12))                     gateSimStats.bbCh1++;
    if (!(m5Ch >= 0))                                  gateSimStats.bbM5Ch++;
    if (!(buyPct >= 55))                               gateSimStats.bbBuy++;
    if (!(m5Txns >= 3))                                gateSimStats.bbTxns++;  // NEW: 5→3
    if (!(liq >= 12000))                               gateSimStats.bbLiq++;   // minLiqLocked=12000 (Nov-13 raised)

    // — AM strategy gates (independent — reflects NEW thresholds) —
    if (!(m5Ch >= 0))                                  gateSimStats.amM5Ch++;  // NEW: 0.5→0
    if (!(buyPct >= 52))                               gateSimStats.amBuy++;
    if (!(m5Txns >= 8))                                gateSimStats.amTxns++;
    if (!(liq >= 12000))                               gateSimStats.amLiq++;   // minLiqLocked=12000 (Nov-13 raised)
    if (!(ch1 >= -2))                                  gateSimStats.amCh1++;

    // — SC strategy gates (independent) —
    if (!(ageDays >= 0.042 && ageDays <= 1))           gateSimStats.scAge++;
    if (!(m5Ch >= 3))                                  gateSimStats.scM5Ch++;
    if (!(buyPct >= 55))                               gateSimStats.scBuy++;
    if (!(m5Txns >= 10))                               gateSimStats.scTxns++;
    if (!(liq >= 8000))                                gateSimStats.scLiq++;   // minLiqLocked=8000 (Nov-13 raised)
    if (avgTrade !== null && !(avgTrade >= 15))        gateSimStats.scAvgT++;  // ANTI_MANIP_SC_AVG_TRADE

    // — OR strategy gates (independent — reflects NEW thresholds) —
    if (!(ageDays >= 1))                               gateSimStats.orAge++;
    if (!(ch24 >= 0.5))                                gateSimStats.orCh24++;  // NEW: 2→0.5
    if (!(ch1 >= 0.5 && ch1 <= 20))                    gateSimStats.orCh1++;
    if (!(buyPct >= 50))                               gateSimStats.orBuy++;
    if (!(liq >= 18000))                               gateSimStats.orLiq++;   // minLiqLocked=18000 (Nov-13 raised)
    if (!(buys24 >= 15))                               gateSimStats.orBuys24++;

    // — PS strategy gates (independent — pump.fun / PumpSwap only) —
    if (ageDays > 0.042)                               gateSimStats.psAge++;   // too old for PS
    if (!(ch1 >= 2))                                   gateSimStats.psCh1++;   // null >= 2 → false → counted
    if (!(m5Ch >= -5 && m5Ch <= 4))                    gateSimStats.psM5Ch++;
    if (!(buyPct >= 50))                               gateSimStats.psBuy++;
    if (!(m5Txns >= 6))                                gateSimStats.psTxns++;
    if (!(liq >= 6000))                                gateSimStats.psLiq++;   // minLiqLocked=6000 (Nov-13 raised)

    // — LP gate simulation (liq-floor checks — RugCheck risk can't be simulated here) —
    if (liq < 18000) gateSimStats.lpBB++;   // BB minLiq=18000 (Nov-13 raised)
    if (liq < 18000) gateSimStats.lpAM++;   // AM minLiq=18000 (Nov-13 raised)
    if (liq < 12000) gateSimStats.lpSC++;   // SC minLiq=12000 (Nov-13 raised)
    if (liq < 28000) gateSimStats.lpOR++;   // OR minLiq=28000 (Nov-13 raised)
    if (liq < 8000)  gateSimStats.lpPS++;   // PS minLiq=8000  (Nov-13 raised)
    if (mcLiqRatio > ANTI_MANIP_MC_LIQ_RATIO_MAX) gateSimStats.lpRatio++; // unlocked ratio gate
  }

  if (_psg) {
    if (liq < pureMinLiq(ageMinutes)) return rej('liqFloor');   // spec minimum liquidity by age (relaxed profile)
  } else if (!_ggb) {
    if (liq < 3000) return rej('liqFloor'); // $3,000 absolute floor — below this, any position faces severe slippage (restored Nov-14)
  }
  if (!_psg && (diagnosticMode || globalGatesBypass) && liq < DIAG_MIN_LIQ) return rej('liqFloor'); // Nov-19: when gates bypassed, still enforce $8k floor
  if (price <= 0)  return rej('price');  // always keep — zero price breaks arithmetic
  // Level 1 — Always-on honeypot guard (applies even in diagnostic/bypass mode).
  // ≥3 sell txns required: a real tradeable token will have had multiple sellers.
  // Exception: coins < 90 min old may not have accumulated 3 sells yet — 1 sell is enough
  // to confirm two-sided trading on a fresh pump. PS targets 10–60 min coins; this unblocks them.
  const honeyMinSells = ageMinutes < 90 ? 1 : 3; // Nov-27: relax for fresh coins (<90 min)
  if (sells24 < honeyMinSells) return rej('honey');
  // Nov-30: age gate moved here — always enforced regardless of /skipgates
  // Sub-1-min coins have no price history and can't be evaluated by HH/HL
  if (!_psg && ageMinutes < 1) return rej('age');
  if (!_ggb) {
    // (old sells24===0 check superseded by always-on sells24<3 above)

    // ── ANTI-MANIPULATION GLOBAL FILTER ────────────────────────────────────────
    // Only the extreme thin-pool gate remains — TA scoring handles txn/trade quality.
    if (!_psg && mcLiqRatio > ANTI_MANIP_MC_LIQ_RATIO_MAX_LOCKED) return rej('ratio');       // 40× hard cap (not in the spec — off in paper pure)
  }

  // ageMinutes declared at top of function (after ageDays) — needed by honeyMinSells and dead coin guard

  // Nov-30: Young coin gate, dead coin guard, and txns/avgTrade ceilings removed.
  // TA scoring (computeTATrendScore) handles trend quality for all coin ages.
  // Only the 7 universal gates remain above.

  const dexId     = pair.dexId || '';
  const isPumpFun = dexId === 'pump-fun';

  if (!_ggb) {
    // ── ACTIVITY RECENCY GATE (universal) ─────────────────────────────────────
    // m5Txns < 1 means the coin has gone completely quiet — skip it.
    if (!_psg && (!m5Txns || m5Txns < 1)) return rej('noAct');

    // ── GRADUATED-DEX GATE (universal) ────────────────────────────────────────
    if (!ALLOWED_DEXES.has(dexId)) {
      const s5Open = openStrategies.some(st => st.id === 4);
      if (!(isPumpFun && s5Open)) {
        if (dexId && dexId !== 'pump-fun' && dexId !== 'pumpfun') {
          console.log(`[DEX-GATE] Blocked: dexId="${dexId}" symbol=${pair.baseToken?.symbol}`);
        }
        return rej('dex');
      }
    }

    // (age gate moved above — applies even with /skipgates active)

    // ── RISING MOMENTUM GATE ────────────────────────────────────────────────
    // The bot must only enter when the coin is actively moving UP — not during a
    // pullback or nosedive. Two checks, both must agree:
    //
    //   1. m5Ch > 0  — DexScreener confirms positive 5-min momentum at scan time
    //   2. priceHistory rising — if we have live price readings for this coin,
    //      the most recent reading must be ≥ the reading 2 ticks ago (6 seconds).
    //      This catches coins that peaked between scans and are now coming down.
    //
    // Nov-30: Momentum gate removed — TA scoring (computeTATrendScore) evaluates price
    // direction and strength via EMA, MACD, linear regression and ADX. A -15% m5 crash
    // will naturally fail Group A direction indicators; no separate m5Ch floor needed.
  } // end globalGatesBypass check

  const base = {
    addr, price, liq, mcap, vol24, buyPct, buys24, ch1, ch6, ch24, m5Ch, m5Txns,
    m5Buys, m5Vol, m5BuyRate, avgTrade, mcLiqRatio, mcSweetSpot,
    ageDays, ageMinutes, volMcap,
    symbol: pair.baseToken?.symbol || '???',
    name:   pair.baseToken?.name   || '',
    chain:  pair.chainId || 'unknown',
    dexUrl: `https://dexscreener.com/${pair.chainId}/${addr}`,
    isPumpFun,
    dexId,          // Nov-12: propagate dexId so filterByLpLock gate 3.5 (PumpSwap pass-through) can read it
    pairAddress: pair.pairAddress || '', // pair/pool address — used by GeckoTerminal OHLCV fetch
  };

  // Try each open strategy, return first match with highest confidence
  const matches = [];

  for (const s of openStrategies) {
    if (s.disabled) continue; // Nov-18: skip strategies disabled in STRATEGIES definition
    let score = 50;
    let match = true;

    if (s.id === 0) {
      // ── BOTTOM BOUNCE — Path A only (Nov-9 overhaul) ────────────────────
      // Nov-11: pump.fun/PumpSwap coins now allowed — all strategies compete freely.
      // BB is ONLY for genuine oversold recovery: coin crashed 20–85%,
      // h1 turning up, m5 actively bouncing NOW with strong buyer conviction.
      if (_sfa) {
        if (s.minAgeDays != null && ageDays < s.minAgeDays) { match = false; } // ≥ 1h — PS takes the sub-1h coins
        if (match) match = ch24 <= s.maxCh24           // genuinely crashed (ch24 ≤ –20%)
             && ch24 >= s.minCh24           // not a dead coin (≥ –85%)
             && ch1 >= s.minCh1             // h1 turning — not in freefall
             && ch1 <= s.maxCh1             // h1 not already mooned
             && (s.minCh6 == null || ch6 >= s.minCh6)
             && m5Ch >= s.minM5Ch           // ACTIVELY bouncing in last 5 min (≥+1.5%)
             && buyPct >= s.minBuyPct       // strong buyer dominance (≥65%)
             && liq >= s.minLiqLocked       // relaxed floor — filterByLpLock enforces strict floor for unlocked LP
             && m5Txns >= s.minM5Txns;
      }
      // Nov-18: scoring runs regardless of strategyFiltersActive (matches AM/SC/OR pattern)
      // so BB competes fairly in diagnostic mode instead of always scoring 0
      if (match) {
        // Classic oversold: score on depth of drop + reversal strength
        score += Math.min(20, Math.abs(ch24) / 4);
        if (m5Ch > 3)    score += 15; else if (m5Ch > 1.5) score += 8;
        if (buyPct > 70) score += 15; else if (buyPct > 65) score += 8;
        if (m5Txns > 25) score += 10; else if (m5Txns > 12) score += 5;
        if (liq > 50000) score += 8;  else if (liq > 25000) score += 4;
        if (ch1 > 2)     score += 10; // confirmed reversal underway
        if (volMcap > 0.3) score += 5;
        if (mcSweetSpot) score += 10;
        if (avgTrade !== null) {
          if (avgTrade > 80) score += 5;
          else if (avgTrade < 30) score -= 10;
        }
      }
    }

    else if (s.id === 1) {
      // ── ACTIVE MOMENTUM ────────────────────────────────────────────────────
      // Nov-11: pump.fun/PumpSwap coins now allowed — all strategies compete freely.
      // Nov-19: always-on guards — apply even when strategy filters bypassed
      if (s.minAgeMinutes != null && ageMinutes < s.minAgeMinutes) { match = false; } // 1h floor — PS covers <1h
      if (s.maxMcap       != null && mcap       > s.maxMcap)       { match = false; } // 500k mcap cap (always-on)
      if (_sfa) {
        if (s.minAgeDays    != null && ageDays    < s.minAgeDays)    { match = false; } // age lower cap
        if (s.maxAgeDays    != null && ageDays    > s.maxAgeDays)    { match = false; } // 6h upper cap
        if (m5Txns < s.minM5Txns)  { match = false; }
        if (m5Ch < s.minM5Ch)      { match = false; } // POSITIVE direction required (was abs)
        if (ch1 < s.minCh1)        { match = false; }
        if (s.maxCh1 != null && ch1 > s.maxCh1) { match = false; } // already ran too hard — buying the top
        if (buyPct < s.minBuyPct)  { match = false; }
        if (liq < s.minLiqLocked)  { match = false; } // relaxed floor — strict floor enforced in filterByLpLock for unlocked LP
        if (s.maxLiq != null && liq > s.maxLiq) { match = false; } // Nov-26: 30k liq ceiling
        if (s.minMcap != null && mcap < s.minMcap) { match = false; } // Nov-26: $15k mcap floor
        // Anti-manipulation: require meaningful avg trade size (from strategy definition)
        if (s.minAvgTrade != null && avgTrade !== null && avgTrade < s.minAvgTrade) { match = false; }
      }
      if (match) {
        score += Math.min(20, m5Txns / 2);         // very active = more confidence
        if (m5Ch > 5)  score += 15; else if (m5Ch > 2) score += 8;
        if (buyPct > 65) score += 15; else if (buyPct > 58) score += 8;
        // Nov-18: ch1 scoring flipped — reward EARLY moves, penalise LATE ones.
        // A coin up 5–15% in the last hour is just starting; up 25%+ has likely peaked.
        if      (ch1 > 25) score -= 8;   // near exhaustion — penalise even though maxCh1=35 still allows it
        else if (ch1 > 15) score += 5;   // mid-move: moderate reward
        else if (ch1 >  5) score += 12;  // sweet spot — move just breaking out
        else if (ch1 >  2) score += 4;   // early stir
        // (ch1 ≤ 2 or negative: no bonus — wait for momentum confirmation)
        if (liq > 30000) score += 8; else if (liq > 15000) score += 4;
        if (volMcap > 1) score += 10; else if (volMcap > 0.4) score += 5;
        // MC sweet spot + avg trade quality
        if (mcSweetSpot) score += 10;
        if (avgTrade !== null) {
          if (avgTrade > 80) score += 5;
          else if (avgTrade < 30) score -= 10;
        }
      }
    }

    else if (s.id === 2) {
      // ── SURGE CATCH ────────────────────────────────────────────────────────
      // Nov-11: pump.fun/PumpSwap coins now allowed — all strategies compete freely.
      // Primary signal: m5 activity — catch it WHILE it's happening
      // Nov-19: always-on guard — apply even when strategy filters bypassed
      if (s.maxMcap != null && mcap > s.maxMcap) { match = false; } // $500k mcap cap
      if (_sfa) {
        if (s.minAgeDays != null && ageDays < s.minAgeDays) { match = false; } // ≥ 1h — PS takes the sub-1h coins
        if (s.maxAgeDays != null && ageDays > s.maxAgeDays) { match = false; } // over 24h → AM
        if (m5Ch < s.minM5Ch)      { match = false; } // must be moving in last 5 min
        if (m5Txns < s.minM5Txns)  { match = false; } // must be very active
        if (ch1 < s.minCh1)        { match = false; } // h1 confirms uptrend
        if (buyPct < s.minBuyPct)  { match = false; }
        if (liq < s.minLiqLocked)  { match = false; } // relaxed floor — strict floor enforced in filterByLpLock for unlocked LP
        // Stricter anti-manipulation for Surge Catch (high-risk, bot-targeted strategy)
        if (avgTrade !== null && avgTrade < ANTI_MANIP_SC_AVG_TRADE) { match = false; }
        if (m5Txns > ANTI_MANIP_SC_TXNS_MAX)                         { match = false; }
        if (mcLiqRatio > ANTI_MANIP_MC_LIQ_RATIO_MAX_LOCKED)         { match = false; } // 40× gate — filterByLpLock tightens to 30× for unlocked LP
      }
      if (match) {
        score += Math.min(25, m5Ch * 3);             // bigger m5 move = higher score
        if (m5Txns > 50) score += 15; else if (m5Txns > 30) score += 10; else if (m5Txns > 20) score += 5;
        if (buyPct > 70) score += 15; else if (buyPct > 62) score += 8;
        if (m5Ch > 10)   score += 12; else if (m5Ch > 5) score += 7;   // speed of surge
        if (ch1 > 20)    score += 8;  else if (ch1 > 8)  score += 4;   // h1 momentum bonus
        if (liq > 20000) score += 6;  else if (liq > 8000) score += 3;
        // Penalty: volume/mcap ratio too extreme = possible wash trading
        if (volMcap > 10) score -= 10;
        // NOTE: No range-spike scoring penalty for Surge Catch.
        // A genuine surge WILL have high ch1 relative to ch24 — penalising that ratio
        // directly blocks the pattern this strategy is designed to catch.
        // Range-top protection is handled in the entry loop via priceHistory.
        // MC sweet spot + avg trade quality
        if (mcSweetSpot) score += 10;
        if (avgTrade !== null) {
          if (avgTrade > 80) score += 5;
          else if (avgTrade < 50) score -= 5; // SC requires cleaner signal
        }
      }
    }

    else if (s.id === 3) {
      // ── OLD RECOVERY ───────────────────────────────────────────────────────
      // Nov-11: pump.fun/PumpSwap coins now allowed — all strategies compete freely.
      // Nov-12: minAgeDays = 1 — any coin ≥ 1 day old qualifies for Old Recovery.
      if (_sfa) {
        if (ageDays < s.minAgeDays)  { match = false; }
        if (ch24 < s.minCh24)        { match = false; }
        if (ch1 < s.minCh1)          { match = false; }
        if (ch1 > s.maxCh1)          { match = false; } // spike guard
        if (s.minCh6 != null && ch6 < s.minCh6) { match = false; } // 6h sustained momentum
        // Enter quickly when momentum is live — m5 must also be positive right now
        if (s.minM5Ch != null && m5Ch < s.minM5Ch) { match = false; }
        if (buyPct < s.minBuyPct)    { match = false; }
        if (liq < s.minLiqLocked)    { match = false; } // relaxed floor — strict floor enforced in filterByLpLock for unlocked LP
        if (buys24 < s.minBuys24)    { match = false; }
        if (s.minAvgTrade != null && avgTrade !== null && avgTrade < s.minAvgTrade) { match = false; } // real buyers only
      }
      if (match) {
        score += Math.min(15, ch24 / 3);
        if (ch1 > 8)  score += 12; else if (ch1 > 3) score += 6;
        if (buyPct > 55) score += 10; else if (buyPct > 50) score += 5;
        if (liq > 150000) score += 12; else if (liq > 40000) score += 7;
        if (buys24 > 100) score += 10; else if (buys24 > 50) score += 5;
        if (volMcap > 0.05) score += 5;
        // MC sweet spot + avg trade quality
        if (mcSweetSpot) score += 10;
        if (avgTrade !== null) {
          if (avgTrade > 80) score += 5;
          else if (avgTrade < 30) score -= 10;
        }
      }
    }

    else if (s.id === 4) {
      // ── PUMP SPECULATIVE (pump.fun + PumpSwap on pullback) ────────────────
      // pump.fun bonding-curve OR PumpSwap graduated coins only.
      const isPumpSwap = ['pumpswap','pump_amm','pump-amm','pump_swap','pump-swap'].includes(dexId);
      if (!isPumpFun && !isPumpSwap) {
        match = false;
      } else {
        // Nov-19: always-on guard — apply even when strategy filters bypassed
        if (s.minAgeMinutes != null && ageMinutes < s.minAgeMinutes) { match = false; } // 5-min rug-at-birth floor
        if (_sfa) {
          // < 1 hour only — older coins route to SC/AM
          if (s.maxAgeDays    != null && ageDays    > s.maxAgeDays)    { match = false; }
          // h1 must be strongly up — confirms an uptrend is running
          if (ch1 === null || ch1 < s.minH1Ch)              { match = false; }
          // m5 in pullback zone — not at the peak, not in freefall
          if (m5Ch < s.minM5Ch || m5Ch > s.maxM5Ch)         { match = false; }
          // at least one sell — confirms real 2-sided trading (not 100% buy-only pump)
          if (m5Sells < (s.minM5Sells || 1))                 { match = false; }
          if (buyPct < s.minBuyPct)                          { match = false; }
          if (m5Txns < s.minM5Txns)                          { match = false; }
          if (liq < s.minLiq)                                { match = false; }
          if (s.maxLiq != null && liq > s.maxLiq)           { match = false; } // Nov-26: 30k liq ceiling
          if (s.minMcap != null && mcap < s.minMcap)        { match = false; } // Nov-26: $15k mcap floor
          if (s.maxMcap != null && mcap > s.maxMcap)        { match = false; } // Nov-26: $120k mcap cap
          if (mcLiqRatio > s.maxMcLiqRatio)                  { match = false; }
        }
      } // end else (isPumpFun || isPumpSwap)

      if (match) {
        score += Math.min(20, m5Txns * 2);           // activity confidence
        if (ch1 > 20)   score += 15; else if (ch1 > 10) score += 8;
        if (buyPct > 70) score += 10; else if (buyPct > 60) score += 5;
        // Shallow pullback is the ideal entry (-2% to 0% m5)
        if (m5Ch >= -2 && m5Ch <= 0) score += 10;
        else if (m5Ch > 0 && m5Ch <= 1) score += 6; // modest positive fine too
        if (mcSweetSpot) score += 10;
        if (liq > 10000) score += 5; else if (liq > 5000) score += 2;
        if (avgTrade !== null) {
          if (avgTrade > 50) score += 5;
          else if (avgTrade < 10) score -= 5;
        }
      }
    }

    if (match) {
      score = Math.max(0, Math.min(100, Math.round(score)));
      matches.push({ strategy: s, score, ...base });
    }
  }

  if (matches.length === 0) return rej('noMatch');
  // Return the highest-scoring match
  matches.sort((a, b) => b.score - a.score);
  return matches[0];
}

// ─── STATE ────────────────────────────────────────────────────────────────────
const enteredToday       = new Set();
const alertCooldown      = new Map(); // set only on actual entry — guards the 30-min re-entry window
const pausedAlertCooldown = new Map(); // set on pause-mode signals — separate so it never blocks auto-entry
// Manual-mode alert windows: addr → { count, windowStart, coin, s, skipped }
// Up to 3 alerts per 5-min window; re-opens after window expires.
const manualAlertState  = new Map();
const MANUAL_WINDOW_MS  = 5 * 60 * 1000;   // 5-min window per token
const MANUAL_MAX_ALERTS = 3;               // max alerts within that window
// Block re-entry for 6h after SL or rug — prevents the triple-entry bug
// (address → timestamp of SL/rug close)
const recentSLCoins = new Map();
// Jupiter quote failure cooldown — after 2 consecutive scan-level failures, skip token 30 min
// Prevents retrying tokens Jupiter persistently can't route (empty-body 500s)
const quoteFailCooldown      = new Map(); // addr → { count: number, until: number }
const QUOTE_FAIL_COOLDOWN_MS = 30 * 60 * 1000; // 30-min block
const QUOTE_FAIL_THRESHOLD   = 1;               // block after first failure — new coins rarely recover within minutes
// Jito bundle failure cooldown — after 2 consecutive bundle failures, skip token 30 min
// Prevents spamming tokens whose swap TX Jito consistently rejects
const jitoBundleCooldown      = new Map(); // addr → { count: number, until: number }
const JITO_FAIL_COOLDOWN_MS   = 30 * 60 * 1000;
const JITO_FAIL_THRESHOLD     = 2;
// Guards against concurrent-tick races: positions currently being closed
// (added before the async Firestore write; cleared when done)
const closingNow    = new Set();
// Pullback watchlist — BB (id=0) and OR (id=3) coins wait here for support→bounce
// before entering. Each entry: { qualifiedAt, qualifiedPrice, low, inFlatZone, coin, expiry }
const pullbackWatchlist = new Map();
const SL_BLOCK_MS   = 6 * 60 * 60 * 1000; // 6 hours
let scanCount = 0;
// Daily loss limit state — set true when limit hit, cleared on /restart
let dayHaltedToday      = false;
let globalGatesBypass   = false; // /skipgates toggle — bypasses all global filters for diagnostics
let tierGateBypass      = false; // /skiptiers toggle — bypasses tiered entry gates only (default ON)
let lpLockBypass        = false; // /skiplp toggle  — bypasses filterByLpLock() for diagnostics
let autoEntryPaused     = false; // /pauseentry toggle — signals alert but bot skips auto-entry
let slTrailMode         = '30';  // /slbase toggle — SL trail base: '30' = tight 6-phase | '50' = wide phase
let telegramOffset      = 0; // for Telegram command polling

// ─── TREND-CONFIRMED ADDRESSES (partial-auto mode) ───────────────────────────
// Coins that have been in a position (any exit — TP or SL) are added here.
// In manual mode, these coins bypass the manual gate and auto-enter if they
// re-qualify through normal scan filters ("partial auto" behaviour).
// Populated from today's history on startup; updated live on every close.
const trendConfirmedAddrs = new Set();

// ─── TRADING PERIODS ──────────────────────────────────────────────────────────
// 4 non-overlapping UTC windows. autoMode=true → bot switches to AUTO at boundary.
// autoMode=false → bot switches to MANUAL. User can override within a period;
// the next boundary always resets to the period's default.
const TRADING_PERIODS = [
  {
    key: 'noise', name: 'Noise Period', emoji: '🔴', color: 'red',
    startH: 0,  startM: 0,  endH: 8,  endM: 0,
    autoMode: true, recommendation: 'Auto',
    description: 'Asia-only hours. Low volume, pump-and-dump micro-caps, bonding curve traps common.',
    tip: 'TA gate is active — use /manual if you want to pause entries.',
  },
  {
    key: 'moderate', name: 'Moderate Period', emoji: '🟡', color: 'yellow',
    startH: 8,  startM: 0,  endH: 13, endM: 30,
    autoMode: true, recommendation: 'Auto',
    description: 'EU morning. Moderate activity, inconsistent quality, caution advised.',
    tip: 'TA gate is active — use /manual if you want to pause entries.',
  },
  {
    key: 'quality', name: 'Quality Window', emoji: '🟢', color: 'green',
    startH: 13, startM: 30, endH: 22, endM: 0,
    autoMode: true, recommendation: 'Auto',
    description: 'US market hours. Real momentum tokens, best volume and liquidity.',
    tip: 'Bot catches qualifying coins as they launch.',
  },
  {
    key: 'latenight', name: 'Late Night', emoji: '🟡', color: 'yellow',
    startH: 22, startM: 0,  endH: 24, endM: 0,
    autoMode: true, recommendation: 'Auto',
    description: 'US evening session. Second wave of activity.',
    tip: 'Bot watches while you sleep.',
  },
];
let lastAnnouncedPeriodKey = null; // restored from Firestore on startup

function getCurrentTradingPeriod() {
  const now  = new Date();
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  for (const p of TRADING_PERIODS) {
    const start = p.startH * 60 + p.startM;
    const end   = p.endH === 24 ? 1440 : p.endH * 60 + p.endM;
    if (mins >= start && mins < end) return p;
  }
  return TRADING_PERIODS[0]; // fallback
}

function fmtUtcTime(h, m) {
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
}

async function checkTradingPeriod() {
  try {
    const period = getCurrentTradingPeriod();
    if (period.key === lastAnnouncedPeriodKey) return; // no change, nothing to do
    lastAnnouncedPeriodKey = period.key;

    // Auto-switch entry mode to this period's default
    autoEntryPaused = !period.autoMode;
    _tradingCfg = null; // bust config cache
    await db.collection('paper_config').doc('control').set({
      autoEntryPaused,
      currentPeriod: {
        key:            period.key,
        name:           period.name,
        emoji:          period.emoji,
        color:          period.color,
        recommendation: period.recommendation,
        description:    period.description,
        tip:            period.tip,
        autoMode:       period.autoMode,
        activeSince:    Date.now(),
      },
    }, { merge: true });

    const modeStr  = autoEntryPaused ? '🖐 MANUAL' : '🤖 AUTO';
    const override = period.autoMode ? '/manual to override' : '/auto to override';
    await sendTelegram(
      `${period.emoji} *${period.name.toUpperCase()}* — ${fmtUtcTime(period.startH, period.startM)} UTC\n\n` +
      `${period.description}\n\n` +
      `Bot switched to *${modeStr}*.\n` +
      `_${period.tip}_\n\n` +
      `Send /${period.autoMode ? 'manual' : 'auto'} to override.`
    );
  } catch(e) {
    console.error('[BOT] checkTradingPeriod error:', e.message);
  }
}

// ─── POSITION CACHE ───────────────────────────────────────────────────────────
// Reduces Firestore reads from ~250K/day to ~1.5K/day
// Full re-query every 300s; individual updates/closes patch in-place.
// Firebase Spark quota: 50k reads/day. With 22 open positions:
//   60s TTL  → ~31,680 reads/day (>60% of quota, leaves nothing for reports)
//   300s TTL → ~6,336 reads/day  (safe, well under quota)
let _posCache   = null;
let _posCacheAt = 0;
const POS_TTL   = 300000; // 5 minutes between full re-queries (was 60s, Dec-1)

// ─── DIAGNOSTIC TRADES CACHE ──────────────────────────────────────────────────
// diagnostic_trades collection is read by /status, hourly summary, and /diagreport.
// Without caching it burns ~600 reads/day (14+ docs × many calls). Cache for 5 min.
let _diagCache   = null;
let _diagCacheAt = 0;
const DIAG_TTL   = 300000; // 5 minutes

async function getDiagTrades() {
  const now = Date.now();
  if (_diagCache && now - _diagCacheAt < DIAG_TTL) return _diagCache;
  const snap = await db.collection('diagnostic_trades').get();
  _diagCache   = snap.docs.map(d => d.data());
  _diagCacheAt = now;
  return _diagCache;
}

// Call this after writing/deleting diagnostic_trades to keep cache fresh
function invalidateDiagCache() { _diagCacheAt = 0; }

// ─── HOURLY STATS (in-memory, resets after each hourly send) ─────────────────
// Mirrors daily stat increments for real trades only (same guard as daily stats).
// Covers trades closed/entered since the last hourly send (~1 hour).
// No Firestore reads — zero quota cost.
const _HOURLY_ZERO = () => ({
  grossProfit: 0, grossLoss: 0, fees: 0,
  trades: 0, wins: 0, losses: 0, capitalDeployed: 0,
  bb_pnl: 0, bb_trades: 0, bb_wins: 0,
  am_pnl: 0, am_trades: 0, am_wins: 0,
  sc_pnl: 0, sc_trades: 0, sc_wins: 0,
  or_pnl: 0, or_trades: 0, or_wins: 0,
  ps_pnl: 0, ps_trades: 0, ps_wins: 0,
});
let _hourlyStats      = _HOURLY_ZERO();
let _hourlyStatsStart = Date.now();

// ─── TRADING CONFIG CACHE ─────────────────────────────────────────────────────
// paper_config/control + paper_config/wallets cached for 30s
let _tradingCfg    = null;
let _tradingCfgAt  = 0;
let _walletsCache  = null;
let _walletsCacheAt = 0;
const CFG_TTL      = 30000; // 30s

// ─── DAILY STATS CACHE ───────────────────────────────────────────────────────
// getDailyStats() reads Firestore on every call — caching it for 60s means
// the monitor interval (PRICE_CHECK) no longer drives Firestore read volume.
// updateDailyStats() busts this cache so fresh P&L is always written correctly.
let _statsCache   = null;
let _statsCacheAt = 0;
const STATS_TTL   = 60000; // 60s

// ─── TRENDING CACHE ───────────────────────────────────────────────────────────
// addr (lowercase) → count of trending platforms it appears on (pump.fun + Birdeye)
// DexScreener boost addresses are merged in per-scan inside scanForEntries().
// Refreshed every 5 min; stale cache is used rather than blocking a scan.
let trendingAddrs     = new Map();
let trendingLastFetch = 0;
const TRENDING_TTL_MS = 5 * 60 * 1000; // refresh every 5 min

// ─── CANDIDATE POOL CACHE ────────────────────────────────────────────────────
// DexScreener fetching decoupled from evaluation:
//   refreshCandidatePool() — runs every 3 min, makes 100+ API calls
//   scanForEntries()       — runs every 15s, evaluates cached pool only
// Fixes rate-limiting (429 → silent 0 candidates) caused by 400+ req/min.
let _candidatePool    = [];      // cached DexScreener pairs
let _candidatePoolMap = new Map(); // cached trending map (addr → platform count)
let _candidatePoolAt  = 0;       // last refresh timestamp (ms)
const CANDIDATE_POOL_TTL = 3 * 60 * 1000; // refresh every 3 minutes

async function getTradingConfig() {
  const now = Date.now();
  if (_tradingCfg && now - _tradingCfgAt < CFG_TTL) return _tradingCfg;
  try {
    const doc = await db.collection('paper_config').doc('control').get();
    _tradingCfg   = doc.exists ? doc.data() : {};
    _tradingCfgAt = now;
  } catch { _tradingCfg = _tradingCfg || {}; }
  return _tradingCfg;
}

// Persist bypass flag state to Firestore so it survives restarts.
// Stored in paper_config/control as: gatesOpen, lpOpen, stratsSkipped
async function saveBypassFlags() {
  try {
    _tradingCfg = null; // bust config cache so next read picks up fresh values
    await db.collection('paper_config').doc('control').set({
      gatesOpen:        globalGatesBypass,
      tierGateOpen:     tierGateBypass,
      lpOpen:           lpLockBypass,
      stratsSkipped:    !strategyFiltersActive,
      autoEntryPaused:  autoEntryPaused,
      diagnosticMode:   diagnosticMode,
      diagnosticReal:   diagnosticReal,
      diagTradeCount:   diagnosticTradeCount,
      slTrailMode:      slTrailMode,
      newScoreEnabled:  newScoreEnabled,
      pureModeEnabled:  pureModeEnabled,
    }, { merge: true });
  } catch(e) {
    console.warn('[BOT] Could not persist bypass flags:', e.message);
  }
}

// Returns active wallets array, sorted by envKey (WALLET_1 first)
async function getWallets() {
  const now = Date.now();
  if (_walletsCache && now - _walletsCacheAt < CFG_TTL) return _walletsCache;
  try {
    const snap = await db.collection('paper_config').doc('wallets').collection('slots').get();
    _walletsCache = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(w => w.active !== false)
      .sort((a, b) => (a.envKey || '').localeCompare(b.envKey || ''));
    _walletsCacheAt = now;
  } catch { _walletsCache = _walletsCache || []; }
  return _walletsCache;
}

// Normalise DexScreener chainId → wallet chain key
function normaliseChain(chainId = '') {
  const c = chainId.toLowerCase();
  if (c === 'solana')                          return 'solana';
  if (c === 'ethereum' || c === 'eth')         return 'ethereum';
  if (c === 'bsc' || c === 'binance-smart-chain') return 'bsc';
  if (c === 'base')                            return 'base';
  if (c === 'arbitrum' || c === 'arbitrum-one') return 'arbitrum';
  return c; // passthrough for anything else
}

// Auto-select the best wallet for a given chain.
// Preference order: manually pinned override → first matching active wallet
async function selectWalletForChain(chain, cfg) {
  const wallets = await getWallets();
  const matching = wallets.filter(w => normaliseChain(w.chain) === chain && w.active !== false);
  if (!matching.length) return null;

  // Check manual override in config: cfg.activeWalletId[chain]
  const overrides = cfg.activeWalletId || {};
  if (overrides[chain]) {
    const pinned = matching.find(w => w.id === overrides[chain]);
    if (pinned) return pinned;
  }
  return matching[0]; // first active wallet for this chain
}

// Check if trader has queued an "add funds" request and apply it.
// Paper mode: credits virtual balance. Real mode: logs the deposit for records.
async function checkAddFunds(cfg) {
  const amount = parseFloat(cfg.addFunds || 0);
  if (!amount || amount <= 0) return;
  try {
    const today = new Date().toISOString().slice(0, 10);
    const newBalance = (parseFloat(cfg.paperBalance || 0)) + amount;

    // Credit the virtual balance and update today's start balance
    await db.collection('paper_config').doc('control').update({
      paperBalance: newBalance,
      addFunds: 0,
      lastFundsAddedAt: Date.now(),
    });
    const { stats: _statsCol } = await getCollections();
    await db.collection(_statsCol).doc(today).set(
      { startBalance: newBalance, fundsAdded: FieldValue.increment(amount) },
      { merge: true }
    );
    _tradingCfg = null; // bust cache so new balance is picked up

    const modeLabel = (cfg.tradingMode || 'paper') === 'real' ? 'Real' : 'Paper';
    await sendTelegram(
      `💵 *FUNDS ADDED — ${modeLabel} Mode*\n\n` +
      `Added: *+$${amount.toFixed(2)}*\n` +
      `New balance: *$${newBalance.toFixed(2)}*`
    );
    console.log(`[BOT] Funds added: +$${amount} → balance $${newBalance}`);
  } catch(e) {
    console.error('[BOT] checkAddFunds error:', e.message);
  }
}

// ─── REAL TRADE EXECUTION — Solana via Jupiter ────────────────────────────────
// Private key in Fly.io secret: process.env[wallet.envKey + '_PRIVATE_KEY']
// Supports base58 string (Phantom export) or JSON uint8 array.
// EVM chains (ETH/BSC/Base) remain paper-only for now.

const SOL_MINT  = 'So11111111111111111111111111111111111111112'; // Wrapped SOL
const SOL_RPC   = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';

// ── Helius (Dec-13) — free-plan test client. READ-ONLY: nothing in trading or scoring uses it yet. ──
// Key lives only in the Fly secret HELIUS_API_KEY. It is never logged or sent to Telegram (errors are scrubbed).
const HELIUS_KEY = process.env.HELIUS_API_KEY || '';
const heliusStats = { calls: 0, errors: 0, since: Date.now(), lastMs: null, lastError: null, byMethod: {} };
async function heliusRpc(method, params = []) {
  if (!HELIUS_KEY) throw new Error('HELIUS_API_KEY is not set');
  const t0 = Date.now();
  heliusStats.calls++;
  heliusStats.byMethod[method] = (heliusStats.byMethod[method] || 0) + 1;
  try {
    const res = await fetch('https://mainnet.helius-rpc.com/?api-key=' + encodeURIComponent(HELIUS_KEY), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => ({}));
    heliusStats.lastMs = Date.now() - t0;
    if (!res.ok || body.error) throw new Error(`HTTP ${res.status}${body.error ? ' ' + (body.error.message || JSON.stringify(body.error)) : ''}`);
    return body.result;
  } catch (e) {
    heliusStats.errors++;
    heliusStats.lastError = String(e.message || e).split(HELIUS_KEY).join('***').slice(0, 160);
    throw new Error(heliusStats.lastError);
  }
}

// ── Helius Tier A: on-chain token safety check (Dec-13) ─────────────────────────────────────────
// Runs ONLY for coins that already passed the TA and EPS gates (a handful a day) — ~3 credits each.
// ENFORCED (blocks entry): mint authority present, freeze authority present, dangerous Token-2022
// extensions (permanent delegate, transfer hook, non-transferable), the mint can't be read, or the
// check itself fails (error / timeout / budget) — fail-CLOSED by owner instruction (Dec-13).
// RECORDED ONLY (never blocks): top-1 / top-10 holder share. Not enforced because pool vaults and
// bonding curves are usually the biggest "holder" and we do not yet exclude them.
const HELIUS_DAILY_CREDIT_CAP = 25000;                       // our own cap (free plan = 1M/month ≈ 33k/day)
const HELIUS_SEC_PASS_TTL = 30 * 60 * 1000, HELIUS_SEC_FAIL_TTL = 60 * 1000;
const heliusSecCache = new Map();                            // addr → { t, res }
const heliusSecStats = { checked: 0, passed: 0, blockedAuth: 0, blockedExt: 0, blockedError: 0, cacheHits: 0, day: '', creditsToday: 0 };
const heliusSecByAddr = new Map();                           // addr → last result (read by enterPosition)
function heliusBudgetOk() {
  const day = new Date().toISOString().slice(0, 10);
  if (heliusSecStats.day !== day) { heliusSecStats.day = day; heliusSecStats.creditsToday = 0; }
  return heliusSecStats.creditsToday < HELIUS_DAILY_CREDIT_CAP;
}
async function heliusSecurityCheck(addr) {
  const c = heliusSecCache.get(addr);
  if (c && Date.now() - c.t < (c.res.ok ? HELIUS_SEC_PASS_TTL : HELIUS_SEC_FAIL_TTL)) { heliusSecStats.cacheHits++; return c.res; }
  heliusSecStats.checked++;
  const out = { ok: false, block: [], mintAuth: null, freezeAuth: null, program: null, ext: [], top1Pct: null, top10Pct: null, t: Date.now() };
  try {
    if (!heliusBudgetOk()) throw new Error('daily Helius credit cap reached');
    heliusSecStats.creditsToday++;
    const acc = await heliusRpc('getAccountInfo', [addr, { encoding: 'jsonParsed' }]);
    const info = acc && acc.value && acc.value.data && acc.value.data.parsed && acc.value.data.parsed.info;
    if (!info || (acc.value.data.parsed.type !== 'mint')) throw new Error('not a readable token mint');
    out.program = acc.value.owner;
    out.mintAuth = info.mintAuthority || null;
    out.freezeAuth = info.freezeAuthority || null;
    out.ext = Array.isArray(info.extensions) ? info.extensions.map(e => e.extension) : [];
    if (out.mintAuth) out.block.push('mint authority present');
    if (out.freezeAuth) out.block.push('freeze authority present');
    const badExt = out.ext.filter(e => ['permanentDelegate', 'transferHook', 'nonTransferable'].includes(e));
    if (badExt.length) out.block.push('token-2022 ext: ' + badExt.join(','));
    // Holder concentration — record only
    try {
      if (heliusBudgetOk()) {
        heliusSecStats.creditsToday++;
        const big = await heliusRpc('getTokenLargestAccounts', [addr]);
        const supply = parseFloat(info.supply) / Math.pow(10, info.decimals || 0);
        const amts = ((big && big.value) || []).map(v => Number(v.uiAmount) || 0);
        if (supply > 0 && amts.length) {
          out.top1Pct = Math.round(1000 * amts[0] / supply) / 10;
          out.top10Pct = Math.round(1000 * amts.slice(0, 10).reduce((s, x) => s + x, 0) / supply) / 10;
        }
      }
    } catch (_) { /* concentration is informational only */ }
    out.ok = true;
  } catch (e) {
    out.ok = false;
    out.block.push('check failed: ' + String(e.message).slice(0, 80));
  }
  if (out.ok && out.block.length === 0) heliusSecStats.passed++;
  else if (!out.ok) heliusSecStats.blockedError++;
  else if (out.block.some(b => b.startsWith('token-2022'))) heliusSecStats.blockedExt++;
  else heliusSecStats.blockedAuth++;
  out.blocked = out.block.length > 0;
  heliusSecCache.set(addr, { t: Date.now(), res: out });
  heliusSecByAddr.set(addr, out);
  if (heliusSecCache.size > 500) for (const [k, v] of heliusSecCache) if (Date.now() - v.t > 3600000) heliusSecCache.delete(k);
  return out;
}

// ─── JITO BUNDLE CONFIG ──────────────────────────────────────────────────────
// Jito bundles submit transactions directly to the block leader, bypassing the
// public mempool. This prevents front-running and sandwich attacks entirely —
// bots cannot see the transaction to attack it because it never enters the mempool.
//
// Tip is set dynamically: the bot queries Jito's live tip floor API every 30s
// and pays the 75th-percentile of recent winning bundles — enough to beat 75%
// of competing bots without overpaying during quiet periods.
// Hard floor: 10,000 lamports | Hard cap: 500,000 lamports (~$0.10 at $200/SOL)
const JITO_BLOCK_ENGINE   = 'mainnet.block-engine.jito.labs.io';
const JITO_TIP_FLOOR_HOST = 'bundles.jito.wtf';
const JITO_TIP_MIN        = 10_000;   // always pay at least this
const JITO_TIP_MAX        = 500_000;  // never pay more than this (~$0.10)
const JITO_TIP_TTL        = 30_000;   // refresh tip floor every 30s
let _jitoTip    = JITO_TIP_MIN;       // starts at floor; updated by fetchJitoTip()
let _jitoTipAt  = 0;

// Fetches Jito's live tip floor and sets _jitoTip to the 75th percentile.
// Called automatically before every bundle submission.
async function fetchJitoTip() {
  const now = Date.now();
  if (now - _jitoTipAt < JITO_TIP_TTL) return; // still fresh
  _jitoTipAt = now;
  try {
    const r = await httpGet(JITO_TIP_FLOOR_HOST, '/api/v1/bundles/tip_floor');
    const data = JSON.parse(r.body);
    // API returns an array; take the first (most recent) entry
    const entry = Array.isArray(data) ? data[0] : data;
    // Use 75th percentile — beats 75% of competing bots right now
    const p75 = entry?.landed_tips_75th_percentile || JITO_TIP_MIN;
    _jitoTip = Math.max(JITO_TIP_MIN, Math.min(JITO_TIP_MAX, Math.ceil(p75)));
    console.log(`[JITO] Tip floor updated: ${_jitoTip} lamports (p75=${p75})`);
  } catch(e) {
    console.log(`[JITO] Tip floor fetch failed — using ${_jitoTip}: ${e.message}`);
    // Keep last known value; don't reset to floor (avoids under-tipping during API hiccups)
  }
}

// 8 known Jito tip accounts — one is chosen at random per bundle
const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvB6pMFUFbTYPMoqnsmjQVFgFGSJ5noTW5',
  'Cw8CFyM9FkoMi7K9DP1KMHJuq3A9SvivXoK8wL9K7T3e',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1sMaC9jNkiN',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];

function parseSolanaKeypair(privKeyStr) {
  if (!SolanaWeb3 || !bs58) throw new Error('@solana/web3.js not installed');
  // Try base58 first (Phantom export)
  try {
    const decoded = bs58.decode(privKeyStr.trim());
    return SolanaWeb3.Keypair.fromSecretKey(decoded);
  } catch(_) {}
  // Try JSON uint8 array
  try {
    return SolanaWeb3.Keypair.fromSecretKey(new Uint8Array(JSON.parse(privKeyStr)));
  } catch(e) {
    throw new Error(`Cannot parse Solana private key: ${e.message}`);
  }
}

async function getSolPriceUsd() {
  try {
    const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${SOL_MINT}`);
    const d = JSON.parse(r.body);
    const pairs = (d.pairs || []).filter(p => p.chainId === 'solana');
    pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
    const p = parseFloat(pairs[0]?.priceUsd || 0);
    return p > 0 ? p : 160; // sensible fallback
  } catch { return 160; }
}

async function jupiterQuote(inputMint, outputMint, amountLamports, slippageBps = 100) {
  // v1 endpoint covers newer tokens; API key doubles rate limit (1 req/s vs 0.5)
  const jupHost    = 'api.jup.ag';
  const jupHeaders = process.env.JUPITER_API_KEY ? { 'x-api-key': process.env.JUPITER_API_KEY } : {};
  const path = `/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountLamports}&slippageBps=${slippageBps}`;
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY  = 600; // ms between retries — covers transient 500s
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const r = await httpGet(jupHost, path, jupHeaders);
      if (r.status === 200) return JSON.parse(r.body);
      const bodySnip = r.body ? String(r.body).slice(0, 300) : '(empty)';
      console.error(`[JUPITER] Quote HTTP ${r.status} (attempt ${attempt}/${MAX_ATTEMPTS}) | body: ${bodySnip}`);
      // Only retry on server-side errors (5xx) — 4xx errors won't resolve with a retry
      if (r.status < 500 || attempt === MAX_ATTEMPTS) return null;
      await sleep(RETRY_DELAY);
    } catch(e) {
      console.error(`[JUPITER] Quote error (attempt ${attempt}/${MAX_ATTEMPTS}):`, e.message);
      if (attempt === MAX_ATTEMPTS) return null;
      await sleep(RETRY_DELAY);
    }
  }
  return null;
}

async function jupiterGetSwapTx(quote, walletPublicKey) {
  try {
    const body = JSON.stringify({
      quoteResponse: quote,
      userPublicKey: walletPublicKey,
      wrapAndUnwrapSol: true,
      prioritizationFeeLamports: 'auto', // let Jupiter calculate the optimal priority fee
    });
    // v1 quote + v1 swap — consistent pair; transactions submitted via direct RPC (no Jito)
    const swapHeaders = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (process.env.JUPITER_API_KEY) swapHeaders['x-api-key'] = process.env.JUPITER_API_KEY;
    const r = await new Promise((resolve) => {
      const req = https.request({
        hostname: 'api.jup.ag',
        path: '/swap/v1/swap',
        method: 'POST',
        headers: swapHeaders,
        timeout: 15000,
      }, (res) => {
        let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }));
      });
      req.on('error', (e) => { console.error('[JUPITER] Swap network error:', e.message); resolve({ status: 500, body: '{}' }); });
      req.on('timeout', () => { req.destroy(); console.error('[JUPITER] Swap timeout'); resolve({ status: 504, body: '{}' }); });
      req.write(body); req.end();
    });
    if (r.status !== 200) { console.error('[JUPITER] Swap HTTP', r.status, r.body.slice(0,200)); return null; }
    return JSON.parse(r.body).swapTransaction; // base64-encoded VersionedTransaction
  } catch(e) { console.error('[JUPITER] Swap error:', e.message); return null; }
}

// ─── JITO BUNDLE SENDER ──────────────────────────────────────────────────────
// Sends a Jupiter swap transaction as a 2-tx Jito bundle:
//   tx[0] — the Jupiter swap (provided as base64 from Jupiter API)
//   tx[1] — a SOL tip transfer to a random Jito tip account
//
// Both transactions are signed with the same keypair and submitted together to
// the Jito block engine. The bundle bypasses the public mempool entirely, which
// prevents front-running and sandwich attacks.
//
// On success, returns the base58 transaction signature of the swap tx.
// On failure, throws — caller should log and surface as paper trade fallback.
async function sendViaJitoBundle(swapTxBase64, keypair) {
  const { Connection, VersionedTransaction, Transaction, SystemProgram, PublicKey } = SolanaWeb3;
  const connection = new Connection(SOL_RPC, 'confirmed');

  // 0. Refresh the dynamic tip (no-op if still fresh within 30s)
  await fetchJitoTip();
  const tipLamports = _jitoTip;

  // 1. Sign the Jupiter swap transaction
  const swapBuf = Buffer.from(swapTxBase64, 'base64');
  const swapTx  = VersionedTransaction.deserialize(swapBuf);
  swapTx.sign([keypair]);

  // 2. Build tip transaction (legacy tx — plain SOL transfer to Jito tip account)
  const tipAcctPubkey = new PublicKey(
    JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)]
  );
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  const tipTx = new Transaction({ recentBlockhash: blockhash, feePayer: keypair.publicKey });
  tipTx.add(SystemProgram.transfer({
    fromPubkey: keypair.publicKey,
    toPubkey:   tipAcctPubkey,
    lamports:   tipLamports,
  }));
  tipTx.sign(keypair);

  // 3. Serialize both as base58 (Jito bundle API format)
  const swapSerialized = bs58.encode(Buffer.from(swapTx.serialize()));
  const tipSerialized  = bs58.encode(Buffer.from(tipTx.serialize()));

  // 4. Submit bundle to Jito block engine
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1,
    method: 'sendBundle',
    params: [[swapSerialized, tipSerialized]],
  });

  const jitoResult = await new Promise((resolve) => {
    const req = https.request({
      hostname: JITO_BLOCK_ENGINE,
      path: '/api/v1/bundles',
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 15000,
    }, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error',   (e) => { console.error('[JITO] Network error:', e.message); resolve({ status: 500, body: '{}' }); });
    req.on('timeout', () => { req.destroy(); console.error('[JITO] Timeout'); resolve({ status: 504, body: '{}' }); });
    req.write(body); req.end();
  });

  if (jitoResult.status !== 200) {
    throw new Error(`Jito bundle HTTP ${jitoResult.status}: ${jitoResult.body.slice(0, 200)}`);
  }
  const parsed = JSON.parse(jitoResult.body);
  if (parsed.error) throw new Error(`Jito bundle rejected: ${parsed.error.message || JSON.stringify(parsed.error)}`);
  const bundleId = parsed.result;
  console.log(`[JITO] Bundle submitted: ${bundleId} | tip: ${tipLamports} lamports`);

  // 5. Derive the swap tx signature from the signed transaction
  const sig = bs58.encode(Buffer.from(swapTx.signatures[0]));

  // 6. Confirm the swap transaction (Jito bundles typically land in 1-3 slots ≈ 0.4–1.2s)
  const { value } = await connection.confirmTransaction(
    { signature: sig, ...(await connection.getLatestBlockhash('confirmed')) },
    'confirmed'
  );
  if (value.err) throw new Error(`Jito bundle landed but swap tx failed on-chain: ${JSON.stringify(value.err)}`);

  return sig;
}

// ─── DIRECT RPC SENDER ───────────────────────────────────────────────────────
// Sends a signed Jupiter swap transaction directly via the Solana RPC node.
// Simpler and more reliable than Jito for small trades ($10–$100) where MEV
// risk is negligible. Priority fee is set to 'auto' by Jupiter at quote time.
async function sendViaRpc(swapTxBase64, keypair) {
  const { Connection, VersionedTransaction } = SolanaWeb3;
  const connection = new Connection(SOL_RPC, 'confirmed');

  // Deserialize and sign the Jupiter swap transaction
  const swapBuf = Buffer.from(swapTxBase64, 'base64');
  const swapTx  = VersionedTransaction.deserialize(swapBuf);
  swapTx.sign([keypair]);

  // Submit — skipPreflight false so the RPC validates before forwarding
  const sig = await connection.sendRawTransaction(swapTx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
  });
  console.log(`[RPC] Tx sent: https://solscan.io/tx/${sig}`);

  // Wait for confirmation
  const latestBlockhash = await connection.getLatestBlockhash('confirmed');
  const { value } = await connection.confirmTransaction(
    { signature: sig, ...latestBlockhash },
    'confirmed'
  );
  if (value.err) throw new Error(`Tx landed but failed on-chain: ${JSON.stringify(value.err)}`);

  return sig;
}

async function executeRealEntry(coin, wallet, posSize) {
  if (coin.chain !== 'solana') {
    console.warn(`[REAL] Chain "${coin.chain}" not yet supported for real trading. Logging as paper.`);
    return { txHash: null, executedPrice: coin.price, simulated: true };
  }
  if (!SolanaWeb3 || !bs58) return { txHash: null, executedPrice: coin.price, error: 'Solana SDK not installed' };

  const privKeyStr = process.env[`${wallet.envKey}_PRIVATE_KEY`];
  if (!privKeyStr) {
    console.warn(`[REAL] ⚠️  No private key for ${wallet.label} (${wallet.envKey}_PRIVATE_KEY). Trade NOT executed.`);
    return { txHash: null, executedPrice: coin.price, error: 'Missing private key' };
  }

  let keypair;
  try { keypair = parseSolanaKeypair(privKeyStr); }
  catch(e) { return { txHash: null, executedPrice: coin.price, error: e.message }; }

  try {
    const solPrice    = await getSolPriceUsd();
    const solAmount   = posSize / solPrice;
    const lamports    = Math.floor(solAmount * 1e9);
    console.log(`[REAL] ENTRY ${coin.symbol} | $${posSize} = ${solAmount.toFixed(4)} SOL = ${lamports} lamports`);

    // ── PRE-FLIGHT: check wallet balance before attempting swap ───────────
    try {
      const { Connection } = SolanaWeb3;
      const conn = new Connection(SOL_RPC, 'confirmed');
      const walletBalance = await conn.getBalance(keypair.publicKey); // in lamports
      const JITO_TIP_BUFFER = 0.005 * 1e9; // 0.005 SOL reserved for Jito tip + fees
      if (walletBalance < lamports + JITO_TIP_BUFFER) {
        const balSol   = (walletBalance / 1e9).toFixed(4);
        const needSol  = ((lamports + JITO_TIP_BUFFER) / 1e9).toFixed(4);
        const balUsd   = ((walletBalance / 1e9) * solPrice).toFixed(2);
        console.warn(`[REAL] ⚠️  Insufficient balance: have ${balSol} SOL ($${balUsd}), need ${needSol} SOL for $${posSize} + fees`);
        return { txHash: null, executedPrice: coin.price, error: `Insufficient SOL: have $${balUsd}, need $${posSize} + fees` };
      }
    } catch(balErr) {
      console.warn(`[REAL] Balance check failed (proceeding): ${balErr.message}`);
    }

    // ── JUPITER QUOTE COOLDOWN CHECK ─────────────────────────────────────────
    // Skip tokens that have failed Jupiter quote repeatedly — prevents spamming
    // tokens Jupiter can't route (returns {} on 500) on every scan indefinitely.
    const _qfc = quoteFailCooldown.get(coin.addr);
    if (_qfc && Date.now() < _qfc.until) {
      const minsLeft = Math.ceil((_qfc.until - Date.now()) / 60000);
      console.log(`[REAL] ⏸ ${coin.symbol} — Jupiter cooldown active (${minsLeft}m left), skipping entry`);
      return { txHash: null, executedPrice: coin.price, error: 'Jupiter quote cooldown' };
    }

    const quote = await jupiterQuote(SOL_MINT, coin.addr, lamports, 150); // 1.5% slippage
    if (!quote) {
      // Track consecutive failures — block after QUOTE_FAIL_THRESHOLD
      const prev    = quoteFailCooldown.get(coin.addr);
      const prevOk  = !prev || Date.now() >= prev.until; // expired or never set
      const count   = prevOk ? 1 : (prev.count + 1);
      if (count >= QUOTE_FAIL_THRESHOLD) {
        quoteFailCooldown.set(coin.addr, { count, until: Date.now() + QUOTE_FAIL_COOLDOWN_MS });
        console.warn(`[REAL] ⛔ ${coin.symbol} — Jupiter failed ${count}x in a row, cooldown 30 min`);
      } else {
        quoteFailCooldown.set(coin.addr, { count, until: 0 });
        console.warn(`[REAL] ⚠️ ${coin.symbol} — Jupiter quote failed (${count}/${QUOTE_FAIL_THRESHOLD})`);
      }
      return { txHash: null, executedPrice: coin.price, error: 'Jupiter quote failed' };
    }
    quoteFailCooldown.delete(coin.addr); // quote succeeded — clear any failure history

    // ── PRICE IMPACT GUARD — protect capital from thin liquidity ──────────
    const MAX_ENTRY_IMPACT = 0.015; // 1.5% — abort if our buy moves price more than this
    const impactEntry = parseFloat(quote.priceImpactPct || 0);
    if (impactEntry > MAX_ENTRY_IMPACT) {
      const impactStr = (impactEntry * 100).toFixed(2);
      console.warn(`[REAL] ⛔ ENTRY BLOCKED — price impact ${impactStr}% > ${MAX_ENTRY_IMPACT * 100}% threshold for ${coin.symbol}`);
      await sendTelegram(
        `⛔ *ENTRY BLOCKED — High Price Impact*\n\n` +
        `*${coin.symbol}* — our $${posSize} buy would move price by *${impactStr}%*\n` +
        `Liquidity too thin. Skipping to protect capital.`
      );
      return { txHash: null, executedPrice: coin.price, error: `Price impact too high: ${impactStr}%` };
    }

    const tokensOutRaw = quote.outAmount || '0'; // raw units string from Jupiter
    const outDecimals = parseInt(quote.outputDecimals || quote.swapInfo?.outputMint?.decimals || 6, 10);
    const tokenAmountHuman = Number(tokensOutRaw) / (10 ** outDecimals); // human-readable for display only
    // Store raw units string so executeRealExit fallback can pass them directly to Jupiter
    const tokenAmount = tokensOutRaw; // string — Firestore-safe
    console.log(`[REAL] Jupiter: ${solAmount.toFixed(4)} SOL → ${tokenAmountHuman.toLocaleString()} ${coin.symbol} (${tokensOutRaw} raw)`);

    const swapTx = await jupiterGetSwapTx(quote, keypair.publicKey.toBase58());
    if (!swapTx) return { txHash: null, executedPrice: coin.price, error: 'Jupiter swap TX failed' };

    const sig = await sendViaRpc(swapTx, keypair);
    console.log(`[REAL] ✅ ENTRY TX confirmed: https://solscan.io/tx/${sig}`);
    const entryImpactPct = parseFloat(quote.priceImpactPct || 0) * 100;
    return { txHash: sig, executedPrice: coin.price, tokenAmount, tokenDecimals: outDecimals, entryImpactPct, jitoTipUsd: 0 };
  } catch(e) {
    console.error(`[REAL] ENTRY failed for ${coin.symbol}:`, e.message);
    return { txHash: null, executedPrice: coin.price, error: e.message };
  }
}

// Core Solana sell: query wallet balance, sell `sellFrac` of it via Jupiter.
// sellFrac = 1.0 for full exit, 0.5 for half of remaining, etc.
// Used by both full exits (executeRealExit) and partial profit-taking (realPartialSell).
async function executeRealSell(pos, wallet, sellFrac, exitPrice) {
  if (pos.chain !== 'solana') {
    console.warn(`[REAL] Chain "${pos.chain}" not yet supported. Sell logged as paper.`);
    return { txHash: null, executedPrice: exitPrice, simulated: true };
  }
  if (!SolanaWeb3 || !bs58) return { txHash: null, executedPrice: exitPrice, error: 'Solana SDK not installed' };

  const privKeyStr = process.env[`${wallet.envKey}_PRIVATE_KEY`];
  if (!privKeyStr) {
    console.warn(`[REAL] ⚠️  No private key for ${wallet.label}. Sell NOT executed.`);
    return { txHash: null, executedPrice: exitPrice, error: 'Missing private key' };
  }

  let keypair;
  try { keypair = parseSolanaKeypair(privKeyStr); }
  catch(e) { return { txHash: null, executedPrice: exitPrice, error: e.message }; }

  try {
    // ── Query actual wallet token balance (avoids stored wrong-unit amounts) ──
    const { Connection, PublicKey } = SolanaWeb3;
    const connection = new Connection(SOL_RPC, 'confirmed');
    let tokensToSell;
    try {
      const { value: tokenAccounts } = await connection.getParsedTokenAccountsByOwner(
        keypair.publicKey,
        { mint: new PublicKey(pos.address) }
      );
      let rawBalance = BigInt(0);
      for (const acct of tokenAccounts) {
        rawBalance += BigInt(acct.account.data.parsed.info.tokenAmount.amount);
      }
      if (rawBalance === BigInt(0)) {
        console.warn(`[REAL] SELL ${pos.symbol} — zero token balance in wallet (already sold or not received). Skipping.`);
        return { txHash: null, executedPrice: exitPrice, simulated: false, error: 'Zero token balance — already sold?' };
      }
      // Sell the requested fraction of real wallet balance
      tokensToSell = sellFrac >= 1.0
        ? rawBalance
        : rawBalance * BigInt(Math.round(sellFrac * 10000)) / BigInt(10000);
      console.log(`[REAL] SELL ${pos.symbol} | wallet: ${rawBalance} raw → ${(sellFrac*100).toFixed(1)}% = ${tokensToSell}`);
    } catch (balErr) {
      // Fallback: use stored realTokenAmount (string raw units for new positions)
      console.warn(`[REAL] Wallet balance query failed: ${balErr.message}. Falling back to stored realTokenAmount.`);
      const stored = pos.realTokenAmount;
      if (!stored) {
        return { txHash: null, executedPrice: exitPrice, simulated: true, error: `No token amount stored and wallet query failed: ${balErr.message}` };
      }
      try {
        const rawFallback = BigInt(stored); // works for both string "500000000000" and old numeric values
        tokensToSell = sellFrac >= 1.0
          ? rawFallback
          : rawFallback * BigInt(Math.round(sellFrac * 10000)) / BigInt(10000);
      } catch {
        tokensToSell = BigInt(Math.floor(Number(stored) * sellFrac));
      }
      console.log(`[REAL] SELL ${pos.symbol} | fallback stored: ${tokensToSell}`);
    }

    // ── Step 1: probe quote at min slippage to read priceImpactPct ──
    const probeQuote = await jupiterQuote(pos.address, SOL_MINT, tokensToSell.toString(), 200);
    if (!probeQuote) return { txHash: null, executedPrice: exitPrice, error: 'Jupiter quote failed' };

    // ── Step 2: dynamic slippage — 2× impact, min 2%, max 50% ──
    const impactSell = parseFloat(probeQuote.priceImpactPct || 0);
    const dynamicSlippageBps = Math.max(200, Math.min(5000, Math.ceil(impactSell * 20000)));
    const impactStr = (impactSell * 100).toFixed(2);

    let finalQuote = probeQuote;
    if (dynamicSlippageBps > 200) {
      console.log(`[REAL] 🔄 Dynamic slippage for ${pos.symbol}: impact ${impactStr}% → ${dynamicSlippageBps} bps`);
      await sendTelegram(
        `⚠️ *Thin liquidity — ${pos.symbol}*\n\n` +
        `Price impact *${impactStr}%* — adjusting slippage to *${(dynamicSlippageBps / 100).toFixed(1)}%* for sell.`
      ).catch(() => {});
      const reqote = await jupiterQuote(pos.address, SOL_MINT, tokensToSell.toString(), dynamicSlippageBps);
      if (reqote) finalQuote = reqote;
    }

    // ── Step 3: build and send swap TX ──
    const swapTx = await jupiterGetSwapTx(finalQuote, keypair.publicKey.toBase58());
    if (!swapTx) return { txHash: null, executedPrice: exitPrice, error: 'Jupiter swap TX failed' };

    let sig;
    try {
      sig = await sendViaRpc(swapTx, keypair);
    } catch (txErr) {
      // ── Step 4: one retry at 1.5× slippage (block height expired / RPC glitch) ──
      const retryBps = Math.min(5000, Math.ceil(dynamicSlippageBps * 1.5));
      console.warn(`[REAL] ⚠️ Sell TX failed for ${pos.symbol} (${txErr.message}) — retrying at ${retryBps} bps`);
      const retryQuote = await jupiterQuote(pos.address, SOL_MINT, tokensToSell.toString(), retryBps);
      if (!retryQuote) throw txErr;
      const retryTx = await jupiterGetSwapTx(retryQuote, keypair.publicKey.toBase58());
      if (!retryTx) throw txErr;
      sig = await sendViaRpc(retryTx, keypair);
      console.log(`[REAL] ✅ Retry SELL TX succeeded at ${retryBps} bps`);
    }

    console.log(`[REAL] ✅ SELL TX confirmed: https://solscan.io/tx/${sig}`);
    const exitImpactPct = impactSell * 100;
    return { txHash: sig, executedPrice: exitPrice, exitImpactPct, jitoTipUsd: 0 };
  } catch(e) {
    console.error(`[REAL] SELL failed for ${pos.symbol}:`, e.message);
    return { txHash: null, executedPrice: exitPrice, error: e.message };
  }
}

// Full exit wrapper: sells pos.remaining of wallet balance.
async function executeRealExit(pos, wallet, exitPrice) {
  return executeRealSell(pos, wallet, pos.remaining || 1.0, exitPrice);
}

async function getOpenPositions() {
  const now = Date.now();
  if (_posCache && now - _posCacheAt < POS_TTL) return _posCache;
  const { positions } = await getCollections();
  const snap  = await db.collection(positions).where('status','==','open').get();
  _posCache   = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  // Dec-11: overlay writes still waiting in the buffer so a cache refresh never rolls back newer in-memory values
  for (const p of _posCache) { const _b = _posWriteBuf.get(p.id); if (_b) Object.assign(p, _b.data); const _q = _pendingPosSaves.get(p.id); if (_q) Object.assign(p, _q); }
  _posCacheAt = now;
  return _posCache;
}

// Returns only positions that occupy a visible dashboard slot (not backgrounded).
// Backgrounded positions still have SL/TP active but don't count toward MAX_POSITIONS.
async function getVisiblePositions() {
  const all = await getOpenPositions();
  return all.filter(p => !p.backgrounded);
}

// ─── FIREBASE HELPERS ─────────────────────────────────────────────────────────

// ─── PAPER TRADE COST SIMULATION ─────────────────────────────────────────────
// Returns a realistic simulated fill price after fees + slippage.
// Used in paper mode so P&L reflects what a real trade would cost.
//
// DEX fee (Solana): ~0.25% on Jupiter / Raydium (each leg)
// Slippage: estimated from position size vs pool liquidity.
//   positionSize / liquidity:
//     < 0.1%  → ~0.2% slippage   (deep pool)
//     0.1–1%  → ~1%   slippage   (moderate)
//     1–5%    → ~3%   slippage   (thin — price impact hurts)
//     > 5%    → ~3%   slippage   (capped — protects capital floor realism)
//
// Slippage is capped at 3% so that capital-floor exits (SL at entry or above)
// reflect a realistic secured-profit scenario. Max total exit cost: ~3.3%.
function simulateFillPrice(rawPrice, positionSize, liquidityUsd, isBuy) {
  const DEX_FEE    = 0.0030; // 0.30% each way (base 0.25% × 1.20 — worst-case stress test)
  const MAX_SLIP   = 0.0300; // 3.0% cap — prevents extreme thin-pool distortion in paper mode
  const ratio = liquidityUsd > 0 ? positionSize / liquidityUsd : 0.05;
  let slippage;
  if      (ratio < 0.001) slippage = 0.0024; // 0.24%  (base 0.2%  × 1.20)
  else if (ratio < 0.01)  slippage = 0.0120; // 1.2%   (base 1%    × 1.20)
  else if (ratio < 0.05)  slippage = 0.0360; // 3.6%   (base 3%    × 1.20)
  else                    slippage = 0.0720; // 7.2%   (base 6%    × 1.20) — capped below
  slippage = Math.min(slippage, MAX_SLIP);    // cap at 3% — max total exit cost ~3.3%

  // Buying: we pay MORE (price goes up against us, plus fee)
  // Selling: we receive LESS (price goes down against us, plus fee)
  const costFactor = isBuy
    ? (1 + DEX_FEE + slippage)
    : (1 - DEX_FEE - slippage);

  return rawPrice * costFactor;
}

// Returns the dollar cost of the fee/slippage haircut on an exit fill.
// For real mode, pass realImpactPct (from exitResult.exitImpactPct) for accurate tracking.
// Falls back to simulated fill-price haircut for paper mode or when realImpactPct is absent.
function calcExitFeeUsd(pos, rawPrice, fillPrice, fraction, realImpactPct) {
  if (!rawPrice || rawPrice <= 0) return 0;
  const frac = fraction != null ? fraction : (pos.remaining || 1);
  if (realImpactPct != null && realImpactPct >= 0) {
    // Real mode: cost = position_value × impact fraction
    return pos.size * frac * (realImpactPct / 100);
  }
  // Paper mode / fallback: Cost = dollars we lost vs fair value: position_value * (1 - fillPrice/rawPrice)
  return pos.size * frac * Math.max(0, 1 - fillPrice / rawPrice);
}

// ─── SWING DATA ANALYSIS (entry gate + SL) ────────────────────────────────────
// Single GeckoTerminal OHLCV call that serves two purposes:
//
// 1. RANGE-POSITION ENTRY GATE
//    Computes where the current price sits in the recent swing range:
//      rangePosition = (entryPrice − swingLow) / (swingHigh − swingLow)
//    If rangePosition > 0.70 → price is in the top 30% of its recent range
//    → we're likely buying near the peak → skipEntry = true → enterPosition returns null.
//
// 2. DYNAMIC SWING SL (when entry is allowed)
//    SL = swing_low − 0.25 × (swing_high − swing_low)
//    Gives 25% of the swing window as a buffer below support.
//    Clamped between entry×0.95 (widest −5%) and group floor (tightest).
//
// Lookback window ∝ coin age:
//   window = min(30, max(1, floor(ageMinutes × 0.15))) minutes
//
// Returns { swingSL, skipEntry }:
//   swingSL   — data-driven SL price, or null → use fixed group floor
//   skipEntry — true → abort entry (price at top of range)
//
// On any error → { swingSL: null, skipEntry: false } — fail open (use fixed SL, allow entry)
async function analyzeSwingData(pairAddress, ageMinutes, entryPrice, isGroupA) {
  try {
    if (!pairAddress) return { swingSL: null, skipEntry: false, lowerLow: false };
    const windowMinutes = Math.min(30, Math.max(1, Math.floor(ageMinutes * 0.15)));
    const limit = Math.max(2, windowMinutes);
    if (!geckoSlot('entry')) return { swingSL: null, skipEntry: false, lowerLow: false };   // same fail-open as any API error

    const result = await new Promise((resolve) => {
      const req = https.request({
        hostname: 'api.geckoterminal.com',
        path: `/api/v2/networks/solana/pools/${pairAddress}/ohlcv/minute?aggregate=1&limit=${limit}&token=base&currency=usd`,
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        timeout: 5000,
      }, (res) => {
        let d = ''; res.on('data', c => d += c);
        res.on('end', () => resolve({ status: res.statusCode, body: d }));
      });
      req.on('error',   () => resolve({ status: 500, body: '{}' }));
      req.on('timeout', () => { req.destroy(); resolve({ status: 504, body: '{}' }); });
      req.end();
    });

    if (result.status === 429) _ohlcvPauseUntil = Date.now() + 45_000;
    if (result.status !== 200) return { swingSL: null, skipEntry: false, lowerLow: false };
    const data = JSON.parse(result.body);
    const candles = data?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(candles) || candles.length < 2) return { swingSL: null, skipEntry: false, lowerLow: false };

    // ohlcv_list format: [timestamp, open, high, low, close, volume]
    const swingHigh  = Math.max(...candles.map(c => c[2]));
    const swingLow   = Math.min(...candles.map(c => c[3]));
    const swingRange = swingHigh - swingLow;
    if (swingRange <= 0 || swingLow <= 0) return { swingSL: null, skipEntry: false, lowerLow: false };

    // ── Swing structure check: detect lower-low (downtrend = reject entry) ────
    // Convert to candle objects for detectSwingPoints
    const ohlcvCandles = candles.map(c => ({ ts: c[0], open: c[1], high: c[2], low: c[3], close: c[4] }));
    let lowerLow = false;
    if (ohlcvCandles.length >= 5) {
      const { lows } = detectSwingPoints(ohlcvCandles, 2);
      if (lows.length >= 2) {
        // Compare last two swing lows: if the most recent is lower, downtrend is forming
        const lastLow = lows[lows.length - 1].price;
        const prevLow = lows[lows.length - 2].price;
        if (lastLow < prevLow) {
          lowerLow = true;
          console.log(`[SWING-GATE] ${pairAddress.slice(0,8)}… lower-low detected: prevLow=${prevLow.toExponential(3)} > lastLow=${lastLow.toExponential(3)} — block entry`);
        }
      }
    }

    // ── Gate 1: Range position — skip entry if price is in top 30% of range ──
    const rangePosition = (entryPrice - swingLow) / swingRange;
    if (rangePosition > 0.70) {
      console.log(`[RANGE-GATE] ${pairAddress.slice(0,8)}… rangePos=${(rangePosition*100).toFixed(0)}% (top 30%) — skip entry | window=${limit}min low=${swingLow.toExponential(3)} high=${swingHigh.toExponential(3)}`);
      return { swingSL: null, skipEntry: true, lowerLow };
    }

    // ── Gate 2: Swing SL — data-driven floor ──────────────────────────────────
    const candidateSL = swingLow - 0.25 * swingRange;
    const groupFloor  = entryPrice * (isGroupA ? 0.97 : 0.99);  // tightest allowed
    const maxWidthSL  = entryPrice * 0.95;                       // widest allowed (−5%)

    if (candidateSL < maxWidthSL) {
      // Swing is too wide to use — fall back to fixed floor
      console.log(`[SWING-SL] ${pairAddress.slice(0,8)}… rangePos=${(rangePosition*100).toFixed(0)}% | swing too wide (${((1-candidateSL/entryPrice)*100).toFixed(1)}%) — using fixed floor`);
      return { swingSL: null, skipEntry: false, lowerLow };
    }
    const finalSL = Math.max(groupFloor, candidateSL);  // never tighter than group floor
    console.log(`[SWING-SL] ${pairAddress.slice(0,8)}… rangePos=${(rangePosition*100).toFixed(0)}% window=${limit}min | low=${swingLow.toExponential(3)} high=${swingHigh.toExponential(3)} | finalSL=${finalSL.toExponential(3)}`);
    return { swingSL: finalSL, skipEntry: false, lowerLow };
  } catch (e) {
    return { swingSL: null, skipEntry: false, lowerLow: false }; // any error → fail open
  }
}

// ── SL re-entry cooldown check (Nov-28) ─────────────────────────────────────
// Returns true (allow entry) or false (block).
// Called in the main scan loop before enterPosition.
// momentumReentryWatch entries skip this check — they carry their own HH/HL gate.
function checkSLReentryCooldown(coin) {
  const record = slReentryCooldown.get(coin.addr);
  if (!record) return true;
  const elapsed = Date.now() - record.exitTime;
  if (elapsed >= SL_REENTRY_EXPIRE_MS) { slReentryCooldown.delete(coin.addr); return true; }
  // Within 15-min block: allow ONLY if price has recovered above the SL exit price (wick scenario)
  if (elapsed < SL_REENTRY_BLOCK_MS) return coin.price > record.exitPrice;
  // After 15 min: allow ONLY if h1 > +2% (confirmed upward structure, not still declining)
  return (coin.ch1 || 0) > SL_REENTRY_H1_PCT;
}

// ── Dec-23 TREND GATE (Manny) — old bot only (pure mode keeps its own analysis) ────────────────────────────────────────────────────────
// Buy ONLY dips inside a clear uptrend, at the exhaustion of the dip; never in a downtrend or an unclear trend. No clocks: everything is read from candles.
// Candle size follows the coin's age (1m / 5m / 15m / 1h / 4h / 1d). Modes: off | shadow (log + outcome stats, trading unchanged) | on (blocks; also lifts the 3 old rules).
//   UPTREND  = EMA9 > EMA21, EMA21 not falling, price > EMA21 · +DI > -DI and ADX >= adx · last dip low above the base of the leg · the up-leg before the dip was at least 3 ATR and price is above its level 20 candles ago (short-term readings go negative in any dip, so they are not used here)
//   DOWNTREND (block) = EMA9 < EMA21 and EMA21 falling · price < EMA21 and -DI > +DI · lower highs AND lower lows · dip low at/below the base of the leg
//   PULLBACK = uptrend, price below EMA9 (above EMA21) and >= dipAtr ATR under the recent swing high
//   EXHAUSTION TRIGGER = >= signs of 4: RSI turning up after a drop of 8+ points · MACD histogram not falling · buyers >= 50% of recent trades · last candle closes in the top half of its range
const TREND = {
  mode: 'shadow', adx: 20, dipAtr: 1.0, signs: 3,
  stats: { checks: 0, allow: 0, state: {}, why: {}, nodata: {}, ages: {} },
  out: { allow: { n: 0, w: 0, sum: 0 }, block: { n: 0, w: 0, sum: 0 }, nodata: { n: 0, w: 0, sum: 0 } },
  since: Date.now(),
};
function trendCandleParams(ageMin) {   // Dec-23: finer than getCandleParams for 1-24 h coins so a dip turn is visible
  if (ageMin < 60)    return { tf: 'minute', agg: 1,  limit: 60, label: '1m' };
  if (ageMin < 360)   return { tf: 'minute', agg: 5,  limit: 60, label: '5m' };
  if (ageMin < 1440)  return { tf: 'minute', agg: 15, limit: 60, label: '15m' };
  if (ageMin < 10080) return { tf: 'hour',   agg: 1,  limit: 60, label: '1h' };
  if (ageMin < 43200) return { tf: 'hour',   agg: 4,  limit: 60, label: '4h' };
  return                     { tf: 'day',    agg: 1,  limit: 60, label: '1d' };
}
// Dec-24: own cache on top of the shared limiter (pure27). Big candles change slowly, so they stay fresh longer; if the service refuses
// (429 pause / call budget) a cached copy up to 3x its normal age is used and flagged stale, instead of 'no data'.
const trendCandleCache = new Map();   // `${pool}:${label}` → { candles, ts }
const TREND_TTL_MS = { '1m': 45_000, '5m': 600_000, '15m': 900_000, '1h': 1_800_000, '4h': 5_400_000, '1d': 21_600_000 };   // Dec-24: history is cached long; the latest candle is rebuilt live from the bot's own readings
async function trendCandles(pair, ageMin, priority = 'entry') {
  const p = trendCandleParams(ageMin || 60), key = `${pair}:${p.label}`, ttl = TREND_TTL_MS[p.label] || 60_000, hit = trendCandleCache.get(key), now = Date.now();
  if (hit && now - hit.ts < ttl) return { candles: hit.candles, p, cached: true };
  const candles = await fetchOHLCV(pair, 'solana', p.tf, p.agg, p.limit, priority);
  if (candles.length) {
    trendCandleCache.set(key, { candles, ts: Date.now() });
    if (trendCandleCache.size > 300) for (const [k, v] of trendCandleCache) if (Date.now() - v.ts > 3 * (TREND_TTL_MS[k.split(':')[1]] || 900_000)) trendCandleCache.delete(k);
    return { candles, p };
  }
  if (hit && now - hit.ts < 3 * ttl) return { candles: hit.candles, p, stale: Math.round((now - hit.ts) / 1000) };
  const paused = Date.now() < _ohlcvPauseUntil;
  const throttled = !paused && !geckoRoom(priority);
  return { candles: [], p, paused, throttled };
}
// Dec-24 (Manny): young coins (< 1 h) use the bot's OWN candles (its 15-second price readings, ~22 min of watching needed); older coins
// use the service's history (cached long) with the latest candle rebuilt live from the bot's own readings; if the service refuses,
// the bot's own candles at the same size, then smaller sizes, as long as they give 22+ candles.
const TREND_MS = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 };
const TREND_SIZES = ['1d', '4h', '1h', '15m', '5m', '1m'];
function trendOwnCandles(addr, label) {
  return buildCandlesFromHistory(addr, TREND_MS[label]).map(c => ({ ...c, vol: 1 }));
}
function trendPatchLive(candles, addr, label) {
  const ms = TREND_MS[label], hist = priceHistory.get(addr) || [];
  if (!hist.length || !candles.length) return { candles, patched: false };
  const lastTs = candles[candles.length - 1].ts, snaps = hist.filter(sn => sn.ts >= lastTs);
  if (!snaps.length || snaps[0].ts - lastTs > 2 * ms) return { candles, patched: false };   // no own readings, or a gap: do not stitch
  const out = candles.map(x => ({ ...x }));
  for (const sn of snaps) {
    const start = Math.floor(sn.ts / ms) * ms, last = out[out.length - 1];
    if (last.ts === start) { last.high = Math.max(last.high, sn.price); last.low = Math.min(last.low, sn.price); last.close = sn.price; }
    else if (start > last.ts) out.push({ ts: start, open: last.close, high: Math.max(last.close, sn.price), low: Math.min(last.close, sn.price), close: sn.price, vol: 1 });
  }
  return { candles: out, patched: true };
}
async function trendGetCandles(coin, addr, pair) {
  const age = coin.ageMinutes || 60, p = trendCandleParams(age);
  if (p.label === '1m') {                                   // young coin: own candles first
    const own = trendOwnCandles(addr, '1m');
    if (own.length >= 22) return { candles: own.slice(-60), p, src: 'own' };
    const r = pair ? await trendCandles(pair, age) : { candles: [] };
    if (r.candles.length) return { ...r, src: r.stale !== undefined ? 'service (stale)' : 'service' };
    return { candles: [], p, src: 'none', young: own.length, paused: r.paused, throttled: r.throttled };
  }
  const r = pair ? await trendCandles(pair, age) : { candles: [] };
  if (r.candles.length) {
    const pt = trendPatchLive(r.candles, addr, p.label);
    return { ...r, candles: pt.candles, src: pt.patched ? 'service + live' : (r.stale !== undefined ? 'service (stale)' : 'service') };
  }
  for (const lab of TREND_SIZES.slice(TREND_SIZES.indexOf(p.label))) {      // service refused: own candles, same size then smaller
    const own = trendOwnCandles(addr, lab);
    if (own.length >= 22) return { candles: own.slice(-60), p: { ...p, label: lab }, src: lab === p.label ? 'own' : 'own (smaller candles)' };
  }
  return { candles: [], p, src: 'none', paused: r.paused, throttled: r.throttled };
}
// Prefetch: coins that matched a strategy are queued (max 12) and their candles fetched at 'background' priority, one per tick,
// only when the shared limiter has room — so the entry-time check usually finds them in the cache.
const trendQueue = new Map();
function trendPrefetch(coins) {
  if (TREND.mode === 'off') return;
  for (const coin of coins) {
    const pair = coin.pairAddress || getPairAddressFromDexUrl(coin.dexUrl); if (!pair) continue;
    const p = trendCandleParams(coin.ageMinutes || 60), key = `${pair}:${p.label}`, hit = trendCandleCache.get(key);
    if (p.label === '1m') continue;                      // young coins use the bot's own candles
    if (hit && Date.now() - hit.ts < (TREND_TTL_MS[p.label] || 60_000)) continue;
    if (trendQueue.has(key)) continue;
    if (trendQueue.size >= 12) trendQueue.delete(trendQueue.keys().next().value);
    trendQueue.set(key, { pair, age: coin.ageMinutes || 60, tries: 0 });
  }
}
async function trendPrefetchTick() {
  if (!trendQueue.size || TREND.mode === 'off' || !geckoRoom('background')) return;
  const [key, j] = trendQueue.entries().next().value; trendQueue.delete(key);
  try {
    const r = await trendCandles(j.pair, j.age, 'background');
    if (r.candles.length && !r.cached && !r.stale) TREND.stats.prefetched = (TREND.stats.prefetched || 0) + 1;
    else if (!r.candles.length && (j.tries || 0) < 5) trendQueue.set(key, { ...j, tries: (j.tries || 0) + 1 });   // refused: stay queued, retry when the limiter has room
  } catch (_e) { /* next tick */ }
}
// Pure function of the candles (+ optional share of buys in the last trades): returns the verdict. Unit-tested.
function trendClassify(c, buyShare, P_ = TREND) {
  const n = c.length;
  if (n < 22) return { state: 'nodata', allow: false, reason: `only ${n} candles (need 22)` };
  const F = nsFeatures(c), i = n - 1, P = F.P, A = F.A, e9 = F.e9, e21 = F.e21, dmi = F.dmi;
  const diP = dmi.diP[i], diM = dmi.diM[i], adx = dmi.adx[i];
  if (diP === null || diM === null || diP === undefined || diM === undefined) return { state: 'nodata', allow: false, reason: 'DI not available yet' };
  const W = Math.min(24, n); let H = n - W;
  for (let j = n - W; j < n; j++) if (c[j].high >= c[H].high) H = j;
  const swingHigh = c[H].high;
  let dipLow = c[i].low; for (let j = H; j < n; j++) dipLow = Math.min(dipLow, c[j].low);
  let base = Infinity; for (let j = Math.max(0, H - 10); j <= H; j++) base = Math.min(base, c[j].low);
  const depth = (swingHigh - P) / A;
  const up = {
    direction: e9[i] > e21[i] && e21[i] >= e21[i - 3] && P > e21[i],
    strength:  diP > diM && adx !== null && adx >= P_.adx,
    structure: dipLow > base,
    momentum:  (swingHigh - base) >= 3 * A && P > F.closes[Math.max(0, i - 20)],   // the leg before the dip was real (>= 3 ATR) and price is still above where it was 20 candles ago
  };
  const a6 = c.slice(n - 12, n - 6), b6 = c.slice(n - 6);
  const down = {
    'EMA9 under EMA21 and EMA21 falling': e9[i] < e21[i] && e21[i] < e21[i - 3],
    'price under EMA21 and sellers (-DI) ahead': P < e21[i] && diM > diP,
    'lower highs and lower lows': Math.max(...b6.map(x => x.high)) < Math.max(...a6.map(x => x.high)) && Math.min(...b6.map(x => x.low)) < Math.min(...a6.map(x => x.low)),
    'dip broke the base of the leg': dipLow <= base,
  };
  const downHit = Object.keys(down).filter(k => down[k]), upMiss = Object.keys(up).filter(k => !up[k]);
  const state = downHit.length ? 'down' : upMiss.length ? 'unclear' : 'up';
  const det = { adx: adx === null ? null : +adx.toFixed(1), diP: +diP.toFixed(1), diM: +diM.toFixed(1), depthAtr: +depth.toFixed(2), n };
  if (state === 'down') return { state, allow: false, reason: `downtrend: ${downHit.join('; ')}`, det };
  if (state === 'unclear') return { state, allow: false, reason: `trend not clear: ${upMiss.join(', ')} not met`, det };
  if (H === i) return { state, allow: false, pullback: false, reason: 'uptrend but no dip yet (price at its high)', det };
  if (!(P < e9[i])) return { state, allow: false, pullback: false, reason: 'uptrend but price is back above EMA9 (not in a dip)', det };
  if (depth < P_.dipAtr) return { state, allow: false, pullback: false, reason: `uptrend, dip too shallow (${depth.toFixed(2)} ATR < ${P_.dipAtr})`, det };
  const rs = F.rsi, rsiRecent = rs.slice(-10).filter(v => v !== null && v !== undefined), peak = rsiRecent.length ? Math.max(...rsiRecent) : null;
  const sg = {
    'RSI turning up after a drop': rs[i] !== null && rs[i - 1] !== null && peak !== null && rs[i] > rs[i - 1] && peak - rs[i] >= 8,
    'MACD histogram not falling': F.hist[i] >= F.hist[i - 1],
    'buyers at least half of recent trades': buyShare !== null && buyShare !== undefined && buyShare >= 50,
    'last candle closes in top half': (c[i].high - c[i].low) > 0 && c[i].close >= (c[i].high + c[i].low) / 2,
  };
  const hit = Object.keys(sg).filter(k => sg[k]);
  det.signs = hit.length;
  if (hit.length < P_.signs) return { state, allow: false, pullback: true, reason: `pullback in an uptrend, but only ${hit.length} of 4 turn signs (need ${P_.signs}): ${hit.join(', ') || 'none'}`, det };
  return { state, allow: true, pullback: true, reason: `uptrend pullback with ${hit.length}/4 turn signs: ${hit.join(', ')}`, det };
}
function trendBuyShare(coin) {
  if (coin.m5Txns >= NS_MIN_FLOW && coin.m5Buys !== undefined) return 100 * coin.m5Buys / coin.m5Txns;
  if (coin._momentumReentry && Number.isFinite(coin.buyPct)) return coin.buyPct;   // re-entry watch computes buyPct from the last 5 min
  return null;
}
// Returns a block reason (string) or null. shadow never blocks. Fails closed (in 'on') when candles are missing.
async function trendCheck(coin, addr) {
  if (TREND.mode === 'off') return null;
  const sym = coin.symbol || addr.slice(0, 8);
  let v;
  try {
    const pair = coin.pairAddress || getPairAddressFromDexUrl(coin.dexUrl);
    if (!pair && !(coin.ageMinutes < 60)) v = { state: 'nodata', allow: false, reason: 'no pool address', nd: 'no pool address' };
    else {
      const r = await trendGetCandles(coin, addr, pair);
      v = r.young !== undefined && !r.candles.length ? { state: 'nodata', allow: false, reason: `new coin: bot has watched it ${r.young} of 22 candles`, nd: 'new coin: own history too short' }
        : r.paused ? { state: 'nodata', allow: false, reason: 'candle API paused (429)', nd: 'API paused (rate limit)' }
        : r.throttled ? { state: 'nodata', allow: false, reason: 'candle call budget used up', nd: 'call budget used up' }
        : !r.candles.length ? { state: 'nodata', allow: false, reason: 'candle API returned no candles', nd: 'API returned nothing (error/empty)' }
        : trendClassify(r.candles, trendBuyShare(coin));
      if (v.state === 'nodata' && !v.nd) v.nd = r.candles.length < 22 ? `too few candles (${r.candles.length < 10 ? '<10' : r.candles.length < 16 ? '10-15' : '16-21'})` : 'indicators not ready';
      v.tf = r.p.label; v.ncand = r.candles.length; v.src = r.src; { const sr = (TREND.stats.src = TREND.stats.src || {}); sr[r.src || '?'] = (sr[r.src || '?'] || 0) + 1; }
      if (r.stale !== undefined) { v.stale = r.stale; if (v.reason) v.reason = `[candles ${r.stale}s old] ` + v.reason; TREND.stats.stale = (TREND.stats.stale || 0) + 1; }
      else if (r.cached) TREND.stats.cached = (TREND.stats.cached || 0) + 1;
      else if (r.candles.length) TREND.stats.fresh = (TREND.stats.fresh || 0) + 1;
    }
  } catch (e) { v = { state: 'nodata', allow: false, reason: `error: ${e.message}`, nd: 'error in the check' }; }
  const st = TREND.stats; st.nodata = st.nodata || {}; st.ages = st.ages || {}; st.checks++; if (v.allow) st.allow++;
  st.state[v.state] = (st.state[v.state] || 0) + 1;
  { const ageKey = `${v.tf || '?'}${v.state === 'nodata' ? ' nodata' : ' read'}`; st.ages[ageKey] = (st.ages[ageKey] || 0) + 1; }   // which candle size works / fails
  if (v.state === 'nodata') st.nodata[v.nd || 'other'] = (st.nodata[v.nd || 'other'] || 0) + 1;
  if (!v.allow) { const k = v.state === 'up' ? (v.pullback === false ? 'no dip / shallow' : 'too few turn signs') : v.state; st.why[k] = (st.why[k] || 0) + 1; }
  coin._trend = { mode: TREND.mode, allow: v.allow, state: v.state, tf: v.tf || null, stale: v.stale ?? null, reason: String(v.reason || '').slice(0, 160), depthAtr: v.det?.depthAtr ?? null, signs: v.det?.signs ?? null };
  console.log(`[TREND] ${TREND.mode.toUpperCase()} ${sym} (${v.tf || '?'}): ${v.allow ? '✅ allow' : '⛔ block'} — ${v.reason}`);
  return (TREND.mode === 'on' && !v.allow) ? `trend gate: ${v.reason}` : null;
}
// closed trade → outcome stats (shadow comparison). Net % = pnl / size, each trade counted at most +50% (same cap as the calibration engine).
function trendOnClose(rec) {
  try {
    if (!rec.trend || !(rec.size > 0)) return;
    TREND.out.nodata = TREND.out.nodata || { n: 0, w: 0, sum: 0 };
    const net = Math.min(50, 100 * (rec.pnl || 0) / rec.size), g = rec.trend.state === 'nodata' ? TREND.out.nodata : rec.trend.allow ? TREND.out.allow : TREND.out.block;
    g.n++; if (net > 0) g.w++; g.sum += net;
  } catch (_e) { /* stats only */ }
}
async function trendSave() {
  if (!db) return;
  try { await db.collection('paper_config').doc('trend_state').set({ savedAt: Date.now(), mode: TREND.mode, adx: TREND.adx, dipAtr: TREND.dipAtr, signs: TREND.signs, stats: JSON.stringify(TREND.stats), out: JSON.stringify(TREND.out), since: TREND.since }); }
  catch (e) { console.log(`[TREND] save error: ${e.message}`); }
}
async function trendLoad() {
  if (!db) return;
  try {
    const d = await db.collection('paper_config').doc('trend_state').get();
    if (!d.exists) return;
    const x = d.data();
    if (['off', 'shadow', 'on'].includes(x.mode)) TREND.mode = x.mode;
    for (const k of ['adx', 'dipAtr', 'signs']) if (Number.isFinite(x[k])) TREND[k] = x[k];
    if (x.stats) TREND.stats = JSON.parse(x.stats);
    if (x.out) TREND.out = JSON.parse(x.out);
    if (x.since) TREND.since = x.since;
    console.log(`[TREND] restored: mode ${TREND.mode}`);
  } catch (e) { console.log(`[TREND] load error: ${e.message}`); }
}
function trendStatusText() {
  const s = TREND.stats, hrs = ((Date.now() - TREND.since) / 3600000).toFixed(1), o = TREND.out;
  const row = (g) => g.n ? `${g.n} closed · win ${Math.round(100 * g.w / g.n)}% · avg ${(g.sum / g.n).toFixed(2)}%` : 'none closed yet';
  const kv = (m) => Object.keys(m).length ? Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ') : 'none';
  return `📈 *TREND GATE: ${TREND.mode === 'on' ? '✅ ON (blocking)' : TREND.mode === 'shadow' ? '👁 SHADOW (logging only)' : '⛔ OFF'}* · old bot only\n` +
    `Buys only dips inside a clear uptrend, at the exhaustion of the dip. Candles follow the coin's age (<1h 1m · <6h 5m · <24h 15m · <7d 1h · <30d 4h · older 1d).\n` +
    `Settings: ADX ≥ ${TREND.adx} · dip ≥ ${TREND.dipAtr} ATR · turn signs ≥ ${TREND.signs} of 4  (/trend adx N · dip N · signs N)\n` +
    `_Since ${hrs}h:_ checks ${s.checks} · would allow ${s.allow}\nTrend read: ${kv(s.state)}\nBlocked because: ${kv(s.why)}\nNo-data reasons: ${kv(s.nodata || {})}\nBy candle size: ${kv(s.ages || {})}\nCandle service (GeckoTerminal, whole bot): tries ${_ohlcvStats.tries} · ok ${_ohlcvStats.ok} · empty ${_ohlcvStats.empty} · rate-limited ${_ohlcvStats.r429} · errors ${_ohlcvStats.err} · held back by the bot's own limit (${GECKO_MAX_PER_MIN}/min) ${_ohlcvStats.throttled} · held during 429 pause ${_ohlcvStats.paused}\n` +
    `\nCandles used: fresh fetch ${s.fresh || 0} · from cache ${s.cached || 0} · stale cache ${s.stale || 0} · prefetched ${s.prefetched || 0}\nCandle source: ${kv(s.src || {})}\n\n*Closed trades by the gate's verdict at entry* (net after fees, each trade capped at +50%)\nWould have ALLOWED: ${row(o.allow)}\nWould have BLOCKED (it read the coin): ${row(o.block)}\nNO DATA (could not read, not a verdict): ${row(o.nodata || { n: 0, w: 0, sum: 0 })}\n` +
    `\nUse /trend shadow · /trend on · /trend off · /trend reset (clears the counts). ON also lifts the 3 old re-entry rules (stop-loss cooldown, lower-high gate, price-above-exit path).`;
}
async function trendCommand(parts) {
  const sub = (parts[1] || '').toLowerCase(), val = Number(parts[2]);
  if (['on', 'off', 'shadow'].includes(sub)) { TREND.mode = sub; await trendSave(); return trendStatusText(); }
  if (sub === 'reset') { TREND.stats = { checks: 0, allow: 0, state: {}, why: {}, nodata: {}, ages: {}, src: {} }; TREND.out = { allow: { n: 0, w: 0, sum: 0 }, block: { n: 0, w: 0, sum: 0 }, nodata: { n: 0, w: 0, sum: 0 } }; TREND.since = Date.now(); for (const k of ['tries', 'ok', 'empty', 'r429', 'err', 'paused', 'throttled']) _ohlcvStats[k] = 0; await trendSave(); return 'Trend gate counts cleared.\n\n' + trendStatusText(); }
  if (sub === 'adx')   { if (!(val >= 10 && val <= 40)) return 'Use /trend adx 10–40'; TREND.adx = val; await trendSave(); return trendStatusText(); }
  if (sub === 'dip')   { if (!(val >= 0.2 && val <= 5)) return 'Use /trend dip 0.2–5 (ATRs)'; TREND.dipAtr = val; await trendSave(); return trendStatusText(); }
  if (sub === 'signs') { if (![1, 2, 3, 4].includes(val)) return 'Use /trend signs 1–4'; TREND.signs = val; await trendSave(); return trendStatusText(); }
  return trendStatusText();
}

// Dec-23 (Manny): two gates carried from pure mode into the old bot. Old logic, paper AND real mode (Manny); manual / tracked / moon-bag /
// reinvest entries are exempt (enterPosition returns before this). Returns a block reason, or null to allow.
// (1) minimum pool liquidity by coin age (same relaxed profile as pure mode); (2) Helius mint check, fail-closed, Solana only.
async function oldBotEntryGate(coin, addr) {
  if (pureModeEnabled) return null;   // pure mode already runs both in its own gate
  const liq = Number(coin.liq) || 0, min = pureMinLiq(coin.ageMinutes || 0);
  if (liq < min) return `liquidity $${liq.toFixed(0)} below $${min} minimum for its age`;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return null;   // Helius only reads Solana mints
  const hs = await heliusSecurityCheck(addr);
  if (hs.blocked) return `Helius check: ${hs.block.join('; ')}`;
  return await trendCheck(coin, addr);   // Dec-23: trend gate (shadow by default — logs only until /trend on)
}

// Dec-12: DUPLICATE-ENTRY GUARD. The address is claimed synchronously (before any await) so two entry paths can never
// run for the same coin at once, and an already-open position on the coin blocks a second one. Re-entry AFTER an exit is
// unchanged. Manual / tracked / moon-bag / reinvest entries are exempt.
const _entryClaims = new Set();
async function enterPosition(coin, overrides = {}) {
  const addr = coin?.addr || coin?.address;
  if (!addr || overrides.isTracked || overrides.isMoonBag || overrides.isReinvest || overrides.isManual) return _enterPositionInner(coin, overrides);
  if (_entryClaims.has(addr)) {
    console.log(`[DUP-GUARD] ⛔ ${coin.symbol || addr.slice(0, 8)} — an entry for this coin is already in progress, skipped`);
    nsStats.dupBlocked++;
    return null;
  }
  _entryClaims.add(addr);
  try {
    if ((_posCache || []).some(p => (p.address === addr || p.mint === addr) && p.status !== 'closed')) {
      console.log(`[DUP-GUARD] ⛔ ${coin.symbol || addr.slice(0, 8)} — position already open on this coin, second entry blocked`);
      nsStats.dupBlocked++;
      return null;
    }
    const why = await oldBotEntryGate(coin, addr);
    coin._blockReason = why;
    if (why) {
      console.log(`[OLD-GATE] ⛔ ${coin.symbol || addr.slice(0, 8)} — ${why}`);
      return null;
    }
    return await _enterPositionInner(coin, overrides);
  } finally {
    _entryClaims.delete(addr);
  }
}

async function _enterPositionInner(coin, overrides = {}) {
  const { positions } = await getCollections();
  const ref  = db.collection(positions).doc();
  const s    = coin.strategy;
  const usePartial = !!s.usePartialProfit;
  // ── Trading mode & wallet ──────────────────────────────────────────────────
  const cfg        = await getTradingConfig();
  // positionSize: dynamic sizing (liq × 1% × MC multiplier), capped at /setsize override or POSITION_SIZE env var
  const ceiling      = overrides.size || parseFloat(cfg.positionSize) || POSITION_SIZE;
  // stratCeiling: strategy-level cap (if set); all strategies currently use the global ceiling
  const stratCeiling = s.maxPositionSize ? Math.min(s.maxPositionSize, ceiling) : ceiling;
  // sizeFixed: for /track command — dollar value = price × token_qty, bypass dynamic sizing
  let posSize        = overrides.sizeFixed != null
    ? overrides.sizeFixed
    : calcDynamicPositionSize(coin.liq || 0, coin.mcap || 0, stratCeiling);
  const rawSize    = (coin.liq || 0) * 0.01;  // 1% of liq before MC multiplier & ceiling
  let posSizeNote = posSize >= ceiling
    ? `$${posSize.toFixed(2)} _(capped — liq 1% = $${rawSize.toFixed(0)})_`
    : `$${posSize.toFixed(2)} _(liq × 1%)_`;
  // ── Bidirectional size advisory (stored in position doc; dashboard shows as toast) ──
  // Compare user's set ceiling to what the bot would naturally recommend (no ceiling).
  const dynRec = calcDynamicPositionSize(coin.liq || 0, coin.mcap || 0, Infinity);
  let advisoryNote = null;
  if (ceiling > dynRec * 1.5 && dynRec > POS_FLOOR) {
    // User's ceiling is well above what the bot actually uses for this coin
    advisoryNote = `⚠️ Your ceiling ($${ceiling}) far exceeds what the bot calculated for this coin ($${dynRec}). Actual entry: $${posSize}. For larger trades, choose coins with higher liquidity.`;
  } else if (ceiling < dynRec * 0.5 && ceiling < 10) {
    // User's ceiling is very small — note that profits may not cover fees
    advisoryNote = `⚠️ Set size $${ceiling} is well below the bot's recommended $${dynRec} (liq × 1%). At this size, profits may not cover fees. This is fine for trial/testing.`;
  }
  // Surge momentum disabled — surge exit + reinvest removed; capital floor handles profit protection
  const isSurge = false;
  // Nov-23: diagnostic real mode — override cfg tradingMode to 'real' so the bot
  // executes live Jupiter swaps under the simplified diagnostic filter.
  const tradingMode = (diagnosticMode && diagnosticReal) ? 'real' : (cfg.tradingMode || 'paper');
  const coinChain  = normaliseChain(coin.chain);
  const wallet     = await selectWalletForChain(coinChain, cfg);
  // Dec-14 PURE sizing (paper only): 1–2% of pool liquidity at entry by D/M/T strength; no $100 ceiling, no market-cap multiplier.
  let _pureSizePctUsed = null;
  if (tradingMode === 'paper' && overrides.sizeFixed == null && overrides.size == null && pureModeEnabled && !overrides.isManual && !overrides.isTracked && !overrides.isMoonBag && !overrides.isReinvest) {
    const _snapS = pureEntrySnap.get(coin.addr);
    if (_snapS && _snapS.t > Date.now() - 120000 && (coin.liq || 0) > 0) {
      _pureSizePctUsed = pureSizePct(_snapS.cats);
      // Dec-17 (Manny): /setsize is the CEILING for pure paper trades too — the spec size (1–2% of pool liquidity) is used unless it is above the ceiling.
      const _specSize = Math.max(POS_FLOOR, (coin.liq || 0) * _pureSizePctUsed / 100);
      posSize = Math.max(POS_FLOOR, Math.min(_specSize, ceiling));
      posSizeNote = posSize < _specSize
        ? `$${posSize.toFixed(2)} _(capped by /setsize — spec ${_pureSizePctUsed.toFixed(2)}% of liq $${((coin.liq || 0) / 1000).toFixed(0)}k = $${_specSize.toFixed(0)})_`
        : `$${posSize.toFixed(2)} _(${_pureSizePctUsed.toFixed(2)}% of liq $${((coin.liq || 0) / 1000).toFixed(0)}k)_`;
      advisoryNote = null;
    }
  }

  // Real mode: execute swap (skipped for /track — user already holds the tokens)
  let realTx = null;
  if (tradingMode === 'real' && wallet && overrides.skipSwap) {
    // Tracked position: user already holds tokens — record qty for exit, no buy tx
    realTx = { txHash: 'tracked', tokenAmount: overrides.tokenAmount || null };
  } else if (tradingMode === 'real' && wallet) {
    realTx = await executeRealEntry(coin, wallet, posSize);
    // If the on-chain tx failed (no hash), abort entirely — do NOT create a ghost position
    if (!realTx || !realTx.txHash) {
      const reason = realTx?.error || 'Transaction not executed';
      // Cooldown skips are expected — log silently, no Telegram noise
      if (reason === 'Jupiter quote cooldown' || reason === 'Jito bundle cooldown') {
        console.log(`[REAL] ⏸ ${coin.symbol} skipped (${reason}) — no notification sent.`);
        return null;
      }
      console.warn(`[REAL] ⛔ Entry TX failed for ${coin.symbol}: ${reason}. No position created.`);
      await sendTelegram(
        `⛔ *REAL ENTRY FAILED — No Position Opened*\n\n` +
        `*${coin.symbol}*\n` +
        `Reason: ${reason}\n\n` +
        `_Your wallet balance is unchanged. Switch to /mode paper to paper-trade instead._`
      ).catch(() => {});
      return null;
    }
  } else if (tradingMode === 'real' && !wallet) {
    console.warn(`[REAL] No wallet configured for chain "${coinChain}" — skipping ${coin.symbol}`);
    return null; // can't enter a real trade without a wallet
  }

  // Paper mode: simulate realistic fill price (fees + slippage)
  const liquidityAtEntry = coin.liq || 0;
  const rawEntryPrice    = coin.price;
  const effectiveEntry   = tradingMode === 'paper'
    ? simulateFillPrice(rawEntryPrice, posSize, liquidityAtEntry, true)
    : rawEntryPrice;

  // ── RESISTANCE CALCULATION ───────────────────────────────────────────────────
  // Estimate the nearest overhead resistance from DexScreener percentage change data.
  // If a coin fell in h1/h6/h24, that prior price level is now resistance.
  // Only meaningful if at least 8% above entry — closer levels are noise.
  const ch1r  = coin.ch1  || 0;
  const ch6r  = coin.ch6  || 0;
  const ch24r = coin.ch24 || 0;
  const resistanceCandidates = [];
  if (ch1r  < 0) resistanceCandidates.push(effectiveEntry / (1 + ch1r  / 100));
  if (ch6r  < 0) resistanceCandidates.push(effectiveEntry / (1 + ch6r  / 100));
  if (ch24r < 0) resistanceCandidates.push(effectiveEntry / (1 + ch24r / 100));
  const meaningfulR = resistanceCandidates.filter(r => r > effectiveEntry * (1 + RESISTANCE_MIN_GAP));
  const resistancePrice = meaningfulR.length > 0 ? Math.min(...meaningfulR) : null;

  // ── SWING DATA: entry range gate + dynamic SL ────────────────────────────────
  // analyzeSwingData() makes one GeckoTerminal OHLCV call and returns two things:
  //   skipEntry — true if current price is in the top 30% of the recent range
  //               (we'd be buying near the peak — abort this entry)
  //   swingSL   — data-driven SL from swing_low − 25% of swing range, or null
  //
  //   Fixed group floors (also the trail's absolute floor):
  //     AM / SC / PS (ids 1, 2, 4): entry × 0.97  (−3%)
  //     BB / OR      (ids 0, 3):    entry × 0.99  (−1%)
  //
  // slFloor stored on pos = whichever value was used, so the gap trail
  // never ratchets below it even after the coin runs up.
  const _impact        = posSize / Math.max((coin.liq || posSize * 100) / 2, posSize);
  const _cappedImpact  = Math.min(_impact, 0.10);
  const preEntryPrice  = effectiveEntry / (1 + _cappedImpact);
  const isGroupA       = [1, 2, 4].includes(s.id);   // AM, SC, PS
  const fixedFloor     = isGroupA ? effectiveEntry * 0.97 : effectiveEntry * 0.99;

  // ── Tier assignment ──────────────────────────────────────────────────────────
  // Tier is determined by dynamic position size; governs SL, TP1, TP2 thresholds.
  const tier        = posSize < 50 ? 1 : posSize < 200 ? 2 : 3;
  const tierCfg     = getTierConfig(tier);
  const entrySLPct  = tierCfg.entrySLPct;  // 50/40/30 for Tier 1/2/3

  let swingSL = null, skipEntry = false, lowerLowDetected = false;
  // Dec-14: pure trades skip the old swing-range / lower-low entry vetoes (the spec gate already judged the entry)
  const _pureNow = !!(pureModeEnabled && !overrides.isManual && !overrides.isTracked && !overrides.isMoonBag && !overrides.isReinvest && pureEntrySnap.get(coin.addr)?.t > Date.now() - 120000);
  if (diagnosticMode) {
    // Diagnostic mode: SL from entry based on tier (50/40/30%)
    swingSL = effectiveEntry * (1 - entrySLPct / 100);
  } else if (overrides.sl == null && !_pureNow) {
    const swingResult = await analyzeSwingData(coin.pairAddress, coin.ageMinutes, effectiveEntry, isGroupA);
    skipEntry        = swingResult.skipEntry;      // skip if price at top of recent range
    lowerLowDetected = swingResult.lowerLow;       // skip if downtrend (lower-low detected)
    swingSL          = effectiveEntry * (slTrailMode === '50' ? 0.50 : 0.70);
  }

  if (skipEntry) {
    console.log(`[SKIP-ENTRY] ${coin.symbol} (${s.label}) — price at top of recent range, not entering`);
    return null;
  }
  if (lowerLowDetected) {
    console.log(`[SKIP-ENTRY] ${coin.symbol} (${s.label}) — lower-low swing detected (downtrend), not entering`);
    return null;
  }

  // ── ATR-based SL override (from TA trend gate, Dec-30) ────────────────────
  // computeTATrendScore stores ATR at the time the entry gate passed.
  // Use it for a data-driven initial SL:
  //   Strong entry  (totalScore ≥ 7): 2.0×ATR below entry — wider to ride volatility
  //   Moderate entry (totalScore < 7): 1.5×ATR below entry — tighter to cut losses faster
  // Falls back to swingSL / fixedFloor if ATR is unavailable or would breach floor.
  if (overrides.sl == null) {
    const _taSwing  = coinSwingState.get(coin.addr);
    const _atrEntry = _taSwing?.atr;
    if (_atrEntry && _atrEntry > 0) {
      const _mult  = (_taSwing.totalScore >= 7) ? 2.0 : 1.5;
      const _atrSL = effectiveEntry - _mult * _atrEntry;
      if (_atrSL > 0 && _atrSL > fixedFloor) {
        swingSL = _atrSL;
        console.log(`[ATR-SL] ${coin.symbol} ${_mult}×ATR → SL $${fmtPrice(_atrSL)} (entry $${fmtPrice(effectiveEntry)} atr=${_atrEntry.toFixed(8)} score=${_taSwing.totalScore})`);
      } else {
        console.log(`[ATR-SL] ${coin.symbol} ATR-SL $${fmtPrice(effectiveEntry - _mult * _atrEntry)} below floor $${fmtPrice(fixedFloor)} — using floor`);
      }
    }
  }

  let slFloor          = swingSL ?? fixedFloor;
  // Dec-14 PURE MODE: initial stop = spec DYNAMIC4 stage-0 stop at entry (F=1): distance = clip(4 x ATR%, 8, 25)% below entry.
  // Replaces the old "1-3% ATR stop or 30% fallback" for pure trades only.
  let _pureInitD = null;
  if (pureModeEnabled && overrides.sl == null && !overrides.isManual && !overrides.isTracked && !overrides.isMoonBag && !overrides.isReinvest
      && pureEntrySnap.get(coin.addr)?.t > Date.now() - 120000) {
    const _A = coinSwingState.get(coin.addr)?.atr;
    const _px = coin.price || effectiveEntry;
    const _atrP = (_A && _px > 0) ? 100 * _A / _px : null;
    if (_atrP !== null) {
      _pureInitD = Math.min(PURE.STOP.caps[0], Math.max(PURE.STOP.floors[0], _atrP * PURE.STOP.mult[0]));
      slFloor = effectiveEntry * (1 - _pureInitD / 100);
      console.log(`[PURE-SL] ${coin.symbol} initial stop ${_pureInitD.toFixed(2)}% below entry (ATR ${_atrP.toFixed(2)}% x ${PURE.STOP.mult[0]}, bounds ${PURE.STOP.floors[0]}-${PURE.STOP.caps[0]}%)`);
    } else {
      slFloor = effectiveEntry * (1 - PURE.STOP.floors[0] / 100);   // no ATR available → the spec's minimum distance
      _pureInitD = PURE.STOP.floors[0];
      console.log(`[PURE-SL] ${coin.symbol} no ATR — initial stop at spec minimum ${PURE.STOP.floors[0]}%`);
    }
  }
  const initialSLPrice = slFloor;

  const pos = {
    symbol: coin.symbol, name: coin.name, address: coin.addr,
    chain: coin.chain, strategyId: s.id, strategyLabel: s.label,
    score: coin.score,
    entryPrice: effectiveEntry,
    rawEntryPrice,    // keep the raw price for reference/display
    liquidityAtEntry, // store so exit slippage cap can use it
    // TP/SL: use user-supplied % overrides from /track if present, else strategy defaults
    tp1: overrides.tp1 != null ? effectiveEntry * (1 + overrides.tp1 / 100) : effectiveEntry * s.tp1x,
    tp2: overrides.tp2 != null ? effectiveEntry * (1 + overrides.tp2 / 100) : effectiveEntry * s.tp2x,
    tp3: overrides.tp3 != null ? effectiveEntry * (1 + overrides.tp3 / 100) : effectiveEntry * s.tp3x,
    sl:  overrides.sl  != null ? effectiveEntry * (1 - overrides.sl  / 100) : initialSLPrice,
    currentSL: overrides.sl != null ? effectiveEntry * (1 - overrides.sl / 100) : initialSLPrice,
    preEntryPrice,          // market price before our buy hit the pool
    slFloor,                // absolute SL floor: entry×0.97 for AM, preEntryPrice for others
    initialTrailPct: s.initialTrailPct,
    trailingActive: false,
    size: posSize,
    sizeNote: posSizeNote,
    remaining: 1.0,
    tp1Hit: false, tp2Hit: false,
    // Partial profit fields (Active Momentum + Surge)
    partialStage:    usePartial ? 0 : null,
    recoveredAmount: usePartial ? 0 : null,
    freeRide:        usePartial ? false : null,
    isManual:        overrides.isManual  || false,
    isTracked:       overrides.isTracked || false,
    advisoryNote:    advisoryNote,  // non-null = dashboard shows advisory toast on next refresh
    // Overhead resistance — 50% partial exit fires when price reaches this level
    resistancePrice: resistancePrice,
    resistanceHit:   false,
    // Young coin mode flag (kept for reference — no longer drives TP exits)
    youngCoin: (s.id === 1 && (coin.ageMinutes || 0) < 60),
    // Age at entry — reference only
    coinAgeDays:  coin.ageDays     || 0,
    // Pool address (for GeckoTerminal OHLCV) and age in minutes (for candle sizing)
    pairAddress:  coin.pairAddress || '',
    ageMinutes:   coin.ageMinutes  || 0,
    // ATR at entry (from computeTATrendScore) — stored for reference / future adaptive SL use
    atrAtEntry: coinSwingState.get(coin.addr)?.atr ?? null,
    // TA total score at entry — used by 15-min re-entry gate to require originalScore+1
    taTotalScoreAtEntry: coinSwingState.get(coin.addr)?.totalScore ?? null,
    // Dec-12: which scoring model produced this entry + its raw scores (null for the old model / non-scan entry paths)
    scoreModel:        coinSwingState.get(coin.addr)?.scoreModel ?? 'old',
    taInternalAtEntry: coinSwingState.get(coin.addr)?.taInternal ?? null,
    taCatsAtEntry:     coinSwingState.get(coin.addr)?.taCats ?? null,
    epsStageAtEntry:   nsEntryEps.get(coin.addr)?.stage ?? null,
    pure:              !!(pureModeEnabled && !overrides.isManual && !overrides.isTracked && !overrides.isMoonBag && !overrides.isReinvest && (pureEntrySnap.get(coin.addr)?.t > Date.now() - 120000)),
    pureInfo:          (pureModeEnabled && pureEntrySnap.get(coin.addr)?.t > Date.now() - 120000) ? (({ ta, cats, eps, epsRaw, rqs, reentry, streak, rt, ctx, flow }) => ({ ctx: ctx ?? null, flow: flow || 'rolling', ta, band: ta >= 70 ? '70+' : ta >= 60 ? '60-69' : ta >= 50 ? '50-59' : ta >= 40 ? '40-49' : '30-39', cats, eps, epsRaw, rqs: rqs ?? null, reentry: !!reentry, streak: streak ?? 0, rtCostPct: rt ?? null }))(pureEntrySnap.get(coin.addr)) : null,
    trend:             coin._trend || null,   // Dec-23: trend gate verdict at entry (shadow comparison)
    heliusSec:         heliusSecByAddr.has(coin.addr) ? (({ ok, mintAuth, freezeAuth, program, ext, top1Pct, top10Pct }) => ({ ok, mintAuth, freezeAuth, program, ext, top1Pct, top10Pct }))(heliusSecByAddr.get(coin.addr)) : null,
    // Universal progressive trail state — gap % of ATH gain given back (Phase 3)
    slTrailMode: slTrailMode,            // locked at entry — never changes after ('30' or '50')
    trailPct:    slTrailMode === '50' ? 50 : 30,  // current gap integer % (50→5 or 30→5)
    tightenBase: null,   // ATH at last tighten event
    // Progressive withdrawal tracking (Nov-12)
    originalPositionSize: posSize,  // dollar amount at entry — used for $20 withdrawal calc
    capitalWithdrawnAt:   null,     // price at capital withdrawal (+50%)
    withdrawalCount:      0,        // profit withdrawals completed so far (max 5)
    lastWithdrawalPrice:  null,     // price at last profit withdrawal (for +50% re-trigger)
    // Surge momentum: skip TP1/TP2, ride to 80%+ then full-exit & reinvest
    surgeMomentum: isSurge,
    // Strategy 5 (Pump Spec) profit-halving at 4× — false until triggered; false for all others
    // (undefined breaks Firestore writes — use false universally, logic only fires when strategyId===4)
    s5ProfitHalved: false,
    // Moon bag: funded from surge reinvestment — uses graduated SL, no TP exits
    isMoonBag: overrides.isMoonBag || false,
    isReinvest: overrides.isReinvest || false,
    // ── Tier-based SL/TP engine (Nov-25) ────────────────────────────────────
    // Tier 1=Micro ($<50), Tier 2=Small ($50–200), Tier 3=Medium ($200+)
    tier,                                           // 1 | 2 | 3
    tp1GainPct: tierCfg.tp1GainPct,                // TP1 trigger: 50/40/30%
    tp2GainPct: tierCfg.tp2GainPct,                // TP2 trigger: 200/150/100%
    entrySLPct,                                     // initial SL %: 50/40/30%
    // Progressive floor lock state
    floorMilestoneIdx: -1,     // index into getTierConfig milestones (-1 = none yet)
    activeFloor:       null,   // dollar gain floor (null until first milestone reached)
    // Moon bag trail — set when isMoonBag flips true via TP2
    moonBagTrailPct:   null,   // 0.10 (10%) → 0.05 (5%) on exhaustion
    moonBagEnteredAt:  null,   // timestamp when moon bag mode started
    moonBagPeakGain:   null,   // gainPct at the time moon bag was entered
    // ────────────────────────────────────────────────────────────────────────
    status: 'open',
    enteredAt: Date.now(),
    dexUrl: coin.dexUrl,
    pnl: 0,
    peakPrice: coin.price,
    // ── Trade mode & wallet ──
    tradingMode,
    walletId:        wallet ? wallet.id      : null,
    walletLabel:     wallet ? wallet.label   : null,
    walletAddress:   wallet ? wallet.address : null,
    walletChain:     wallet ? wallet.chain   : null,
    realTxEntry:     realTx ? realTx.txHash       : null,
    // Raw token units received from Jupiter swap — required for executeRealExit
    realTokenAmount: realTx ? (realTx.tokenAmount || null) : null,
    // Fee tracking
    entryImpactPct:  realTx?.entryImpactPct ?? null,
    entryJitoTipUsd: realTx?.jitoTipUsd ?? null,
    entryFeeUsd:     tradingMode === 'paper'
      ? (effectiveEntry - rawEntryPrice) / rawEntryPrice * posSize
      : (realTx?.jitoTipUsd || 0) + ((realTx?.entryImpactPct || 0) / 100 * posSize),
    // Graduation-aware rug protection: PumpSwap coins may still migrate to Raydium.
    // Those positions get a 4-min grace window on liq collapse; all others exit immediately.
    isUngraduated: false, // Dec-10: 4-min graduation wait removed (per Manny)
    // Diagnostic mode fields — entry signals stored for post-trade analysis
    isDiagnostic: diagnosticMode || false,
    // Dec-1: diagEntry always populated (was diagnostic-only) — feeds trade journal for all paper closes
    diagEntry: {
      m5Ch:       coin.m5Ch       ?? null,
      ch1:        coin.ch1        ?? null,
      ch24:       coin.ch24       ?? null,
      buyPct:     coin.buyPct     ?? null,
      m5Txns:     coin.m5Txns    ?? null,
      ageMinutes: coin.ageMinutes ?? null,
      liq:        coin.liq        ?? null,
      mcap:       coin.mcap       ?? null,
      score:      coin.score      ?? null,
      strategyId: s.id,
      // Dec-1: TA scores at entry — enables diagreport to correlate entry quality with outcomes
      taTotalScore: coinSwingState.get(coin.addr)?.totalScore       ?? null,
      taDirScore:   coinSwingState.get(coin.addr)?.directionScore   ?? null,
      taStrScore:   coinSwingState.get(coin.addr)?.strengthScore    ?? null,
      // Dec-12: new-model detail for the diag report
      scoreModel:   coinSwingState.get(coin.addr)?.scoreModel       ?? 'old',
      taInternal:   coinSwingState.get(coin.addr)?.taInternal       ?? null,
      taCats:       coinSwingState.get(coin.addr)?.taCats           ?? null,
      epsStage:     nsEntryEps.get(coin.addr)?.stage                ?? null,
    },
  };
  // Nov-20 safety: wrap Firestore write — if it fails after a real swap, sell
  // back immediately to prevent an orphan token with no monitoring record.
  try {
    await ref.set(pos);
  } catch (fsWriteErr) {
    console.error(`[ENTRY] ⚠️ FIRESTORE WRITE FAILED after swap for ${coin.symbol}: ${fsWriteErr.message}`);
    if (tradingMode === 'real' && realTx?.txHash && realTx.txHash !== 'tracked') {
      await sendTelegram(
        `🚨 *ENTRY RECORD FAILED — SELLING BACK*\n\n` +
        `*${coin.symbol}* — on-chain swap succeeded but position could not be saved to Firestore.\n\n` +
        `Selling tokens back now to protect funds.\n` +
        `Error: ${fsWriteErr.message}`
      ).catch(() => {});
      // Build minimal pos object for executeRealSell
      const tempPos = { ...pos, id: ref.id };
      try {
        const sellWallet = await selectWalletForChain('solana', cfg);
        await executeRealSell(tempPos, sellWallet, 1.0, coin.price);
        await sendTelegram(
          `✅ *Sell-back completed* — ${coin.symbol} tokens returned to SOL.\n` +
          `No position was opened. Capital is safe.`
        ).catch(() => {});
      } catch (sellBackErr) {
        console.error(`[ENTRY] ⚠️ SELL-BACK FAILED for ${coin.symbol}: ${sellBackErr.message}`);
        await sendTelegram(
          `🚨 *SELL-BACK FAILED — MANUAL ACTION NEEDED*\n\n` +
          `*${coin.symbol}* — could not sell back after record failure.\n` +
          `Check your wallet and sell manually!\n` +
          `Sell-back error: ${sellBackErr.message}`
        ).catch(() => {});
      }
    }
    return null; // abort — no position record was created
  }
  // Accumulate capital deployed + entry fee into daily stats (fire-and-forget)
  updateDailyStatsEntry(posSize, pos.entryFeeUsd).catch(e => console.warn('[FEE]', e.message));
  const newPos = { id: ref.id, ...pos };
  if (_posCache) _posCache.push(newPos);
  return newPos;
}

// ── Manual token queue ────────────────────────────────────────────────────────
// Dashboard writes to paper_manual_queue; bot picks them up each scan cycle.
const MANUAL_STRATEGY = {
  id: 99, label: '🎯 Manual',
  tp1x: 1.25, tp2x: 1.75, tp3x: 3.00, slx: 0.85, initialTrailPct: 15,
  usePartialProfit: false,
};

async function processManualQueue() {
  try {
    const snap = await db.collection('paper_manual_queue')
      .where('status', '==', 'pending')
      .get();
    if (snap.empty) return;

    const positions = await getVisiblePositions();
    for (const doc of snap.docs) {
      if (positions.length >= MAX_POSITIONS) break;

      const item = doc.data();
      try {
        // Fetch live price from DexScreener
        const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${item.address}`);
        const d = JSON.parse(r.body);
        if (!d.pairs?.length) throw new Error('Token not found on DexScreener');
        d.pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
        const pair = d.pairs[0];
        const price = parseFloat(pair.priceUsd || 0);
        if (!price) throw new Error('No price available');

        // ── PRO Signal path: run bot's own scoring ──────────────────────────────
        // Source 'memscan_pro_signal': the CA came from a forwarded PRO signal.
        // Bot re-evaluates it with detectStrategy() — only enters if score ≥ MIN_SCORE.
        // Source 'manual_command' or undefined: direct manual override, enters immediately.
        if (item.source === 'memscan_pro_signal') {
          // Build current slot counts from open positions
          const slotCount = {};
          for (const s of STRATEGIES) slotCount[s.id] = 0;
          for (const p of positions) {
            if (p.strategyId != null) slotCount[p.strategyId] = (slotCount[p.strategyId] || 0) + 1;
          }
          const openStrategies = STRATEGIES.filter(s => slotCount[s.id] < s.maxSlots);

          // Skip: already in portfolio / on cooldown / no strategy slots
          if (enteredToday.has(item.address) || recentSLCoins.has(item.address)) {
            await doc.ref.update({ status: 'skipped', reason: 'cooldown', processedAt: Date.now() });
            console.log(`[PRO-BRIDGE] ${item.address.slice(0, 8)} skipped — cooldown`);
            continue;
          }
          if (!openStrategies.length) {
            await doc.ref.update({ status: 'skipped', reason: 'no_open_strategies', processedAt: Date.now() });
            console.log(`[PRO-BRIDGE] ${item.address.slice(0, 8)} skipped — all slots full`);
            continue;
          }

          // Run bot's scoring algorithm
          const result = detectStrategy(pair, openStrategies);
          const botScore = result?.score ?? 0;

          if (!result || botScore < MIN_SCORE) {
            const reason = result ? `score_${botScore}_below_${MIN_SCORE}` : 'no_strategy_match';
            await doc.ref.update({ status: 'rejected', reason, botScore, processedAt: Date.now() });
            // Nov-11: silent reject — no Telegram noise; entry fires only if score passes
            console.log(`[PRO-BRIDGE] ${item.address.slice(0, 8)} rejected — bot score ${botScore}`);
            continue;
          }

          // Bot approved — enter with bot-determined strategy
          const coin = {
            symbol:   pair.baseToken?.symbol || '?',
            name:     pair.baseToken?.name   || '',
            addr:     item.address,
            chain:    pair.chainId,
            price,
            score:    botScore,
            dexUrl:   `https://dexscreener.com/${pair.chainId}/${pair.pairAddress}`,
            strategy: result.strategy,
            m5Ch:     result.m5Ch,
            ageMinutes: result.ageMinutes,
          };

          const pos = await enterPosition(coin);
          if (!pos) {
            // Real mode with no matching wallet for this chain
            await doc.ref.update({ status: 'skipped', reason: coin._blockReason || 'no_wallet', processedAt: Date.now() });
            continue;
          }
          enteredToday.add(item.address);
          await doc.ref.update({ status: 'entered', enteredPositionId: pos.id, botScore, processedAt: Date.now() });
          positions.push(pos);
          await sendTelegram(
            `🤖 *PRO SIGNAL ENTRY*\n` +
            `PRO: ${item.proScore}/100 · Bot: ${botScore}/100\n` +
            `*${coin.symbol}* @ ${fmtPrice(price)}\n` +
            `Strategy: ${result.strategy.label}\n` +
            `💰 TP3: ${fmtPrice(pos.tp3)} · SL: ${fmtPrice(pos.sl)}`
          );
          console.log(`[PRO-BRIDGE] ${coin.symbol} entered — bot score ${botScore}, strategy ${result.strategy.label}`);
          continue; // ← PRO path fully handled; skip standard manual section
        }

        // ── Standard manual entry (dashboard / /queue command) ──────────────────
        // Nov-12: added liq + mcap so calcDynamicPositionSize works correctly
        //         (without them it falls back to POS_FLOOR=$10 every time)
        const liq  = pair.liquidity?.usd  || 0;
        const mcap = pair.fdv             || pair.marketCap || 0;
        const coin = {
          symbol: item.symbol || pair.baseToken?.symbol || '?',
          name:   pair.baseToken?.name || '',
          addr:   item.address,
          chain:  pair.chainId,
          price,
          liq,
          mcap,
          score:  100,
          dexUrl: `https://dexscreener.com/${pair.chainId}/${pair.pairAddress}`,
          strategy: MANUAL_STRATEGY,
        };

        // sizingMode 'bot': no size override → enterPosition uses dynamic sizing
        //   (calcDynamicPositionSize capped at /setsize or POSITION_SIZE env var)
        // sizingMode 'human': pass item.size directly → used as ceiling (human's choice)
        // Legacy items with no sizingMode default to bot-style dynamic sizing.
        const sizeOverride = item.sizingMode === 'human' && item.size > 0 ? item.size : undefined;
        const pos = await enterPosition(coin, {
          ...(sizeOverride != null ? { size: sizeOverride } : {}),
          isManual: true,
        });

        // null = real mode with no wallet configured for this chain
        if (!pos) {
          await doc.ref.update({ status: 'skipped', reason: 'no_wallet', processedAt: Date.now() });
          console.log(`[MANUAL] ${coin.symbol} skipped — no wallet for chain ${coin.chain}`);
          await sendTelegram(
            `⚠️ *MANUAL ENTRY SKIPPED*\n` +
            `*${coin.symbol}*\n` +
            `Reason: no wallet configured for chain \`${coin.chain}\`\n` +
            `_Switch to Paper mode or fund a wallet for this chain._`
          );
          continue;
        }

        await doc.ref.update({ status: 'entered', enteredPositionId: pos.id, processedAt: Date.now() });
        positions.push(pos);

        await sendTelegram(
          `🎯 *MANUAL ENTRY*\n` +
          `*${coin.symbol}* @ ${fmtPrice(price)}\n` +
          `💰 Size: $${pos.size?.toFixed(2) || POSITION_SIZE} · TP3: ${fmtPrice(pos.tp3)} · SL: ${fmtPrice(pos.sl)}`
        );
        console.log(`[MANUAL] Entered ${coin.symbol} @ ${price}, liq=$${liq.toFixed(0)}, mcap=$${mcap.toFixed(0)}`);
      } catch (e) {
        await doc.ref.update({ status: 'failed', error: e.message, processedAt: Date.now() });
        console.error(`[MANUAL] Failed for ${item.address}: ${e.message}`);
        // Always notify — user queued this manually and deserves to know it failed
        await sendTelegram(
          `❌ *MANUAL ENTRY FAILED*\n` +
          `\`${item.address.slice(0, 8)}…${item.address.slice(-6)}\`\n` +
          `Reason: ${e.message}`
        ).catch(() => {});
      }
    }
  } catch (e) { console.error('[MANUAL QUEUE]', e.message); }
}

// ─── MODE-AWARE COLLECTION NAMES ─────────────────────────────────────────────
// Returns the right Firestore collection names for the current trading mode.
// All position / history / stats writes go through these so Paper and Real
// data live in separate collections and the dashboard can switch between them.
async function getCollections() {
  const cfg  = await getTradingConfig();
  const real = (cfg.tradingMode || 'paper') === 'real';
  return {
    positions: real ? 'real_positions' : 'paper_positions',
    history:   real ? 'real_history'   : 'paper_history',
    stats:     real ? 'real_stats'     : 'paper_stats',
  };
}

// Dec-11: Firestore free plan allows 20,000 writes/day. Volatile per-tick position fields (price, stop level,
// trail flags, EPS grace flags…) are patched into the in-memory cache at once but written to Firestore at most
// once per POS_WRITE_MIN_MS per position. Anything else (TP/withdraw/pnl/etc.) is still written immediately.
const POS_WRITE_MIN_MS = 30000;
const _POS_DEFER_KEYS = new Set([
  'currentPrice','priceUpdatedAt','peakPrice','currentSL','trailingActive','trailPct','tightenBase',
  'rangeLow','rangeHigh','rangeHoldAlert','preTrailActive','postTrailActive','moonBagTrailPct',
  'hhhlExhausted','rsiTightenPending','lhTightened','lhPrevPeak','epsTightened','epsGraceStart',
  'epsGraceActivated','epsGraceLevel','epsMaxScore','activeFloor','floorMilestoneIdx',
]);
const _posWriteBuf = new Map(); // id → { data, timer }
let _lastQuotaAlert = 0;
function noteFirestoreError(e, what) {
  const msg = String(e && e.message || e);
  if (/RESOURCE_EXHAUSTED|quota/i.test(msg) && Date.now() - _lastQuotaAlert > 3600000) {
    _lastQuotaAlert = Date.now();
    sendTelegram(`⚠️ *Firestore write quota reached* (${what}). Saves are failing until the daily reset (about 08:00 Ghana time) — don't trust trade logs or reports from now until then.`).catch(() => {});
  }
}
async function _flushPosWrite(id) {
  const b = _posWriteBuf.get(id);
  if (!b) return;
  clearTimeout(b.timer);
  _posWriteBuf.delete(id);
  try {
    const { positions } = await getCollections();
    await db.collection(positions).doc(id).update(b.data);
  } catch (e) { console.warn(`[WRITE-BUF] flush failed for ${id}: ${e.message}`); noteFirestoreError(e, 'position update'); }
}
async function updatePosition(id, data) {
  const keys = Object.keys(data || {});
  if (keys.length && keys.every(k => _POS_DEFER_KEYS.has(k))) {
    // deferred: cache now, Firestore later (coalesced)
    if (_posCache) { const p = _posCache.find(p => p.id === id); if (p) Object.assign(p, data); }
    const b = _posWriteBuf.get(id) || { data: {}, timer: null };
    Object.assign(b.data, data);
    if (!b.timer) b.timer = setTimeout(() => { _flushPosWrite(id); }, POS_WRITE_MIN_MS);
    _posWriteBuf.set(id, b);
    return;
  }
  // immediate: fold in anything buffered so nothing is lost
  let payload = data;
  const buffered = _posWriteBuf.get(id);
  if (buffered) { clearTimeout(buffered.timer); _posWriteBuf.delete(id); payload = { ...buffered.data, ...data }; }
  const { positions } = await getCollections();
  try { await db.collection(positions).doc(id).update(payload); }
  catch (e) { noteFirestoreError(e, 'position update'); throw e; }
  // Patch cache in-place so TP/SL logic sees current state without re-querying
  if (_posCache) {
    const p = _posCache.find(p => p.id === id);
    if (p) Object.assign(p, data);
  }
}
async function flushAllPosWrites() {
  for (const id of Array.from(_posWriteBuf.keys())) await _flushPosWrite(id);
}

// ─── Dec-11: ONCE-ONLY GUARDS + SAFE SAVES ───────────────────────────────────
// A Dec-11 incident: Firestore stalled (quota), the 500 ms monitor ticks piled up, and each one re-ran
// the TP1 "capital recovered" sale for the same position (838 counted trades from 2 entries).
// Fix: a stage is CLAIMED in memory in the same synchronous step as the check — before any await —
// so no other tick can start it. Saves never throw; a failed save is queued and retried in the background.
const _stageDone = new Set();            // `${posId}:${stage}`
function claimStage(id, stage) { const k = `${id}:${stage}`; if (_stageDone.has(k)) return false; _stageDone.add(k); return true; }
function releaseStage(id, stage) { _stageDone.delete(`${id}:${stage}`); }
const _alertSeen = new Set();            // `${posId}:...` alert keys already sent
function alertOnce(key) { if (_alertSeen.has(key)) return false; _alertSeen.add(key); return true; }
function _forgetPosition(id) {           // memory clean-up when a position closes
  const p = `${id}:`;
  for (const k of Array.from(_stageDone)) if (k.startsWith(p)) _stageDone.delete(k);
  for (const k of Array.from(_alertSeen)) if (k.startsWith(p)) _alertSeen.delete(k);
  _pendingPosSaves.delete(id);
}
const _pendingPosSaves = new Map();      // posId → merged fields still to be written to Firestore
let _pendingSaveBusy = false;
async function _retryPendingSaves() {
  if (_pendingSaveBusy || !_pendingPosSaves.size) return;
  _pendingSaveBusy = true;
  try {
    for (const [id, data] of Array.from(_pendingPosSaves)) {
      try {
        const { positions } = await getCollections();
        await Promise.race([
          db.collection(positions).doc(id).update(data),
          new Promise((_, rej) => setTimeout(() => rej(new Error('save timeout 20s')), 20000)),
        ]);
        if (_pendingPosSaves.get(id) === data) _pendingPosSaves.delete(id);
        console.log(`[SAVE-RETRY] ${id} saved after retry`);
      } catch (e) { noteFirestoreError(e, 'position retry'); }
    }
  } finally { _pendingSaveBusy = false; }
}
setInterval(() => { _retryPendingSaves().catch(() => {}); }, 30000);
// Never throws: memory is updated first, Firestore second, and a failure is queued for retry.
async function savePositionSafe(id, data) {
  if (_posCache) { const p = _posCache.find(p => p.id === id); if (p) Object.assign(p, data); }
  try { await updatePosition(id, data); }
  catch (e) {
    console.warn(`[SAVE-SAFE] ${id} save failed, queued for retry: ${e.message}`);
    _pendingPosSaves.set(id, { ...(_pendingPosSaves.get(id) || {}), ...data });
  }
}

async function closePosition(id, data) {
  const { positions, history } = await getCollections();
  const closeData = { ...data, status: 'closed', closedAt: Date.now() };
  { const _b = _posWriteBuf.get(id); if (_b) { clearTimeout(_b.timer); _posWriteBuf.delete(id); } } // Dec-11: drop buffered writes for a closing position
  _pendingPosSaves.delete(id); // Dec-11: a retry must not touch a closing position (stage/alert memory is cleaned after the write below)
  // Track address for partial-auto (trend-confirmed re-entry in manual mode)
  if (_posCache) {
    const closing = _posCache.find(p => p.id === id);
    const addr = ((closing?.address || data?.address) || '').toLowerCase();
    if (addr) trendConfirmedAddrs.add(addr);
  }
  // Remove from cache BEFORE the async Firestore write so a concurrent monitor
  // tick that starts during the await doesn't see this position as still open
  // and fire a second close / duplicate notification.
  if (_posCache) _posCache = _posCache.filter(p => p.id !== id);
  // Always update the position status — this is the critical write
  try { await db.collection(positions).doc(id).update(closeData); }
  catch (e) { noteFirestoreError(e, 'closing a position'); throw e; }
  _forgetPosition(id); // Dec-11: release once-only guards for this position
  // Write history entry — wrapped so a failure doesn't revert the close.
  // Nov-12: added retry + Telegram alert so silent failures are visible.
  // Nov-19: skip in diagnostic mode — full exit data is in diagnostic_trades; no history duplication needed.
  if (!diagnosticMode) {
    let histOk = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const snap = await db.collection(positions).doc(id).get();
        await db.collection(history).add({ ...snap.data(), ...closeData });
        histOk = true;
        break;
      } catch(e) {
        console.warn(`[BOT] History write attempt ${attempt}/2 failed for ${id}:`, e.message);
        if (attempt < 2) await sleep(1500);
      }
    }
    if (!histOk) {
      console.error(`[BOT] ⚠️ History write FAILED for ${id} — position is closed in paper_positions but NOT in paper_history`);
      sendTelegram(`⚠️ *History write failed* — position closed in DB but history record missing. Check Firestore.`).catch(() => {});
    }
  }
}

// Wraps closePosition for real-trade positions: executes the on-chain sell FIRST.
// Returns { ok: true, txHash?, exitImpactPct? } on success,
//         { ok: false, error } when the sell failed (position stays open).
// Callers MUST check .ok and skip stats/notifications when false.
const zeroBalSeen = new Map();            // pos.id → time of first zero-balance reading
const ZERO_BAL_CONFIRM_MS = 2 * 60 * 1000; // second zero reading must be ≥2 min later
const exitFailAlertAt = new Map();        // pos.id → last exit-failure alert time
const EXIT_FAIL_ALERT_MS = 15 * 60 * 1000;
async function realClose(pos, exitPrice, exitReason, pnl, extraData = {}) {
  let txHash = null;
  let exitImpactPct = null;
  if (pos.tradingMode === 'real' && pos.walletId) {
    const wallets = await getWallets();
    const wallet  = wallets.find(w => w.id === pos.walletId);
    if (wallet) {
      const exitResult = await executeRealExit(pos, wallet, exitPrice);
      if (!exitResult || !exitResult.txHash) {
        const reason = exitResult?.error || 'Unknown error';
        console.error(`[REAL] ⛔ EXIT failed for ${pos.symbol} (${exitReason}): ${reason} — position NOT closed`);
        // Dec-24 (Manny): zero wallet balance on two checks ≥2 min apart = tokens are gone → write the record off ONCE (no endless alerts).
        if (reason === 'Zero token balance — already sold?') {
          const _firstZero = zeroBalSeen.get(pos.id);
          if (!_firstZero) {
            zeroBalSeen.set(pos.id, Date.now());
            return { ok: false, error: reason, zeroPending: true };   // first zero reading: stay silent, confirm on a later trigger
          }
          if (Date.now() - _firstZero >= ZERO_BAL_CONFIRM_MS) {
            zeroBalSeen.delete(pos.id);
            exitFailAlertAt.delete(pos.id);
            const _last = exitPrice || pos.entryPrice;
            await sendTelegram(
              `⚠️ *POSITION WRITTEN OFF* — ${pos.symbol}\n\n` +
              `The wallet holds none of this token (zero balance on two checks).\n` +
              `Position closed in records (P&L not counted). Last known price: $${Number(_last).toFixed(8)}\n\n` +
              `_If this was an unintended external sale, check your wallet manually._`
            ).catch(() => {});
            await closePosition(pos.id, { exitPrice: _last, exitReason: 'zero-balance-writeoff', pnl: 0 })
              .catch(e => console.error(`[REAL] write-off failed for ${pos.symbol}:`, e.message));
            posEpsLast.delete(pos.id); nsForgetPosition(pos.id); graduationGrace.delete(pos.id); posLastLiq.delete(pos.id);
            return { ok: false, error: reason, zeroClosed: true };
          }
          return { ok: false, error: reason, zeroPending: true };   // still waiting for the second reading
        }
        zeroBalSeen.delete(pos.id);   // tokens reappeared or a different error: restart the zero count
        // Dec-24 (Manny): repeated failure alert at most once per position every 15 minutes
        if (Date.now() - (exitFailAlertAt.get(pos.id) || 0) >= EXIT_FAIL_ALERT_MS) {
          exitFailAlertAt.set(pos.id, Date.now());
          await sendTelegram(
            `⛔ *REAL EXIT FAILED — Position NOT Closed*\n\n` +
            `*${pos.symbol}* — ${exitReason}\n` +
            `Reason: ${reason}\n\n` +
            `_Position is still open. Bot keeps retrying quietly; next alert for this position in 15 min if it still fails._`
          ).catch(() => {});
        }
        return { ok: false, error: reason };
      }
      zeroBalSeen.delete(pos.id); exitFailAlertAt.delete(pos.id);
      txHash = exitResult.txHash;
      exitImpactPct = exitResult.exitImpactPct ?? null;
      extraData.exitTxHash = txHash;
      if (exitImpactPct != null) extraData.exitImpactPct = exitImpactPct;
    }
  }
  // Dec-10: record the TA + EPS picture at exit and send it as a one-line follow-up for EVERY full exit
  let _exitTA = null, _exitEPS = null;
  try {
    const _ageNow = (pos.ageMinutes || 0) + (Date.now() - new Date(pos.enteredAt).getTime()) / 60000;
    const _ls = computeTATrendScore(pos.address, _ageNow, null);
    if (_ls && !_ls.details?.reason) _exitTA = pos.pure ? _ls.taInternal : _ls.totalScore;   // Dec-15: pure trades show the real 0–100 TA, not the legacy 0–10 rounding
    const _last = posEpsLast.get(pos.id);
    _exitEPS = (_last && Date.now() - _last.t < 120000) ? _last.score : computeExitPressureScore(pos, exitPrice, null);
    extraData.taAtExit  = _exitTA;
    extraData.epsAtExit = _exitEPS;
    pos.taAtExit = _exitTA; pos.epsAtExit = _exitEPS;
  } catch (_e) { /* non-fatal */ }
  await closePosition(pos.id, { exitPrice, exitReason, pnl, ...extraData });
  try {
    await sendTelegram(`🧮 *${pos.symbol}* exit gates — ${String(exitReason).replace(/_/g, ' ')}: TA at entry *${pos.pure ? (pos.pureInfo?.ta ?? 'n/a') : (pos.taTotalScoreAtEntry ?? 'n/a')}* → at exit *${_exitTA ?? 'n/a'}* · EPS at exit *${_exitEPS ?? 'n/a'}* (peak ${pos.epsMaxScore || 0})`);
  } catch (_e) { /* non-fatal */ }
  posEpsLast.delete(pos.id);
  nsForgetPosition(pos.id);
  // Dec-1: log trade journal for ALL paper-mode closes (diagnostic_trades is the paper trade history)
  if (pos.tradingMode !== 'real') {
    logDiagnosticTrade(pos, exitPrice, exitReason, pnl).catch(e => console.warn('[PAPER-LOG] log error:', e.message));
  }
  // Clean up graduation grace state for this position
  graduationGrace.delete(pos.id);
  posLastLiq.delete(pos.id);
  // HH/HL: blacklist coin after exhaustion exit — no re-entry until new HH/HL forms
  if (pos.hhhlExhausted) {
    hhhlBlacklist.set(pos.address, { blacklistedAt: Date.now(), lastLH: exitPrice });
    console.log(`[HHHL] ${pos.symbol} blacklisted after exhaustion exit`);
  }
  return { ok: true, txHash, exitImpactPct };
}

// ─── DIAGNOSTIC MODE HELPERS ─────────────────────────────────────────────────
function getLiqBucket(liq) {
  if (!liq || liq <= 0)  return 'unknown';
  if (liq < 10000)       return '5k–10k';
  if (liq < 25000)       return '10k–25k';
  if (liq < 50000)       return '25k–50k';
  if (liq < 100000)      return '50k–100k';
  if (liq < 250000)      return '100k–250k';
  return '250k+';
}
function getMcapBucket(mcap) {
  if (!mcap || mcap <= 0) return 'unknown';
  if (mcap < 100000)      return '<100k';
  if (mcap < 500000)      return '100k–500k';
  if (mcap < 1000000)     return '500k–1M';
  if (mcap < 5000000)     return '1M–5M';
  if (mcap < 20000000)    return '5M–20M';
  return '20M+';
}
function getActivityBucket(ageMinutes) {
  if (!ageMinutes || ageMinutes < 15) return 'per_minute';   // coin <15min — activity per minute
  if (ageMinutes < 60)                 return 'per_5min';    // 15–60min — activity per 5min
  return 'per_15min';                                        // 60min+ — activity per 15min
}

/** Human-readable age bracket for segmented reporting. */
function getAgeBucket(ageMinutes) {
  if (!ageMinutes || ageMinutes < 60)   return '<1h';
  if (ageMinutes < 360)                  return '1-6h';
  if (ageMinutes < 1440)                 return '6-24h';
  if (ageMinutes < 10080)               return '1-7d';
  if (ageMinutes < 43200)               return '7-30d';
  return '30d+';
}
function getOutcomeBucket(gainPct) {
  if (gainPct > 50)   return 'most_profitable';   // >+50%
  if (gainPct > 20)   return 'good_profit';        // +20–50%
  if (gainPct > 5)    return 'moderate_profit';    // +5–20%
  if (gainPct >= -5)  return 'neutral';            // ±5%
  if (gainPct >= -20) return 'moderate_loss';      // -5 to -20%
  if (gainPct >= -50) return 'heavy_loss';         // -20 to -50%
  return 'worthless';                              // <-50%
}

async function logDiagnosticTrade(pos, exitPrice, exitReason, pnl) {
  try {
    const gainPct = (exitPrice - pos.entryPrice) / pos.entryPrice * 100;
    const de      = pos.diagEntry || {};

    // ── Fee tracking ─────────────────────────────────────────────────────────
    const diagEntryFeeUsd = pos.entryFeeUsd || 0;
    const diagLiq         = de.liq || 0;
    const diagPosSize     = pos.size || 50;
    // Simulate exit fill price (same slippage model as entry) to get exit cost
    const diagExitFillPx  = simulateFillPrice(exitPrice, diagPosSize, diagLiq || diagPosSize * 100, false /*sell*/);
    const diagExitFeeUsd  = calcExitFeeUsd({ size: diagPosSize }, exitPrice, diagExitFillPx, pos.remaining || 1);

    const record  = {
      symbol:       pos.symbol || '',
      address:      pos.address || '',
      exitReason:   exitReason || '',
      entryPrice:   pos.entryPrice,
      exitPrice,
      gainPct:      +gainPct.toFixed(2),
      pnl:          +(pnl || 0).toFixed(4),
      size:         +diagPosSize.toFixed(2),   // Dec-17: position size in USD (needed to spot outliers)
      outcome:      getOutcomeBucket(gainPct),
      // Entry signals
      m5Ch:         de.m5Ch     ?? null,
      ch1:          de.ch1      ?? null,
      ch24:         de.ch24     ?? null,
      buyPct:       de.buyPct   ?? null,
      m5Txns:       de.m5Txns   ?? null,
      score:        de.score    ?? pos.score ?? null,
      strategyId:   de.strategyId ?? pos.strategyId ?? null,
      // Bucket classification for range analysis
      liqBucket:     getLiqBucket(de.liq || 0),
      mcapBucket:    getMcapBucket(de.mcap || 0),
      activityLevel: getActivityBucket(de.ageMinutes || 0),
      // Raw values
      liqAtEntry:   de.liq        ?? null,
      mcapAtEntry:  de.mcap       ?? null,
      ageMinutes:   de.ageMinutes ?? null,
      enteredAt:    pos.enteredAt || Date.now(),
      closedAt:     Date.now(),
      tradingMode:  pos.tradingMode || 'paper', // Nov-23: track paper vs real for hourly report filter
      // Fee tracking (entry + exit slippage cost in USD)
      entryFeeUsd:  +diagEntryFeeUsd.toFixed(4),
      exitFeeUsd:   +diagExitFeeUsd.toFixed(4),
      // Dec-1/2: EPS (Exit Pressure Score) activity during position lifetime
      taTotalScore:      de.taTotalScore       ?? null,  // TA score at entry (from diagEntry)
      epsTightened:      pos.epsTightened       ?? false, // EPS tightened SL at any point
      epsGraceActivated: pos.epsGraceActivated  ?? false, // grace period was started
      epsMaxScore:       pos.epsMaxScore         ?? 0,    // highest EPS score reached
      taDirScore:        de.taDirScore         ?? null,
      taStrScore:        de.taStrScore         ?? null,
      scoreModel:        de.scoreModel         ?? 'old', // Dec-12
      pure:              !!pos.pure,           // Dec-14: pure spec-mode trade
      pureInfo:          pos.pureInfo ?? null,
      trend:             pos.trend ?? null,
      pureStageAtExit:   pos.pureStage ?? null,
      ...(posPeakTake(pos) || {}),   // Dec-17: peakGainPct / lowGainPct / minsToPeak / heldMins
      liqDrain:          pos.liqDrainInfo ?? null,   // Dec-23: liquidity before / readings / seconds to confirm a drain
      lock:              pos.pure ? pureLockRecord(pos) : null,   // Dec-20: peak gain, lock level, spec stop level
      pureDbg:           pos.pure ? pureDbgTake(pos.id) : null,   // Dec-16: EPS path + stop trigger/seen/fill
      taInternal:        de.taInternal         ?? null,
      taCats:            de.taCats             ?? null,
      epsStageEntry:     de.epsStage           ?? null,
      taAtExit:          pos.taAtExit          ?? null,
      epsAtExit:         pos.epsAtExit         ?? null,
    };
    await db.collection('diagnostic_trades').add(record);
    invalidateDiagCache(); // new trade written — next read gets fresh data
    diagnosticTradeCount++;
    if (record.trend) trendOnClose(record);
    if (record.pure) { try { calibOnClose(record); } catch (_ce) { console.log('[CALIB] error: ' + _ce.message); } }   // Dec-17: calibration engine
    console.log(`[PAPER-LOG] Trade #${diagnosticTradeCount}: ${pos.symbol} ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(1)}% pnl:${(pnl||0).toFixed(2)} → ${record.outcome}`);
  } catch(e) {
    console.warn('[PAPER-LOG] logDiagnosticTrade error:', e.message);
  }
}

/**
 * Reads segment performance maps and writes a plain-language recommendation block.
 * Needs at least MIN_SAMPLE trades per segment before drawing conclusions.
 * Returns a multi-line Telegram-formatted string.
 */
function buildDiagReasoning(trades, liqG, mcG, ageG) {
  const MIN_SAMPLE   = 4; // minimum trades per segment before drawing conclusions
  const closedTrades = trades.filter(t => !t.isOpen);
  if (closedTrades.length < 5) return '\n_⚠️ Too few closed trades for analysis — keep running._';

  const lines = ['', '🤖 *BOT ANALYSIS & RECOMMENDATIONS*'];

  // Helper: rank segments by win rate, return { best, worst } or null
  function rankSegs(groupMap) {
    const segs = Object.entries(groupMap)
      .filter(([, gains]) => gains.length >= MIN_SAMPLE)
      .map(([seg, gains]) => ({
        seg,
        count:   gains.length,
        winRate: gains.filter(g => g > 5).length / gains.length * 100,
        avgPnl:  gains.reduce((a, b) => a + b, 0) / gains.length,
      }))
      .sort((a, b) => b.winRate - a.winRate || b.avgPnl - a.avgPnl);
    if (!segs.length) return null;
    return { best: segs[0], worst: segs[segs.length - 1], all: segs };
  }

  const liqRank  = rankSegs(liqG);
  const mcapRank = rankSegs(mcG);
  const ageRank  = rankSegs(ageG);

  if (liqRank) {
    const { best: b, worst: w } = liqRank;
    lines.push(`💧 *Liquidity*`);
    lines.push(`  Best → *${b.seg}* (${b.winRate.toFixed(0)}% win, avg ${b.avgPnl >= 0 ? '+' : ''}${b.avgPnl.toFixed(1)}%, n=${b.count})`);
    if (b.seg !== w.seg)
      lines.push(`  Worst → *${w.seg}* (${w.winRate.toFixed(0)}% win, avg ${w.avgPnl.toFixed(1)}%, n=${w.count}) — consider excluding`);
    if (b.winRate >= 40)
      lines.push(`  → *Set liq floor near ${b.seg.split('–')[0].replace('<','')} to filter underperforming pools*`);
    else if (b.winRate < 25)
      lines.push(`  → No strong liquidity edge yet — keep running for more data`);
  }

  if (mcapRank) {
    const { best: b, worst: w } = mcapRank;
    lines.push(`📦 *Market Cap*`);
    lines.push(`  Best → *${b.seg}* (${b.winRate.toFixed(0)}% win, avg ${b.avgPnl >= 0 ? '+' : ''}${b.avgPnl.toFixed(1)}%, n=${b.count})`);
    if (b.seg !== w.seg)
      lines.push(`  Worst → *${w.seg}* (${w.winRate.toFixed(0)}% win, avg ${w.avgPnl.toFixed(1)}%, n=${w.count}) — these coins may already be extended`);
    if (b.winRate >= 40)
      lines.push(`  → *Restrict to ${b.seg} mcap range for best edge*`);
  }

  if (ageRank) {
    const { best: b, worst: w } = ageRank;
    lines.push(`⏱ *Age / Timeframe*`);
    lines.push(`  Best → *${b.seg}* (${b.winRate.toFixed(0)}% win, avg ${b.avgPnl >= 0 ? '+' : ''}${b.avgPnl.toFixed(1)}%, n=${b.count})`);
    if (b.seg !== w.seg)
      lines.push(`  Worst → *${w.seg}* (${w.winRate.toFixed(0)}% win, avg ${w.avgPnl.toFixed(1)}%, n=${w.count})`);
    if (b.winRate >= 40)
      lines.push(`  → *Set age filter to focus on ${b.seg} coins*`);
  }

  // Top 3 performing coins (closed, by gainPct)
  const topCoins = closedTrades
    .filter(t => t.gainPct > 5)
    .sort((a, b) => b.gainPct - a.gainPct)
    .slice(0, 3);
  if (topCoins.length) {
    lines.push(`🏅 *Top Performers*`);
    topCoins.forEach((t, i) => {
      const liq  = t.liqAtEntry  ? `$${(t.liqAtEntry/1000).toFixed(0)}k liq`   : '';
      const mc   = t.mcapAtEntry ? `$${(t.mcapAtEntry/1000).toFixed(0)}k mcap`  : '';
      const age  = t.ageMinutes  != null ? getAgeBucket(t.ageMinutes) : '';
      const ctx  = [liq, mc, age].filter(Boolean).join(' · ');
      lines.push(`  ${i + 1}. *${t.symbol || '?'}* +${t.gainPct.toFixed(1)}% via ${(t.exitReason||'').replace(/_/g,' ')}${ctx ? ' — ' + ctx : ''}`);
    });
  }

  // Overall health verdict
  const overallWin = closedTrades.filter(t => t.gainPct > 5).length / closedTrades.length * 100;
  lines.push('');
  if (closedTrades.length < 20) {
    lines.push(`⚠️ Only ${closedTrades.length} closed trades — patterns are early signals. Need 50+ for firm conclusions.`);
  } else if (overallWin >= 45) {
    lines.push(`✅ Win rate ${overallWin.toFixed(0)}% — RSI/MACD gate is working. Narrow the filters to best-performing zones to maximise edge.`);
  } else if (overallWin >= 30) {
    lines.push(`📊 Win rate ${overallWin.toFixed(0)}% — improving. Apply the segment recommendations above and re-check after 50 more trades.`);
  } else {
    lines.push(`❗ Win rate ${overallWin.toFixed(0)}% — entry gate is filtering some but losses still dominate. Check if SL gaps are too wide for the dominant liquidity zone.`);
  }

  return lines.join('\n');
}

async function generateDiagnosticReport(isFinalReport = false) {
  try {
    // ── 1. Closed trades from Firestore (cached 5 min to stay inside Spark quota) ──
    // Dec-11: manual closes (clear-all, close command, tap-close) are not strategy results — leave them out of the report
    const _allDiag = await getDiagTrades();
    const _noManual = _allDiag.filter(t => !String(t.exitReason || '').toUpperCase().startsWith('MANUAL'));
    const _manualExcluded = _allDiag.length - _noManual.length;
    // Dec-30 (Manny): LIQ_DRAINED exits are left out of every total — the exit price of a drained pool is unreliable and records fake gains (e.g. +239,953%)
    const closed = _noManual.filter(t => String(t.exitReason || '').toUpperCase() !== 'LIQ_DRAINED');
    const _drainExcluded = _noManual.length - closed.length;

    // ── 2. Still-open diagnostic positions (unrealized) ──────────────────────
    let openDiag = [];
    try {
      const allOpen = await getOpenPositions();
      const diagOpen = allOpen.filter(p => p.isDiagnostic);
      openDiag = diagOpen.map(pos => {
        const currentPrice = pos.currentPrice || pos.peakPrice || pos.entryPrice;
        const gainPct      = (currentPrice - pos.entryPrice) / pos.entryPrice * 100;
        const de           = pos.diagEntry || {};
        return {
          symbol:        pos.symbol        || '',
          address:       pos.address       || '',
          exitReason:    'open_at_analysis',
          entryPrice:    pos.entryPrice,
          exitPrice:     currentPrice,
          gainPct:       +gainPct.toFixed(2),
          pnl:           0,                                      // unrealized — no realized P&L yet
          outcome:       getOutcomeBucket(gainPct),
          liqBucket:     getLiqBucket(de.liq        || 0),
          mcapBucket:    getMcapBucket(de.mcap       || 0),
          activityLevel: getActivityBucket(de.ageMinutes || 0),
          liqAtEntry:    de.liq        ?? null,
          mcapAtEntry:   de.mcap       ?? null,
          ageMinutes:    de.ageMinutes ?? null,
          strategyId:    de.strategyId ?? pos.strategyId ?? null,
          score:         de.score      ?? pos.score      ?? null,
          isOpen:        true,
        };
      });
    } catch(openErr) {
      console.warn('[DIAG] could not fetch open positions for report:', openErr.message);
    }

    // ── 3. Merge ──────────────────────────────────────────────────────────────
    const trades      = [...closed, ...openDiag];
    const totalClosed = closed.length;
    const totalOpen   = openDiag.length;
    const total       = trades.length;

    if (total === 0) {
      await sendTelegram('📊 *Diagnostic Report* — no trades recorded yet.');
      return;
    }

    const pct = (n, d) => d ? `${(n / d * 100).toFixed(1)}%` : '0%';
    const avg = arr => arr.length ? (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1) : 'N/A';

    // ── 4. Outcome breakdown (closed + unrealized combined) ───────────────────
    const ob = { most_profitable:[], good_profit:[], moderate_profit:[], neutral:[], moderate_loss:[], heavy_loss:[], worthless:[] };
    trades.forEach(t => { if (ob[t.outcome]) ob[t.outcome].push(t.gainPct); });
    const profitableTotal = (ob.most_profitable.length + ob.good_profit.length + ob.moderate_profit.length);
    const outcomeSection = [
      `🏆 Most Profitable (>+50%): *${ob.most_profitable.length}* (${pct(ob.most_profitable.length,total)}) avg ${avg(ob.most_profitable)}%`,
      `✅ Good Profit (+20–50%): *${ob.good_profit.length}* (${pct(ob.good_profit.length,total)})`,
      `📈 Moderate Profit (+5–20%): *${ob.moderate_profit.length}* (${pct(ob.moderate_profit.length,total)})`,
      `➡️ Neutral (±5%): *${ob.neutral.length}* (${pct(ob.neutral.length,total)})`,
      `📉 Moderate Loss (-5–20%): *${ob.moderate_loss.length}* (${pct(ob.moderate_loss.length,total)})`,
      `🔻 Heavy Loss (-20–50%): *${ob.heavy_loss.length}* (${pct(ob.heavy_loss.length,total)})`,
      `💀 Worthless (<-50%): *${ob.worthless.length}* (${pct(ob.worthless.length,total)})`,
    ].join('\n');

    // ── 5. Liq bucket analysis ────────────────────────────────────────────────
    const liqG   = {};
    trades.forEach(t => { const b = t.liqBucket || 'unknown'; (liqG[b] = liqG[b] || []).push(t.gainPct); });
    const liqOrder = ['5k–10k','10k–25k','25k–50k','50k–100k','100k–250k','250k+'];
    const liqLines = liqOrder.filter(b => liqG[b]?.length)
      .map(b => `  ${b}: ${liqG[b].length} trades | ${pct(liqG[b].filter(g=>g>5).length,liqG[b].length)} profit | avg ${avg(liqG[b])}%`)
      .join('\n') || '  no data';

    // ── 6. Mcap bucket analysis ───────────────────────────────────────────────
    const mcG    = {};
    trades.forEach(t => { const b = t.mcapBucket || 'unknown'; (mcG[b] = mcG[b] || []).push(t.gainPct); });
    const mcapOrder = ['<100k','100k–500k','500k–1M','1M–5M','5M–20M','20M+'];
    const mcapLines = mcapOrder.filter(b => mcG[b]?.length)
      .map(b => `  ${b}: ${mcG[b].length} trades | ${pct(mcG[b].filter(g=>g>5).length,mcG[b].length)} profit | avg ${avg(mcG[b])}%`)
      .join('\n') || '  no data';

    // ── 7. Age/timeframe analysis (using getAgeBucket for human-readable labels) ──
    const ageG     = {};
    trades.forEach(t => {
      const ageMins = t.ageMinutes ?? null;
      const b = ageMins !== null ? getAgeBucket(ageMins) : (t.activityLevel === 'per_minute' ? '<1h' : t.activityLevel === 'per_5min' ? '<1h' : '1-6h');
      (ageG[b] = ageG[b] || []).push(t.gainPct);
    });
    const ageOrder = ['<1h','1-6h','6-24h','1-7d','7-30d','30d+'];
    const ageLines = ageOrder.filter(b => ageG[b]?.length)
      .map(b => `  ${b}: ${ageG[b].length} trades | ${pct(ageG[b].filter(g=>g>5).length,ageG[b].length)} profit | avg ${avg(ageG[b])}%`)
      .join('\n') || '  no data';

    // ── 8. Per-strategy breakdown ─────────────────────────────────────────────
    const stratLabels = { 0:'📉 BB', 1:'⚡ AM', 2:'🚀 SC', 3:'📈 OR', 4:'🎯 PS' };
    const stratG = {};
    trades.forEach(t => {
      const id = t.strategyId ?? 'unknown';
      if (!stratG[id]) stratG[id] = [];
      stratG[id].push(t);
    });
    function bestBucket(groups, order) {
      return order
        .filter(b => groups[b]?.length >= 3)
        .map(b => ({ b, wins: groups[b].filter(g => g > 5).length, n: groups[b].length,
                     winPct: groups[b].filter(g => g > 5).length / groups[b].length }))
        .sort((a, z) => z.winPct - a.winPct);
    }
    const stratLines = [0, 1, 2, 3, 4].filter(id => stratG[id]?.length >= 2).map(id => {
      const sts     = stratG[id];
      const winRate = pct(sts.filter(t => t.gainPct > 5).length, sts.length);
      const avgGn   = avg(sts.map(t => t.gainPct));
      // age buckets for this strategy
      const ageGS = {};
      sts.forEach(t => { const b = t.ageMinutes !== null ? getAgeBucket(t.ageMinutes) : '?'; (ageGS[b]=ageGS[b]||[]).push(t.gainPct); });
      const ageSorted = bestBucket(ageGS, ageOrder);
      const bestAge  = ageSorted[0];
      const worstAge = ageSorted[ageSorted.length - 1];
      // liq buckets for this strategy
      const liqGS = {};
      sts.forEach(t => { const b = t.liqBucket||'?'; (liqGS[b]=liqGS[b]||[]).push(t.gainPct); });
      const liqSorted = bestBucket(liqGS, liqOrder);
      const bestLiq = liqSorted[0];
      const lines = [
        `  *${stratLabels[id] || id}* — ${sts.length} trades | ${winRate} win | avg ${avgGn}%`,
      ];
      if (bestAge)  lines.push(`    Age: best ${bestAge.b} (${pct(bestAge.wins,bestAge.n)}, n=${bestAge.n})` +
        (worstAge && worstAge.b !== bestAge.b ? ` · worst ${worstAge.b} (${pct(worstAge.wins,worstAge.n)}, n=${worstAge.n})` : ''));
      if (bestLiq)  lines.push(`    Liq: best ${bestLiq.b} (${pct(bestLiq.wins,bestLiq.n)}, n=${bestLiq.n})`);
      return lines.join('\n');
    }).join('\n');
    const stratSection = stratLines
      ? `\n🎯 *Per-Strategy Breakdown*\n${stratLines}`
      : '';

    // ── 9. Open-position snapshot section (unrealized breakdown) ─────────────
    let openSection = '';
    if (totalOpen > 0) {
      const openGains   = openDiag.map(t => t.gainPct);
      const openPosGain = openGains.filter(g => g > 0).length;
      openSection = [
        ``,
        `🔓 *Open Positions at Analysis (${totalOpen} unrealized)*`,
        `  Currently positive: ${openPosGain} / ${totalOpen} | Avg unrealized: ${avg(openGains)}%`,
        `  _(These are still running — outcomes may improve or worsen)_`,
      ].join('\n');
    }

    // ── 9. Exit reason analysis ───────────────────────────────────────────────
    // Only closed trades have meaningful exit reasons (open ones are 'open_at_analysis')
    const closedOnly = trades.filter(t => !t.isOpen);
    const exitReasonG = {};
    closedOnly.forEach(t => {
      const r = t.exitReason || 'unknown';
      if (!exitReasonG[r]) exitReasonG[r] = [];
      exitReasonG[r].push(t.gainPct);
    });
    const exitReasonLines = Object.entries(exitReasonG)
      .sort((a, b) => b[1].length - a[1].length)
      .map(([reason, gains]) => {
        const wins  = gains.filter(g => g > 5).length;
        const label = reason.replace(/_/g, ' ');
        return `  ${label}: *${gains.length}* trades | ${pct(wins, gains.length)} profit | avg ${avg(gains)}%`;
      })
      .join('\n') || '  no data';

    // ── 9b. EPS activity summary ─────────────────────────────────────────────
    // Shows how often the Exit Pressure Score fired, at what levels, and whether
    // EPS-influenced positions performed better or worse than uninfluenced ones.
    const epsHasData = closedOnly.some(t => typeof t.epsMaxScore === 'number');
    let epsSection = '';
    let taEpsSection = '';
    if (epsHasData) {
      const epsNone  = closedOnly.filter(t => !t.epsMaxScore || t.epsMaxScore === 0);
      const epsLow   = closedOnly.filter(t => t.epsMaxScore >= 1 && t.epsMaxScore <= 2);
      const epsMid   = closedOnly.filter(t => t.epsMaxScore >= 3 && t.epsMaxScore <= 4);
      const eps5     = closedOnly.filter(t => t.epsMaxScore === 5);
      const epsTight = closedOnly.filter(t => t.epsTightened);
      const epsGrace = closedOnly.filter(t => t.epsGraceActivated);
      const epsForce = closedOnly.filter(t => t.exitReason === 'EPS_EXIT');

      function epsLine(label, arr) {
        if (!arr.length) return null;
        const wins = arr.filter(t => t.gainPct > 5).length;
        return `  ${label}: *${arr.length}* trades | ${pct(wins, arr.length)} profit | avg ${avg(arr.map(t => t.gainPct))}%`;
      }

      const epsLines = [
        ``,
        `⚡ *EPS (Exit Pressure Score) Activity*`,
        epsLine('Score 0 — no signal (baseline)', epsNone),
        epsLine('Score 1–2 — soft/medium tighten', epsLow),
        epsLine('Score 3–4 — hard/ultra tighten', epsMid),
        epsLine('Score 5 — force exit triggered', eps5),
        epsTight.length ? epsLine('SL tightened by EPS (any score)', epsTight) : null,
        epsGrace.length ? epsLine('Grace period activated', epsGrace) : null,
        epsForce.length ? epsLine('Force-exited via EPS_EXIT', epsForce) : null,
      ].filter(Boolean).join('\n');
      epsSection = epsLines;
    }

    // ── 9c. TA / EPS level analysis (Dec-10) ─────────────────────────────────
    {
      const _row = (label, arr) => {
        if (!arr.length) return null;
        const w = arr.filter(t => t.gainPct > 5).length;
        return `  ${label}: *${arr.length}* | ${pct(w, arr.length)} win | avg ${avg(arr.map(t => t.gainPct))}%${arr.length < 5 ? ' ⚠️n<5' : ''}`;
      };
      const withTA = closedOnly.filter(t => typeof t.taTotalScore === 'number');
      const entryBuckets = [
        ['TA ≤4', t => t.taTotalScore <= 4], ['TA 5', t => t.taTotalScore === 5], ['TA 6', t => t.taTotalScore === 6],
        ['TA 7', t => t.taTotalScore === 7], ['TA 8+', t => t.taTotalScore >= 8],
      ];
      const entryRows = entryBuckets.map(([l, f]) => _row(l, withTA.filter(f))).filter(Boolean);
      const withExit = closedOnly.filter(t => typeof t.taAtExit === 'number' && typeof t.epsAtExit === 'number');
      const taEx = [['TA<5', t => t.taAtExit < 5], ['TA 5–6', t => t.taAtExit >= 5 && t.taAtExit <= 6], ['TA 7+', t => t.taAtExit >= 7]];
      const epEx = [['EPS 0', t => t.epsAtExit === 0], ['EPS 1–2', t => t.epsAtExit >= 1 && t.epsAtExit <= 2], ['EPS 3+', t => t.epsAtExit >= 3]];
      const exitRows = [];
      for (const [tl, tf] of taEx) for (const [el, ef] of epEx) {
        const r_ = _row(`Exit ${tl} + ${el}`, withExit.filter(t => tf(t) && ef(t)));
        if (r_) exitRows.push(r_);
      }
      // Dec-12: new-model breakdown (entry TA band, entry EPS stage) vs trades from the old model
      const _newT = closedOnly.filter(t => t.scoreModel === 'new');
      const _oldT = closedOnly.filter(t => t.scoreModel !== 'new');
      const _newRows = [];
      // Dec-14: pure spec mode vs everything else
      const _pureT = closedOnly.filter(t => t.pure === true);
      const _nonPureT = closedOnly.filter(t => t.pure !== true);
      if (_pureT.length) {
        const net0 = (a) => a.reduce((x, t) => x + (t.pnl || 0), 0).toFixed(2);
        _newRows.push((_row('NOT pure (old exits/re-entry)', _nonPureT) || 'NOT pure: no trades') + ` | net $${net0(_nonPureT)}`);
        _newRows.push((_row('PURE spec mode (all)', _pureT) || 'PURE: no trades') + ` | net $${net0(_pureT)}`);
        const _pRe = _pureT.filter(t => t.pureInfo?.reentry), _pFirst = _pureT.filter(t => !t.pureInfo?.reentry);
        const r1_ = _row('  pure first entries', _pFirst); if (r1_) _newRows.push(r1_);
        for (const [bl, bf] of [['  pure TA 30–39', t => t.pureInfo?.ta < 40], ['  pure TA 40–49', t => t.pureInfo?.ta >= 40 && t.pureInfo?.ta < 50], ['  pure TA 50–59', t => t.pureInfo?.ta >= 50 && t.pureInfo?.ta < 60], ['  pure TA 60–69', t => t.pureInfo?.ta >= 60 && t.pureInfo?.ta < 70], ['  pure TA 70+', t => t.pureInfo?.ta >= 70]]) {
          const rb_ = _pureT.filter(bf); const rr_ = _row(bl, rb_); if (rr_) _newRows.push(rr_ + ` | net $${net0(rb_)}`);
        }
        // Dec-16: does entry EPS, or how far the coin had already run / how far above VWAP, separate winners from losers?
        const _cx = (f) => (t) => { const v = f(t.pureInfo?.ctx); return v !== null && v !== undefined && v; };
        for (const [bl, bf] of [['  pure EPS stage 0 at entry', t => t.pureInfo?.eps === 0], ['  pure EPS stage 1 at entry', t => t.pureInfo?.eps === 1],
            ['  pure ran <10% in 30m before', _cx(c => c?.chg30 != null && c.chg30 < 10)], ['  pure ran 10–30% in 30m before', _cx(c => c?.chg30 != null && c.chg30 >= 10 && c.chg30 < 30)], ['  pure ran 30%+ in 30m before', _cx(c => c?.chg30 != null && c.chg30 >= 30)],
            ['  pure entered on REAL trade flow', t => t.pureInfo?.flow === 'trades'], ['  pure entered on rolling 5-min totals', t => t.pureInfo?.flow !== 'trades'],
            ['  pure ≤5% above VWAP', _cx(c => c?.vwapD != null && c.vwapD <= 5)], ['  pure >5% above VWAP', _cx(c => c?.vwapD != null && c.vwapD > 5)]]) {
          const rb_ = _pureT.filter(bf); const rr_ = _row(bl, rb_); if (rr_) _newRows.push(rr_ + ` | net $${net0(rb_)}`);
        }
        { const _big = [..._pureT].sort((x, y) => Math.abs(y.pnl || 0) - Math.abs(x.pnl || 0)).slice(0, 3);
          if (_big.length) _newRows.push('  biggest pure trades by $: ' + _big.map(t => `${t.symbol} ${(t.gainPct ?? 0) >= 0 ? '+' : ''}${t.gainPct}% = $${Math.round(t.pnl || 0)} (size ${t.size ? '$' + Math.round(t.size) : '≈$' + Math.round(Math.abs((t.pnl || 0) / ((t.gainPct || 1) / 100)))}, liq $${Math.round((t.liqAtEntry || 0) / 1000)}k, ${t.exitReason})`).join(' · '));
          const _pn = _pureT.reduce((x, t) => x + (t.pnl || 0), 0), _b1 = _big[0];
          if (_b1) _newRows.push(`  pure net without the biggest trade: $${Math.round(_pn - (_b1.pnl || 0))}`); }
        // Dec-17: did losing trades go green first? (peak after entry vs where the trade ended)
        for (const [lbl, arr] of [['PURE', _pureT], ['NOT pure', _nonPureT]]) {
          const w = arr.filter(t => typeof t.peakGainPct === 'number'); if (!w.length) continue;
          const L = w.filter(t => t.gainPct < 0), W = w.filter(t => t.gainPct >= 0);
          const med = (a) => { if (!a.length) return 'n/a'; const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
          const hit = (x) => L.filter(t => t.peakGainPct >= x).length;
          _newRows.push(`  📈 ${lbl} — peak after entry (${w.length} trades with data, ${L.length} ended at a loss)`);
          if (L.length) {
            _newRows.push(`     losers that first reached: +2%: ${hit(2)} · +5%: ${hit(5)} · +10%: ${hit(10)} · +20%: ${hit(20)} · +30%: ${hit(30)} (of ${L.length}) · never above +2%: ${L.length - hit(2)}`);
            _newRows.push(`     losers: median peak +${med(L.map(t => t.peakGainPct))}% → median exit ${med(L.map(t => t.gainPct))}% · median time to peak ${med(L.map(t => t.minsToPeak))} min · median held ${med(L.map(t => t.heldMins))} min`);
          }
          if (W.length) _newRows.push(`     winners: median peak +${med(W.map(t => t.peakGainPct))}% → median exit +${med(W.map(t => t.gainPct))}%`);
        }
        const r2_ = _row('  pure re-entries', _pRe); if (r2_) _newRows.push(r2_);
      }
      if (_newT.length) {
        const net = (a) => a.reduce((x, t) => x + (t.pnl || 0), 0).toFixed(2);
        if (_oldT.length) _newRows.push(_row('OLD model (all)', _oldT) + ` | net $${net(_oldT)}`);
        _newRows.push(_row('NEW model (all)', _newT) + ` | net $${net(_newT)}`);
        const bandF = [['TA 65–69', t => t.taInternal >= 65 && t.taInternal < 70], ['TA 70–74', t => t.taInternal >= 70 && t.taInternal < 75],
                       ['TA 75–79', t => t.taInternal >= 75 && t.taInternal < 80], ['TA 80+', t => t.taInternal >= 80]];
        for (const [l, f] of bandF) { const r_ = _row('  ' + l, _newT.filter(f)); if (r_) _newRows.push(r_); }
        for (const st_ of [0, 1]) { const r_ = _row(`  entry EPS stage ${st_}`, _newT.filter(t => t.epsStageEntry === st_)); if (r_) _newRows.push(r_); }
      }
      if (_newRows.length) taEpsSection = ['', '🆕 *NEW TA/EPS model vs old (and PURE mode)*', ..._newRows].join('\n');
      if (entryRows.length || exitRows.length) {
        taEpsSection = (taEpsSection || '') + ['', '🧮 *TA / EPS level analysis*', entryRows.length ? '  _Entry TA:_' : null, ...entryRows,
          exitRows.length ? '  _Exit TA × EPS (trades closed after Dec-10 only):_' : null, ...exitRows].filter(Boolean).join('\n');
      }
    }

    // ── 10. Loss cause analysis — heavy + worthless only ─────────────────────
    // "What caused the worst losses, and what were those coins like at entry?"
    const bigLosses   = closedOnly.filter(t => t.gainPct < -20);  // heavy + worthless
    const modLosses   = closedOnly.filter(t => t.gainPct < -5 && t.gainPct >= -20); // moderate loss only

    function lossProfile(lossSet, label) {
      if (!lossSet.length) return `  ${label}: none`;
      // Exit reason breakdown
      const byReason = {};
      lossSet.forEach(t => {
        const r = t.exitReason || 'unknown';
        (byReason[r] = byReason[r] || []).push(t);
      });
      const reasonSummary = Object.entries(byReason)
        .sort((a, b) => b[1].length - a[1].length)
        .map(([r, trades]) => {
          const avgLiq  = trades.map(t => t.liqAtEntry).filter(v => v != null);
          const avgMcap = trades.map(t => t.mcapAtEntry).filter(v => v != null);
          const avgAge  = trades.map(t => t.ageMinutes).filter(v => v != null);
          const fmtAvg  = arr => arr.length ? Math.round(arr.reduce((a,b)=>a+b,0)/arr.length).toLocaleString() : '?';
          const lbl     = r.replace(/_/g, ' ');
          return `    • ${lbl}: ${trades.length} trades | avg liq $${fmtAvg(avgLiq)} | avg mcap $${fmtAvg(avgMcap)} | avg age ${fmtAvg(avgAge)}min`;
        })
        .join('\n');
      // Entry bucket breakdown
      const byLiq = {}; lossSet.forEach(t => { const b = t.liqBucket||'?'; (byLiq[b]=byLiq[b]||[]).push(1); });
      const byAge = {}; lossSet.forEach(t => { const b = t.activityLevel||'?'; (byAge[b]=byAge[b]||[]).push(1); });
      const liqSummary = liqOrder.filter(b => byLiq[b]?.length)
        .map(b => `${b}:${byLiq[b].length}`).join(' · ') || '?';
      const ageMap = {'per_minute':'<15min','per_5min':'15–60min','per_15min':'60min+'};
      const ageSummary = ['per_minute','per_5min','per_15min'].filter(b => byAge[b]?.length)
        .map(b => `${ageMap[b]}:${byAge[b].length}`).join(' · ') || '?';
      return [
        `  ${label} — *${lossSet.length}* trades | avg ${avg(lossSet.map(t=>t.gainPct))}%`,
        reasonSummary,
        `    Entry liq: ${liqSummary}`,
        `    Entry age: ${ageSummary}`,
      ].join('\n');
    }

    const lossSection = [
      ``,
      `🩸 *Loss Cause Analysis*`,
      lossProfile(bigLosses,  '🔻 Heavy+Worthless (<-20%)'),
      ``,
      lossProfile(modLosses,  '📉 Moderate Loss (-5–20%)'),
    ].join('\n');

    const allGains = trades.map(t => t.gainPct);
    const headerLine = totalOpen > 0
      ? `📊 *DIAGNOSTIC REPORT — ${total} Total* _(${totalClosed} closed + ${totalOpen} open/unrealized)_`
      : `📊 *DIAGNOSTIC REPORT — ${total} Trades*`;

    // ── Dollar P&L summary (closed trades only — slippage baked into fill prices) ──
    const cfg_diag     = await getTradingConfig().catch(() => ({}));
    const diagPosSize  = parseFloat(cfg_diag.positionSize) || POSITION_SIZE;
    const closedWithPnl = closed.filter(t => typeof t.pnl === 'number');
    const diagGrossP   = closedWithPnl.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
    const diagGrossL   = Math.abs(closedWithPnl.filter(t => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
    const diagNetPnl   = diagGrossP - diagGrossL;
    const diagAvgPnl   = closedWithPnl.length > 0 ? diagNetPnl / closedWithPnl.length : 0;
    const diagNetStr   = diagNetPnl >= 0 ? `+$${diagNetPnl.toFixed(2)}` : `-$${Math.abs(diagNetPnl).toFixed(2)}`;
    const diagAvgStr   = diagAvgPnl >= 0 ? `+$${diagAvgPnl.toFixed(3)}` : `-$${Math.abs(diagAvgPnl).toFixed(3)}`;

    // ── Fee estimation (entry + exit slippage round-trip) ────────────────────
    // Uses stored entryFeeUsd/exitFeeUsd if the record has them (new trades),
    // otherwise estimates from liqAtEntry using the same simulateFillPrice model.
    const totalFees = closedWithPnl.reduce((sum, t) => {
      if (t.entryFeeUsd != null || t.exitFeeUsd != null) {
        return sum + (t.entryFeeUsd || 0) + (t.exitFeeUsd || 0);
      }
      // Legacy records: estimate both legs from liqAtEntry
      const liq     = t.liqAtEntry || 0;
      const pSz     = diagPosSize;
      const DEX_FEE = 0.003, MAX_SLIP = 0.03;
      const ratio   = liq > 0 ? pSz / liq : 0.05;
      let slip = ratio < 0.001 ? 0.0024 : ratio < 0.01 ? 0.012 : ratio < 0.05 ? 0.036 : 0.072;
      slip = Math.min(slip, MAX_SLIP);
      return sum + pSz * (DEX_FEE + slip) * 2; // entry + exit round-trip
    }, 0);
    const diagNetNoFees    = diagNetPnl + totalFees;
    const diagNetNoFeesStr = diagNetNoFees >= 0 ? `+$${diagNetNoFees.toFixed(2)}` : `-$${Math.abs(diagNetNoFees).toFixed(2)}`;

    const pnlSection   = [
      `💰 *P&L SUMMARY* (pos size: $${diagPosSize.toFixed(2)})`,
      `  Gross profit: *+$${diagGrossP.toFixed(2)}*  (${closedWithPnl.filter(t=>t.pnl>0).length} wins)`,
      `  Gross loss:   *-$${diagGrossL.toFixed(2)}*  (${closedWithPnl.filter(t=>t.pnl<0).length} losses)`,
      `  💸 Est. fees:  *-$${totalFees.toFixed(2)}* (entry + exit slippage, ${closedWithPnl.length} trades)`,
      `  ─────────────────────`,
      `  Net P&L: *${diagNetStr}*  |  Avg/trade: *${diagAvgStr}*`,
      `  Excl. fees:   *${diagNetNoFeesStr}* (market performance only)`,
      `  _(slippage already reflected in all P&L figures above)_`,
    ].join('\n');

    // ── 11. Multi-entry coin analysis ────────────────────────────────────────
    // Group closed trades by token address; find coins entered 2+ times.
    const byAddr = {};
    closedOnly.forEach(t => {
      const key = t.address || t.symbol || 'unknown';
      if (!byAddr[key]) byAddr[key] = [];
      byAddr[key].push(t);
    });
    const multiEntryCoins = Object.entries(byAddr)
      .filter(([, ts]) => ts.length >= 2)
      .sort((a, b) => b[1].length - a[1].length);  // most entries first

    let multiSection = '';
    if (multiEntryCoins.length > 0) {
      const totalMultiEntries = multiEntryCoins.reduce((s, [, ts]) => s + ts.length, 0);
      const coinBlocks = multiEntryCoins.slice(0, 10).map(([addr, ts]) => {
        // Sort by enteredAt ascending
        const sorted = [...ts].sort((a, b) => (a.enteredAt || 0) - (b.enteredAt || 0));
        const sym    = sorted[0].symbol || addr.slice(0, 8);

        const entryLines = sorted.map((t, i) => {
          const stratLabel = stratLabels[t.strategyId] ?? `S${t.strategyId}`;
          const ageFmt     = t.ageMinutes != null ? `${t.ageMinutes < 60 ? Math.round(t.ageMinutes) + 'min' : (t.ageMinutes/60).toFixed(1) + 'h'}` : '?';
          const liqFmt     = t.liqAtEntry != null ? `$${t.liqAtEntry >= 1000 ? (t.liqAtEntry/1000).toFixed(0)+'k' : t.liqAtEntry.toFixed(0)}` : '?';
          const gainFmt    = `${t.gainPct >= 0 ? '+' : ''}${t.gainPct}%`;
          const exitFmt    = (t.exitReason || 'unknown').replace(/_/g, ' ');
          // Check if this entry is a near-duplicate of the previous one
          let dupFlag = '';
          if (i > 0) {
            const prev  = sorted[i - 1];
            const dtMs  = (t.enteredAt || 0) - (prev.enteredAt || 0);
            const dtMin = dtMs / 60000;
            if (dtMin < 1) dupFlag = ' ⚠️ DUP?';
            else if (dtMin < 10) dupFlag = ` (re-entry ${Math.round(dtMin)}min later)`;
          }
          return `    #${i+1} ${stratLabel}  age ${ageFmt}  liq ${liqFmt}  → ${gainFmt} ${exitFmt}${dupFlag}`;
        });

        // Pattern detection
        const reasons   = sorted.map(t => t.exitReason || '');
        const hasSlThenEntry = reasons.slice(0, -1).some((r, i) =>
          r.includes('stop') && (sorted[i + 1].enteredAt - sorted[i].closedAt) < 3600000);
        const hasFloorThenEntry = reasons.slice(0, -1).some((r, i) =>
          r.includes('FLOOR') && (sorted[i + 1].enteredAt - sorted[i].closedAt) < 3600000);
        const allSameStrat = sorted.every(t => t.strategyId === sorted[0].strategyId);
        const wins = sorted.filter(t => t.gainPct > 5).length;
        const patternBits = [];
        if (hasSlThenEntry)    patternBits.push('SL→re-entry');
        if (hasFloorThenEntry) patternBits.push('floor exit→re-entry');
        if (allSameStrat)      patternBits.push(`same strat (${stratLabels[sorted[0].strategyId] ?? sorted[0].strategyId})`);
        if (!allSameStrat)     patternBits.push('multi-strat');
        patternBits.push(`${wins}/${sorted.length} wins`);
        const pattern = `  Pattern: ${patternBits.join(' · ')}`;

        return [`  *${sym}* (${sorted.length} entries)`, ...entryLines, pattern].join('\n');
      }).join('\n');

      const moreStr = multiEntryCoins.length > 10 ? `\n  _...and ${multiEntryCoins.length - 10} more coins_` : '';
      multiSection = [
        ``,
        `🔁 *Multi-Entry Coins* (${multiEntryCoins.length} coins, ${totalMultiEntries} entries)`,
        coinBlocks + moreStr,
      ].join('\n');
    }

    const msg = [
      headerLine,
      `Win Rate (>+5%): *${pct(profitableTotal,total)}* | Avg Gain: *${avg(allGains)}%*`,
      _manualExcluded > 0 ? `_${_manualExcluded} manual close(s) excluded from these stats_` : null,
      _drainExcluded > 0 ? `_${_drainExcluded} LIQ DRAINED trade(s) excluded from every figure above: a drained pool gives an unreliable exit price (it records fake gains)_` : null,
      ``,
      pnlSection,
      ``,
      `📌 *Outcome Breakdown*`,
      outcomeSection,
      openSection,
      ``,
      `💧 *Liquidity Range Performance*`,
      liqLines,
      ``,
      `📦 *Market Cap Range Performance*`,
      mcapLines,
      ``,
      `⏱ *Age / Timeframe Performance*`,
      ageLines,
      stratSection,
      ``,
      `🚪 *Exit Reason Breakdown*`,
      exitReasonLines,
      epsSection,
      taEpsSection,
      lossSection,
      multiSection,
      buildDiagReasoning(trades, liqG, mcG, ageG),
      ``,
      isFinalReport
        ? `_Diagnostic complete (${DIAGNOSTIC_TARGET} trades). Mode is now OFF — review data to refine strategy filters._`
        : `_Snapshot only — diagnostic still running (${diagnosticTradeCount}/${DIAGNOSTIC_TARGET} logged). /diagreport anytime for a fresh snapshot._`,
    ].join('\n');
    await sendTelegramLong(msg);
  } catch(e) {
    console.error('[DIAG] generateDiagnosticReport error:', e.message);
    await sendTelegram(`❌ *Diagnostic Report Failed*\n\`${e.message}\``).catch(() => {});
  }
}

// Convenience wrapper for partial exits: executes real on-chain sell of `sellFrac`
// of CURRENT wallet balance for real-mode trades. No-op for paper mode.
// Returns { ok: true, txHash?, exitImpactPct? } or { ok: false, error }.
// If the sell fails, Firestore is NOT updated — position stays at current remaining.
async function realPartialSell(pos, sellFrac, exitPrice) {
  if (pos.tradingMode !== 'real' || !pos.walletId) return { ok: true };
  const wallets = await getWallets();
  const wallet  = wallets.find(w => w.id === pos.walletId);
  if (!wallet) return { ok: false, error: 'Wallet not found' };
  const result = await executeRealSell(pos, wallet, sellFrac, exitPrice);
  if (!result?.txHash) {
    const error = result?.error || 'Partial sell failed';
    console.error(`[REAL] ⛔ PARTIAL SELL failed for ${pos.symbol}: ${error} — Firestore NOT updated`);

    // ── Zero-balance = tokens gone from wallet (sold externally / on-chain) ──
    // Alert ONCE and write off the position immediately — no retry makes sense.
    if (error === 'Zero token balance — already sold?') {
      const lastPrice = exitPrice || pos.entryPrice;
      const pnl = (lastPrice - pos.entryPrice) / pos.entryPrice * 100;
      await sendTelegram(
        `⚠️ *POSITION WRITTEN OFF* — ${pos.symbol}\n\n` +
        `Zero token balance detected — tokens no longer in wallet.\n` +
        `Position closed in records. Last known price: $${lastPrice.toFixed(6)}\n\n` +
        `_If this was an unintended external sale, check your wallet manually._`
      ).catch(() => {});
      await closePosition(pos.id, {
        exitPrice:  lastPrice,
        exitReason: 'zero-balance-writeoff',
        pnl,
      }).catch(e => console.error(`[REAL] closePosition write-off failed for ${pos.symbol}:`, e.message));
      return { ok: false, error, zeroClosed: true };
    }

    // ── Other failures (RPC, slippage, etc.) — alert every trigger until resolved ──
    await sendTelegram(
      `⛔ *REAL PARTIAL SELL FAILED*\n\n` +
      `*${pos.symbol}* — partial exit skipped\n` +
      `Reason: ${error}\n\n` +
      `_Position size unchanged. Bot will try again on next trigger.\nSend /close ${pos.symbol} to force-close manually._`
    ).catch(() => {});
    return { ok: false, error };
  }
  return { ok: true, txHash: result.txHash, exitImpactPct: result.exitImpactPct ?? 0 };
}

async function getDailyStats() {
  const now = Date.now();
  if (_statsCache && now - _statsCacheAt < STATS_TTL) return _statsCache;
  const today  = new Date().toISOString().slice(0, 10);
  const { stats } = await getCollections();
  const doc    = await db.collection(stats).doc(today).get();
  // Portfolio = positionSize × maxPositions (fixed formula — no manual topping up needed)
  // $100 × 20 = $2,000 every day, regardless of paperBalance or /addfunds history
  const cfg         = await getTradingConfig();
  const posSize     = parseFloat(cfg.positionSize) || POSITION_SIZE;
  const expectedBalance = pureModeEnabled ? PURE.PAPER_BALANCE : posSize * MAX_POSITIONS;   // Dec-14: pure mode paper balance $5,000 (display only — sizes follow liquidity)
  if (!doc.exists) {
    const init = {
      date: today, startBalance: expectedBalance,
      realizedPnL: 0, trades: 0, wins: 0, losses: 0,
      autoPnL: 0, autoTrades: 0, autoWins: 0,
      manualPnL: 0, manualTrades: 0, manualWins: 0,
      dailyFees: 0, grossProfit: 0, grossLoss: 0, capitalDeployed: 0,
    };
    await db.collection(stats).doc(today).set(init);
    _statsCache = init; _statsCacheAt = now;
    return init;
  }
  const data = doc.data();
  // Auto-correct startBalance if balance was topped up today
  if (data.startBalance !== expectedBalance) {
    await db.collection(stats).doc(today).update({ startBalance: expectedBalance });
    data.startBalance = expectedBalance;
    console.log(`[BOT] startBalance updated: $${data.startBalance} → $${expectedBalance}`);
  }
  _statsCache = data; _statsCacheAt = now;
  return data;
}

// strategyId: 0=BB, 1=AM, 2=SC, 3=OR, 4=PS  (null = unknown/legacy)
const STRATEGY_KEYS = ['bb', 'am', 'sc', 'or', 'ps'];
// Dec-11: burst detector — an hourly report once showed 838 'trades' and +$12k from only 2 entries, so some exit/partial
// block must have re-run every tick. More than 20 P&L records in 60s is never legitimate: ignore the extras and
// tell Telegram which line of code called it, so the loop can be found and fixed.
const _dsCalls = [];
let _dsBurstAlertAt = 0;
function _dsBurstCheck(pnl, strategyId) {
  const now = Date.now();
  while (_dsCalls.length && now - _dsCalls[0] > 60000) _dsCalls.shift();
  _dsCalls.push(now);
  if (_dsCalls.length <= 20) return false;
  if (now - _dsBurstAlertAt > 600000) {
    _dsBurstAlertAt = now;
    const where = (new Error().stack || '').split('\n').slice(2, 6).map(l => l.trim().replace(/^at /, '')).join(' ← ');
    console.error(`[STATS-BURST] ${_dsCalls.length} stat updates in 60s — last pnl ${Number(pnl).toFixed(2)} strat ${strategyId} — ${where}`);
    sendTelegram(`🚨 *Stats burst*: ${_dsCalls.length} P&L records in 60s (last pnl ${Number(pnl).toFixed(2)}, strategy ${strategyId}). Extra records are being ignored.\nCaller: ${where}`).catch(() => {});
  }
  return true;
}

async function updateDailyStats(pnl, isWin, isManual = false, exitFeeUsd = 0, strategyId = null) {
  if (diagnosticMode && !diagnosticReal) return; // Nov-23: paper diag skips daily stats; real diag flows through
  if (_dsBurstCheck(pnl, strategyId)) return;
  const today = new Date().toISOString().slice(0,10);
  const { stats } = await getCollections();
  const base = {
    realizedPnL: FieldValue.increment(pnl),
    trades:      FieldValue.increment(1),
    wins:        FieldValue.increment(isWin ? 1 : 0),
    losses:      FieldValue.increment(isWin ? 0 : 1),
    dailyFees:   FieldValue.increment(exitFeeUsd),
    grossProfit: FieldValue.increment(pnl > 0 ? pnl : 0),
    grossLoss:   FieldValue.increment(pnl < 0 ? Math.abs(pnl) : 0),
  };
  if (isManual) {
    base.manualPnL    = FieldValue.increment(pnl);
    base.manualTrades = FieldValue.increment(1);
    base.manualWins   = FieldValue.increment(isWin ? 1 : 0);
  } else {
    base.autoPnL    = FieldValue.increment(pnl);
    base.autoTrades = FieldValue.increment(1);
    base.autoWins   = FieldValue.increment(isWin ? 1 : 0);
  }
  // Per-strategy breakdown: bb_pnl / bb_trades / bb_wins etc.
  const sk = (strategyId != null && strategyId >= 0 && strategyId < STRATEGY_KEYS.length)
    ? STRATEGY_KEYS[strategyId] : null;
  if (sk) {
    base[`${sk}_pnl`]    = FieldValue.increment(pnl);
    base[`${sk}_trades`] = FieldValue.increment(1);
    base[`${sk}_wins`]   = FieldValue.increment(isWin ? 1 : 0);
  }
  await db.collection(stats).doc(today).set(base, { merge: true });
  _statsCache = null; _statsCacheAt = 0; // bust cache so next read gets fresh P&L

  // Mirror into in-memory hourly stats (same guard already applied above)
  _hourlyStats.grossProfit += pnl > 0 ? pnl : 0;
  _hourlyStats.grossLoss   += pnl < 0 ? Math.abs(pnl) : 0;
  _hourlyStats.fees        += exitFeeUsd;
  _hourlyStats.trades      += 1;
  _hourlyStats.wins        += isWin ? 1 : 0;
  _hourlyStats.losses      += isWin ? 0 : 1;
  if (sk) {
    _hourlyStats[`${sk}_pnl`]    += pnl;
    _hourlyStats[`${sk}_trades`] += 1;
    _hourlyStats[`${sk}_wins`]   += isWin ? 1 : 0;
  }
}

async function updateDailyStatsEntry(posSize, entryFeeUsd) {
  if (diagnosticMode && !diagnosticReal) return; // Nov-23: paper diag skips; real diag tracks capital
  const today = new Date().toISOString().slice(0,10);
  const { stats } = await getCollections();
  await db.collection(stats).doc(today).set({
    capitalDeployed: FieldValue.increment(posSize),
    dailyFees:       FieldValue.increment(entryFeeUsd),
  }, { merge: true });
  // Dec-14: daily loss-limit base = total size of the first N entries of the day (entryCount / capitalFirstN)
  try {
    const ref = db.collection(stats).doc(today);
    await db.runTransaction(async (txn) => {
      const snap = await txn.get(ref); const d = snap.exists ? snap.data() : {};
      const n = d.entryCount || 0;
      txn.set(ref, { entryCount: n + 1, capitalFirstN: (d.capitalFirstN || 0) + (n < PURE.DAILY_BASE_ENTRIES ? posSize : 0) }, { merge: true });
    });
  } catch (e) { console.warn('[STATS] first-N capital update failed:', e.message); }
  _statsCache = null; _statsCacheAt = 0;
  // Mirror into hourly stats
  _hourlyStats.capitalDeployed += posSize;
  _hourlyStats.fees            += entryFeeUsd;
}

// ─── PRICE FETCHER ────────────────────────────────────────────────────────────
async function getCurrentPrice(address, chain) {
  try {
    const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${address}`);
    const d = JSON.parse(r.body);
    const pairs = (d.pairs || []).filter(p => p.chainId === chain);
    if (!pairs.length) return null;
    pairs.sort((a,b) => (b.liquidity?.usd||0) - (a.liquidity?.usd||0));
    return parseFloat(pairs[0].priceUsd || 0);
  } catch(e) { return null; }
}

// Returns { price, liq } for the main monitor loop — liq needed for rug-drain exit.
// All other callers still use getCurrentPrice() above (price only).
async function getCurrentPriceAndLiq(address, chain) {
  try {
    const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${address}`);
    const d = JSON.parse(r.body);
    const pairs = (d.pairs || []).filter(p => p.chainId === chain);
    if (!pairs.length) return { price: null, liq: null };
    pairs.sort((a,b) => (b.liquidity?.usd||0) - (a.liquidity?.usd||0));
    return {
      price: parseFloat(pairs[0].priceUsd || 0),
      liq:   pairs[0].liquidity?.usd ?? null,
    };
  } catch(e) { return { price: null, liq: null }; }
}

// ─── BATCH PRICE FETCHER ─────────────────────────────────────────────────────
// Fetches price+liq for ALL open positions in a single Dexscreener call per
// chain (up to 30 pairs per call). Called once per PRICE_CHECK tick before the
// main monitor loop — avoids N sequential HTTP requests at 500ms intervals.
// Falls back to individual getCurrentPriceAndLiq() for any position missing
// a pairAddress or whose pair was absent from the batch response.
async function batchFetchPricesForPositions(positions) {
  const priceMap = new Map(); // token address → { price, liq }

  // Group by chain
  const byChain = {};
  for (const pos of positions) {
    const chain = pos.chain || 'solana';
    if (!byChain[chain]) byChain[chain] = [];
    byChain[chain].push(pos);
  }

  for (const [chain, chainPositions] of Object.entries(byChain)) {
    const withPair    = chainPositions.filter(p => p.pairAddress);
    const withoutPair = chainPositions.filter(p => !p.pairAddress);

    // Batch calls (30 pairs per call — Dexscreener limit)
    for (let i = 0; i < withPair.length; i += 30) {
      const batch = withPair.slice(i, i + 30);
      const addrs = batch.map(p => p.pairAddress).join(',');
      try {
        const r    = await httpGet('api.dexscreener.com', `/latest/dex/pairs/${chain}/${addrs}`);
        const data = JSON.parse(r.body);
        for (const pair of (data.pairs || [])) {
          const pos = batch.find(p => p.pairAddress === pair.pairAddress);
          if (pos) {
            priceMap.set(pos.address, {
              price: parseFloat(pair.priceUsd || 0),
              liq:   pair.liquidity?.usd ?? null,
              m5Vol:   pair.volume?.m5 ?? null,   // Dec-10: feeds EPS volume signal
              m5Buys:  pair.txns?.m5?.buys  ?? 0,
              m5Sells: pair.txns?.m5?.sells ?? 0,
            });
          }
        }
      } catch(e) { /* batch failed — will fall back below */ }
    }

    // Individual fallback: positions without pairAddress
    for (const pos of withoutPair) {
      const result = await getCurrentPriceAndLiq(pos.address, pos.chain);
      priceMap.set(pos.address, result);
    }

    // Individual fallback: positions not returned by the batch call
    for (const pos of withPair) {
      if (!priceMap.has(pos.address)) {
        const result = await getCurrentPriceAndLiq(pos.address, pos.chain);
        priceMap.set(pos.address, result);
      }
    }
  }

  return priceMap;
}

// ─── PULLBACK WATCHLIST PROCESSOR ────────────────────────────────────────────
// Called each scan cycle. Checks BB and OR coins sitting in the watchlist.
// When a coin hits the flat zone (-0.5% ≤ m5Ch ≤ +0.5%) and then bounces 3%
// from its low, it's confirmed at support and we enter.
async function processPullbackWatchlist(positions, slotCount, usedThisScan) {
  if (pureModeEnabled) return;   // Dec-14: pure mode — old pullback entries bypass the new gates, so they are off
  if (pullbackWatchlist.size === 0) return;
  const now = Date.now();

  for (const [addr, entry] of pullbackWatchlist) {
    // ── Expiry ───────────────────────────────────────────────────────────────
    if (now > entry.expiry) {
      console.log(`[PBW] ${entry.coin.symbol} expired — no clean support setup in 25min`);
      pullbackWatchlist.delete(addr);
      continue;
    }
    // ── Already entered / on cooldown ────────────────────────────────────────
    if (enteredToday.has(addr) || recentSLCoins.has(addr)) {
      pullbackWatchlist.delete(addr);
      continue;
    }
    // ── Already in an open position ──────────────────────────────────────────
    if (positions.find(p => p.address === addr)) {
      pullbackWatchlist.delete(addr);
      continue;
    }

    // ── Fetch fresh pair data ────────────────────────────────────────────────
    let price, m5Ch, freshLiq;
    try {
      const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${addr}`);
      const d = JSON.parse(r.body);
      const pairs = (d.pairs || []).filter(p => p.chainId === entry.coin.chain);
      if (!pairs.length) continue;
      pairs.sort((a,b) => (b.liquidity?.usd||0) - (a.liquidity?.usd||0));
      const pair = pairs[0];
      price    = parseFloat(pair.priceUsd || 0);
      m5Ch     = parseFloat(pair.priceChange?.m5 || 0);
      freshLiq = pair.liquidity?.usd || entry.coin.liq;
    } catch(e) { continue; }
    if (!price || price <= 0) continue;

    // ── Collapse guard — if dropped 25%+ from qualified price, discard ───────
    if (price < entry.qualifiedPrice * (1 - PULLBACK_MAX_DROP)) {
      console.log(`[PBW] ${entry.coin.symbol} collapsed — discarding watchlist entry`);
      pullbackWatchlist.delete(addr);
      continue;
    }

    // ── Track the low ────────────────────────────────────────────────────────
    if (price < entry.low) entry.low = price;

    // ── Detect flat zone (at support) ────────────────────────────────────────
    if (m5Ch >= PULLBACK_FLAT_MIN && m5Ch <= PULLBACK_FLAT_MAX) {
      if (!entry.inFlatZone) {
        entry.inFlatZone = true;
        console.log(`[PBW] ${entry.coin.symbol} in flat zone (m5:${m5Ch.toFixed(2)}%) at $${fmtPrice(price)} — waiting for bounce`);
      }
    }

    // ── Confirm bounce (3% from low, only after flat zone detected) ──────────
    if (entry.inFlatZone && price >= entry.low * (1 + PULLBACK_BOUNCE_PCT)) {
      const pullPct   = ((1 - entry.low / entry.qualifiedPrice) * 100).toFixed(1);
      const bouncePct = ((price / entry.low - 1) * 100).toFixed(1);
      console.log(`[PBW] ${entry.coin.symbol} bounce confirmed: pulled ${pullPct}% → bounced ${bouncePct}% from $${fmtPrice(entry.low)} — entering`);
      pullbackWatchlist.delete(addr);

      // Check slots still available
      if (positions.length >= MAX_POSITIONS) continue;
      if (slotCount[entry.coin.strategy.id] >= entry.coin.strategy.maxSlots) continue;

      // Update coin with fresh price/liq/m5Ch and pullback badge data
      const coin = { ...entry.coin, price, liq: freshLiq, m5Ch };
      coin._pulledBackPct = pullPct;
      coin._bouncedPct    = bouncePct;

      enteredToday.add(addr);
      usedThisScan.add(addr);
      const pos = await enterPosition(coin);
      if (!pos) {
        enteredToday.delete(addr);
        continue;
      }
      alertCooldown.set(addr, Date.now());
      positions.push(pos);
      slotCount[entry.coin.strategy.id]++;

      // ── Telegram entry notification ───────────────────────────────────────
      const s       = coin.strategy;
      const ageLabel = coin.ageMinutes < 60
        ? `${Math.round(coin.ageMinutes)}min old`
        : `${(coin.ageDays * 24).toFixed(1)}h old`;
      const tpInfo = s.usePartialProfit
        ? `🎯 Stage 1 (+50%): sell 25%\n🎯 Stage 2 (+100%): sell 30%\n🎯 Stage 3 (+200%): sell 15% → free ride\n`
        : s.tp1x
          ? `🎯 TP1: $${fmtPrice(coin.price * s.tp1x)} (+${((s.tp1x-1)*100).toFixed(0)}%) → 50%\n` +
            `🎯 TP2: $${fmtPrice(coin.price * s.tp2x)} (+${((s.tp2x-1)*100).toFixed(0)}%) → 30%\n` +
            `🎯 TP3: $${fmtPrice(coin.price * s.tp3x)} (+${((s.tp3x-1)*100).toFixed(0)}%) → 20%\n`
          : `🎯 SL: 50% trail · capital out +50% · tightens 5%/+20% → 5% floor\n`;
      const modeHeader = (pos.isDiagnostic && pos.tradingMode === 'real')
        ? `🔴 *DIAGNOSTIC REAL — LIVE FUNDS*`
        : (pos.isDiagnostic && pos.tradingMode === 'paper')
        ? `🔬 *DIAGNOSTIC PAPER — TEST MODE*`
        : pos.tradingMode === 'real'
        ? `💰 *BOT ENTERED — REAL TRADE*`
        : `✅ *BOT ENTERED — PAPER TRADE*`;
      await sendTelegram(
        `${modeHeader}\n\n` +
        `*${coin.symbol}* — ${coin.name}\n` +
        `${s.label} · Strategy score ${coin.score}/100\n` +
        entryGateLine(coin.addr, coin.symbol) +
        `📉 Pullback entry: -${pullPct}% → +${bouncePct}% bounce confirmed at support\n` +
        `💡 ${s.desc}\n\n` +
        `💵 Entry: $${fmtPrice(coin.price)}\n` +
        `💰 Position: ${pos.sizeNote || '$'+pos.size}${pos.walletLabel ? ` · ${pos.walletLabel}` : ''}\n` +
        `📊 Buy%: ${coin.buyPct.toFixed(0)}% | Liq: $${(coin.liq/1000).toFixed(0)}k\n` +
        `📈 Age: ${ageLabel} | m5: ${m5Ch>0?'+':''}${m5Ch.toFixed(1)}% | h1: ${coin.ch1!=null?(coin.ch1>0?'+':'')+coin.ch1.toFixed(1)+'%':'<1h'}\n\n` +
        tpInfo +
        `🛑 SL: $${fmtPrice(pos.sl)} | Trail: ${pos.trailPct}% → floors at 5%\n\n` +
        `\`${coin.addr}\`\n🔗 [Chart](${coin.dexUrl})`
      );
      console.log(`[BOT] Entered ${coin.symbol} via ${s.label} (pullback) at $${coin.price}`);
    }
  }
}

// ─── MOMENTUM RE-ENTRY PROCESSOR ─────────────────────────────────────────────
// Called each scan. Watches AM/SC/PS coins after their SL close for a higher-low
// reversal signal: postExitLow > snapshotLow AND price bounces 3% from that low.
// That means the dip held above the previous structure — the curve is reversing.
async function processMomentumReentry(positions) {
  if (pureModeEnabled) return;   // Dec-14: pure mode — old HH/LH momentum re-entry is off (spec RQS re-entry replaces it)
  if (momentumReentryWatch.size === 0) return;
  const now = Date.now();

  for (const [addr, entry] of momentumReentryWatch) {
    // ── Expire (BB/OR have no expiry; AM/SC/PS expire after 30 min) ──────────
    if (now > entry.expiry) {
      console.log(`[MREENTRY] ${entry.symbol} — window expired, removing`);
      momentumReentryWatch.delete(addr);
      continue;
    }
    // ── Already re-entered or blocked ────────────────────────────────────────
    if (positions.find(p => p.address === addr)) {
      momentumReentryWatch.delete(addr);
      continue;
    }
    if (recentSLCoins.has(addr)) {
      momentumReentryWatch.delete(addr);
      continue;
    }
    // Duplicate guard: if main scan already claimed this coin, skip
    if (enteredToday.has(addr)) {
      momentumReentryWatch.delete(addr);
      continue;
    }
    // Re-entry block gate: loss_sl_pending (15-min window) and hard blocks skip here.
    // The 15-min elevated-score evaluation happens in the main scan path.
    const _mrblk = reentryBlock.get(addr);
    if (_mrblk && now < _mrblk.unblockAt) {
      if (diagnosticMode) {
        const _minsLeft = Math.ceil((_mrblk.unblockAt - now) / 60000);
        console.log(`[MREENTRY] ${entry.symbol} — reentryBlock active (${_mrblk.reason}) ${_minsLeft}min — skip`);
      }
      continue; // Keep in watch; the main scan may clear the block during the 15-min window
    }
    if (positions.length >= MAX_POSITIONS) continue;

    // ── Fetch fresh price + momentum data ────────────────────────────────────
    let price, liq, m5Ch, buyPct;
    try {
      const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${addr}`);
      const d = JSON.parse(r.body);
      const pairs = (d.pairs || []).filter(p => p.chainId === entry.chain);
      if (!pairs.length) continue;
      pairs.sort((a,b) => (b.liquidity?.usd||0) - (a.liquidity?.usd||0));
      const pair = pairs[0];
      price  = parseFloat(pair.priceUsd || 0);
      liq    = pair.liquidity?.usd   || entry.liq;
      m5Ch   = parseFloat(pair.priceChange?.m5 || 0);
      const buys  = pair.txns?.m5?.buys  || 0;
      const sells = pair.txns?.m5?.sells || 0;
      buyPct = (buys + sells) > 0 ? (buys / (buys + sells)) * 100 : 50;
    } catch(e) { continue; }
    if (!price || price <= 0) continue;

    // ── Track post-exit extremes (the dip/bounce after the SL close) ──────────
    if (price < entry.postExitLow)  entry.postExitLow  = price;
    if (price > entry.postExitHigh) entry.postExitHigh = price;

    // ── Higher-low check ─────────────────────────────────────────────────────
    // The dip after exit must hold ABOVE the structural low recorded at exit time.
    // If coin fell through that floor, the uptrend has broken — ignore.
    if (entry.postExitLow <= entry.snapshotLow) {
      console.log(`[MREENTRY] ${entry.symbol} — dip broke below snapshotLow ($${fmtPrice(entry.postExitLow)} ≤ $${fmtPrice(entry.snapshotLow)}) — removing`);
      momentumReentryWatch.delete(addr);
      continue;
    }

    // ── Bounce check: 3% recovery from the postExitLow ───────────────────────
    if (price < entry.postExitLow * (1 + MOMENTUM_REENTRY_BOUNCE_PCT)) continue;

    // ── Momentum filter: m5 must be positive (curve actively reversing) ───────
    if (m5Ch <= 0) continue;

    // ── Condition 4: Lower-high gate (AM/SC/PS only, within 30-min window) ────
    // If the bounce never cleared the pre-SL peak (snapshotHigh), momentum is
    // fading.  We wait until price breaks ABOVE that old high before re-entering
    // to avoid chasing a dead-cat bounce.
    // Case A: bounce reached/exceeded snapshotHigh → healthy pullback, enter now.
    // Case B: bounce still below snapshotHigh      → price must exceed it first.
    if (!entry.isPatient && isFinite(entry.expiry) && TREND.mode !== 'on') {   // Dec-23: rule 2 of 3 (lower-high gate) lifted when the trend gate is ON
      // isPatient=false means AM/SC/PS; isFinite(expiry) rules out legacy entries
      if (entry.postExitHigh < entry.snapshotHigh) {
        // Case B — lower high detected; wait for price to clear the old peak
        if (price < entry.snapshotHigh) {
          console.log(`[MREENTRY] ${entry.symbol} — lower-high gate: postExitHigh $${fmtPrice(entry.postExitHigh)} < snapshotHigh $${fmtPrice(entry.snapshotHigh)}, price $${fmtPrice(price)} must clear $${fmtPrice(entry.snapshotHigh)}`);
          continue;
        }
        // price just cleared snapshotHigh — gate passed
        console.log(`[MREENTRY] ${entry.symbol} — lower-high gate CLEARED: price $${fmtPrice(price)} > snapshotHigh $${fmtPrice(entry.snapshotHigh)}`);
      }
      // Case A: postExitHigh >= snapshotHigh — healthy pullback, no extra gate
    }

    // ── Path A / Path B RSI+MACD re-entry gate ───────────────────────────────
    // Path A (momentum continuation): RSI 50-60 + MACD rising + 2 green candles
    //   + price above last exit price (resistance cleared)
    // Path B (dip-and-recover): RSI dipped < 50 since exit, now recovering > 45
    //   + MACD not declining
    // Anti-manipulation: >20% swing in 5 candles within 10 min of exit → skip
    {
      const rePairAddr = entry.pairAddress || getPairAddressFromDexUrl(entry.dexUrl) || addr;
      const reCandles  = rePairAddr
        ? await fetchCoinCandles(rePairAddr, entry.ageMinutes || 60)
        : [];
      if (reCandles.length >= 5) {
        // Anti-manipulation check
        const recent5    = reCandles.slice(-5);
        const high5      = Math.max(...recent5.map(c => c.high));
        const low5       = Math.min(...recent5.map(c => c.low));
        const manipSwing = low5 > 0 && (high5 - low5) / low5 > 0.20;
        const cooldownOk = Date.now() >= (entry.exitTime || 0) + 10 * 60 * 1000;
        if (manipSwing && !cooldownOk) {
          console.log(`[MREENTRY-GATE] ${entry.symbol} — anti-manip: >20% swing within 10min of exit, skip`);
          continue;
        }
        const reRSI  = computeRSI(reCandles);
        const reMACD = computeMACD(reCandles);
        // Track RSI low since exit (in-memory on the entry object)
        if (reRSI !== null) {
          entry.rsiMinSinceExit = Math.min(entry.rsiMinSinceExit ?? reRSI, reRSI);
        }
        if (reRSI !== null && reMACD !== null) {
          const last2  = reCandles.slice(-2);
          const green2 = last2.length >= 2 && last2.every(c => c.close > c.open);
          // Path A: RSI in 50-75 + MACD not declining + 2 green + price above exit (Nov-29: widened from 60)
          const pathA  = reRSI >= 50 && reRSI <= 75 && !reMACD.declining && green2 && price > (entry.exitPrice || 0);
          // Path B: RSI dipped below 50, now recovering above 45 + MACD not declining
          const pathB  = (entry.rsiMinSinceExit ?? 100) < 50 && reRSI > 45 && !reMACD.declining;
          if (TREND.mode !== 'on' && !pathA && !pathB) {   // Dec-23: rule 3 of 3 (Path A needs price above the last exit) lifted when the trend gate is ON
            console.log(`[MREENTRY-GATE] ${entry.symbol} — RSI ${reRSI.toFixed(0)}, pathA:${pathA} pathB:${pathB} — gate blocked`);
            continue;
          }
          console.log(`[MREENTRY-GATE] ${entry.symbol} — PASS via Path ${pathA ? 'A' : 'B'} (RSI ${reRSI.toFixed(0)})`);
        }
      }
    }

    // ── All conditions met — enter ────────────────────────────────────────────
    const bouncePct = ((price / entry.postExitLow - 1) * 100).toFixed(1);
    const prevResult = entry.pnlPct >= 0
      ? `+${(entry.pnlPct * 100).toFixed(1)}%`
      : `${(entry.pnlPct * 100).toFixed(1)}%`;
    console.log(`[MREENTRY] ${entry.symbol} — higher low confirmed! postExitLow:$${fmtPrice(entry.postExitLow)} > snapshotLow:$${fmtPrice(entry.snapshotLow)}, +${bouncePct}% bounce — entering`);
    momentumReentryWatch.delete(addr);

    const strategy = STRATEGIES.find(s => s.id === entry.strategyId) || STRATEGIES[1];
    const coin = {
      addr,
      symbol:      entry.symbol,
      name:        entry.symbol,
      price,
      liq,
      mcap:        entry.mcap || 0,
      m5Ch,
      buyPct,
      chain:       entry.chain,
      strategy,
      dexUrl:      entry.dexUrl,
      ageMinutes:  entry.ageMinutes || 60,
      ageDays:     (entry.ageMinutes || 60) / (60 * 24),
      score:       entry.score || 60,
      ch1:         null,
      _momentumReentry:  true,
      _prevExitPrice:    entry.exitPrice,
      _prevResult:       prevResult,
      _bouncePct:        bouncePct,
      _snapshotLow:      entry.snapshotLow,
      _postExitLow:      entry.postExitLow,
    };

    // Race guard: claim coin synchronously before any await — prevents main scan
    // from also entering the same coin while we await enterPosition().
    if (enteredToday.has(addr)) {
      momentumReentryWatch.delete(addr);
      continue;
    }
    enteredToday.add(addr);
    const pos = await enterPosition(coin);
    if (!pos) {
      enteredToday.delete(addr);
      continue;
    }
    alertCooldown.set(addr, Date.now());
    positions.push(pos);

    await sendTelegram(
      `🔄 *MOMENTUM RE-ENTRY*\n\n` +
      `*${entry.symbol}* ${entry.strategyLabel}\n` +
      `📉 Higher low held: $${fmtPrice(entry.postExitLow)} > structure $${fmtPrice(entry.snapshotLow)}\n` +
      `📈 Bounce: *+${bouncePct}%* from low — curve reversing\n` +
      `📥 Re-entry: $${fmtPrice(price)} (prev exit: $${fmtPrice(entry.exitPrice)}, ${prevResult})\n` +
      `💰 Position: ${pos.sizeNote || '$'+pos.size}${pos.walletLabel ? ` · ${pos.walletLabel}` : ''}\n` +
      `📊 m5: +${m5Ch.toFixed(1)}% | Buy%: ${buyPct.toFixed(0)}% | Liq: $${(liq/1000).toFixed(0)}k\n` +
      `🔗 [Chart](${entry.dexUrl})`
    ).catch(() => {});
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ─── TECHNICAL ANALYSIS SCORING ──────────────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════
//
// Adds up to +20 bonus points to a coin's base score before the MIN_SCORE
// threshold check in scanForEntries.  Never a hard block — it only helps.
//
//   RSI(14)              +8 / +5 / +2 / 0
//   EMA(9) > EMA(21)     +5 / +2 / 0
//   Bollinger position   +4 / +2 / 0
//   Volume trend         +3 / +1 / 0
//   ──────────────────────────────────
//   Max bonus             +20
//
// Candle source (chosen per strategy / coin age):
//   PS (id=4)              raw 15-s ticks (1 tick = 1 virtual candle)
//   SC (id=2)              1-min virtual candles (4 ticks)
//   AM <1h (id=1)          1-min virtual candles
//   AM 1h–6h (id=1)        5-min virtual candles (20 ticks)
//   AM ≥6h, BB, OR         GeckoTerminal OHLCV (15-min or 1-h), cached 60 s
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build virtual OHLCV candles from priceHistory ticks.
 * resolution = number of 15-s ticks to aggregate into one candle.
 * Returns array of {ts, open, high, low, close, vol, buys, sells} oldest-first.
 */
function buildVirtualCandles(addr, resolution) {
  const hist = priceHistory.get(addr) || [];
  if (hist.length < 2) return [];
  const candles = [];
  for (let i = 0; i < hist.length; i += resolution) {
    const slice  = hist.slice(i, i + resolution);
    const prices = slice.map(h => h.price).filter(p => p > 0);
    if (prices.length === 0) continue;
    const vol   = slice.reduce((s, h) => s + (h.vol   || 0), 0);
    const buys  = slice.reduce((s, h) => s + (h.buys  || 0), 0);
    const sells = slice.reduce((s, h) => s + (h.sells || 0), 0);
    candles.push({
      ts:    slice[0].ts,
      open:  prices[0],
      high:  Math.max(...prices),
      low:   Math.min(...prices),
      close: prices[prices.length - 1],
      vol, buys, sells,
    });
  }
  return candles;
}

/**
 * Detect swing highs and swing lows in a candle array (oldest-first).
 * lookback = how many candles on each side must be lower/higher for a point
 * to be considered a local extreme.
 *
 * Returns:
 *   lows  — [{price, idx, ts}] oldest-first confirmed swing lows
 *   highs — [{price, idx, ts}] oldest-first confirmed swing highs
 *
 * "Confirmed" means the candle is NOT in the last `lookback` positions
 * (trailing candles haven't had a chance to show what comes after them yet).
 */
function detectSwingPoints(candles, lookback = 2) {
  const lows = [], highs = [];
  const end = candles.length - lookback; // only consider candles that have enough future candles
  for (let i = lookback; i < end; i++) {
    let isLow = true, isHigh = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (candles[j].low  <= candles[i].low)  isLow  = false;
      if (candles[j].high >= candles[i].high) isHigh = false;
      if (!isLow && !isHigh) break;
    }
    if (isLow)  lows.push( { price: candles[i].low,  idx: i, ts: candles[i].ts });
    if (isHigh) highs.push({ price: candles[i].high, idx: i, ts: candles[i].ts });
  }
  return { lows, highs };
}

/**
 * Fetch OHLCV candles from GeckoTerminal (CoinGecko Onchain API).
 * timeframe : 'minute' | 'hour'
 * aggregate : e.g. 15 for 15-min candles
 * limit     : up to 1000, default 50
 * Returns array of {ts, open, high, low, close, vol} oldest-first, or [].
 */
const _ohlcvStats = { tries: 0, ok: 0, empty: 0, r429: 0, err: 0, paused: 0, throttled: 0, status: {} };
const OHLCV_MAX_PER_MIN = 14;          // Dec-15: own budget for candle calls (GeckoTerminal free limit is about 30/min)
const _ohlcvCallTimes = [];
let _ohlcvPauseUntil = 0;     // Dec-15: set when the free API answers 429 — no calls until then
// Dec-24 (Manny): ONE limiter and ONE cache for every GeckoTerminal call. Before this only the backfill had a budget; the other callers
// hit the API freely (also during a 429 pause), so most calls were refused. Priority: entry checks > open positions > background.
const GECKO_MAX_PER_MIN = Math.max(1, Number(process.env.GECKO_MAX_PER_MIN) || 10);   // CoinGecko docs: ~10/min keyless (other pages say 30)
const GECKO_CAP = { entry: GECKO_MAX_PER_MIN, position: Math.max(1, GECKO_MAX_PER_MIN - 2), background: Math.max(1, GECKO_MAX_PER_MIN - 3) };
const _geckoCalls = [];
function geckoRoom(priority) {
  const now = Date.now();
  while (_geckoCalls.length && now - _geckoCalls[0] >= 60_000) _geckoCalls.shift();
  return now >= _ohlcvPauseUntil && _geckoCalls.length < GECKO_CAP[priority];
}
function geckoSlot(priority) {   // claims one call; false = do not call now
  if (!geckoRoom(priority)) return false;
  _geckoCalls.push(Date.now());
  return true;
}
const OHLCV_CACHE_TTL = 30_000;
const _ohlcvCache = new Map();      // request key → { candles, limit, ts }
const _ohlcvInflight = new Map();   // request key → promise (two callers share one call)
// Dec-17 (Manny, option A): REAL trade flow. GeckoTerminal's free pool-trades endpoint (last 300 trades, each with time, direction, USD size) gives exact buy/sell
// counts per minute, where the DexScreener snapshots only carry a rolling 5-minute total. Used for open pure positions (EPS) and for coins about to enter (TA),
// both through nsBuildCandles so TA and EPS read the same numbers. Shares the ~30 calls/min free limit with the candle backfill (14 + 14 per min).
const _tfStats = { tries: 0, ok: 0, r429: 0, err: 0, noMatch: 0, budget: 0, paused: 0, status: {}, usedEntry: 0 };
const TRADE_MAX_PER_MIN = 14, TRADE_ENTRY_RESERVE = 6;   // open positions may use all 14; entry checks only the first 8
const _tfCallTimes = [], _tfInflight = new Set();
async function tfFetch(addr, pairAddress, chain, kind) {
  try {
    if (!addr || !pairAddress || _tfInflight.has(addr)) return false;
    const now = Date.now(), cur = TRADE_FLOW.get(addr);
    if (cur && now - cur.fetchedAt < (kind === 'pos' ? 15000 : 30000)) return true;       // fresh enough
    if (now < _ohlcvPauseUntil) { _tfStats.paused++; return false; }
    while (_tfCallTimes.length && now - _tfCallTimes[0] > 60000) _tfCallTimes.shift();
    if (_tfCallTimes.length >= (kind === 'pos' ? TRADE_MAX_PER_MIN : TRADE_MAX_PER_MIN - TRADE_ENTRY_RESERVE)) { _tfStats.budget++; return false; }
    if (!geckoSlot(kind === 'pos' ? 'position' : 'entry')) { _tfStats.budget++; return false; }
    _tfCallTimes.push(now); _tfInflight.add(addr); _tfStats.tries++;
    try {
      const r = await httpGet('api.geckoterminal.com', `/api/v2/networks/${String(chain || 'solana').toLowerCase()}/pools/${pairAddress}/trades`);
      _tfStats.status[r.status] = (_tfStats.status[r.status] || 0) + 1;
      if (r.status === 429) { _tfStats.r429++; _ohlcvPauseUntil = Date.now() + 45_000; return false; }
      if (r.status !== 200) { _tfStats.err++; return false; }
      const list = JSON.parse(r.body)?.data || [];
      const trades = [];
      for (const t of list) {
        const a = t.attributes || {}, ts = Date.parse(a.block_timestamp);
        if (!isFinite(ts)) continue;
        const side = a.to_token_address === addr ? 1 : a.from_token_address === addr ? -1 : 0;     // buy = we receive the coin; sell = we send it
        if (side) trades.push({ ts, side, usd: parseFloat(a.volume_in_usd) || 0 });
      }
      if (list.length && !trades.length) { _tfStats.noMatch++; return false; }                       // direction could not be read — do not use
      trades.sort((x, y) => x.ts - y.ts);
      TRADE_FLOW.set(addr, { fetchedAt: Date.now(), coverFrom: list.length >= 300 && trades.length ? trades[0].ts + 1000 : 0, trades });
      _tfStats.ok++;
      if (TRADE_FLOW.size > 80) for (const [k, v] of TRADE_FLOW) if (Date.now() - v.fetchedAt > 600000) TRADE_FLOW.delete(k);
      return true;
    } finally { _tfInflight.delete(addr); }
  } catch (_e) { _tfStats.err++; return false; }
}
async function fetchOHLCV(pairAddress, network, timeframe, aggregate, limit = 50, priority = 'background') {
  if (!pairAddress) return [];
  const key = `${network}:${pairAddress}:${timeframe}:${aggregate}`;
  const hit = _ohlcvCache.get(key);
  if (hit && Date.now() - hit.ts < OHLCV_CACHE_TTL && hit.limit >= limit) return hit.candles.slice(-limit);
  const flying = _ohlcvInflight.get(key);
  if (flying && flying.limit >= limit) return (await flying.p).slice(-limit);
  if (!geckoSlot(priority)) {
    if (Date.now() < _ohlcvPauseUntil) _ohlcvStats.paused++; else _ohlcvStats.throttled++;
    return [];
  }
  const p = fetchOHLCVNow(pairAddress, network, timeframe, aggregate, limit);
  _ohlcvInflight.set(key, { p, limit });
  try {
    const candles = await p;
    if (candles.length) {
      _ohlcvCache.set(key, { candles, limit, ts: Date.now() });
      if (_ohlcvCache.size > 200) for (const [k, v] of _ohlcvCache) if (Date.now() - v.ts > OHLCV_CACHE_TTL) _ohlcvCache.delete(k);
    }
    return candles;
  } finally { _ohlcvInflight.delete(key); }
}
async function fetchOHLCVNow(pairAddress, network, timeframe, aggregate, limit) {
  _ohlcvStats.tries++;
  try {
    // Dec-15: moved from api.coingecko.com (shared with the trending / new-pool lists; 0 of 157 calls succeeded) to the public GeckoTerminal API
    const path = `/api/v2/networks/${network}/pools/${pairAddress}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}&currency=usd`;
    const r = await httpGet('api.geckoterminal.com', path);
    _ohlcvStats.status[r.status] = (_ohlcvStats.status[r.status] || 0) + 1;
    if (r.status === 429) { _ohlcvStats.r429++; _ohlcvPauseUntil = Date.now() + 45_000; return []; }
    if (r.status !== 200) { _ohlcvStats.err++; return []; }
    const d    = JSON.parse(r.body);
    const list = d?.data?.attributes?.ohlcv_list || [];
    if (list.length) _ohlcvStats.ok++; else _ohlcvStats.empty++;
    // API returns newest-first → reverse to oldest-first for indicator maths
    return list.slice().reverse().map(c => ({
      ts:    (c[0] || 0) * 1000,
      open:  parseFloat(c[1]) || 0,
      high:  parseFloat(c[2]) || 0,
      low:   parseFloat(c[3]) || 0,
      close: parseFloat(c[4]) || 0,
      vol:   parseFloat(c[5]) || 0,
    })).filter(c => c.close > 0);
  } catch(e) {
    _ohlcvStats.err++;
    return [];
  }
}

/**
 * Wilder-smoothed RSI (default period 14).
 * candles must be oldest-first with a .close field.
 * Returns the RSI value (0–100) or null if not enough data.
 */
function computeRSI(candles, period = 14) {
  if (candles.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const chg = candles[i].close - candles[i - 1].close;
    if (chg > 0) gains  += chg;
    else         losses -= chg;
  }
  let avgGain = gains  / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < candles.length; i++) {
    const chg  = candles[i].close - candles[i - 1].close;
    const gain = chg > 0 ? chg : 0;
    const loss = chg < 0 ? -chg : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

/**
 * MACD — EMA(fast)−EMA(slow) line.
 * Returns { declining, current } or null if insufficient data.
 * declining = true when last 2 consecutive candles both fell.
 */
function computeMACD(candles, fast = 12, slow = 26) {
  if (candles.length < slow + 3) return null;
  const closes = candles.map(c => c.close);
  function emaSeq(data, period) {
    const k = 2 / (period + 1);
    let val = data.slice(0, period).reduce((s, v) => s + v, 0) / period;
    const out = [];
    for (let i = period; i < data.length; i++) {
      val = data[i] * k + val * (1 - k);
      out.push(val);
    }
    return out;
  }
  const ema12    = emaSeq(closes, fast);
  const ema26    = emaSeq(closes, slow);
  const trim     = ema12.length - ema26.length;
  const macdLine = ema26.map((v, i) => ema12[i + trim] - v);
  if (macdLine.length < 3) return null;
  const h0 = macdLine[macdLine.length - 1];
  const h1 = macdLine[macdLine.length - 2];
  const h2 = macdLine[macdLine.length - 3];
  return { declining: h0 < h1 && h1 < h2, current: h0 };
}

/**
 * Returns age-appropriate GeckoTerminal candle params for fetchOHLCV.
 * < 1h → 1-min | 1-24h → 15-min | 1-7d → 1h | 7-30d → 4h | > 30d → daily
 */
function getCandleParams(ageMinutes) {
  if (ageMinutes < 60)    return { timeframe: 'minute', aggregate: 1,  limit: 60 };
  if (ageMinutes < 1440)  return { timeframe: 'minute', aggregate: 15, limit: 60 };
  if (ageMinutes < 10080) return { timeframe: 'hour',   aggregate: 1,  limit: 60 };
  if (ageMinutes < 43200) return { timeframe: 'hour',   aggregate: 4,  limit: 60 };
  return                         { timeframe: 'day',    aggregate: 1,  limit: 60 };
}

/**
 * Fetches age-appropriate candles for a pair (30-s cache and shared limiter in fetchOHLCV).
 */
async function fetchCoinCandles(pairAddress, ageMinutes, priority = 'entry') {
  if (!pairAddress) return [];
  const { timeframe, aggregate, limit } = getCandleParams(ageMinutes || 60);
  return fetchOHLCV(pairAddress, 'solana', timeframe, aggregate, limit, priority);   // cached there; refusals are not cached
}

/**
 * Maps RSI zone to trailing SL gap (decimal). Ratchet applies — only tighten.
 * RSI > 80 → 5%  |  70-80 → 10%  |  65-70 → 15%  |  50-65 → 27%
 * RSI 45-50 → 10%  |  40-45 → 7%  |  < 40 → 5%
 */
function getRSIAdaptiveSLPct(rsi) {
  if (rsi > 80) return 0.05;
  if (rsi > 70) return 0.10;
  if (rsi > 65) return 0.15;
  if (rsi > 50) return 0.27;
  if (rsi > 45) return 0.10;
  if (rsi > 40) return 0.07;
  return               0.05;
}

/** Anti-manipulation cooldown: addr → expiry timestamp (10 min if >20% swing). */
const entryGateCooldown = new Map();

/**
 * Entry gate: RSI < 60, MACD not declining, no >20% 5-candle manipulation swing.
 * Returns { pass: true } or { pass: false, reason }.
 * Fails open (pass: true) on any API error — never blocks on a network issue.
 */
async function checkEntryGate(pairAddress, ageMinutes, addr) {
  try {
    if (addr && entryGateCooldown.has(addr)) {
      if (Date.now() < entryGateCooldown.get(addr)) return { pass: false, reason: 'manip-cooldown' };
      entryGateCooldown.delete(addr);
    }
    const candles = await fetchCoinCandles(pairAddress, ageMinutes);
    if (!candles || candles.length < 5) return { pass: true };
    const recent5 = candles.slice(-5);
    const high5   = Math.max(...recent5.map(c => c.high));
    const low5    = Math.min(...recent5.map(c => c.low));
    if (low5 > 0 && (high5 - low5) / low5 > 0.20) {
      if (addr) entryGateCooldown.set(addr, Date.now() + 10 * 60 * 1000);
      return { pass: false, reason: 'manip >20% swing in 5 candles — 10min cooldown' };
    }
    const rsi  = computeRSI(candles);
    const macd = computeMACD(candles);
    const macdDir = macd ? (macd.declining ? '↓' : '↑') : null;
    // Universal hard gates (bypass-proof): RSI extremes signal exhaustion or freefall.
    // These run regardless of globalGatesBypass — see scan loop universalBlock check.
    if (rsi !== null && rsi > 85) return { pass: false, universalBlock: true, reason: `RSI ${rsi.toFixed(0)} > 85 (exhausted top)`, rsi: +rsi.toFixed(1), macdDir };
    if (rsi !== null && rsi < 25) return { pass: false, universalBlock: true, reason: `RSI ${rsi.toFixed(0)} < 25 (freefall)`,       rsi: +rsi.toFixed(1), macdDir };
    // MACD declining removed as hard gate (Nov-29) — soft signal only via TA scoring.
    return { pass: true, universalBlock: false, rsi: rsi !== null ? +rsi.toFixed(1) : null, macdDir };
  } catch (e) {
    return { pass: true }; // fail open — never block on API error
  }
}

/**
 * Extracts pool pair address from a DexScreener URL.
 * URL format: https://dexscreener.com/{chain}/{pairAddress}
 */
function getPairAddressFromDexUrl(dexUrl) {
  if (!dexUrl) return null;
  const m = dexUrl.match(/dexscreener\.com\/[^/]+\/([A-Za-z0-9]+)/i);
  return m ? m[1] : null;
}

/**
 * Exponential Moving Average — returns final EMA value or null.
 */
function computeEMA(candles, period) {
  if (candles.length < period) return null;
  const k   = 2 / (period + 1);
  let   ema = candles.slice(0, period).reduce((s, c) => s + c.close, 0) / period;
  for (let i = period; i < candles.length; i++) {
    ema = candles[i].close * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Bollinger Bands (default 20,2).
 * Returns { upper, middle, lower } using last `period` candles, or null.
 */
function computeBollingerBands(candles, period = 20, stdDevMult = 2) {
  if (candles.length < period) return null;
  const slice    = candles.slice(-period);
  const mean     = slice.reduce((s, c) => s + c.close, 0) / period;
  const variance = slice.reduce((s, c) => s + Math.pow(c.close - mean, 2), 0) / period;
  const std      = Math.sqrt(variance);
  return { upper: mean + stdDevMult * std, middle: mean, lower: mean - stdDevMult * std };
}

/**
 * Volume trend: compares sum of last `periods` candles vs prior `periods` candles.
 * Returns 'up' | 'flat' | 'down'.
 */
function computeVolumeTrend(candles, periods = 5) {
  if (candles.length < periods * 2) return 'flat';
  const recent = candles.slice(-periods).reduce((s, c) => s + (c.vol || 0), 0);
  const prior  = candles.slice(-periods * 2, -periods).reduce((s, c) => s + (c.vol || 0), 0);
  if (prior === 0) return recent > 0 ? 'up' : 'flat';
  const ratio = recent / prior;
  if (ratio >= 1.2) return 'up';
  if (ratio <= 0.8) return 'down';
  return 'flat';
}

// ─── NEW TA MATH HELPERS (Nov-30) ────────────────────────────────────────────

/**
 * Linear regression slope of candle closes.
 * Positive = uptrend, negative = downtrend, null if < 3 candles.
 */
function calcLinearSlope(candles) {
  const n = candles.length;
  if (n < 3) return null;
  const closes = candles.map(c => c.close);
  const xMean  = (n - 1) / 2;
  const yMean  = closes.reduce((s, v) => s + v, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - xMean) * (closes[i] - yMean);
    den += (i - xMean) * (i - xMean);
  }
  return den === 0 ? 0 : num / den;
}

/**
 * On-Balance Volume direction — returns true if OBV is net-bullish across the series.
 * Compares average OBV in the most recent third vs first third of candles.
 */
function calcOBVRising(candles) {
  if (candles.length < 3) return false;
  let obv = 0;
  const obvSeries = [0];
  for (let i = 1; i < candles.length; i++) {
    const vol = candles[i].vol || 0;
    if      (candles[i].close > candles[i - 1].close) obv += vol;
    else if (candles[i].close < candles[i - 1].close) obv -= vol;
    obvSeries.push(obv);
  }
  const third      = Math.max(1, Math.floor(obvSeries.length / 3));
  const recentAvg  = obvSeries.slice(-third).reduce((s, v) => s + v, 0) / third;
  const priorAvg   = obvSeries.slice(0, third).reduce((s, v) => s + v, 0) / third;
  return recentAvg > priorAvg;
}

/**
 * Average True Range (simple average, Wilder smoothing not needed for a gate).
 * Returns ATR value or null if fewer than 2 candles.
 */
function calcATR(candles, period = 14) {
  if (candles.length < 2) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h  = candles[i].high     ?? candles[i].close;
    const l  = candles[i].low      ?? candles[i].close;
    const pc = candles[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const usePeriod = Math.min(period, trs.length);
  return trs.slice(-usePeriod).reduce((s, v) => s + v, 0) / usePeriod;
}

/**
 * Full ADX: returns { adx, plusDI, minusDI } or null.
 * Requires at least period+1 candles (e.g. 15 for ADX-14).
 */
function calcADXFull(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const trs = [], plusDMs = [], minusDMs = [];
  for (let i = 1; i < candles.length; i++) {
    const h  = candles[i].high     ?? candles[i].close;
    const l  = candles[i].low      ?? candles[i].close;
    const ph = candles[i-1].high   ?? candles[i-1].close;
    const pl = candles[i-1].low    ?? candles[i-1].close;
    const pc = candles[i-1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    const upMove   = h - ph;
    const downMove = pl - l;
    plusDMs.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDMs.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }
  function wilderSmooth(arr, p) {
    let val = arr.slice(0, p).reduce((s, v) => s + v, 0);
    const out = [val];
    for (let i = p; i < arr.length; i++) {
      val = val - val / p + arr[i];
      out.push(val);
    }
    return out;
  }
  const atrArr   = wilderSmooth(trs,     period);
  const plusArr  = wilderSmooth(plusDMs,  period);
  const minusArr = wilderSmooth(minusDMs, period);
  const diPlus   = plusArr.map((v, i)  => atrArr[i] > 0 ? (v / atrArr[i]) * 100 : 0);
  const diMinus  = minusArr.map((v, i) => atrArr[i] > 0 ? (v / atrArr[i]) * 100 : 0);
  const dxArr    = diPlus.map((p, i) => {
    const dSum = p + diMinus[i];
    return dSum > 0 ? (Math.abs(p - diMinus[i]) / dSum) * 100 : 0;
  });
  if (dxArr.length < period) return null;
  const adxArr = wilderSmooth(dxArr, period);
  return {
    adx:     adxArr[adxArr.length - 1],
    plusDI:  diPlus[diPlus.length - 1],
    minusDI: diMinus[diMinus.length - 1],
  };
}

/**
 * Returns true if Bollinger Band width is expanding (volatility breakout signal).
 * Compares current BB width vs width 2 candles ago — 5% wider = expanding.
 */
function calcBBWidthExpanding(candles, period = 20) {
  if (candles.length < period + 2) return false;
  const bbNow  = computeBollingerBands(candles, period);
  const bbPrev = computeBollingerBands(candles.slice(0, -2), period);
  if (!bbNow || !bbPrev) return false;
  const widthNow  = bbNow.upper  - bbNow.lower;
  const widthPrev = bbPrev.upper - bbPrev.lower;
  return widthNow > widthPrev * 1.05;
}

// ═════════════════════════════════════════════════════════════════════════════
// NEW SCORING MODEL (Dec-12) — Master Reference v0.7 §3A (TA) and §3B (EPS)
// EXPERIMENTAL. Switch with /newta on|off (off = the old TA/EPS, unchanged).
//
//   TA  0–100 = Direction 20 + Momentum 20 + Strength 15 + Buying pressure 25 + Sustainability 20
//   EPS 0–100 = Exhaustion 15 + Momentum decay 20 + Selling pressure 25 + Divergence 15 + Reversal 25
//   EPS stage 0–5 from the smoothed score: upward bounds 10/20/40/60/80, downward hysteresis 7/16/34/52.
//
// Data limits (the bot only has DexScreener snapshots): buying/selling pressure uses buy/sell
// TRANSACTION COUNTS (not dollars, not wallets). Unavailable components get ZERO credit:
//   TA : unique buyers (5 pts).      EPS: whale sales (4 pts).
// Every numeric scale not fixed by the spec is a first guess — logged so it can be calibrated.
// ═════════════════════════════════════════════════════════════════════════════
let newScoreEnabled = true;                 // /newta on|off  (persisted in paper_config/control)
const NS_TA_ENTRY_MIN       = 65;           // internal TA needed to enter (spec compares 60–80)
const NS_EPS_ENTRY_MAX_STAGE = 1;           // entry needs EPS stage 0–1
const NS_MIN_CANDLES_TA     = 22;           // EMA21 needs 21+ candles
const NS_MIN_CANDLES_EPS    = 8;            // open positions: score with what exists, else fall back to old EPS
const NS_MIN_FLOW           = 10;           // min buy+sell transactions before flow ratios are trusted
const NS_UP   = [10, 20, 40, 60, 80];       // upward stage boundaries
const NS_DOWN = [null, 7, 16, 34, 52, 70];  // downward thresholds by current stage (5→4 at 70 is our choice)

const nsClip = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const nsN = (x, L, U) => (U > L ? nsClip((x - L) / (U - L), 0, 1) : null);   // spec MATH-02: invalid bounds → null (invalid), never 0
function nsPiece(x, pts) {                  // piecewise-linear; 0 outside the listed range
  if (!(x >= pts[0][0] && x <= pts[pts.length - 1][0])) return 0;
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return x1 === x0 ? y1 : y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
  }
  return 0;
}
const nsMean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

// ── Candles with flow/liquidity levels (buys/sells/vol are rolling 5-min LEVELS, not per-candle sums) ──
function nsBuildCandles(addr, candleMs) {
  const hist = priceHistory.get(addr) || [];
  const out = [];
  for (const s of hist) {
    if (!(s.price > 0)) continue;
    const start = Math.floor(s.ts / candleMs) * candleMs;
    const last = out[out.length - 1];
    if (last && last.ts === start) {
      if (s.price > last.high) last.high = s.price;
      if (s.price < last.low)  last.low = s.price;
      last.close = s.price; last.vol = s.vol || 0; last.buys = s.buys || 0; last.sells = s.sells || 0;
      if (s.liq > 0) last.liq = s.liq;
    } else {
      out.push({ ts: start, open: s.price, high: s.price, low: s.price, close: s.price,
                 vol: s.vol || 0, buys: s.buys || 0, sells: s.sells || 0, liq: s.liq > 0 ? s.liq : 0 });
    }
  }
  if (candleMs === 60000) { const tf = TRADE_FLOW.get(addr); if (tf && Date.now() - tf.fetchedAt < 120000) tfApply(out, tf); }
  return out;
}
// Dec-17: real per-candle trade counts replace the rolling 5-minute totals in the 1-minute candles of a coin that has a fresh trade list.
// Candles older than the 300-trade window keep the rolling totals divided by 5 (same size scale, so ratios stay comparable). The live candle uses the last 60 s.
const TRADE_FLOW = new Map();   // addr → { fetchedAt, coverFrom, trades:[{ts, side, usd}] }
function tfApply(c, tf) {
  const n = c.length;
  const cnt = (from, to) => { let b = 0, s = 0; for (const t of tf.trades) if (t.ts >= from && t.ts < to) { if (t.side > 0) b++; else s++; } return [b, s]; };
  for (let i = 0; i < n; i++) {
    const x = c[i];
    if (i === n - 1) {
      const to = tf.fetchedAt + 1, from = to - 60000;
      if (from >= tf.coverFrom) { const k = cnt(from, to); x.buys = k[0]; x.sells = k[1]; x.flowSrc = 'trades'; continue; }
    } else if (x.ts >= tf.coverFrom && x.ts + 60000 <= tf.fetchedAt + 1) {
      const k = cnt(x.ts, x.ts + 60000); x.buys = k[0]; x.sells = k[1]; x.flowSrc = 'trades'; continue;
    }
    x.buys = Math.round((x.buys || 0) / 5); x.sells = Math.round((x.sells || 0) / 5); x.flowSrc = 'scaled';
  }
}

// ── Indicator primitives (recursive / Wilder) ────────────────────────────────
// EMA seeded with the SMA of the first p values (spec MATH-03: [1,2,3], n=3 → seed 2, next price 4 → 3).
// Before p values exist we use the running mean (warm-up) so short histories keep working.
function nsEma(vals, p) {
  const k = 2 / (p + 1), out = [];
  let e = null, cnt = 0, sum = 0;
  for (const v of vals) {
    if (v === null || v === undefined || !isFinite(v)) { out.push(e); continue; }
    if (cnt < p) { cnt++; sum += v; e = sum / cnt; }       // cnt===p → exactly the SMA seed
    else e = v * k + e * (1 - k);
    out.push(e);
  }
  return out;
}
function nsAtr(c, p) {
  const n = c.length, out = new Array(n).fill(null);
  if (n < 2) return out;
  p = Math.min(p, n - 1);
  const tr = c.map((x, i) => i === 0 ? x.high - x.low
    : Math.max(x.high - x.low, Math.abs(x.high - c[i - 1].close), Math.abs(x.low - c[i - 1].close)));
  let a = 0;
  for (let i = 0; i < p; i++) a += tr[i];
  a /= p; out[p - 1] = a;
  for (let i = p; i < n; i++) { a = (a * (p - 1) + tr[i]) / p; out[i] = a; }
  return out;
}
function nsRsi(closes, p) {
  const n = closes.length, out = new Array(n).fill(null);
  if (n < p + 1) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= p; l /= p;
  out[p] = l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (p - 1) + (d > 0 ? d : 0)) / p;
    l = (l * (p - 1) + (d < 0 ? -d : 0)) / p;
    out[i] = l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
  }
  return out;
}
function nsDmi(c, p) {
  const n = c.length;
  const diP = new Array(n).fill(null), diM = new Array(n).fill(null), adx = new Array(n).fill(null);
  if (n < p + 2) return { diP, diM, adx };
  const tr = [], pdm = [], mdm = [];
  for (let i = 1; i < n; i++) {
    const up = c[i].high - c[i - 1].high, dn = c[i - 1].low - c[i].low;
    pdm[i] = (up > dn && up > 0) ? up : 0;
    mdm[i] = (dn > up && dn > 0) ? dn : 0;
    tr[i] = Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
  }
  let trS = 0, pS = 0, mS = 0;
  for (let i = 1; i <= p; i++) { trS += tr[i]; pS += pdm[i]; mS += mdm[i]; }
  const dx = [];
  const setDI = (i) => {
    diP[i] = trS > 0 ? 100 * pS / trS : 0; diM[i] = trS > 0 ? 100 * mS / trS : 0;
    const s = diP[i] + diM[i];
    dx[i] = s > 0 ? 100 * Math.abs(diP[i] - diM[i]) / s : 0;
  };
  setDI(p);
  for (let i = p + 1; i < n; i++) { trS = trS - trS / p + tr[i]; pS = pS - pS / p + pdm[i]; mS = mS - mS / p + mdm[i]; setDI(i); }
  if (n >= 2 * p) {
    let a = 0;
    for (let i = p; i < 2 * p; i++) a += dx[i];
    a /= p; adx[2 * p - 1] = a;
    for (let i = 2 * p; i < n; i++) { a = (a * (p - 1) + dx[i]) / p; adx[i] = a; }
  }
  return { diP, diM, adx };
}
function nsKama(closes, er = 10, fast = 2, slow = 30) {
  const n = closes.length, out = new Array(n).fill(null);
  if (n <= er) return out;
  const fs = 2 / (fast + 1), ss = 2 / (slow + 1);
  out[er - 1] = closes[er - 1];
  for (let i = er; i < n; i++) {
    const change = Math.abs(closes[i] - closes[i - er]);
    let vol = 0;
    for (let j = i - er + 1; j <= i; j++) vol += Math.abs(closes[j] - closes[j - 1]);
    const ef = vol > 0 ? change / vol : 0;
    const sc = Math.pow(ef * (fs - ss) + ss, 2);
    out[i] = out[i - 1] + sc * (closes[i] - out[i - 1]);
  }
  return out;
}
function nsSupertrend(c, mult = 3, per = 10) {                 // dir: 1 up / -1 down; flipIdx = last flip
  const n = c.length, atr = nsAtr(c, per), dir = new Array(n).fill(0);
  let fu = null, fl = null, d = 1, flipIdx = -1;
  for (let i = 0; i < n; i++) {
    if (atr[i] === null) continue;
    const hl2 = (c[i].high + c[i].low) / 2;
    const bu = hl2 + mult * atr[i], bl = hl2 - mult * atr[i];
    if (fu === null) { fu = bu; fl = bl; d = c[i].close >= bl ? 1 : -1; dir[i] = d; continue; }
    const pc = c[i - 1].close;
    const nfu = (bu < fu || pc > fu) ? bu : fu;
    const nfl = (bl > fl || pc < fl) ? bl : fl;
    fu = nfu; fl = nfl;
    let nd = d;
    if (d === 1 && c[i].close < fl) nd = -1;
    else if (d === -1 && c[i].close > fu) nd = 1;
    if (nd !== d) flipIdx = i;
    d = nd; dir[i] = d;
  }
  return { dir, flipIdx };
}
function nsPivots(c, m = 2) {                                   // confirmed swing points only (m candles each side exist)
  const highs = [], lows = [];
  for (let i = m; i < c.length - m; i++) {
    let h = true, l = true;
    for (let j = 1; j <= m; j++) {
      if (!(c[i].high > c[i - j].high && c[i].high >= c[i + j].high)) h = false;
      if (!(c[i].low  < c[i - j].low  && c[i].low  <= c[i + j].low))  l = false;
    }
    if (h) highs.push(i);
    if (l) lows.push(i);
  }
  return { highs, lows };
}
function nsVwap(c, win = 30) {
  let pv = 0, v = 0;
  for (const x of c.slice(-win)) { const tp = (x.high + x.low + x.close) / 3; pv += tp * x.vol; v += x.vol; }
  return v > 0 ? pv / v : null;
}
const nsRocAt = (closes, k, i) => (i - k >= 0 && closes[i - k] > 0 ? 100 * (closes[i] / closes[i - k] - 1) : null);
// EMA ordering key; ties resolved CONSERVATIVELY (longer period ranks higher on a tie)
function nsEmaOrder(a5, a9, a21) {
  const arr = [{ p: 5, v: a5 }, { p: 9, v: a9 }, { p: 21, v: a21 }]
    .sort((x, y) => (y.v - x.v) || (y.p - x.p));
  return arr.map(x => x.p).join('>');
}
// Per-candle flow from transaction COUNTS at candle close (null when too thin to trust)
function nsFlowOf(x) {
  const tot = (x.buys || 0) + (x.sells || 0);
  if (tot < NS_MIN_FLOW) return null;
  return { b: x.buys, s: x.sells, tot, bvi: (x.buys - x.sells) / tot };
}

// ── Shared features (computed once per candle set; used by both TA and EPS) ──
function nsFeatures(c) {
  const n = c.length, closes = c.map(x => x.close), P = closes[n - 1];
  const atrS = nsAtr(c, 14);
  const A = Math.max(atrS[n - 1] || 0, P * 0.002);               // floor: 0.2% of price (quiet candles)
  const atrPct = 100 * A / P;
  const e5 = nsEma(closes, 5), e9 = nsEma(closes, 9), e21 = nsEma(closes, 21);
  const rsiP = n >= 29 ? 14 : 7;
  const rsi = nsRsi(closes, rsiP);
  const m5 = nsEma(closes, 5), m13 = nsEma(closes, 13);
  const macd = closes.map((_, i) => m5[i] - m13[i]);
  const sig = nsEma(macd, 4);
  const hist = macd.map((v, i) => v - sig[i]);
  const dmi = nsDmi(c, n >= 29 ? 14 : 7);
  const kama = nsKama(closes);
  const vwap = nsVwap(c, 30);
  const vols = c.map(x => ((x.buys || 0) + (x.sells || 0) > 0 ? x.vol : 0));   // own snapshots only (same units); seeded OHLCV candles use a different volume unit
  const prior = vols.slice(Math.max(0, n - 11), n - 1).filter(v => v > 0);
  const rvol = (prior.length >= 6 && vols[n - 1] > 0) ? vols[n - 1] / nsMean(prior) : null;
  const flows = c.map(nsFlowOf);
  return { n, closes, P, A, atrPct, e5, e9, e21, rsi, rsiP, hist, dmi, kama, vwap, rvol, flows, flowSrc: c[n - 1].flowSrc || 'rolling',
           pivots: nsPivots(c.slice(-40), 2), pivOffset: Math.max(0, n - 40) };
}

// ── TA 0–100 ─────────────────────────────────────────────────────────────────
function nsScoreTA(c, F, ageMinutes) {
  const n = F.n, P = F.P, A = F.A, atrPct = F.atrPct, cl = F.closes;
  // Direction (20)
  const emaPts = ({ '5>9>21': 8, '9>5>21': 5, '5>21>9': 4, '9>21>5': 2, '21>5>9': 1, '21>9>5': 0 })[nsEmaOrder(F.e5[n - 1], F.e9[n - 1], F.e21[n - 1])] ?? 0;
  const slope = (F.e9[n - 1] - F.e9[n - 4]) / (3 * A);
  const slopePts = 4 * nsN(slope, 0, 0.25);
  const vwapPts = F.vwap ? nsPiece((P - F.vwap) / A, [[-1, 0], [0, 2], [0.5, 4], [2.5, 5], [3, 3], [5, 0]]) : 0;
  const k = F.kama;
  const kamaPts = k[n - 1] !== null && k[n - 4] !== null ? 1.5 * (P > k[n - 1] ? 1 : 0) + 1.5 * (k[n - 1] > k[n - 4] ? 1 : 0) : 0;
  const D = emaPts + slopePts + vwapPts + kamaPts;
  // Momentum (20)
  const z = (kk) => { const r = nsRocAt(cl, kk, n - 1); return r === null ? 0 : r / (atrPct * Math.sqrt(kk)); };
  const rocPts = 7 * (0.40 * nsN(z(3), 0, 1) + 0.35 * nsN(z(5), 0, 1) + 0.25 * nsN(z(10), 0, 1));
  const r3 = nsRocAt(cl, 3, n - 1), r3p = nsRocAt(cl, 3, n - 4);
  const accPts = (r3 !== null && r3p !== null && r3 > 0) ? 5 * nsN((r3 - r3p) / atrPct, 0, 1.5) : 0;
  const rsiNow = F.rsi[n - 1];
  const rsiPts = rsiNow === null ? 0 : nsPiece(rsiNow, [[0, 0], [30, 0], [40, 0.5], [50, 1.5], [60, 3.5], [65, 4], [75, 4], [80, 3], [90, 1], [100, 0]]);
  const h = F.hist[n - 1], hp = F.hist[n - 2];
  const macdPts = h > 0 ? 4 * nsN(h / A, 0, 0.25) * (h > hp ? 1 : 0.5) : 0;
  const M = rocPts + accPts + rsiPts + macdPts;
  // Strength (15) — all conditioned on bullish direction (+DI > −DI / net rise)
  const diP = F.dmi.diP[n - 1], diM = F.dmi.diM[n - 1], adx = F.dmi.adx[n - 1];
  const bull = diP !== null && diP > diM;
  const adxPts = (adx !== null && bull) ? nsPiece(adx, [[15, 0], [20, 1], [25, 2.5], [35, 4], [45, 5], [300, 5]]) : 0;
  const dmiPts = (diP !== null && diP + diM > 0) ? 5 * nsN((diP - diM) / (diP + diM), 0, 0.6) : 0;
  let kerPts = 0;
  if (n > 10) {
    const net = cl[n - 1] - cl[n - 11]; let sa = 0;
    for (let i = n - 10; i < n; i++) sa += Math.abs(cl[i] - cl[i - 1]);
    if (net > 0 && sa > 0) kerPts = 5 * nsN(net / sa, 0.2, 0.7);
  }
  const S = adxPts + dmiPts + kerPts;
  // Buying pressure (25) — transaction counts only
  const fl = F.flows;
  const last3 = fl.slice(-3).filter(Boolean);
  const bviPts = last3.length ? 8 * Math.max(0, nsMean(last3.map(f => f.bvi))) : 0;
  const w8 = fl.slice(-8).filter(Boolean);
  let cvdPts = 0;
  if (w8.length >= 3) {
    const m = nsMean(w8.map(f => f.b - f.s)) / nsMean(w8.map(f => f.tot));
    const w5 = fl.slice(-5).filter(Boolean);
    const persist = w5.length ? w5.filter(f => f.b > f.s).length / w5.length : 0;
    cvdPts = 7 * (0.6 * nsN(m, 0, 0.4) + 0.4 * persist);
  }
  let bAccPts = 0;
  const fNow = fl[n - 1], fPrev = fl[n - 4];
  if (fNow && fPrev) bAccPts = 5 * nsN(((fNow.b - fPrev.b) / Math.max(fPrev.b, 1)) - ((fNow.s - fPrev.s) / Math.max(fPrev.s, 1)), 0, 0.5);
  const B = bviPts + cvdPts + bAccPts;                            // unique buyers (5) unavailable → 0
  // Sustainability (20) — structure by split windows (a clean trend has no confirmed pivots to count)
  let structPts = 0;
  if (n >= 12) {
    const a = c.slice(n - 12, n - 6), b = c.slice(n - 6);
    const hh = Math.max(...b.map(x => x.high)) > Math.max(...a.map(x => x.high));
    const hl = Math.min(...b.map(x => x.low))  > Math.min(...a.map(x => x.low));
    structPts = 3.5 * (hh ? 1 : 0) + 3.5 * (hl ? 1 : 0);
  }
  const rv = F.rvol;
  const rvolPts = rv === null ? 0 : rv < 0.5 ? 0 : rv < 1 ? 1 : rv < 2 ? 3 : rv <= 4 ? 4 : 2;
  const liqNow = c[n - 1].liq;
  const liqOld = c.slice(Math.max(0, n - 11), n - 1).map(x => x.liq).filter(v => v > 0)[0] || 0;
  const minLiq = ageMinutes < 60 ? 15000 : ageMinutes < 1440 ? 25000 : ageMinutes < 4320 ? 30000 : 50000;
  const liqPts = (liqNow > 0 ? (liqOld > 0 && liqNow >= liqOld * 0.98 ? 2 : 0) + (liqNow >= minLiq ? 2 : 0) : 0);
  const persPts = 5 * (c.slice(-5).filter((x, i, a) => x.close > F.e9[n - a.length + i]).length / 5);
  const T = structPts + rvolPts + liqPts + persPts;
  const total = D + M + S + B + T;
  const r1 = (x) => Math.round(x * 10) / 10;
  return { ta: r1(total), cats: { D: r1(D), M: r1(M), S: r1(S), B: r1(B), T: r1(T) },
           parts: { ema: r1(emaPts), slope: r1(slopePts), vwap: r1(vwapPts), kama: r1(kamaPts), roc: r1(rocPts), acc: r1(accPts),
                    rsi: r1(rsiPts), macd: r1(macdPts), adx: r1(adxPts), dmi: r1(dmiPts), ker: r1(kerPts), bvi: r1(bviPts),
                    cvd: r1(cvdPts), bacc: r1(bAccPts), struct: r1(structPts), rvol: r1(rvolPts), liq: r1(liqPts), pers: r1(persPts) } };
}

// ── EPS raw 0–100 ────────────────────────────────────────────────────────────
function nsScoreEPS(c, F) {
  const n = F.n, P = F.P, A = F.A, atrPct = F.atrPct, cl = F.closes, fl = F.flows;
  const rsiV = F.rsi;
  const lastRsi = rsiV[n - 1];
  // Exhaustion (15)
  let exRsi = 0, exStoch = 0;
  if (lastRsi !== null) {
    const H = Math.max(...rsiV.slice(-10).filter(v => v !== null));
    exRsi = 4 * nsN(H, 65, 85) * nsN(H - lastRsi, 2, 15);
    const rs = rsiV.filter(v => v !== null);
    const sw = Math.min(14, rs.length - 4);
    if (sw >= 6) {
      const raw = [];
      for (let i = sw - 1; i < rs.length; i++) {
        const w = rs.slice(i - sw + 1, i + 1), lo = Math.min(...w), hi = Math.max(...w);
        raw.push(hi > lo ? 100 * (rs[i] - lo) / (hi - lo) : 50);
      }
      const sma3 = (a) => a.map((_, i) => (i < 2 ? null : (a[i] + a[i - 1] + a[i - 2]) / 3));
      const K = sma3(raw), Kc = K.filter(v => v !== null), D = sma3(Kc), Dc = D.filter(v => v !== null);
      if (Dc.length >= 2) {
        const Kpeak = Math.max(...Kc.slice(-5));
        exStoch = 3 * nsN(Kpeak, 70, 95) * nsN(Dc[Dc.length - 1] - Kc[Kc.length - 1], 0, 25);
      }
    }
  }
  const xv = F.vwap ? (P - F.vwap) / A : 0;
  const exVwap = xv <= 0 ? 0 : xv >= 6 ? 4 : nsPiece(xv, [[0, 0], [1, 0], [2, 0.5], [3, 1.5], [4, 2.5], [5, 3.5], [6, 4]]);
  let exClimax = 0;
  if (n >= 3 && F.rvol !== null) {
    const k = c[n - 2], rng = k.high - k.low;
    if (rng > 0) exClimax = 4 * nsN(F.rvol, 2, 6) * nsN((k.high - Math.max(k.open, k.close)) / rng, 0.2, 0.7);
  }
  const EX = exRsi + exStoch + exVwap + exClimax;
  // Momentum decay (20)
  const G = F.e9[n - 1] > F.e21[n - 1] ? 1 : 0;                   // still-bullish context gate for the ADX term
  const r5 = nsRocAt(cl, 5, n - 1), r5p = nsRocAt(cl, 5, n - 4);
  const mdRoc = (r5 !== null && r5p !== null) ? 6 * nsN((r5p - r5) / atrPct, 0, 3) : 0;
  const mdMacd = n >= 5 ? 5 * nsN((F.hist[n - 4] - F.hist[n - 1]) / A, 0, 0.5) : 0;
  const mdRsi = (rsiV[n - 4] !== null && lastRsi !== null) ? 4 * nsN((rsiV[n - 4] - lastRsi) / 3, 0, 4) : 0;
  const sNow = (F.e9[n - 1] - F.e9[n - 4]) / (3 * A), sPrev = n >= 8 ? (F.e9[n - 4] - F.e9[n - 7]) / (3 * A) : sNow;
  const mdSlope = 3 * nsN(sPrev - sNow, 0, 0.5);
  const adxN = F.dmi.adx[n - 1], adxP = F.dmi.adx[n - 4];
  const mdAdx = (adxN !== null && adxP !== null) ? 2 * nsN(adxP - adxN, 0, 10) * G : 0;
  const MD = mdRoc + mdMacd + mdRsi + mdSlope + mdAdx;
  // Selling pressure (25) — transaction counts only
  const fN = fl[n - 1];
  const spSvi = fN ? 7 * nsN((fN.s - fN.b) / fN.tot, 0, 0.6) : 0;
  const w10 = fl.slice(-10).filter(Boolean);
  const spCvd = w10.length >= 4 ? 6 * nsN(nsMean(w10.map(f => f.s - f.b)) / nsMean(w10.map(f => f.tot)), 0, 0.5) : 0;
  const fP = fl[n - 2];
  const spAcc = (fN && fP) ? 4 * nsN(((fN.s - fP.s) / Math.max(fP.s, 1)) - ((fN.b - fP.b) / Math.max(fP.b, 1)), 0, 0.2) : 0;
  const liqs = c.slice(-10).map(x => x.liq).filter(v => v > 0);
  const Lnow = c[n - 1].liq, Lref = liqs.length ? Math.max(...liqs) : 0;
  const spLiq = (Lnow > 0 && Lref > 0) ? 4 * nsN((Lref - Lnow) / Lref, 0.02, 0.15) : 0;
  const SP = spSvi + spCvd + spAcc + spLiq;                       // whale sales (4) unavailable → 0
  // Bearish divergence (15) — last two CONFIRMED swing highs, price higher / indicator lower
  let dvg = 0;
  const hs = F.pivots.highs.map(i => i + F.pivOffset);
  if (hs.length >= 2) {
    const i1 = hs[hs.length - 2], i2 = hs[hs.length - 1];
    if (i2 >= n - 16 && c[i2].high > c[i1].high) {
      const Zp = nsN((c[i2].high - c[i1].high) / A, 0, 2);
      const cum = []; let acc = 0;
      for (let i = 0; i < n; i++) { if (fl[i]) acc += fl[i].b - fl[i].s; cum.push(acc); }
      const totMean = nsMean(fl.filter(Boolean).map(f => f.tot));
      const zi = (w, a, b, scale) => (a !== null && b !== null && scale > 0) ? w * Zp * nsN((a - b) / scale, 0, 1) : 0;
      dvg += totMean > 0 ? zi(6, cum[i1], cum[i2], totMean * 3) : 0;
      dvg += zi(4, rsiV[i1], rsiV[i2], 15);
      dvg += zi(3, nsRocAt(cl, 5, i1), nsRocAt(cl, 5, i2), atrPct * 2);
      dvg += zi(2, F.hist[i1], F.hist[i2], A * 0.3);
    }
  }
  // Reversal confirmation (25)
  const sl = c.slice(-30), pv = nsPivots(sl, 2);
  const xPiv = pv.lows.length ? (sl[pv.lows[pv.lows.length - 1]].low - P) / A : -1;      // below last confirmed swing low
  const xWin = n >= 12 ? (Math.min(...c.slice(n - 12, n - 5).map(x => x.low)) - P) / A : -1;  // below the support of the prior candles
  const rvStruct = 9 * nsN(Math.max(xPiv, xWin), 0, 2);
  const rvVwap = F.vwap ? 4 * nsN((F.vwap - P) / A, 0, 2) : 0;
  const diP = F.dmi.diP[n - 1], diM = F.dmi.diM[n - 1];
  const rvDmi = (diP !== null && diP + diM > 0) ? 4 * nsN((diM - diP) / (diP + diM), 0, 0.6) : 0;
  const rvEma = ({ '5>9>21': 0, '9>5>21': 1, '5>21>9': 1, '9>21>5': 3, '21>5>9': 4, '21>9>5': 5 })[nsEmaOrder(F.e5[n - 1], F.e9[n - 1], F.e21[n - 1])] ?? 0;
  const st = nsSupertrend(c);
  const rvSt = st.dir[n - 1] === -1 ? (st.flipIdx >= n - 4 ? 3 : 1.5) : 0;
  const RV = rvStruct + rvVwap + rvDmi + rvEma + rvSt;
  const raw = EX + MD + SP + dvg + RV;
  const r1 = (x) => Math.round(x * 10) / 10;
  return { raw: r1(raw), cats: { EX: r1(EX), MD: r1(MD), SP: r1(SP), DV: r1(dvg), RV: r1(RV) } };
}

// ── EPS stage with asymmetric smoothing + hysteresis (state per coin / per position) ──
const nsEpsState = new Map();   // key → { smoothed, stage, t }
const nsEpsCache = new Map();   // key → { stage, t }  (4 s)
const nsEpsDetail = new Map();  // key → last detail (for /epsdebug)
function nsUpStage(x) { let s = 0; for (const b of NS_UP) if (x >= b) s++; return s; }
function nsEpsStep(key, raw, now) {
  let st = nsEpsState.get(key);
  if (!st) {
    st = { smoothed: raw, stage: nsUpStage(raw), t: now };
    if (key.startsWith('p:') && st.stage === 5) st.latched = true;
    nsEpsState.set(key, st);
    if (nsEpsState.size > 600) for (const [k, v] of nsEpsState) if (now - v.t > 30 * 60 * 1000) nsEpsState.delete(k);
    return st;
  }
  const dt = now - st.t;
  if (dt < 1000) return st;
  const aEq = raw > st.smoothed ? 0.60 : 0.25;                    // spec: at equal intervals (here 5 s)
  const alpha = 1 - Math.pow(1 - aEq, dt / 5000);
  st.smoothed = alpha * raw + (1 - alpha) * st.smoothed;
  st.t = now;
  const up = nsUpStage(st.smoothed);
  if (up > st.stage) st.stage = up;
  else while (st.stage > 0 && st.smoothed < NS_DOWN[st.stage]) st.stage--;
  // Spec EPS-04: stage 5 on an open position is a latch — a later score fall cannot cancel it.
  if (key.startsWith('p:')) { if (st.latched) st.stage = 5; else if (st.stage === 5) st.latched = true; }
  return st;
}

// ── Public entry points ──────────────────────────────────────────────────────
// TA: same return shape as the old computeTATrendScore so every consumer keeps working.
//   totalScore = round(internal/10) (0–10 operational); taInternal keeps the 0–100 value.
function computeTATrendScoreNew(addr, ageMinutes) {
  const FAIL = (reason, extra = {}) => ({ directionScore: 0, strengthScore: 0, totalScore: 0, canEnter: false,
    entryMode: reason, atr: null, details: { reason }, taInternal: 0, scoreModel: 'new', ...extra });
  _phScored.set(addr, Date.now());
  const c = nsBuildCandles(addr, getCandleMs(ageMinutes));
  if (c.length < NS_MIN_CANDLES_TA) return FAIL('noHistory', { details: { reason: `noHistory ${c.length}/${NS_MIN_CANDLES_TA}`, candles: c.length } });
  const F = nsFeatures(c);
  const t = nsScoreTA(c, F, ageMinutes);
  const canEnter = t.ta >= NS_TA_ENTRY_MIN;
  return { directionScore: t.cats.D, strengthScore: t.cats.S, totalScore: Math.round(t.ta / 10), canEnter,
           entryMode: canEnter ? 'new' : 'belowMin', atr: F.A, taInternal: t.ta, taCats: t.cats, scoreModel: 'new',
           details: { candles: c.length, parts: t.parts, cats: t.cats, ta: t.ta, flow: F.flowSrc }, ctx: nsEntryCtx(addr, F) };
}
// Dec-16 diagnostics: what the coin was doing BEFORE the entry (price run-up over 15/30/60 min, distance above VWAP / EMA21, ATR%).
function nsEntryCtx(addr, F) {
  try {
    const h = priceHistory.get(addr) || [], now = Date.now(), P = F.P;
    const back = (m) => { const t = now - m * 60000; for (let i = h.length - 1; i >= 0; i--) if (h[i].ts <= t) return h[i].price > 0 ? Math.round((100 * (P / h[i].price - 1)) * 10) / 10 : null; return null; };
    const r1 = (x) => (x === null || x === undefined || !isFinite(x)) ? null : Math.round(x * 10) / 10;
    return { chg15: back(15), chg30: back(30), chg60: back(60), vwapD: F.vwap ? r1(100 * (P / F.vwap - 1)) : null, ema21D: F.e21?.[F.n - 1] ? r1(100 * (P / F.e21[F.n - 1] - 1)) : null, atrPct: r1(F.atrPct), belowHigh: h.length ? r1(100 * (P / Math.max(...h.slice(-1500).map(x => x.price)) - 1)) : null };
  } catch (_e) { return null; }
}
let _lastEpsModel = 'old';
// Returns stage 0–5, or null when there is too little data (caller falls back to the old EPS).
function computeExitPressureScoreNew(pos) {
  const addr = pos.addr || pos.address;
  if (!addr) return null;
  const key = pos.id ? 'p:' + pos.id : 'c:' + addr;
  const now = Date.now();
  const cached = nsEpsCache.get(key);
  if (cached && now - cached.t < 4000) return cached.stage;
  let age = pos.ageMinutes || 0;
  if (pos.enteredAt) age += (now - new Date(pos.enteredAt).getTime()) / 60000;
  const c = nsBuildCandles(addr, getCandleMs(age));
  if (c.length < NS_MIN_CANDLES_EPS) return null;
  const F = nsFeatures(c);
  const e = nsScoreEPS(c, F);
  const st = nsEpsStep(key, e.raw, now);
  nsEpsCache.set(key, { stage: st.stage, t: now });
  nsEpsDetail.set(key, { raw: e.raw, smoothed: Math.round(st.smoothed * 10) / 10, stage: st.stage, cats: e.cats, n: c.length, t: now });
  if (nsEpsCache.size > 800) for (const [k, v] of nsEpsCache) if (now - v.t > 600000) { nsEpsCache.delete(k); nsEpsDetail.delete(k); }
  return st.stage;
}
function nsForgetPosition(id) { nsEpsState.delete('p:' + id); nsEpsCache.delete('p:' + id); nsEpsDetail.delete('p:' + id); try { pureDynState.delete(id); } catch (_e) {} }

// ═══════════════════════════════════════════════════════════════════════════════
// PURE MODE (Dec-14) — the new spec's entry, re-entry and stop, with NO old decision layers.
// Switch: /purenew on|off|status. Positions opened in pure mode carry pos.pure=true and are managed ONLY by:
//   • rug detection, liquidity/graduation/expiry/daily-limit exits (unchanged safety nets)
//   • EPS stage 5 forced exit (spec EPS-04 latch)
//   • the spec's DYNAMIC4 stop (initial stop = the bot's existing ATR stop at entry, then ratchet only)
// Everything else in the old exit stack (trails, TP1/TP2, withdrawals, range/exhaustion exits, old EPS ladder,
// old 15-min / 6-hour re-entry blocks, HH/LH momentum re-entry, pullback watchlist) is bypassed for these trades.
// Spec items with no data/definition here are SKIPPED and logged: confidence score, duration & cumulative-pressure
// terms of the stop (q=c=0), dollar CVD, unique buyers.
// ═══════════════════════════════════════════════════════════════════════════════
let pureModeEnabled = true;
const PURE = {
  // Dec-15 (Manny): first entries are scored from the MINIMUM FLOOR — no separate TA bar. TA_MIN = D+M+S+B+T floors; Dec-16 (Manny) floors lowered to 6/6/4/8/6 = 30, so the five category floors decide.
  // Every trade is tagged with its entry TA band (30–39 / 40–49 / 50–59 / 60–69 / 70+) so the spec bar (70) can be judged separately. Re-entry keeps TA >= 70 (RE_TA_MIN).
  TA_MIN: 30, RE_TA_MIN: 70, FLOORS: { D: 6, M: 6, S: 4, B: 8, T: 6 }, EPS_MAX_STAGE: 1, EPS_RAW_MAX: 20,
  STOP: { mult: [4, 3.5, 3, 2, 1], floors: [8, 6, 4, 2.5, 1], caps: [25, 20, 15, 10, 5], w: { v: 0.5, a: 0.75, q: 0.5, c: 0.25 }, VEL: 8, ACC: 3 },
  // Registry DYNAMICS.* — computed from the EPS score (smoothed), NOT from price. BAR_MS = one execution bar (my gap-fill: 5 s, the same
  // step the EPS smoothing already assumes). VLAG/ALAG = DYNAMICS.VELOCITY.LAG / ACCELERATION.LAG; DUR = DYNAMICS.DURATION.BARS per stage;
  // CPE_* = DYNAMICS.CPE.BASELINE / TAU (seconds) / SCALE.
  DYN: { BAR_MS: 5000, VLAG: 3, ALAG: 3, DUR: [0, 12, 8, 5, 2, 0], CPE_BASE: 20, CPE_TAU: 10, CPE_SCALE: 40 },
  RQS_MIN: 75, COOLDOWN_BARS: 3, CONFIRM_BARS: 3, ACC_MAX: 0.5,
  WHIP2: { ta: 80, rqs: 85 }, WHIP3_SUSPEND: 3, MAX_WATCH: 30,   // no expiry on the re-entry watch (Dec-14); the cap only protects the API budget
  SIZE: { MIN_PCT: 1, MAX_PCT: 2 },
  PAPER_BALANCE: 5000, DAILY_BASE_ENTRIES: 30,   // daily loss limit base = total size of the first 30 entries of the day (Manny, Dec-14)
  // Spec qualification profile (paper mode). Spec: "no production threshold selected" — RELAXED chosen by me (gap-fill, see DECISIONS.md).
  PROFILE: { name: 'relaxed', LIQ_BY_AGE_MIN: [[60, 10000], [1440, 15000], [4320, 20000], [Infinity, 30000]], RT_COST_MAX_PCT: 5, FRESH_MS: 10000 },                              // position = 1–2% of pool liquidity at entry (Dec-14 decision; formula in DECISIONS.md)
};
const pureEntrySnap = new Map();     // addr → { ta, cats, eps, epsRaw, rqs?, reentry?, t } consumed when the position doc is built
const pureReentryWatch = new Map();  // addr → watch state (see pureRegisterExit)
const pureLossStreak = new Map();    // addr → { n, day }
const pureSuspended = new Map();     // addr → day string (3 losing cycles → no more re-entries that day)
// Dec-15 diagnostics (no rule): how each category floor does ON ITS OWN, so the order of checks does not hide the binding one.
const pureDiag = { n: 0, pass: { D: 0, M: 0, S: 0, B: 0, T: 0 }, all5: 0, sum: { D: 0, M: 0, S: 0, B: 0, T: 0 }, bHist: [0, 0, 0, 0, 0, 0], bParts: { bvi: 0, cvd: 0, bacc: 0 }, bMax: 0, mParts: { roc: 0, acc: 0, rsi: 0, macd: 0 }, top: new Map() };
// Dec-16: floor results BY TA BAND — shows why coins scoring 40–60 never enter (which floor stops them, and how many are one floor short).
const pureBandDiag = {};
for (const b of ['<30', '30-39', '40-49', '50-59', '60-69', '70+']) pureBandDiag[b] = { n: 0, pass: { D: 0, M: 0, S: 0, B: 0, T: 0 }, all5: 0, fails: [0, 0, 0, 0, 0, 0], only: { D: 0, M: 0, S: 0, B: 0, T: 0 }, miss: { D: 0, M: 0, S: 0, B: 0, T: 0 }, whatIfB: { 0: 0, 2: 0, 4: 0, 5: 0, 6: 0, 8: 0 } };
function pureBandRecord(ta, c) {
  const t = ta.taInternal || 0, bk = t < 30 ? '<30' : t < 40 ? '30-39' : t < 50 ? '40-49' : t < 60 ? '50-59' : t < 70 ? '60-69' : '70+', b = pureBandDiag[bk];
  b.n++;
  const failed = [];
  for (const k of ['D', 'M', 'S', 'B', 'T']) { if ((c[k] || 0) >= PURE.FLOORS[k]) b.pass[k]++; else { failed.push(k); b.miss[k] += PURE.FLOORS[k] - (c[k] || 0); } }
  b.fails[failed.length]++;
  if (!failed.length) b.all5++;
  // what-if: would this coin pass all five if the B floor were lower? (other four floors must pass as they are)
  if (!failed.some(k => k !== 'B')) for (const x of Object.keys(b.whatIfB)) if ((c.B || 0) >= +x) b.whatIfB[x]++;
  if (failed.length === 1) b.only[failed[0]]++;
}
function pureDiagRecord(addr, ta) {
  try {
    const c = ta.taCats || {}, p = ta.details?.parts || {};
    if (c.D === undefined) return;
    pureBandRecord(ta, c);
    const d = pureDiag; d.n++;
    for (const k of ['D', 'M', 'S', 'B', 'T']) { d.sum[k] += c[k] || 0; if ((c[k] || 0) >= PURE.FLOORS[k]) d.pass[k]++; }
    if (['D', 'M', 'S', 'B', 'T'].every(k => (c[k] || 0) >= PURE.FLOORS[k])) d.all5++;
    d.bHist[Math.min(5, Math.floor((c.B || 0) / 2.5))]++;        // 0–2.5, 2.5–5, 5–7.5, 7.5–10, 10–12.5, 12.5+
    for (const k of ['bvi', 'cvd', 'bacc']) d.bParts[k] += p[k] || 0;
    for (const k of ['roc', 'acc', 'rsi', 'macd']) d.mParts[k] += p[k] || 0;
    if ((c.B || 0) > d.bMax) d.bMax = c.B;
    const prev = d.top.get(addr); if (!prev || (c.B || 0) > prev.B) { d.top.set(addr, { B: c.B || 0, ta: ta.taInternal, M: c.M || 0 }); if (d.top.size > 300) d.top.delete(d.top.keys().next().value); }
  } catch (_e) {}
}
const pureStats = { bands: {}, since: Date.now(), entryChecked: 0, entryPassed: 0, entryRejects: {}, reWatched: 0, reEntered: 0, reExpired: 0,
                    reRejects: {}, reSuspended: 0, lastRqs: [], peakOpen: 0, opened: 0, postRejects: {}, reDead: 0 };
const pureDay = () => new Date().toISOString().slice(0, 10);
const pureMinLiq = (ageMin) => { for (const [lim, v] of PURE.PROFILE.LIQ_BY_AGE_MIN) if (ageMin < lim) return v; return 30000; };
function pureIsPaper() { return ((_tradingCfg && _tradingCfg.tradingMode) || 'paper') !== 'real' && !(diagnosticMode && diagnosticReal); }
// Estimated round-trip cost (%) at the intended size, from the same fee + impact model the paper fills use.
function pureRoundTripPct(size, liq) { const b = simulateFillPrice(1, size, liq, true), sl = simulateFillPrice(1, size, liq, false); return 100 * (1 - sl / b); }
// Fresh pair data right before an entry (spec: stale data blocks entry). Returns { price, liq, mcap, m5Ch } or null.
async function pureFreshPair(coin) {
  try {
    const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${coin.addr}`);
    const d = JSON.parse(r.body);
    const pairs = (d.pairs || []).filter(p => p.chainId === (coin.chain || 'solana'));
    if (!pairs.length) return null;
    const same = coin.pairAddress ? pairs.find(p => p.pairAddress === coin.pairAddress) : null;
    pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
    const pr = same || pairs[0];
    const price = parseFloat(pr.priceUsd || 0);
    if (!(price > 0)) return null;
    return { price, liq: pr.liquidity?.usd || 0, mcap: pr.fdv || pr.marketCap || coin.mcap || 0, m5Ch: parseFloat(pr.priceChange?.m5 || 0), pairAddress: pr.pairAddress };
  } catch (e) { return null; }
}
const pureRej = (obj, k) => { obj[k] = (obj[k] || 0) + 1; };
// Position size % of pool liquidity: 1% + 1% x average of (direction, momentum, trend-strength) each scaled floor→maximum (all three 20-pt categories).
// Gap-fill by decision of Manny (Dec-14): the spec gives no sizing formula. Result is always 1–2%.
function pureSizePct(cats) {
  const f = (k) => nsClip(((cats?.[k] ?? PURE.FLOORS[k]) - PURE.FLOORS[k]) / (20 - PURE.FLOORS[k]), 0, 1);
  const q = (f('D') + f('M') + f('T')) / 3;
  return PURE.SIZE.MIN_PCT + (PURE.SIZE.MAX_PCT - PURE.SIZE.MIN_PCT) * q;
}

// Entry evaluation shared by scan entries and re-entries. minTa lets whipsaw rules raise the bar.
function pureEvalEntry(addr, ageMinutes, minTa = PURE.TA_MIN, quiet = false) {
  const ta = computeTATrendScoreNew(addr, ageMinutes);
  if (!ta || (ta.details?.reason || '').startsWith('noHistory')) return { ok: false, why: 'nodata' };
  if (!quiet) pureDiagRecord(addr, ta);
  if (ta.taInternal < minTa) return { ok: false, why: 'ta', ta: ta.taInternal };
  const cats = ta.taCats || {};
  for (const k of Object.keys(PURE.FLOORS)) {
    if (!(cats[k] >= PURE.FLOORS[k])) return { ok: false, why: 'floor_' + k, ta: ta.taInternal, cats };
  }
  const stage = computeExitPressureScoreNew({ address: addr, ageMinutes });
  if (stage === null || stage === undefined) return { ok: false, why: 'nodata_eps', ta: ta.taInternal, cats };
  const raw = nsEpsDetail.get('c:' + addr)?.smoothed ?? null;
  if (stage > PURE.EPS_MAX_STAGE || (raw !== null && raw >= PURE.EPS_RAW_MAX)) return { ok: false, why: 'eps', ta: ta.taInternal, cats, eps: stage, epsRaw: raw };
  coinSwingState.set(addr, { ...ta, updatedAt: Date.now() });   // entry code reads ATR / model from here
  return { ok: true, ta: ta.taInternal, cats, parts: ta.details?.parts || null, eps: stage, epsRaw: raw, ctx: ta.ctx || null, flow: ta.details?.flow || 'rolling' };
}

// ── Stop dynamics from the EPS score (registry DYNAMICS.*). One state per open position, fed by the smoothed EPS each monitor tick. ──
// Bars are PURE.DYN.BAR_MS long. Series holds the smoothed EPS sampled once per bar.
// Dec-16 diagnostics: per-trade EPS path (sampled ≤ every 30 s and on stage change) + stop trigger / seen price / fill price.
const pureDbg = new Map();   // pos.id → { samples: [[sec, stage, smoothed, gain%]], trigger, tick, fill, t0, last, lastStage }
const pureDbgGet = (id) => { let g = pureDbg.get(id); if (!g) { g = { samples: [], trigger: null, tick: null, fill: null, t0: Date.now(), last: 0, lastStage: null }; pureDbg.set(id, g); } return g; };
function pureDbgSample(pos, stage, sm, price, det) {
  const g = pureDbgGet(pos.id), now = Date.now();
  if (now - g.last < 10000 && stage === g.lastStage) return;   // every 10 s, and on every stage change
  g.last = now; g.lastStage = stage;
  const c = det?.cats || {};
  g.samples.push([Math.round((now - g.t0) / 1000), stage, sm === null || sm === undefined ? null : Math.round(sm * 10) / 10, Math.round(1000 * (price / pos.entryPrice - 1)) / 10,
                  det?.raw ?? null, c.EX ?? null, c.MD ?? null, c.SP ?? null, c.DV ?? null, c.RV ?? null]);
  if (g.samples.length > 90) g.samples.splice(1, 1);
}
const pureDbgPath = (id) => { const g = pureDbg.get(id); if (!g || !g.samples.length) return 'n/a'; return g.samples.slice(-8).map(x => `${x[0]}s:s${x[1]}${x[2] !== null ? '/' + x[2] : ''}(${x[3] >= 0 ? '+' : ''}${x[3]}%)`).join(' → '); };
const pureDbgTake = (id) => { const g = pureDbg.get(id); pureDbg.delete(id); return g ? { epsTrace: g.samples, stopTrigger: g.trigger, exitTickPrice: g.tick, exitFill: g.fill, prevPrice: g.prevPrice ?? null, prevAgeSec: g.prevAgeSec ?? null } : null; };
// Dec-17 (Manny): did the trades that ended in a loss first go into profit? Highest / lowest price seen after entry, for EVERY position (pure and old).
const posPeakTrack = new Map();   // pos.id → { hi, lo, tHi, t0 }
function posPeakSample(pos, price) {
  if (!(price > 0) || !(pos.entryPrice > 0)) return;
  let k = posPeakTrack.get(pos.id);
  if (!k) { const t0 = pos.enteredAt ? new Date(pos.enteredAt).getTime() : Date.now(); k = { hi: Math.max(pos.entryPrice, pos.pureH || 0, pos.peakPrice || 0), lo: pos.entryPrice, tHi: Date.now(), t0 }; posPeakTrack.set(pos.id, k); }
  const _now = Date.now();
  k.prevP = k.lastP ?? null; k.prevT = k.lastT ?? null;                       // the reading BEFORE this one (for the stop message)
  if (k.lastT) { const gap = _now - k.lastT; k.maxGap = Math.max(k.maxGap || 0, gap); }
  k.lastP = price; k.lastT = _now; k.n = (k.n || 0) + 1;
  if (price > k.hi) { k.hi = price; k.tHi = _now; }
  if (price < k.lo) k.lo = price;
}
function posPeakTake(pos) {
  const k = posPeakTrack.get(pos.id); posPeakTrack.delete(pos.id);
  if (!k || !(pos.entryPrice > 0)) return null;
  const r1 = (x) => Math.round(x * 10) / 10;
  return { peakGainPct: r1(100 * (k.hi / pos.entryPrice - 1)), lowGainPct: r1(100 * (k.lo / pos.entryPrice - 1)), minsToPeak: r1((k.tHi - k.t0) / 60000), heldMins: r1((Date.now() - k.t0) / 60000), ticks: k.n || 0, maxTickGapSec: r1((k.maxGap || 0) / 1000) };
}
const pureDynState = new Map();   // pos.id → { bars: [smoothed...], lastBar, stage, stageSince, cpe, lastT }
function pureDynUpdate(id, smoothed, stage, now) {
  const D = PURE.DYN;
  let st = pureDynState.get(id);
  if (!st) { st = { bars: [], lastBar: null, stage, stageSince: now, cpe: 0, lastT: now }; pureDynState.set(id, st); }
  if (stage !== st.stage) { st.stage = stage; st.stageSince = now; }
  // cumulative pressure: decayed integral of max(EPS - baseline, 0), seconds
  const dt = Math.max(0, (now - st.lastT) / 1000);
  if (dt > 0) {
    const ex = Math.max(smoothed - D.CPE_BASE, 0);
    const decay = Math.exp(-dt / D.CPE_TAU);
    st.cpe = st.cpe * decay + ex * D.CPE_TAU * (1 - decay);   // exact integral of the decayed accumulator for a constant excess over dt
    st.lastT = now;
  }
  const bar = Math.floor(now / D.BAR_MS);
  if (st.lastBar === null || bar > st.lastBar) {
    // fill skipped bars with the previous value so the series stays equally spaced
    const prev = st.bars.length ? st.bars[st.bars.length - 1] : smoothed;
    if (st.lastBar !== null) for (let b = st.lastBar + 1; b < bar && st.bars.length < 200; b++) st.bars.push(prev);
    st.bars.push(smoothed); st.lastBar = bar;
    if (st.bars.length > 60) st.bars.shift();
  } else st.bars[st.bars.length - 1] = smoothed;           // same bar: keep the latest value
  return st;
}
// v, a, q, c in 0..1 (adverse = EPS rising). Unavailable history → 0 (no extra tightening).
function pureDynTerms(id, stage) {
  const D = PURE.DYN, S = PURE.STOP, st = pureDynState.get(id);
  if (!st) return { v: 0, a: 0, q: 0, c: 0, V: null, A: null };
  const b = st.bars, n = b.length;
  const Vat = (i) => (i - D.VLAG >= 0 ? (b[i] - b[i - D.VLAG]) / D.VLAG : null);          // points per bar
  const V = n - 1 >= D.VLAG ? Vat(n - 1) : null;
  const Vp = n - 1 - D.ALAG >= D.VLAG ? Vat(n - 1 - D.ALAG) : null;
  const A = V !== null && Vp !== null ? (V - Vp) / D.ALAG : null;                         // points per bar²
  const v = V === null ? 0 : nsN(Math.max(V, 0), 0, S.VEL);
  const a = A === null ? 0 : nsN(Math.max(A, 0), 0, S.ACC);
  const dur = D.DUR[Math.max(0, Math.min(5, stage))] || 0;
  const barsIn = (Date.now() - st.stageSince) / D.BAR_MS;
  const q = dur > 0 ? Math.min(1, barsIn / dur) : 0;
  const c = Math.min(1, st.cpe / (D.CPE_SCALE * D.CPE_TAU));
  return { v, a, q, c, V, A, barsIn };
}

// Spec DYNAMIC4 stop. Returns { stop, d, F, atrPct, H, stage, ...terms } or null (too little data).
function pureStopCalc(pos, price, stage) {
  const S = PURE.STOP;
  const stg = Math.max(0, Math.min(4, stage | 0));
  let age = pos.ageMinutes || 0;
  if (pos.enteredAt) age += (Date.now() - new Date(pos.enteredAt).getTime()) / 60000;
  _phScored.set(pos.address, Date.now());
  const c = nsBuildCandles(pos.address, getCandleMs(age));
  if (c.length < 8) return null;
  const F0 = nsFeatures(c);
  const atrPct = F0.atrPct;
  const T = pureDynTerms(pos.id, stg);
  const F = 1 + S.w.v * T.v + S.w.a * T.a + S.w.q * T.q + S.w.c * T.c;   // F = 1 + .5v + .75a + .5q + .25c
  const L = S.floors[stg], U = S.caps[stg];
  const dbase = Math.min(U, Math.max(L, atrPct * S.mult[stg]));
  const d = Math.max(L, dbase / F);
  const H = Math.max(pos.pureH || pos.entryPrice, pos.peakPrice || 0, price);
  const cand = H * (1 - d / 100);
  const initial = pos.sl || 0;
  const stop = Math.max(pos.currentSL || 0, initial, cand);   // ratchet: never loosens
  return { stop, cand, d, F, atrPct, H, stage: stg, v: T.v, a: T.a, q: T.q, c: T.c, V: T.V, A: T.A };
}

// Called when a pure position closes. Decides whether the coin may come back and arms the re-entry watch.
function pureRegisterExit(pos, exitFillPrice, pnl, reason, rugLike) {
  try {
    const addr = pos.address;
    if (rugLike) { recentSLCoins.set(addr, Date.now()); pureReentryWatch.delete(addr); return 'rug-blocked-6h'; }
    const day = pureDay();
    const st = pureLossStreak.get(addr);
    let n = (st && st.day === day) ? st.n : 0;
    n = pnl <= 0 ? n + 1 : 0;
    pureLossStreak.set(addr, { n, day });
    if (n >= PURE.WHIP3_SUSPEND) { pureSuspended.set(addr, day); pureReentryWatch.delete(addr); pureStats.reSuspended++; return 'suspended-for-day'; }
    if (pureReentryWatch.size >= PURE.MAX_WATCH) {
      const oldest = [...pureReentryWatch.entries()].sort((a, b) => a[1].exitTime - b[1].exitTime)[0];
      if (oldest) { pureReentryWatch.delete(oldest[0]); pureStats.reExpired++; }   // reExpired now = dropped by the API-budget cap
    }
    pureReentryWatch.set(addr, {
      symbol: pos.symbol, strategyId: pos.strategyId, strategyLabel: pos.strategyLabel, dexUrl: pos.dexUrl, chain: pos.chain,
      liq: pos.liq || pos.liquidityAtEntry || 0, mcap: pos.mcap || 0, score: pos.botScore || pos.score || 60,
      ageMinutes: (pos.ageMinutes || 60), ageAt: Date.now(),
      exitPrice: exitFillPrice, exitTime: Date.now(), lastPnl: pnl, streak: n, reason,
      okBars: [], lastLogAt: 0,
    });
    pureStats.reWatched++;
    return n >= 2 ? `watching (tightened: ${n} losses — TA≥${PURE.WHIP2.ta}, RQS≥${PURE.WHIP2.rqs})` : 'watching';
  } catch (e) { console.log(`[PURE] register-exit error: ${e.message}`); return 'error'; }
}

// Re-entry quality score (spec §RQS). Returns { rqs, parts }.
function pureRqs(addr, ageMinutes, ev) {
  const c = nsBuildCandles(addr, getCandleMs(ageMinutes));
  const n = c.length;
  const F = nsFeatures(c);
  const taPart  = 25 * nsN(ev.ta, 60, 85);
  const epsPart = 20 * nsN(20 - (ev.epsRaw ?? 20), 0, 20);
  const last5 = F.flows.slice(-5).filter(Boolean);
  const bvi = last5.length ? nsMean(last5.map(f => f.bvi)) : 0;
  const bviPart = 20 * nsN(bvi, 0, 0.5);
  // structure factor: 0..3 conditions (higher high, higher low, price above EMA9) → [0, 0.4, 0.7, 1]
  const sp = ev.parts?.struct ?? 0;                       // 3.5 per condition (HH, HL)
  let cnt = Math.round(sp / 3.5) + (F.P > F.e9[n - 1] ? 1 : 0);
  cnt = Math.max(0, Math.min(3, cnt));
  const sFac = [0, 0.4, 0.7, 1][cnt];
  const structPart = 20 * sFac;
  let rb = 0;
  for (let i = n - 1; i >= 1 && rb < 5; i--) { if (c[i].close > c[i - 1].close) rb++; else break; }
  const recPart = 10 * nsN(rb, 0, 5);
  const liqNow = c[n - 1].liq || 0;
  const liqOld = (c.slice(Math.max(0, n - 11), n - 1).map(x => x.liq).filter(v => v > 0)[0]) || 0;
  const g = liqOld > 0 && liqNow > 0 ? liqNow / liqOld - 1 : -0.1;
  const liqPart = 5 * nsN(g, -0.1, 0);
  const rqs = taPart + epsPart + bviPart + structPart + recPart + liqPart;
  const r1 = (x) => Math.round(x * 10) / 10;
  return { rqs: r1(rqs), parts: { ta: r1(taPart), eps: r1(epsPart), bvi: r1(bviPart), struct: r1(structPart), rec: r1(recPart), liq: r1(liqPart) },
           bvi: r1(bvi), cnt, rb, candles: n, lastClosedTs: c[n - 2]?.ts ?? null, barsSinceStart: n };
}

async function processPureReentry(positions) {
  if (!pureModeEnabled || pureReentryWatch.size === 0) return;
  const now = Date.now();
  for (const k of [...pureDynState.keys()]) if (k.startsWith('w:') && !pureReentryWatch.has(k.slice(2))) pureDynState.delete(k);
  for (const [addr, w] of [...pureReentryWatch]) {
    const rej = (k) => { w.why = k; w.whyAt = Date.now(); pureRej(pureStats.reRejects, k); };
    try {
      if (positions.find(p => p.address === addr) || recentSLCoins.has(addr)) { pureReentryWatch.delete(addr); continue; }
      if (pureSuspended.get(addr) === pureDay()) { pureReentryWatch.delete(addr); continue; }

      // fresh market data + keep price history alive (TA needs candles after the exit)
      const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${addr}`);
      const d = JSON.parse(r.body);
      const pairs = (d.pairs || []).filter(p => p.chainId === w.chain);
      if (!pairs.length) continue;
      pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
      const pair = pairs[0];
      const price = parseFloat(pair.priceUsd || 0);
      if (!(price > 0)) continue;
      const liq = pair.liquidity?.usd || w.liq;
      const buys = pair.txns?.m5?.buys || 0, sells = pair.txns?.m5?.sells || 0;
      const m5Ch = parseFloat(pair.priceChange?.m5 || 0);
      const ph = priceHistory.get(addr);
      if (!ph || !ph.length || now - ph[ph.length - 1].ts >= 12000) recordPriceHistory(addr, price, 0, pair.volume?.m5 || 0, buys, sells, liq);

      const age = (w.ageMinutes || 60) + (now - w.ageAt) / 60000;
      w.liqNow = liq; w.minLiq = pureMinLiq(age); w.ageNow = age; w.seenAt = now;
      // Dec-17 (Manny): a watched coin whose liquidity stays under a quarter of the required minimum for 2 hours is dead — drop it from the watch list
      if (liq < 0.25 * pureMinLiq(age)) { if (!w.deadSince) w.deadSince = now; } else w.deadSince = 0;
      if (w.deadSince && now - w.deadSince >= 2 * 3600000) { pureReentryWatch.delete(addr); pureDynState.delete('w:' + addr); pureStats.reDead++; console.log(`[PURE-RE] 🗑 ${w.symbol} dropped — liquidity $${Math.round(liq)} under 25% of the minimum for 2 h`); continue; }
      if (pureIsPaper() && liq < pureMinLiq(age)) { w.okBars = []; rej('liq'); continue; }   // spec minimum liquidity by age
      await seedHistoryFromOHLCV({ addr, symbol: w.symbol, ageMinutes: age, pairAddress: pair.pairAddress, chain: w.chain });
      // EPS dynamics for the watched coin: feed the smoothed EPS every tick so velocity / acceleration have history by the time the other checks pass
      try {
        const _stW = computeExitPressureScoreNew({ address: addr, ageMinutes: age });
        const _dW = nsEpsDetail.get('c:' + addr);
        if (_stW !== null && _stW !== undefined && _dW) pureDynUpdate('w:' + addr, _dW.smoothed, _stW, now);
      } catch (_e) { /* no EPS yet */ }
      const needTa  = w.streak >= 2 ? PURE.WHIP2.ta  : PURE.RE_TA_MIN;
      const needRqs = w.streak >= 2 ? PURE.WHIP2.rqs : PURE.RQS_MIN;

      // cooldown: 3 completed candles after the exit
      const cs = getCandleMs(age);
      const barsSince = Math.floor(now / cs) - Math.floor(w.exitTime / cs);
      if (barsSince < PURE.COOLDOWN_BARS + 1) { rej('cooldown'); continue; }

      let ev = pureEvalEntry(addr, age, needTa);
      if ((ev.ok || ev.why === 'floor_B') && pair.pairAddress && await tfFetch(addr, pair.pairAddress, w.chain, 'entry')) { nsEpsCache.delete('c:' + addr); ev = pureEvalEntry(addr, age, needTa, true); }
      if (ev.ta !== undefined) w.taNow = ev.ta;
      if (!ev.ok) { w.okBars = []; rej(ev.why); continue; }
      const q = pureRqs(addr, age, ev);
      w.rqsNow = q.rqs; pureStats.lastRqs.push({ sym: w.symbol, rqs: q.rqs, ta: ev.ta, t: now }); if (pureStats.lastRqs.length > 8) pureStats.lastRqs.shift();
      if (q.rqs < needRqs) { w.okBars = []; rej('rqs'); continue; }
      // spec re-entry dynamics, on the EPS score (REENTRY.VELOCITY.MAX = 0, REENTRY.ACCELERATION.MAX = 0.5; normalised adverse terms)
      const dy = pureDynTerms('w:' + addr, ev.eps);
      if (dy.V === null || dy.A === null) { rej('nodyn'); continue; }
      if (dy.v > 0 || dy.a > PURE.ACC_MAX) { w.okBars = []; rej('dynamics'); continue; }

      // confirmation: conditions must hold on 3 successive completed bars
      const barId = Math.floor(now / cs);
      if (!w.okBars.length || w.okBars[w.okBars.length - 1] !== barId) {
        if (w.okBars.length && barId - w.okBars[w.okBars.length - 1] > 1) w.okBars = [];
        w.okBars.push(barId);
      }
      if (w.okBars.length < PURE.CONFIRM_BARS) { rej('confirming'); continue; }

      // fresh on-chain safety check (Helius, fail-closed)
      const hs = await heliusSecurityCheck(addr);
      if (hs.blocked) {
        rej('helius');
        console.log(`[PURE-RE] ❌ ${w.symbol} Helius re-check blocked: ${(hs.block || []).join('; ')}`);
        continue;
      }

      if (enteredToday.has(addr) === false) enteredToday.add(addr);
      const strategy = STRATEGIES.find(s => s.id === w.strategyId) || STRATEGIES[1];
      const coin = {
        addr, symbol: w.symbol, name: w.symbol, price, liq, mcap: w.mcap || 0, m5Ch,
        buyPct: (buys + sells) > 0 ? buys / (buys + sells) * 100 : 50, chain: w.chain, strategy, dexUrl: w.dexUrl,
        ageMinutes: age, ageDays: age / 1440, score: w.score || 60, ch1: null, _pureReentry: true, _prevExitPrice: w.exitPrice,
      };
      pureEntrySnap.set(addr, { ta: ev.ta, cats: ev.cats, eps: ev.eps, epsRaw: ev.epsRaw, rqs: q.rqs, reentry: true, streak: w.streak, ctx: ev.ctx || null, flow: ev.flow || 'rolling', t: Date.now() });
      const pos = await enterPosition(coin);
      if (!pos) { enteredToday.delete(addr); pureEntrySnap.delete(addr); continue; }
      pureReentryWatch.delete(addr); pureDynState.delete('w:' + addr);
      pureStats.reEntered++;
      alertCooldown.set(addr, Date.now());
      positions.push(pos);
      console.log(`[PURE-RE] ✅ ${w.symbol} re-entered — TA ${ev.ta} EPS ${ev.eps}/${ev.epsRaw} RQS ${q.rqs} ${JSON.stringify(q.parts)}`);
      await sendTelegram(
        `🔁 *PURE RE-ENTRY* — *${w.symbol}* ${w.strategyLabel}\n` +
        `📊 TA ${ev.ta} · EPS stage ${ev.eps} (raw ${ev.epsRaw ?? '?'}) · *RQS ${q.rqs}* (need ${needRqs})\n` +
        `📥 Re-entry $${fmtPrice(price)} (prev exit $${fmtPrice(w.exitPrice)}, ${w.lastPnl >= 0 ? '+' : ''}$${w.lastPnl.toFixed(2)})${w.streak >= 2 ? ` · tightened after ${w.streak} losses` : ''}\n` +
        `🔗 [Chart](${w.dexUrl})`
      ).catch(() => {});
    } catch (e) { console.log(`[PURE-RE] ${w?.symbol || addr} error: ${e.message}`); }
  }
}

// ── New-model evaluation counters (shown by /newta) — lets us see the TA distribution even if no trade opens ──
const nsStats = { coins: new Set(), noHistCoins: new Set(), since: Date.now(), evaluated: 0, noHistory: 0, bands: { lt40: 0, b40: 0, b50: 0, b60: 0, b65: 0, b70: 0, b80: 0 }, epsBlocked: 0, entered: 0, dupBlocked: 0 };
function nsRecordEval(state, addr) {
  try {
    if (!state || state.scoreModel !== 'new') return;
    nsStats.evaluated++;
    if (addr && nsStats.coins.size < 5000) nsStats.coins.add(addr);
    if (state.entryMode === 'noHistory') { nsStats.noHistory++; if (addr && nsStats.noHistCoins.size < 5000) nsStats.noHistCoins.add(addr); return; }
    if (addr) nsStats.noHistCoins.delete(addr);
    const t = state.taInternal || 0, b = nsStats.bands;
    if (t < 40) b.lt40++; else if (t < 50) b.b40++; else if (t < 60) b.b50++; else if (t < 65) b.b60++; else if (t < 70) b.b65++; else if (t < 80) b.b70++; else b.b80++;
  } catch (_e) { /* non-fatal */ }
}
const nsEntryEps = new Map();   // addr → { stage, raw, model, t } captured at the entry gate, read by enterPosition

// ─── COMPUTE TA TREND SCORE (Nov-30 — primary entry gate) ────────────────────
// Replaces computeHHHL + all experimental filters.
// Groups: A = Direction (5 indicators), B = Strength (4 indicators).
// Thresholds:
//   Young  (3–4 candles):  total ≥ 3,  dir ≥ 2, str ≥ 1
//   Standard (5–13):       total ≥ 5,  dir ≥ 2, str ≥ 2
//   Full (14+):            total ≥ 5,  dir ≥ 2, str ≥ 2  (ADX / +DI/-DI available)
//
const taTrendCache = new Map(); // addr → { state, ts }
const TA_TREND_TTL = 60_000;   // 60 s — reuse within one scan cycle

// Dec-10: when the bot has too little of its own price history for a coin, pull real candles from the
// OHLCV API and seed priceHistory (as O/H/L/C snapshots) so TA is computed on real data.
const _ohlcvSeeded = new Map(); // addr → last attempt ts
async function seedHistoryFromOHLCV(result) {
  try {
    const addr = result.addr;
    const age  = result.ageMinutes || 0;
    const have = buildCandlesFromHistory(addr, getCandleMs(age)).length;
    // Dec-14: the new TA needs NS_MIN_CANDLES_TA (22) candles; the old limit of 5 left 5-21-candle coins (age > 60 min) unscorable and never seeded
    const _needCandles = (newScoreEnabled || pureModeEnabled) ? NS_MIN_CANDLES_TA : 5;
    if (have >= _needCandles || !result.pairAddress) return have;
    // Dec-15: a failed or empty fetch no longer blocks retries for 10 min — retry after 60 s, doubling up to 10 min; calls pause while the API rate-limits us
    const prev = _ohlcvSeeded.get(addr);                     // { next, fails } (or an old-style timestamp)
    if (prev && typeof prev === 'object' && Date.now() < prev.next) return have;
    if (Date.now() < _ohlcvPauseUntil) { _ohlcvStats.paused++; return have; }
    if (!geckoRoom('background')) { _ohlcvStats.throttled++; return have; }
    { const _t = Date.now(); while (_ohlcvCallTimes.length && _t - _ohlcvCallTimes[0] > 60_000) _ohlcvCallTimes.shift();
      if (_ohlcvCallTimes.length >= OHLCV_MAX_PER_MIN) { _ohlcvStats.throttled++; return have; }   // budget used: first coins in the scan order get it
      _ohlcvCallTimes.push(_t); }
    const _fails = (prev && typeof prev === 'object') ? prev.fails : 0;
    _ohlcvSeeded.set(addr, { next: Date.now() + Math.min(600_000, 60_000 * Math.pow(2, _fails)), fails: _fails + 1 });
    const [tf, agg, lim] = age < 60 ? ['minute', 1, 60] : age < 360 ? ['minute', 5, 72] : age < 1440 ? ['minute', 15, 96] : ['hour', 1, 72];
    const cs = await fetchOHLCV(result.pairAddress, (result.chain || 'solana').toLowerCase(), tf, agg, lim);
    if (!cs.length) return have;                             // keeps the short retry timer set above
    _ohlcvSeeded.set(addr, { next: Date.now() + 600_000, fails: 0 });   // fetched fine: wait 10 min before asking again
    const existing = priceHistory.get(addr) || [];
    const firstTs  = existing.length ? existing[0].ts : Infinity;
    const seeded = [];
    for (const c of cs) {
      if (c.ts >= firstTs) continue;           // only fill time BEFORE our own history
      seeded.push({ price: c.open,  score: 0, ts: c.ts + 1000, vol: c.vol, buys: 0, sells: 0 },
                  { price: c.high,  score: 0, ts: c.ts + 2000, vol: c.vol, buys: 0, sells: 0 },
                  { price: c.low,   score: 0, ts: c.ts + 3000, vol: c.vol, buys: 0, sells: 0 },
                  { price: c.close, score: 0, ts: c.ts + 4000, vol: c.vol, buys: 0, sells: 0 });
    }
    if (!seeded.length) return have;
    priceHistory.set(addr, compactPriceHistory(seeded.concat(existing)));   // Dec-15: compact instead of cutting off the seeded candles
    taTrendCache.delete(addr);
    console.log(`[TA-SEED] ${result.symbol} seeded ${cs.length} ${agg}${tf[0]} candles from OHLCV · history now ${(priceHistory.get(addr) || []).length} pts`);
    return buildCandlesFromHistory(addr, getCandleMs(age)).length;
  } catch (e) { return 0; }
}

function computeTATrendScoreOld(addr, ageMinutes, result) {
  const cached = taTrendCache.get(addr);
  if (cached && !cached.state.scoreModel && (Date.now() - cached.ts) < TA_TREND_TTL) return cached.state;

  const FAIL = (reason) => {
    const state = { directionScore: 0, strengthScore: 0, totalScore: 0,
                    canEnter: false, entryMode: reason, atr: null, details: { reason } };
    taTrendCache.set(addr, { state, ts: Date.now() });
    return state;
  };

  try {
    const candleMs = getCandleMs(ageMinutes);
    const candles  = buildCandlesFromHistory(addr, candleMs);
    const n        = candles.length;

    // ── 1-2 candle proxy (coin too fresh for TA — m5Ch stand-in) ─────────────
    if (n < 3) {
      // Dec-10: NO proxy/synthetic pass. Fewer than 3 real candles (own history + OHLCV seed) → reject.
      return FAIL('noHistory');
    }

    const price   = candles[n - 1].close;
    const details = { candles: n };

    // ── ATR (for SL calibration, stored with entry) ───────────────────────────
    const atr = calcATR(candles, Math.min(14, n));

    // ── GROUP A: Direction indicators (max 5) ─────────────────────────────────
    let directionScore = 0;

    // A1: EMA cross — adaptive periods to candle count
    const emaPF = n >= 7 ? 3 : 2;
    const emaPS = n >= 7 ? 7 : 3;
    const emaFast = computeEMA(candles, emaPF);
    const emaSlow = computeEMA(candles, emaPS);
    if (emaFast !== null && emaSlow !== null && emaFast > emaSlow) {
      directionScore++;
      details.ema = `A${emaPF}>A${emaPS}✓`;
    } else {
      details.ema = emaFast !== null && emaSlow !== null ? `A${emaPF}<A${emaPS}✗` : 'skip';
    }

    // A2: MACD histogram — positive and rising
    // Standard MACD(12,26) needs ~29 candles; for < 29 use shorter periods
    if (n >= 10) {
      const mFast = n >= 29 ? 12 : (n >= 15 ? 6 : 3);
      const mSlow = n >= 29 ? 26 : (n >= 15 ? 12 : 7);
      const mac   = n >= 29 ? computeMACD(candles) :
                    // Build a mini MACD inline for fewer candles
                    (() => {
                      if (candles.length < mSlow + 3) return null;
                      const closes = candles.map(c => c.close);
                      function emaSeq(data, p) {
                        const k = 2 / (p + 1);
                        let v = data.slice(0, p).reduce((s, x) => s + x, 0) / p;
                        return data.slice(p).map(x => (v = x * k + v * (1 - k)));
                      }
                      const e1 = emaSeq(closes, mFast);
                      const e2 = emaSeq(closes, mSlow);
                      const diff = e2.length - 1;
                      const h0 = e1[e1.length - 1] - e2[e2.length - 1];
                      const h1 = e1[e1.length - 2 - (e1.length - e2.length)] - e2[e2.length - 2];
                      return { current: h0, declining: h0 < h1 };
                    })();
      if (mac && mac.current > 0 && !mac.declining) {
        directionScore++;
        details.macd = 'pos↑✓';
      } else {
        details.macd = mac ? (mac.current > 0 ? 'pos↓' : 'neg') : 'skip';
      }
    } else {
      details.macd = 'skip';
    }

    // A3: Price above BB middle AND BB middle slope rising
    const bbPeriod = n >= 20 ? 20 : (n >= 10 ? 10 : (n >= 7 ? 7 : null));
    let bbNow = null;
    if (bbPeriod) {
      bbNow = computeBollingerBands(candles, bbPeriod);
      if (bbNow && price > bbNow.middle) {
        const bbPrev = candles.length > bbPeriod ? computeBollingerBands(candles.slice(0, -2), bbPeriod) : null;
        const bbSlope = bbPrev ? bbNow.middle > bbPrev.middle : false;
        if (bbSlope) {
          directionScore++;
          details.bbDir = 'above+up✓';
        } else {
          details.bbDir = 'above/flat';
        }
      } else {
        details.bbDir = bbNow ? 'below✗' : 'skip';
      }
    } else {
      details.bbDir = 'skip';
    }

    // A4: Linear regression slope > 0
    const slope = calcLinearSlope(candles);
    if (slope !== null && slope > 0) {
      directionScore++;
      details.linSlope = `up(${(slope * 1e6).toFixed(2)})✓`;
    } else {
      details.linSlope = slope !== null ? 'down✗' : 'n/a';
    }

    // A5: +DI > -DI (requires 14+ candles)
    let adxFull = null;
    if (n >= 15) {
      adxFull = calcADXFull(candles, 14);
      if (adxFull && adxFull.plusDI > adxFull.minusDI) {
        directionScore++;
        details.di = `+DI${adxFull.plusDI.toFixed(0)}>-DI${adxFull.minusDI.toFixed(0)}✓`;
      } else {
        details.di = adxFull
          ? `+DI${adxFull.plusDI.toFixed(0)}<-DI${adxFull.minusDI.toFixed(0)}✗`
          : 'skip';
      }
    } else {
      details.di = 'skip';
    }

    // ── GROUP B: Strength indicators (max 4) ──────────────────────────────────
    let strengthScore = 0;

    // B1: ADX > 20 — trend has directional strength (requires 14+ candles)
    if (adxFull) {
      if (adxFull.adx > 20) {
        strengthScore++;
        details.adx = `${adxFull.adx.toFixed(0)}✓`;
      } else {
        details.adx = `${adxFull.adx.toFixed(0)}(<20)`;
      }
    } else {
      details.adx = 'skip';
    }

    // B2: BB width expanding (volatility breakout)
    if (bbPeriod && n >= bbPeriod + 2) {
      if (calcBBWidthExpanding(candles, bbPeriod)) {
        strengthScore++;
        details.bbStr = 'expanding✓';
      } else {
        details.bbStr = 'contracting';
      }
    } else {
      details.bbStr = 'skip';
    }

    // B3: OBV rising
    if (calcOBVRising(candles)) {
      strengthScore++;
      details.obv = 'rising✓';
    } else {
      details.obv = 'flat/fall';
    }

    // B4: RSI in 45–70 zone AND rising
    const rsiPeriod = n >= 15 ? 14 : Math.max(3, Math.floor(n * 0.65));
    const rsi = calcRSI(candles, rsiPeriod);
    if (rsi !== null) {
      const rsiPrev = n >= rsiPeriod + 2 ? calcRSI(candles.slice(0, -2), rsiPeriod) : null;
      const rsiRising = rsiPrev !== null ? rsi > rsiPrev : rsi > 50;
      if (rsi >= 45 && rsi <= 70 && rsiRising) {
        strengthScore++;
        details.rsi = `${rsi.toFixed(0)}↑✓`;
      } else {
        details.rsi = `${rsi.toFixed(0)}${rsiRising ? '↑' : '↓'}${rsi < 45 ? '(low)' : rsi > 70 ? '(ob)' : ''}`;
      }
    } else {
      details.rsi = 'n/a';
    }

    // ── Determine entry mode and canEnter ─────────────────────────────────────
    const totalScore = directionScore + strengthScore;
    let canEnter   = false;
    let entryMode  = 'blocked';

    if (n <= 4) {
      // Young: total ≥ 3, dir ≥ 2, str ≥ 1
      if (totalScore >= 3 && directionScore >= 2 && strengthScore >= 1) {
        canEnter = true; entryMode = 'young';
      }
    } else {
      // Standard / Full: total ≥ 5, dir ≥ 2, str ≥ 2
      if (totalScore >= 5 && directionScore >= 2 && strengthScore >= 2) {
        canEnter = true; entryMode = n >= 15 ? 'full' : 'standard';
      }
    }

    const state = { directionScore, strengthScore, totalScore, canEnter, entryMode, atr, details };
    taTrendCache.set(addr, { state, ts: Date.now() });
    return state;
  } catch(e) {
    console.log(`[TA-SCORE] Error for ${addr}: ${e.message}`);
    return FAIL('error');
  }
}

// Dec-12: switchable wrapper — new 0–100 TA when /newta is on, otherwise the old scorer (unchanged).
function computeTATrendScore(addr, ageMinutes, result) {
  if (!newScoreEnabled) return computeTATrendScoreOld(addr, ageMinutes, result);
  const cached = taTrendCache.get(addr);
  if (cached && cached.state.scoreModel === 'new' && (Date.now() - cached.ts) < TA_TREND_TTL) return cached.state;
  let state;
  try { state = computeTATrendScoreNew(addr, ageMinutes); }
  catch (e) {
    console.log(`[NEWTA] error ${addr}: ${e.message}`);
    state = { directionScore: 0, strengthScore: 0, totalScore: 0, canEnter: false, entryMode: 'error', atr: null,
              details: { reason: 'error' }, taInternal: 0, scoreModel: 'new' };
  }
  taTrendCache.set(addr, { state, ts: Date.now() });
  return state;
}

// ─────────────────────────────────────────────────────────────────────────────
// PARABOLIC SAR HELPER (Dec-1)
// Returns { trend, sar } where trend is 'up'|'down' and sar is the current
// SAR value. Uses standard Wilder parameters: initial AF=0.02, step=0.02, max=0.20.
// Requires at least 2 candles (open,high,low,close). Returns null on bad input.
// ─────────────────────────────────────────────────────────────────────────────
function computeParabolicSAR(candles) {
  if (!candles || candles.length < 2) return null;
  try {
    const AF_STEP = 0.02;
    const AF_MAX  = 0.20;

    // Initialise on first candle
    let trend = candles[1].close > candles[0].close ? 'up' : 'down';
    let af    = AF_STEP;
    let ep    = trend === 'up' ? candles[0].high : candles[0].low;
    let sar   = trend === 'up' ? candles[0].low  : candles[0].high;

    for (let i = 1; i < candles.length; i++) {
      const c = candles[i];

      // Project SAR for this bar
      let newSar = sar + af * (ep - sar);

      if (trend === 'up') {
        // SAR must be below the two prior lows
        newSar = Math.min(newSar, candles[i - 1].low);
        if (i >= 2) newSar = Math.min(newSar, candles[i - 2].low);

        if (c.low < newSar) {
          // Reversal to downtrend
          trend = 'down';
          newSar = ep;        // flip SAR to prior extreme
          ep     = c.low;
          af     = AF_STEP;
        } else {
          if (c.high > ep) {
            ep = c.high;
            af = Math.min(af + AF_STEP, AF_MAX);
          }
        }
      } else {
        // Downtrend: SAR must be above the two prior highs
        newSar = Math.max(newSar, candles[i - 1].high);
        if (i >= 2) newSar = Math.max(newSar, candles[i - 2].high);

        if (c.high > newSar) {
          // Reversal to uptrend
          trend = 'up';
          newSar = ep;
          ep     = c.high;
          af     = AF_STEP;
        } else {
          if (c.low < ep) {
            ep = c.low;
            af = Math.min(af + AF_STEP, AF_MAX);
          }
        }
      }
      sar = newSar;
    }
    return { trend, sar };
  } catch (e) {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// EXIT PRESSURE SCORE — EPS (Dec-1)
// Composite 0–5 bearish exit signal. Each indicator contributes 1 point except
// the correlation defense which adds +2 to ALL positions simultaneously.
//
//  Signal 1 — RSI Divergence      (price higher, RSI lower over last 10+ candles)
//  Signal 2 — RVol Exhaustion     (recent 3-bar vol < 50% of prior 10-bar avg)
//  Signal 3 — CMF Negative        (Chaikin MF proxy < 0 for 3+ consecutive bars)
//  Signal 4 — Parabolic SAR flip  (SAR trend is 'down')
//  Signal 5 — Multi-pos Corr.     (+2 if ≥3 positions entered within same 10-min window)
//
// Score interpretation:
//   0 → Hold; 1 → Soft tighten (SL = max(price×0.97, existing));
//   2 → Medium tighten (×0.96); 3 → Hard tighten (×0.95);
//   4 → Ultra tighten (×0.93); 5 → FORCE EXIT
// ─────────────────────────────────────────────────────────────────────────────
function computeExitPressureScoreOld(pos, currentPrice, allPositions) {
  let score = 0;
  const addr = pos.addr || pos.address;   // Dec-10: open positions store 'address' (was undefined → EPS never fired)

  try {
    // ── Build candles from priceHistory ───────────────────────────────────
    // Dec-10: open positions on coins under 1h old use 1-min candles so signals can fire within minutes.
    let CANDLE_MS = 5 * 60 * 1000;
    if (pos.enteredAt) {
      const _ageNow = (pos.ageMinutes || 0) + (Date.now() - new Date(pos.enteredAt).getTime()) / 60000;
      if ((pos.ageMinutes || 0) > 0 && _ageNow < 60) CANDLE_MS = 60 * 1000;
    }
    const candles   = buildCandlesFromHistory(addr, CANDLE_MS);
    const n         = candles.length;

    // ── Signal 1: RSI Divergence ──────────────────────────────────────────
    // Price makes a higher high over last 10 candles, but RSI makes a lower high.
    // Proxy RSI as a simple 14-bar momentum index using close-to-close changes.
    if (n >= 12) {
      const lookback = Math.min(n, 10);
      const recent   = candles.slice(-lookback);
      // Compute simple "RSI-like" score: ratio of up-moves to total moves
      const computeRsiProxy = (cs) => {
        let gains = 0, losses = 0;
        for (let i = 1; i < cs.length; i++) {
          const d = cs[i].close - cs[i-1].close;
          if (d > 0) gains  += d;
          else        losses -= d;
        }
        const rs = losses === 0 ? 100 : gains / losses;
        return 100 - 100 / (1 + rs);
      };
      const priceNow  = recent[recent.length - 1].high;
      const pricePrev = recent[0].high;
      const rsiNow    = computeRsiProxy(recent);
      const rsiPrev   = computeRsiProxy(candles.slice(-lookback - 4, -lookback + 2));
      if (priceNow > pricePrev && rsiNow < rsiPrev - 2) {
        score += 1;
        // console.log(`[EPS] ${pos.symbol} +1 RSI divergence (rsi ${rsiPrev.toFixed(1)}→${rsiNow.toFixed(1)}, price ↑)`);
      }
    }

    // ── Signal 2: RVol Exhaustion ─────────────────────────────────────────
    // Recent 3 bars' volume < 50% of the prior 10-bar average.
    // Uses raw priceHistory entries (.vol = m5Vol).
    const hist = priceHistory.get(addr) || [];
    if (hist.length >= 13) {
      const recentVols = hist.slice(-3).map(h => h.vol || 0);
      const priorVols  = hist.slice(-13, -3).map(h => h.vol || 0);
      const recentAvg  = recentVols.reduce((a, b) => a + b, 0) / recentVols.length;
      const priorAvg   = priorVols.reduce((a, b) => a + b, 0)  / priorVols.length;
      if (priorAvg > 0 && recentAvg < priorAvg * 0.50) {
        score += 1;
        // console.log(`[EPS] ${pos.symbol} +1 RVol exhaustion (${recentAvg.toFixed(0)} vs ${priorAvg.toFixed(0)} avg)`);
      }
    }

    // ── Signal 3: CMF Negative (price-proxy MFM) ──────────────────────────
    // Chaikin Money Flow without volume: use Money Flow Multiplier average.
    // MFM = ((close-low) - (high-close)) / (high-low); range [-1,+1].
    // Bearish if average of last 5 candles < 0.
    if (n >= 5) {
      const cmfCandles = candles.slice(-5);
      let mfmSum = 0;
      let valid  = 0;
      for (const c of cmfCandles) {
        const range = c.high - c.low;
        if (range > 0) {
          mfmSum += ((c.close - c.low) - (c.high - c.close)) / range;
          valid++;
        }
      }
      if (valid >= 3 && mfmSum / valid < 0) {
        score += 1;
        // console.log(`[EPS] ${pos.symbol} +1 CMF negative (mfm avg ${(mfmSum/valid).toFixed(3)})`);
      }
    }

    // ── Signal 4: Parabolic SAR flip ─────────────────────────────────────
    if (n >= 5) {
      const sarResult = computeParabolicSAR(candles.slice(-20));
      if (sarResult && sarResult.trend === 'down') {
        score += 1;
        // console.log(`[EPS] ${pos.symbol} +1 SAR flip (sar=${sarResult.sar.toFixed(6)}, price=${currentPrice.toFixed(6)})`);
      }
    }

    // ── Signal 5: Multi-position correlation defense ──────────────────────
    // If ≥3 open positions entered within the same 10-minute window, add +2
    // (macro/correlated dump risk). Applied to ALL positions in that window.
    if (allPositions && allPositions.length >= 3) {
      const TEN_MIN = 10 * 60 * 1000;
      const posEntry = (pos.entryTime || pos.enteredAt) ? new Date(pos.entryTime || pos.enteredAt).getTime() : 0;
      if (posEntry > 0) {
        const correlated = allPositions.filter(p => {
          if (p.id === pos.id) return false;
          const t = (p.entryTime || p.enteredAt) ? new Date(p.entryTime || p.enteredAt).getTime() : 0;
          return t > 0 && Math.abs(t - posEntry) <= TEN_MIN;
        });
        if (correlated.length >= 2) {   // pos itself + 2 others = 3 total
          score += 2;
          // console.log(`[EPS] ${pos.symbol} +2 correlation defense (${correlated.length+1} positions within 10min)`);
        }
      }
    }
  } catch (e) {
    console.log(`[EPS] Error for ${pos.symbol}: ${e.message}`);
  }

  return Math.min(score, 5);  // cap at 5
}

// Dec-12: switchable wrapper — new 0–5 EPS stage when /newta is on (falls back to the old EPS when data is too thin).
let _nsEpsErrAt = 0;
function computeExitPressureScore(pos, currentPrice, allPositions) {
  if (newScoreEnabled) {
    try {
      const st = computeExitPressureScoreNew(pos);
      if (st !== null) { _lastEpsModel = 'new'; return st; }
    } catch (e) {
      if (Date.now() - _nsEpsErrAt > 60000) { _nsEpsErrAt = Date.now(); console.log(`[NEWEPS] error: ${e.message}`); }
    }
  }
  _lastEpsModel = 'old';
  return computeExitPressureScoreOld(pos, currentPrice, allPositions);
}

// Dec-10: one-line TA + EPS summary for entry alerts
function entryGateLine(addr, symbol) {
  try {
    const ta  = coinSwingState.get(addr);
    const eps = computeExitPressureScore({ addr, symbol, entryTime: null }, 0, []);
    if (ta && ta.scoreModel === 'new' && ta.taCats) {
      const c = ta.taCats;
      return `🧮 NEW TA *${ta.taInternal}* (D${c.D} M${c.M} S${c.S} B${c.B} T${c.T}) · EPS stage *${eps}* · build \`${BUILD_LABEL}\`\n`;
    }
    const taTxt = ta ? `TA *${ta.totalScore}* (dir ${ta.directionScore} · str ${ta.strengthScore} · ${ta.entryMode})` : 'TA n/a';
    return `🧮 ${taTxt} · EPS *${eps}* · build \`${BUILD_LABEL}\`\n`;
  } catch (_e) { return ''; }
}

// Cache TA bonuses per token address — avoids re-fetching GeckoTerminal within 60 s
const taScoreCache = new Map(); // addr → { taBonus, ts }
const TA_CACHE_TTL = 60_000;   // 60 seconds

/**
 * Compute TA bonus (0–20 points) for a scan result.
 * Uses virtual candles (from priceHistory) for fast strategies,
 * and GeckoTerminal OHLCV for older/slower strategies (BB, OR, AM ≥6h).
 * Returns the integer bonus (0 when indicators are inconclusive or data is thin).
 */
async function computeTAScore(result) {
  const addr = result.addr;

  // Return cached value if fresh
  const cached = taScoreCache.get(addr);
  if (cached && (Date.now() - cached.ts) < TA_CACHE_TTL) return cached.taBonus;

  const stratId    = (result.strategy?.id ?? result.strategyId ?? -1);
  const ageMinutes = result.ageMinutes || (result.ageDays || 0) * 1440 || 60;
  const pairAddr   = result.pairAddress || '';
  const network    = (result.chain || 'solana').toLowerCase();

  let candles = [];
  try {
    if (stratId === 4) {
      // PS — raw 15-s ticks, 1 tick per candle
      candles = buildVirtualCandles(addr, 1);
    } else if (stratId === 2 || (stratId === 1 && ageMinutes < 60)) {
      // SC or AM new (<1h) — 1-min candles (4 ticks of 15s)
      candles = buildVirtualCandles(addr, 4);
    } else if (stratId === 1 && ageMinutes < 360) {
      // AM mid (1h–6h) — 5-min candles (20 ticks)
      candles = buildVirtualCandles(addr, 20);
    } else if (stratId === 1 || stratId === 0) {
      // AM ≥6h or BB — GeckoTerminal 15-min candles; fallback to virtual if sparse
      if (pairAddr) {
        candles = await fetchOHLCV(pairAddr, network, 'minute', 15, 50);
      }
      if (candles.length < 5) candles = buildVirtualCandles(addr, 20); // fallback
    } else if (stratId === 3) {
      // OR — GeckoTerminal 1-h candles; fallback to virtual
      if (pairAddr) {
        candles = await fetchOHLCV(pairAddr, network, 'hour', 1, 50);
      }
      if (candles.length < 5) candles = buildVirtualCandles(addr, 80); // ~20-min per candle
    } else {
      // Unknown strategy — 1-min virtual candles
      candles = buildVirtualCandles(addr, 4);
    }
  } catch(e) {
    candles = [];
  }

  // Need at least 5 candles to do anything meaningful
  if (candles.length < 5) {
    taScoreCache.set(addr, { taBonus: 0, ts: Date.now() });
    return 0;
  }

  let bonus = 0;
  const price = candles[candles.length - 1].close;

  // ── RSI (up to +8) ─────────────────────────────────────────────────────────
  const rsi = computeRSI(candles, 14);
  if (rsi !== null) {
    if      (rsi >= 50 && rsi <= 70) bonus += 8; // ideal momentum zone — trending up, not overbought
    else if (rsi >= 40 && rsi <  50) bonus += 5; // building momentum
    else if (rsi >= 70 && rsi <  80) bonus += 2; // strong but approaching overbought
    else if (rsi >= 30 && rsi <  40) bonus += 2; // oversold recovery potential (BB zone)
    // rsi < 30 (deeply oversold, may keep falling) or >= 80 (overbought): no bonus
  }

  // ── EMA alignment (up to +5) ───────────────────────────────────────────────
  const ema9  = computeEMA(candles, 9);
  const ema21 = computeEMA(candles, 21);
  if (ema9 !== null && ema21 !== null && price > 0) {
    if      (ema9 > ema21 && price > ema9)  bonus += 5; // bullish: price above fast EMA above slow EMA
    else if (price > ema21)                 bonus += 2; // price above at least the slow EMA
  } else if (ema9 !== null && price > 0) {
    if (price > ema9) bonus += 2; // only fast EMA available (not enough candles for ema21)
  }

  // ── Bollinger Bands position (up to +4) ────────────────────────────────────
  const bb = computeBollingerBands(candles, 20, 2);
  if (bb !== null && price > 0) {
    const bbRange = bb.upper - bb.lower;
    if (bbRange > 0) {
      const pctInBand = (price - bb.lower) / bbRange; // 0 = at lower band, 1 = at upper band
      if      (pctInBand >= 0.5 && pctInBand <= 0.8) bonus += 4; // upper half but not at extreme — healthy trend
      else if (pctInBand >= 0.2 && pctInBand <  0.5) bonus += 2; // lower half — potential bounce
      // near lower band (<0.2) or near upper band (>0.8): no bonus
    }
  }

  // ── Volume trend (up to +3) ─────────────────────────────────────────────────
  const volTrend = computeVolumeTrend(candles, 5);
  if      (volTrend === 'up')   bonus += 3;
  else if (volTrend === 'flat') bonus += 1;
  // volume declining: no bonus

  const taBonus = Math.min(20, bonus); // cap at +20

  if (taBonus > 0) {
    const bbPct = bb ? (((price - bb.lower) / (bb.upper - bb.lower)) * 100).toFixed(0) + '%' : 'n/a';
    console.log(`[TA] ${result.symbol} +${taBonus}pts | RSI:${rsi?.toFixed(0) ?? 'n/a'} EMA:${ema9 !== null ? (price > ema9 ? '▲' : '▼') : '-'}/${ema21 !== null ? (ema9 > ema21 ? '▲' : '▼') : '-'} BB:${bbPct} vol:${volTrend} candles:${candles.length} strat:${stratId} age:${Math.round(ageMinutes)}m`);
  }

  taScoreCache.set(addr, { taBonus, ts: Date.now() });
  return taBonus;
}

// ═════════════════════════════════════════════════════════════════════════════
// ─── POSITION MONITOR ────────────────────────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════
async function isBotRunning() {
  // Uses the cached getTradingConfig() — no extra Firestore read every 5s.
  // CFG_TTL (30s) means this reflects stop/start commands within 30 seconds.
  try {
    const cfg = await getTradingConfig();
    return cfg.running !== false;
  } catch { return true; } // on error, don't block trading
}

// ─── DAY RESTART ─────────────────────────────────────────────────────────────
// Called at the top of each scan/monitor cycle.
// If paper_config/control.restartDay == true → archive the closing session's
// P&L into a sessions[] array, zero out today's live counters, clear in-memory
// state, and resume trading.  Can be called multiple times per day — each call
// creates a new numbered session.  Open positions are carried over (not closed).
async function checkDayRestart() {
  try {
    // Use cached config first to avoid a Firestore read every monitor cycle.
    // The cache TTL is 30s, so restart commands are picked up within 30 seconds.
    const data = await getTradingConfig();
    if (!data.restartDay) return false;
    // Invalidate cache immediately so stale restartDay=true doesn't re-trigger
    _tradingCfg = null; _tradingCfgAt = 0;

    // ── Atomically claim the restart flag ──
    // Two instances can race here during rolling deploys.  Only the one that
    // successfully flips restartDay true→false inside the transaction may proceed;
    // the other finds it already false and exits cleanly.
    const ctrlRef = db.collection('paper_config').doc('control');
    let claimed = false;
    try {
      await db.runTransaction(async (txn) => {
        const ctrlDoc = await txn.get(ctrlRef);
        if (!ctrlDoc.data()?.restartDay) throw Object.assign(new Error('already_claimed'), { code: 'already_claimed' });
        txn.update(ctrlRef, { restartDay: false, lastRestartAt: Date.now() });
      });
      claimed = true;
    } catch(e) {
      if (e.code === 'already_claimed') return false; // other instance got here first
      throw e; // unexpected Firestore error — propagate
    }

    // ── Read today's current stats ──
    const today = new Date().toISOString().slice(0, 10);
    const { stats: _statsCol2 } = await getCollections();
    const statsSnap = await db.collection(_statsCol2).doc(today).get();
    const statsData  = statsSnap.exists ? statsSnap.data() : {};
    const prevPnL    = statsData.realizedPnL || 0;
    const prevCount  = statsData.restartCount || 0;        // sessions completed so far
    const sessionNum = prevCount + 1;                      // this closing session's number

    // ── Archive the closing session, then zero the live counters ──
    // sessions[] keeps every completed session's P&L + timestamp so the
    // day's history is never lost, even across multiple restarts.
    const closedSession = {
      session:   sessionNum,
      pnl:       prevPnL,
      closedAt:  Date.now(),
    };
    await db.collection(_statsCol2).doc(today).set({
      realizedPnL:  0,
      autoPnL:      0,
      manualPnL:    0,
      restartCount: FieldValue.increment(1),
      sessions:     FieldValue.arrayUnion(closedSession),
      lastRestartAt: Date.now(),
    }, { merge: true });

    // Clear in-memory state so old coins don't block fresh entries
    enteredToday.clear();
    recentSLCoins.clear();
    reentryBlock.clear();
    alertCooldown.clear();
    momentumReentryWatch.clear();
    taScoreCache.clear();
    dayHaltedToday = false;

    const pnlStr = prevPnL >= 0
      ? `+$${prevPnL.toFixed(2)}`
      : `-$${Math.abs(prevPnL).toFixed(2)}`;

    await sendTelegram(
      `🔄 *DAY RESTARTED*\n\n` +
      `Session ${sessionNum} P&L locked: *${pnlStr}*\n` +
      `Loss counter reset → $0. Bot scanning again.\n\n` +
      `_Send /restart any time to start a new session_`
    );
    console.log(`[BOT] Day restarted — session ${sessionNum} P&L locked: ${pnlStr}`);
    return true;
  } catch(e) {
    console.error('[BOT] checkDayRestart error:', e.message);
    return false;
  }
}

// ─── TELEGRAM COMMAND POLLING ─────────────────────────────────────────────────
// On startup: skip all queued messages so we don't replay old /help /start etc.
async function drainTelegramQueue() {
  if (!TELEGRAM_TOKEN) return;
  try {
    const r = await httpGet('api.telegram.org',
      `/bot${TELEGRAM_TOKEN}/getUpdates?offset=-1&timeout=0`);
    const d = JSON.parse(r.body);
    if (d.ok && d.result?.length) {
      telegramOffset = d.result[d.result.length - 1].update_id + 1;
      console.log('[BOT] Telegram queue drained — offset now', telegramOffset);
    }
  } catch(e) {
    console.error('[BOT] Telegram drain failed:', e.message);
  }
}

// Polls for commands from the authorized chat. Runs every 30 s.
async function pollTelegramCommands() {
  try {
    const path = `/bot${TELEGRAM_TOKEN}/getUpdates?offset=${telegramOffset}&timeout=5&allowed_updates=${encodeURIComponent('["message","callback_query"]')}`;
    const r = await httpGet('api.telegram.org', path);

    // ── Diagnose poll failures visibly in Telegram, not just console ────────────
    if (r.status !== 200) {
      console.error(`[TELEGRAM-POLL] HTTP ${r.status} — ${r.body.slice(0, 200)}`);
      if (r.status === 401 || r.status === 403) {
        await sendTelegram(`⚠️ Telegram poll error: HTTP ${r.status} — bot token may be invalid. Check TELEGRAM_BOT_TOKEN secret.`).catch(() => {});
      }
      return;
    }

    let d;
    try { d = JSON.parse(r.body); }
    catch(parseErr) {
      console.error('[TELEGRAM-POLL] Non-JSON response:', r.body.slice(0, 200));
      return;
    }
    if (!d.ok) {
      console.error('[TELEGRAM-POLL] Telegram error:', d.description || JSON.stringify(d));
      // Only alert on auth errors — transient errors are normal
      if (d.error_code === 401 || d.error_code === 403) {
        await sendTelegram(`⚠️ Telegram API error ${d.error_code}: ${d.description}\nCheck TELEGRAM_BOT_TOKEN secret.`).catch(() => {});
      }
      return;
    }
    if (!d.result?.length) return;

    for (const update of d.result) {
      telegramOffset = update.update_id + 1;
      try { // ── per-message guard: one bad command won't kill the rest ─────────

      // ── Handle callback_query (inline button taps from /hidden) ──────────────
      if (update.callback_query) {
        const cbq      = update.callback_query;
        const cbChatId = String(cbq.message?.chat?.id || '');
        if (cbChatId !== TELEGRAM_CHAT) continue;
        await answerCallbackQuery(cbq.id);

        const data = cbq.data || '';
        // ── MANUAL ENTRY: user tapped "Enter Trade" on a signal alert ────────────
        if (data.startsWith('manual_enter:')) {
          const addr = data.slice('manual_enter:'.length);
          const ms   = manualAlertState.get(addr);

          if (!ms) {
            await sendTelegram(`⏰ Opportunity expired — the alert window for this coin has closed.`);
          } else if (enteredToday.has(addr)) {
            await sendTelegram(`ℹ️ *${ms.coin.symbol}* was already entered this session.`);
            manualAlertState.delete(addr);
          } else {
            manualAlertState.delete(addr); // consume immediately — prevent double-tap
            enteredToday.add(addr);
            await sendTelegram(`⏳ Entering *${ms.coin.symbol}*...`);
            try {
              const pos = await enterPosition(ms.coin);
              if (!pos) {
                enteredToday.delete(addr);
                // enterPosition already sent its own error message — don't add a duplicate
                if (ms.coin._blockReason) await sendTelegram(`⛔ *${ms.coin.symbol}* not entered — ${String(ms.coin._blockReason).replace(/[_*`\[\]]/g, ' ')}`);
              } else {
                alertCooldown.set(addr, Date.now());
                positions.push(pos);
                slotCount[ms.coin.strategy.id]++;
                const modeHdr = pos.tradingMode === 'real' ? `💰 *ENTERED — REAL TRADE*` : `✅ *ENTERED — PAPER TRADE*`;
                await sendTelegram(
                  `${modeHdr}\n\n` +
                  `*${ms.coin.symbol}* — ${ms.coin.name}\n` +
                  `${ms.s.label} · Strategy score ${ms.coin.score}/100\n` +
                  entryGateLine(ms.coin.addr, ms.coin.symbol) + `\n` +
                  `📥 Entry: $${fmtPrice(ms.coin.price)}\n` +
                  `💰 Position: ${pos.sizeNote || '$' + pos.size}${pos.walletLabel ? ` · ${pos.walletLabel}` : ''}\n` +
                  `🛑 SL: $${fmtPrice(pos.currentSL || pos.sl)} (−30%)\n` +
                  `🔗 [Chart](${ms.coin.dexUrl})`
                );
              }
            } catch (enterErr) {
              enteredToday.delete(addr);
              await sendTelegram(`❌ *ENTRY ERROR — ${ms.coin.symbol}*\n${enterErr.message}`);
            }
          }
          continue;
        }

        // ── /check card: Enter Trade (manual entry) ─────────────────────────────
        if (data.startsWith('check_enter:')) {
          const addr = data.slice('check_enter:'.length);
          const st = checkState.get(addr);
          if (!st || Date.now() - st.t > CHECK_TTL_MS) await sendTelegram(`⏰ This check card has expired — send /check ${addr} again.`);
          else if (enteredToday.has(addr)) await sendTelegram(`ℹ️ *${st.coin.symbol}* was already entered this session.`);
          else {
            checkState.delete(addr);   // one tap = one entry
            enteredToday.add(addr);
            await sendTelegram(`⏳ Entering *${mslClean(st.coin.symbol)}* at the live price…`);
            try {
              const { pair } = await checkFetchPair(addr);   // fresh price: the card may be minutes old
              if (!pair || !(parseFloat(pair.priceUsd) > 0)) throw new Error('no live price on DexScreener');
              const coin = checkCoin(addr, pair);
              const pos = await enterPosition(coin, { isManual: true });
              if (!pos) {
                enteredToday.delete(addr);
                await sendTelegram(`⛔ *${mslClean(coin.symbol)}* not entered${coin._blockReason ? ' — ' + String(coin._blockReason).replace(/[_*`\[\]]/g, ' ') : ''}`);
              } else {
                alertCooldown.set(addr, Date.now());
                await sendTelegram(
                  `${pos.tradingMode === 'real' ? '💰 *ENTERED — REAL TRADE*' : '✅ *ENTERED — PAPER TRADE*'}\n\n*${mslClean(coin.symbol)}* — ${mslClean(coin.name)}\n` +
                  `📥 Entry: $${fmtPrice(coin.price)}\n💰 Position: ${pos.sizeNote || '$' + pos.size}${pos.walletLabel ? ` · ${pos.walletLabel}` : ''}\n🛑 SL: $${fmtPrice(pos.currentSL || pos.sl)}\n🔗 [Chart](${coin.dexUrl})`);
              }
            } catch (e) { enteredToday.delete(addr); await sendTelegram(`❌ *ENTRY ERROR — ${mslClean(st.coin.symbol)}*\n${String(e.message).slice(0, 200)}`); }
          }
          continue;
        }
        // ── /check card: "I bought it — adopt now" (real: orphan adoption · paper: wallet guard) ──
        if (data.startsWith('check_adopt:')) {
          const addr = data.slice('check_adopt:'.length);
          try {
            const real = ((await getTradingConfig()).tradingMode || 'paper') === 'real';
            if (NO_ADOPT.has(addr)) await sendTelegram(`This token is on your no-adopt list, so the bot will not adopt it. /adopt ${addr} removes it from the list.`);
            else {
              if (real) await detectAndRecoverOrphans(true); else await guardScan(true);
              const held = real ? ((await getOpenPositions()) || []).some(p => p.address === addr) : GUARD.has(addr);
              if (!held) await sendTelegram(`👛 Not adopted yet. Buy it in the bot wallet first (only a token worth $1 or more is adopted), then tap the button again or wait: the bot scans the wallet every ${real ? '5' : '15'} seconds anyway.`);
              // when it is held, the adoption alert has just been sent by the adoption code itself
            }
          } catch (e) { await sendTelegram(`⚠️ Adopt scan failed: ${String(e.message).slice(0, 160)}`); }
          continue;
        }

        // ── MANUAL SKIP: user tapped "Skip" on a signal alert ─────────────────
        if (data.startsWith('manual_skip:')) {
          const addr = data.slice('manual_skip:'.length);
          const ms   = manualAlertState.get(addr);
          if (ms && !ms.skipped) {
            ms.skipped = true;
            manualAlertState.set(addr, ms);
            await sendTelegram(`👋 *${ms.coin.symbol}* skipped — alerts for this coin will pause until the next window (~${Math.ceil(MANUAL_WINDOW_MS/60000)} min).`);
          } else {
            await sendTelegram(`ℹ️ This alert has already expired or been acted on.`);
          }
          continue;
        }

        if (data.startsWith('bg_view:')) {
          // User tapped a hidden coin row — show its full status
          const posId   = data.slice('bg_view:'.length);
          const allPos  = await getOpenPositions();
          const pos     = allPos.find(p => p.id === posId);
          if (!pos) {
            await sendTelegram(`ℹ️ Position not found — it may have already closed.`);
          } else {
            const price   = pos.currentPrice || pos.entryPrice;
            const gain    = (price - pos.entryPrice) / pos.entryPrice * 100;
            const holdH   = ((Date.now() - pos.enteredAt) / 3600000).toFixed(1);
            await sendTelegram(
              `📦 *HIDDEN — ${pos.symbol}* ${pos.strategyLabel}\n\n` +
              `💵 Entry: $${fmtPrice(pos.entryPrice)}\n` +
              `📈 Now: $${fmtPrice(price)} · Gain: ${gain >= 0 ? '+' : ''}${gain.toFixed(1)}%\n` +
              `⏱ Held: ${holdH}h\n` +
              `🛑 SL: $${fmtPrice(pos.currentSL || 0)}\n` +
              `📊 Remaining: ${(pos.remaining * 100).toFixed(0)}%\n` +
              `🔗 [Chart](${pos.dexUrl})\n\n` +
              `_Use /clearall or the dashboard to close manually._`
            );
          }
        }
        continue;
      }

      const text    = (update.message?.text || '').trim().toLowerCase();
      const rawText = (update.message?.text || '').trim();          // preserve case for PRO signal parser
      const chatId  = String(update.message?.chat?.id || '');

      // ── chatId mismatch guard — log once so Fly.io logs show the mismatch ────
      if (chatId !== TELEGRAM_CHAT) {
        if (chatId) console.log(`[CMD] Ignored msg from chatId=${chatId} (expected=${TELEGRAM_CHAT})`);
        continue;
      }

      // ── /ping — simplest possible command test ───────────────────────────────
      if (text === '/ping') {
        await sendTelegram(`🏓 *pong* — commands working ✅\nChat ID: \`${chatId}\`\nOffset: ${telegramOffset}`);
        continue;
      }

      if (text === '/restart' || text === '/restart_day') {
        if (dayHaltedToday) {
          // Directly perform restart — no Firestore round-trip needed
          await db.collection('paper_config').doc('control').set(
            { restartDay: true }, { merge: true }
          );
          await sendTelegram('⏳ Restart queued — will apply within 5 seconds.');
        } else {
          // Day is running fine — still allow restart (clears state / counters)
          await db.collection('paper_config').doc('control').set(
            { restartDay: true }, { merge: true }
          );
          await sendTelegram('✅ Day reset queued — loss counter & cooldowns will clear shortly.');
        }
      }

      if (text === '/status') {
        const stats      = await getDailyStats();
        const cfg        = await getTradingConfig();
        const mode       = (cfg.tradingMode || 'paper').toUpperCase();
        const botPaused  = cfg.running === false;
        const state      = botPaused      ? '⏸ PAUSED (running=false in DB)'
                         : dayHaltedToday ? '🚨 HALTED (daily limit)'
                         : '✅ Running';
        const posSize    = parseFloat(cfg.positionSize) || POSITION_SIZE;

        // ── Balance breakdown ────────────────────────────────────────────────────
        const startBal   = stats.startBalance || (POSITION_SIZE * MAX_POSITIONS);
        const grossProfit = stats.grossProfit  || 0;
        const grossLoss   = stats.grossLoss    || 0;
        const fees        = stats.dailyFees    || 0;
        const netPnL      = grossProfit - grossLoss;   // fees already baked into fill-price PnL
        const currentBal  = startBal + netPnL;
        const netPct      = ((netPnL / startBal) * 100).toFixed(1);
        const netStr      = netPnL >= 0
          ? `+$${netPnL.toFixed(2)} (+${netPct}%)`
          : `-$${Math.abs(netPnL).toFixed(2)} (${netPct}%)`;

        const pausedNote = botPaused
          ? `\n⚠️ _Bot is PAUSED — set running=true in Firebase to resume_`
          : '';
        const entryNote = autoEntryPaused
          ? `\n⏸ _Auto-entry PAUSED — signals alert only. /pauseentry off to resume._`
          : '';

        // Nov-24: Show diagnostic P&L when diagnostic mode is active
        let diagStatusLine = '';
        if (diagnosticMode) {
          try {
            const dTrades = await getDiagTrades(); // cached 5 min
            const dNet    = dTrades.reduce((s, t) => s + (t.pnl || 0), 0);
            const dWins   = dTrades.filter(t => (t.pnl || 0) > 0).length;
            const dWinPct = dTrades.length > 0 ? Math.round(dWins / dTrades.length * 100) : 0;
            const dSign   = dNet >= 0 ? '+' : '-';
            const dMode   = diagnosticReal ? 'REAL' : 'PAPER';
            diagStatusLine = `\n─────────────────────\n` +
              `🔬 *Diagnostic (${dMode})*: ${dTrades.length} closed\n` +
              `Net P&L: *${dSign}$${Math.abs(dNet).toFixed(2)}* | Win rate: ${dWinPct}%`;
          } catch(e) {
            console.warn('[STATUS] diag P&L fetch error:', e.message);
          }
        }

        await sendTelegram(
          `📊 *STATUS*\n\n` +
          `${state} · *${mode} mode*\n🏷 Build: \`${BUILD_LABEL}\`\n\n` +
          `💰 Starting capital: *$${startBal.toFixed(2)}*\n` +
          `💵 Current balance:  *$${currentBal.toFixed(2)}*\n\n` +
          `📈 Gross profit:   +$${grossProfit.toFixed(2)}\n` +
          `📉 Gross loss:     -$${grossLoss.toFixed(2)}\n` +
          `─────────────────────\n` +
          `🏆 Net P&L: *${netStr}*\n` +
          `💸 Fees (in P&L):  $${fees.toFixed(2)}\n\n` +
          `Position size: *$${posSize.toFixed(2)}* · Limit: ${(DAILY_LOSS_LIMIT * 100).toFixed(0)}%\n` +
          `Scan #: ${scanCount}${pausedNote}${entryNote}${diagStatusLine}\n\n` +
          `_/stats · /ping · /setsize · /mode paper|real · /wallets_`
        );
      }

      // ── /recover — manually trigger orphan token scan ───────────────────────
      if (text === '/recover') {
        const rcfg = await getTradingConfig();
        if ((rcfg.tradingMode || 'paper') !== 'real') {
          await sendTelegram('⚠️ /recover only works in REAL mode. Currently in paper mode.');
          continue;
        }
        await sendTelegram('🔍 Scanning wallet for untracked tokens...');
        const rCount = await detectAndRecoverOrphans(true); // force = bypass rate limit
        if (rCount === 0) {
          await sendTelegram('✅ No orphan tokens found — all wallet tokens are tracked.');
        }
        // Individual alerts sent inside detectAndRecoverOrphans for each found token
        continue;
      }

      if (text === '/stats') {
        const stats       = await getDailyStats();
        const grossProfit = stats.grossProfit    || 0;
        const grossLoss   = stats.grossLoss      || 0;
        const fees        = stats.dailyFees      || 0;
        const netRevenue  = grossProfit - grossLoss;   // fees baked into fill-price PnL
        const capital     = stats.capitalDeployed || 0;
        const winRate     = stats.trades > 0 ? ((stats.wins/stats.trades)*100).toFixed(0) : '—';
        const tierBreakdown = buildTierBreakdown(stats);
        await sendTelegram(
          `📈 *DAILY REVENUE REPORT*\n\n` +
          `✅ Gross profit:  +$${grossProfit.toFixed(2)}\n` +
          `❌ Gross loss:    -$${grossLoss.toFixed(2)}\n` +
          `─────────────────────\n` +
          `🏆 Net revenue:   ${netRevenue>=0?'+':''}$${netRevenue.toFixed(2)}\n` +
          `💸 Fees (in P&L): $${fees.toFixed(2)}\n\n` +
          `💼 Capital deployed: $${capital.toFixed(2)}\n` +
          `📊 Trades: ${stats.trades} · Win rate: ${winRate}% (${stats.wins}W/${stats.losses}L)\n` +
          `💰 Running P&L: ${stats.realizedPnL>=0?'+':''}$${stats.realizedPnL.toFixed(2)}\n\n` +
          `*Tier P&L (best → worst):*\n${tierBreakdown}`
        );
      }

      // ── /mode paper  or  /mode real ──────────────────────────────────────────
      if (text.startsWith('/mode ')) {
        const newMode = text.split(' ')[1]?.trim();
        if (newMode === 'paper' || newMode === 'real') {
          await db.collection('paper_config').doc('control').set(
            { tradingMode: newMode }, { merge: true }
          );
          _tradingCfg = null; // bust cache
          const emoji = newMode === 'real' ? '💰' : '📄';
          await sendTelegram(
            `${emoji} *Mode switched to ${newMode.toUpperCase()}*\n\n` +
            (newMode === 'real'
              ? `Real trades will execute on connected wallets.\nSend /wallets to review wallet setup.`
              : `Paper (simulated) trading active. No real funds used.`)
          );
        } else {
          await sendTelegram('Usage: `/mode paper` or `/mode real`');
        }
      }

      // ── /wallets ─────────────────────────────────────────────────────────────
      if (text === '/wallets') {
        _walletsCache = null; // force fresh read
        const wallets = await getWallets();
        const cfg     = await getTradingConfig();
        const mode    = cfg.tradingMode || 'paper';
        if (!wallets.length) {
          await sendTelegram(
            `👛 *No wallets configured*\n\n` +
            `Add wallets in the dashboard or Firestore:\n` +
            `Collection: \`paper_config/wallets/slots\`\n` +
            `Fields: label, address, chain (solana/ethereum/bsc/base), active, receiveProceeds, envKey (WALLET\\_1…5)\n\n` +
            `Set private keys in Fly.io secrets:\n\`WALLET_1_PRIVATE_KEY\`, \`WALLET_2_PRIVATE_KEY\`, …`
          );
        } else {
          const lines = wallets.map(w => {
            const hasKey = !!process.env[`${w.envKey}_PRIVATE_KEY`];
            const keyIcon = mode === 'real' ? (hasKey ? '🔑' : '⚠️ no key') : '';
            const procIcon = w.receiveProceeds ? '💸' : '';
            return `• *${w.label}* (${w.chain}) ${keyIcon}${procIcon}\n  \`${w.address.slice(0, 8)}…${w.address.slice(-4)}\``;
          });
          await sendTelegram(
            `👛 *Wallets* — ${mode.toUpperCase()} mode\n\n` +
            lines.join('\n') + '\n\n' +
            `🔑 = key present · 💸 = receives proceeds\n` +
            `⚠️ = missing Fly.io secret`
          );
        }
      }

      // ── /addfunds <amount> ────────────────────────────────────────────────────
      if (text.startsWith('/addfunds')) {
        const parts  = text.split(' ');
        const amount = parseFloat(parts[1]);
        if (!amount || amount <= 0) {
          await sendTelegram('Usage: `/addfunds 500` — adds $500 to the trading balance');
        } else {
          await db.collection('paper_config').doc('control').set(
            { addFunds: amount }, { merge: true }
          );
          await sendTelegram(`⏳ Adding $${amount.toFixed(2)} to balance — will apply within 30 seconds.`);
        }
      }

      // ── /close SYMBOL|ADDRESS — sell one specific position ───────────────────
      // /close ONI          → closes by symbol (if unique)
      // /close <CA>         → closes by full token address (always precise)
      // If symbol matches multiple positions, bot lists them with short addresses
      // so the user can re-send with the full CA to pick the right one.
      if (text.startsWith('/close ')) {
        const closeArg = rawText.slice('/close '.length).trim(); // preserve case for CA
        if (!closeArg) {
          await sendTelegram('❌ Usage:\n`/close ONI` — close by symbol\n`/close <token address>` — close by contract address (precise)');
        } else {
          const allPos = await getOpenPositions();
          // Try exact address match first (CA provided)
          let matches = allPos.filter(p => (p.address || '').toLowerCase() === closeArg.toLowerCase());
          // Fall back to symbol match
          if (!matches.length) {
            matches = allPos.filter(p => (p.symbol || '').toUpperCase() === closeArg.toUpperCase());
          }
          if (!matches.length) {
            await sendTelegram(`❌ No open position found for *${closeArg}*.\nCheck spelling or use /clearall to close everything.`);
          } else if (matches.length > 1) {
            // Multiple positions with same symbol — list them so user can pick by CA
            const lines = matches.map((p, i) => {
              const gain = p.entryPrice ? ((( p.currentPrice || p.entryPrice) - p.entryPrice) / p.entryPrice * 100).toFixed(1) : '?';
              return `${i + 1}. *${p.symbol}* · ${gain}% · \`${p.address}\``;
            }).join('\n');
            await sendTelegram(
              `⚠️ *${matches.length} positions found for ${closeArg.toUpperCase()}*\n\n` +
              `${lines}\n\n` +
              `Re-send with the full address to close a specific one:\n` +
              `\`/close <address>\``
            );
          } else {
            // Exactly one match — close it
            const pos = matches[0];
            try {
              const price   = await getCurrentPrice(pos.address, pos.chain) || pos.entryPrice;
              const exitPnl = (price - pos.entryPrice) / pos.entryPrice * (pos.size || POSITION_SIZE) * (pos.remaining || 1);
              const pnl     = (pos.pnl || 0) + exitPnl;
              await sendTelegram(`⏳ Closing *${pos.symbol}* at $${fmtPrice(price)}…`);
              const _result = await realClose(pos, price, 'MANUAL_CLOSE_CMD', pnl);
              if (!_result?.ok) {
                await sendTelegram(`⛔ Close failed for *${pos.symbol}* — try again or use /clearall.`);
              } else {
                await updateDailyStats(exitPnl, exitPnl > 0, false, calcExitFeeUsd(pos, price, price, pos.remaining || 1, _result.exitImpactPct), pos.strategyId ?? null);
                enteredToday.delete(pos.address);
                const pnlStr = exitPnl >= 0
                  ? `+$${exitPnl.toFixed(2)} ✅`
                  : `-$${Math.abs(exitPnl).toFixed(2)} ❌`;
                await sendTelegram(
                  `🚫 *CLOSED — ${pos.symbol}*\n\n` +
                  `Exit price: $${fmtPrice(price)}\n` +
                  `P&L: *${pnlStr}*\n` +
                  `${_result.txHash ? `📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
                );
              }
            } catch(e) {
              console.error(`[CLOSE CMD] Failed for ${pos.symbol}:`, e.message);
              await sendTelegram(`⛔ Error closing *${pos.symbol}*: ${e.message}`);
            }
          }
        }
        continue;
      }

      // ── /clearall — force-close every open position ───────────────────────────
      if (text === '/clearall') {
        const allPos = await getOpenPositions();
        if (!allPos.length) {
          await sendTelegram('✅ No open positions to clear.');
        } else {
          await sendTelegram(`🧹 *CLEARING ALL POSITIONS* (${allPos.length} open)…`);
          let cleared = 0;
          for (const pos of allPos) {
            try {
              const price   = await getCurrentPrice(pos.address, pos.chain) || pos.entryPrice;
              const exitPnl = (price - pos.entryPrice) / pos.entryPrice * (pos.size || POSITION_SIZE) * (pos.remaining || 1);
              const pnl     = (pos.pnl || 0) + exitPnl;
              const _result = await realClose(pos, price, 'MANUAL_CLEARALL', pnl);
              if (!_result?.ok) continue;
              await updateDailyStats(exitPnl, exitPnl > 0, !!pos.isManual, 0, pos.strategyId ?? null);
              enteredToday.delete(pos.address);
              cleared++;
            } catch(e) {
              console.error(`[CLEARALL] Failed to close ${pos.symbol} (${pos.id}):`, e.message);
            }
          }
          await sendTelegram(`✅ *Cleared ${cleared}/${allPos.length} positions.*`);
        }
      }

      // ── /clearreal — wipe ghost real-mode positions (no real tx behind them) ───
      if (text === '/clearreal') {
        const snap = await db.collection('real_positions').where('status', '==', 'open').get();
        if (snap.empty) {
          await sendTelegram('✅ No open real positions found — nothing to clear.');
        } else {
          const batch = db.batch();
          snap.docs.forEach(doc => batch.delete(doc.ref));
          await batch.commit();
          await sendTelegram(
            `🗑 *Cleared ${snap.size} ghost real position(s)*\n\n` +
            `These were positions with no confirmed on-chain transaction.\n` +
            `Your actual wallet balance is *unchanged*.\n\n` +
            `_Switch to real mode with /mode real and run /status to confirm._`
          );
        }
      }

      // ── /setsize — show current size or update it ─────────────────────────────
      if (text === '/setsize') {
        // No argument: show current size
        const cfg  = await getTradingConfig();
        const size = parseFloat(cfg.positionSize) || POSITION_SIZE;
        await sendTelegram(`📏 *Current position size:* $${size.toFixed(2)}\nUse \`/setsize 10\` to change.`);
      }
      if (text.startsWith('/setsize ')) {
        const parts   = text.split(' ');
        const newSize = parseFloat(parts[1]);
        if (!newSize || newSize < 1) {
          await sendTelegram('❌ Usage: `/setsize 10` (minimum $1)');
        } else {
          await db.collection('paper_config').doc('control').set(
            { positionSize: newSize }, { merge: true }
          );
          _tradingCfg = null; // bust cache so new size is picked up immediately
          await sendTelegram(`✅ *Position size set to $${newSize.toFixed(2)}*\n_New trades will use this size. Existing positions are unchanged._`);
        }
      }

      // ── /filter — set session-scoped age/mcap/vol restrictions ─────────────────
      if (text.startsWith('/filter')) {
        const args = text.slice(7).trim();
        if (!args || args === 'clear' || args === 'off') {
          sessionFilters = { minAgeDays: null, maxAgeDays: null, minMcap: null, maxMcap: null, minVol: null, maxVol: null, minLiq: null, maxLiq: null };
          await saveSessionFilters();
          await sendTelegram(`✅ *SESSION FILTERS CLEARED*\n\nBot will scan all coins matching its normal strategies.`);
          continue;
        }
        if (args === 'status' || args === 'show') {
          await sendTelegram(`🔍 *ACTIVE SESSION FILTERS*\n\n${fmtSessionFilters()}`);
          continue;
        }
        const newFilters = { ...sessionFilters };
        const errors = [];
        for (const part of args.split(/\s+/)) {
          const eqIdx = part.indexOf('=');
          if (eqIdx < 0) { errors.push(`Invalid: ${part}`); continue; }
          const k = part.slice(0, eqIdx).toLowerCase();
          const v = part.slice(eqIdx + 1);
          if (k === 'age') {
            const r = parseFilterRange(v, true);
            newFilters.minAgeDays = r.min; newFilters.maxAgeDays = r.max;
          } else if (k === 'mcap') {
            const r = parseFilterRange(v, false);
            newFilters.minMcap = r.min; newFilters.maxMcap = r.max;
          } else if (k === 'vol') {
            const r = parseFilterRange(v, false);
            newFilters.minVol = r.min; newFilters.maxVol = r.max;
          } else if (k === 'liq' || k === 'liquidity') {
            const r = parseFilterRange(v, false);
            newFilters.minLiq = r.min; newFilters.maxLiq = r.max;
          } else {
            errors.push(`Unknown filter: ${k} (use age, mcap, vol, liq)`);
          }
        }
        if (errors.length) {
          await sendTelegram(
            `⚠️ *FILTER ERROR*\n\n${errors.join('\n')}\n\n` +
            `*Usage:* /filter age=18m-4h mcap=10k-100k liq=8k-100k\n` +
            `Examples:\n· /filter liq=8k-100k (liquidity range)\n· /filter age=30m-2h liq=10k+ (young coins with liq)\n· /filter age=1-15d mcap=1m+ vol=50k+\n· /filter clear\n\n` +
            `_Age units: m/min (minutes), h/hr (hours), d (days), mo (months)_`
          );
          continue;
        }
        sessionFilters = newFilters;
        await saveSessionFilters();
        await sendTelegram(
          `✅ *SESSION FILTERS SET*\n\n${fmtSessionFilters()}\n\n` +
          `Bot will only auto-enter coins matching ALL active filters.\n` +
          `_Send /filter clear to remove restrictions._`
        );
        continue;
      }

      // ── /track — register an already-held position for bot monitoring ────────────
      // Usage: /track <address> <token_qty> [sl=10 tp1=25 tp2=75 tp3=200]
      if (text.startsWith('/track ')) {
        const parts = text.slice(7).trim().split(/\s+/);
        const addr  = parts[0];
        const qty   = parseFloat(parts[1]);
        if (!addr || isNaN(qty) || qty <= 0) {
          await sendTelegram(
            `⚠️ *TRACK USAGE*\n\n` +
            `/track <address> <token_qty>\n` +
            `Optional: sl=10 tp1=25 tp2=75 tp3=200\n\n` +
            `Example:\n/track 7xKX...abcd 1500000\n/track 7xKX...abcd 1500000 sl=12 tp1=30 tp2=80 tp3=250`
          );
          continue;
        }
        // Parse optional SL/TP overrides (percentages)
        const optOverrides = {};
        for (const p of parts.slice(2)) {
          const [k, v] = p.split('=');
          if (!k || !v) continue;
          const pct = parseFloat(v);
          if (isNaN(pct)) continue;
          if (k === 'sl')  optOverrides.sl  = pct;
          if (k === 'tp1') optOverrides.tp1 = pct;
          if (k === 'tp2') optOverrides.tp2 = pct;
          if (k === 'tp3') optOverrides.tp3 = pct;
        }
        await sendTelegram(`🔍 Fetching price for tracked position…`);
        try {
          const _trackR   = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${addr}`);
          const _trackD   = JSON.parse(_trackR.body);
          const _pairs    = (_trackD.pairs || []).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
          const pairData  = _pairs[0] || null;
          if (!pairData) {
            await sendTelegram(`⚠️ Could not find pair data for that address. Check the contract address and try again.`);
            continue;
          }
          const price = parseFloat(pairData.priceUsd || 0);
          if (!price) {
            await sendTelegram(`⚠️ Price not available for this token right now.`);
            continue;
          }
          const posSize = price * qty;
          const coin = {
            symbol:   pairData.baseToken?.symbol || '?',
            name:     pairData.baseToken?.name   || '',
            addr,
            chain:    pairData.chainId,
            price,
            liq:      pairData.liquidity?.usd || 0,
            mcap:     pairData.fdv || pairData.marketCap || 0,
            score:    100,
            dexUrl:   `https://dexscreener.com/${pairData.chainId}/${pairData.pairAddress}`,
            strategy: MANUAL_STRATEGY,
            ageDays:  pairData.pairCreatedAt ? (Date.now() - pairData.pairCreatedAt) / 86400000 : 0,
          };
          const pos = await enterPosition(coin, {
            sizeFixed:    posSize,       // lock dollar size = price × qty
            tokenAmount:  qty,           // actual tokens held (for real-mode exit)
            skipSwap:     true,          // already holding — no buy tx
            isManual:     true,
            isTracked:    true,
            ...optOverrides,             // sl, tp1, tp2, tp3 as % overrides
          });
          if (!pos) {
            await sendTelegram(`⚠️ Could not open tracked position (no wallet for chain ${coin.chain}?).`);
            continue;
          }
          const slPct  = ((pos.sl  - pos.entryPrice) / pos.entryPrice * 100).toFixed(1);
          const tp1Pct = ((pos.tp1 - pos.entryPrice) / pos.entryPrice * 100).toFixed(1);
          const tp3Pct = ((pos.tp3 - pos.entryPrice) / pos.entryPrice * 100).toFixed(1);
          await sendTelegram(
            `📌 *POSITION TRACKED*\n\n` +
            `*${coin.symbol}* @ ${fmtPrice(price)}\n` +
            `Holdings: ${qty.toLocaleString()} tokens ≈ $${posSize.toFixed(2)}\n\n` +
            `SL: ${fmtPrice(pos.sl)} (${slPct}%)\n` +
            `TP1: ${fmtPrice(pos.tp1)} (+${tp1Pct}%)\n` +
            `TP3: ${fmtPrice(pos.tp3)} (+${tp3Pct}%)\n\n` +
            `_Bot will monitor and execute exits automatically._`
          );
          enteredToday.add(addr);
        } catch(e) {
          console.error('[TRACK]', e.message);
          await sendTelegram(`⚠️ Track failed: ${e.message}`);
        }
        continue;
      }

      // ── /watching — show near-miss coins currently being monitored ──────────────
      if (text === '/watching') {
        if (!watchingCoinsSnapshot || watchingCoinsSnapshot.length === 0) {
          await sendTelegram(`👀 *WATCHING* — No near-miss coins right now\n\n_Bot is scanning; coins that score close to the entry threshold will appear here._`);
        } else {
          const seenSym = new Set();
          const top = watchingCoinsSnapshot
            .sort((a, b) => b.score - a.score)
            .filter(c => { if (seenSym.has(c.symbol)) return false; seenSym.add(c.symbol); return true; })
            .slice(0, 6);
          const ageStr = c => c.ageMinutes < 60
            ? `${Math.round(c.ageMinutes)}min`
            : `${(c.ageMinutes / 60).toFixed(1)}h`;
          const lines = top.map(c =>
            `• *${c.symbol}* — ${c.strategy.label} · Score: *${c.score}/100*\n` +
            `  Age: ${ageStr(c)} | m5: ${c.m5Ch>0?'+':''}${c.m5Ch.toFixed(1)}% | h1: ${c.ch1!=null?(c.ch1>0?'+':'')+c.ch1.toFixed(1)+'%':'—'} | Buy: ${c.buyPct.toFixed(0)}%`
          );
          await sendTelegram(
            `👀 *WATCHING — NOT ENTERING*\n\n` +
            lines.join('\n\n') +
            `\n\n_Needs score ≥ ${MIN_SCORE} to enter automatically_`
          );
        }
      }

      // ── /gates — on-demand gate diagnostic ──────────────────────────────────────
      if (text === '/gates') {
        const gp = gatePeriodStats;
        const lp = lpPeriodStats;
        const sp = stratPeriodStats;
        const total = gp.total;
        if (total === 0 && lp.checked === 0) {
          await sendTelegram(`📊 *GATE STATS* — No data yet\n\n_Stats accumulate between heartbeats (every 20 scans ≈ 5 min). Check back after the next scan cycle._`);
        } else {
          const allRej = Object.entries({
            dex:gp.dex, mom:gp.mom, dead:gp.dead, young:gp.young,
            noMatch:gp.noMatch, ratio:gp.ratio, avgT:gp.avgT,
            noAct:gp.noAct, age:gp.age, live:gp.live,
            honey:gp.honey, txns:gp.txns, liqFloor:gp.liqFloor,
            chain:gp.chain, price:gp.price
          }).filter(([,v]) => v > 0).sort(([,a],[,b]) => b-a)
            .map(([k,v]) => `  ${k}: ${v}`).join('\n');
          const lpStatus = lp.checked > 0
            ? `Checked: ${lp.checked} → Passed: ${lp.passed}\n  Fail risk: ${lp.failRisk} | Fail liq: ${lp.failLiq} | Fail ratio: ${lp.failRatio}` +
              (lp.rcFail > 0 ? `\n  ⚠️ RC API failures: ${lp.rcFail}` : '')
            : '  No coins checked yet this period';
          const stratLine = `BB:${sp.bb} AM:${sp.am} SC:${sp.sc} OR:${sp.or} PS:${sp.ps}`;
          const gs = gateSimStats;
          const simTopGlobal = Object.entries({
            liqFloor:gs.liqFloor, honey:gs.honey, txns:gs.txns, avgT:gs.avgT, ratio:gs.ratio,
            youngBuy:gs.youngBuy, youngTxns:gs.youngTxns, dead:gs.dead, noAct:gs.noAct,
            dex:gs.dex, age:gs.age, mom:gs.mom
          }).filter(([,v]) => v > 0).sort(([,a],[,b]) => b-a).slice(0,8)
            .map(([k,v]) => `  ${k}: ${v}`).join('\n');
          const simStratBlock = [
            `  BB: age:${gs.bbAge} ch24:${gs.bbCh24} ch1:${gs.bbCh1} m5:${gs.bbM5Ch} buy:${gs.bbBuy} txns:${gs.bbTxns} liq:${gs.bbLiq}`,
            `  AM: m5:${gs.amM5Ch} buy:${gs.amBuy} txns:${gs.amTxns} liq:${gs.amLiq} ch1:${gs.amCh1}`,
            `  SC: age:${gs.scAge} m5:${gs.scM5Ch} buy:${gs.scBuy} txns:${gs.scTxns} liq:${gs.scLiq} avgT:${gs.scAvgT}`,
            `  OR: age:${gs.orAge} ch24:${gs.orCh24} ch1:${gs.orCh1} buy:${gs.orBuy} liq:${gs.orLiq} b24:${gs.orBuys24}`,
            `  PS: age:${gs.psAge} ch1:${gs.psCh1} m5:${gs.psM5Ch} buy:${gs.psBuy} txns:${gs.psTxns} liq:${gs.psLiq}`,
          ].join('\n');
          const simLpBlock = `  BB:${gs.lpBB} AM:${gs.lpAM} SC:${gs.lpSC} OR:${gs.lpOR} PS:${gs.lpPS} ratio:${gs.lpRatio}`;
          await sendTelegram(
            `📊 *GATE STATS* (since last heartbeat)\n\n` +
            `*Global gate* — ${total} processed\n${allRej || '  (no rejections recorded)'}\n\n` +
            `*LP / RugCheck gate*\n${lpStatus}\n\n` +
            `*Strategies matched:* ${stratLine}\n\n` +
            `🔬 *Sim (${gs.total} coins — bypass-independent)*\n` +
            `*Global independent blocks:*\n${simTopGlobal || '  (none)'}\n\n` +
            `*LP liq simulation:*\n${simLpBlock}\n\n` +
            `*Strategy filter simulation:*\n${simStratBlock}`
          );
        }
      }

      // ── /skipgates — toggle global filter bypass ────────────────────────────────
      if (text === '/skipgates') {
        globalGatesBypass = !globalGatesBypass;
        await saveBypassFlags(); // ← persists across restarts
        const state = globalGatesBypass ? 'OFF 🚫' : 'ON ✅';
        const icon  = globalGatesBypass ? '⚠️' : '✅';
        await sendTelegram(
          `${icon} *GLOBAL GATES: ${state}*\n\n` +
          (globalGatesBypass
            ? `All global filters are now *bypassed* (saved — survives restarts).\n\n` +
              `Bypassed: liq floor, honeypot, anti-manip (avgTrade/txns/ratio), young coin gate, dead coin guard, activity gate, DEX gate, age gate, momentum gate, live price decline.\n\n` +
              `*Only price > 0 and valid chain/address checks remain.*\n\n` +
              `Coins now go straight to strategy-specific scoring.\n\n` +
              `⚠️ _Send /skipgates again to restore gates._`
            : `All global filters *restored* to normal (saved — survives restarts).\n\n` +
              `Run /status to confirm the bot is scanning correctly.`
          )
        );
        continue;
      }

      // ── /skiptiers — toggle tiered entry-gate bypass ────────────────────────────
      if (text === '/skiptiers') {
        tierGateBypass = !tierGateBypass;
        await saveBypassFlags();
        const state = tierGateBypass ? 'OFF 🚫' : 'ON ✅';
        const icon  = tierGateBypass ? '⚠️' : '✅';
        await sendTelegram(
          `${icon} *TIER GATES: ${state}*\n\n` +
          (tierGateBypass
            ? `Tiered entry gates are now *bypassed* (saved — survives restarts).\n\n` +
              `Bypassed: age and buy/sell minimums per position-size tier ($1–$4, $5–$9, $10–$19, $20–$49, $50+).\n\n` +
              `⚠️ _Send /skiptiers again to restore._`
            : `Tiered entry gates *restored* (saved — survives restarts).\n\n` +
              `Coins now must meet age/activity requirements for their position-size tier before entry.`
          )
        );
        continue;
      }

      // ── /filter — set age/liq/mcap range for a specific strategy ───────────────
      // Usage: /filter PS age 10 60   /filter AM liq 8000 100000   /filter AM mcap 12000 500000
      // Values: age in minutes, liq/mcap in dollars (supports k suffix: 8k = 8000)
      if (text.startsWith('/filter ')) {
        const parseVal = v => {
          if (!v) return null;
          const s = String(v).toLowerCase().trim();
          return s.endsWith('k') ? parseFloat(s) * 1000 : parseFloat(s);
        };
        const parts = text.trim().split(/\s+/);
        const stratLabel = (parts[1] || '').toUpperCase();
        const param      = (parts[2] || '').toLowerCase();
        const minVal     = parseVal(parts[3]);
        const maxVal     = parseVal(parts[4]);

        const stratMap = { PS: 4, AM: 1, BB: 0, SC: 2, OR: 3 };
        const stratId  = stratMap[stratLabel];
        const strat    = STRATEGIES.find(s => s.id === stratId);

        if (!strat) {
          await sendTelegram(`❌ Unknown strategy *${stratLabel}*. Use: PS, AM, BB, SC, OR`);
          continue;
        }
        if (!['age','liq','mcap'].includes(param)) {
          await sendTelegram(`❌ Unknown param *${param}*. Use: age, liq, mcap`);
          continue;
        }
        if (isNaN(minVal) || isNaN(maxVal) || minVal < 0 || maxVal <= minVal) {
          await sendTelegram(`❌ Invalid range. Format: /filter ${stratLabel} ${param} MIN MAX`);
          continue;
        }

        if (param === 'age') {
          strat.minAgeMinutes = minVal;
          strat.maxAgeDays    = maxVal / 1440;
          await sendTelegram(
            `✅ *${stratLabel} age updated*\n\nMin: ${minVal} min · Max: ${maxVal} min (${(maxVal/60).toFixed(1)}h)\n\n_Applies immediately — survives until bot restart._`
          );
        } else if (param === 'liq') {
          strat.minLiq = minVal; strat.minLiqLocked = minVal; strat.maxLiq = maxVal;
          await sendTelegram(
            `✅ *${stratLabel} liquidity updated*\n\nMin: $${minVal.toLocaleString()} · Max: $${maxVal.toLocaleString()}\n\n_Applies immediately — survives until bot restart._`
          );
        } else if (param === 'mcap') {
          strat.minMcap = minVal; strat.maxMcap = maxVal;
          await sendTelegram(
            `✅ *${stratLabel} mcap updated*\n\nMin: $${minVal.toLocaleString()} · Max: $${maxVal.toLocaleString()}\n\n_Applies immediately — survives until bot restart._`
          );
        }
        continue;
      }

      // ── /skipstrats — toggle per-strategy filter bypass ─────────────────────────
      if (text === '/skipstrats') {
        strategyFiltersActive = !strategyFiltersActive;
        await saveBypassFlags(); // ← persists across restarts
        const state = strategyFiltersActive ? 'ON ✅' : 'OFF 🚫';
        const icon  = strategyFiltersActive ? '✅' : '⚠️';
        await sendTelegram(
          `${icon} *STRATEGY FILTERS: ${state}*\n\n` +
          (!strategyFiltersActive
            ? `All per-strategy filters are now *bypassed* (saved — survives restarts).\n\n` +
              `Bypassed: age gates, momentum thresholds, buy%, m5Txns, h1 requirements, liq floors, and all other strategy-specific scoring gates.\n\n` +
              `*Any coin that reaches strategy scoring will now match.*\n\n` +
              `⚠️ _Send /skipstrats again to restore filters._`
            : `Strategy filters *restored* to normal (saved — survives restarts).\n\n` +
              `Run /status to confirm.`
          )
        );
        continue;
      }

      // ── /skiplp — toggle LP lock bypass ─────────────────────────────────────────
      if (text === '/helius') {
        // Dec-13: read-only check that the Helius key works + running call counter (nothing else in the bot uses Helius yet).
        try {
          if (!HELIUS_KEY) { await sendTelegram('⚠️ HELIUS_API_KEY is not set in Fly secrets.'); return; }
          const slot = await heliusRpc('getSlot');
          const sup = await heliusRpc('getTokenSupply', ['So11111111111111111111111111111111111111112']);
          const hrs = ((Date.now() - heliusStats.since) / 3600000).toFixed(1);
          const per = Object.entries(heliusStats.byMethod).map(([m, n]) => `${m}: ${n}`).join(' · ');
          await sendTelegram(
            `🔑 *HELIUS: ✅ key works*\n` +
            `Current slot: ${slot} · wSOL supply read OK (${sup && sup.value ? sup.value.uiAmountString : '?'})\n` +
            `Last call: ${heliusStats.lastMs} ms\n\n` +
            `_Since restart (${hrs}h):_ calls *${heliusStats.calls}* · errors *${heliusStats.errors}*\n` +
            `${per}\n` +
            `${heliusStats.lastError ? 'Last error: ' + heliusStats.lastError + '\n' : ''}` +
            `\n*Safety gate* (mint check, blocks entry on fail): checked *${heliusSecStats.checked}* · passed *${heliusSecStats.passed}* · blocked authority *${heliusSecStats.blockedAuth}* · token-2022 *${heliusSecStats.blockedExt}* · failed check *${heliusSecStats.blockedError}* · cache hits ${heliusSecStats.cacheHits}\n` +
            `Credits used today (est.): *${heliusSecStats.creditsToday}* of our ${HELIUS_DAILY_CREDIT_CAP} cap\n\n` +
            `Free plan: 1M credits/month (~33k/day), 10 requests/sec. Standard RPC calls are billed ~1 credit each (per Helius docs, to be confirmed against the dashboard).`
          );
        } catch (e) { await sendTelegram(`⚠️ /helius failed: ${String(e.message).slice(0, 200)}`); }
        return;
      }

      if (text === '/guard') { await sendTelegramLong(guardCommand()); return; }

      if (text === '/check' || text.startsWith('/check ')) {
        try {
          const _ck = await checkCommand((rawText.split(/\s+/)[1] || '').trim());   // raw text: addresses are case-sensitive
          if (_ck.buttons) await sendTelegramWithButtons(_ck.text, _ck.buttons); else await sendTelegramLong(_ck.text);
        } catch (e) { await sendTelegram(`⚠️ /check error: ${String(e.message).slice(0, 200)}`); }
        return;
      }

      if (text === '/sl' || text.startsWith('/sl ')) {
        try { await sendTelegramLong(await mslCommand((update.message?.text || '').trim().split(/\s+/))); }   // raw text: token addresses are case-sensitive (text is lower-cased)
        catch (e) { await sendTelegram(`⚠️ /sl error: ${e.message}`); }
        return;
      }

      if (text === '/trend' || text.startsWith('/trend ')) {
        try { await sendTelegramLong(await trendCommand(text.split(/\s+/))); }
        catch (e) { await sendTelegram(`⚠️ /trend error: ${e.message}`); }
        return;
      }

      if (text === '/noadopt' || text.startsWith('/noadopt ') || text.startsWith('/adopt ')) {
        try { await sendTelegramLong(await noAdoptCommand(rawText.split(/\s+/))); }
        catch (e) { await sendTelegram(`⚠️ adopt command error: ${e.message}`); }
        return;
      }

      if (text === '/lock' || text.startsWith('/lock ')) {
        try { const p = text.split(/\s+/); await sendTelegramLong(lockCommand(p[1] || '', p[2])); }
        catch (e) { await sendTelegram(`⚠️ /lock error: ${e.message}`); }
        return;
      }

      if (text === '/calib' || text.startsWith('/calib ')) {
        try { const p = text.split(/\s+/); await sendTelegramLong(calibCommand(p[1] || '', p[2])); }
        catch (e) { await sendTelegram(`⚠️ /calib error: ${e.message}`); }
        return;
      }

      if (text === '/purenew' || text.startsWith('/purenew ')) {
        // Dec-14: pure spec mode — new entry gate, RQS re-entry and DYNAMIC4 stop, old decision layers bypassed for these trades
        try {
          const arg = text.split(/\s+/)[1] || '';
          if (arg === 'on' || arg === 'off') { pureModeEnabled = arg === 'on'; await saveBypassFlags(); }
          const all = (await getOpenPositions()) || [];
          const open = all.filter(p => p.pure);
          const ps = pureStats, hrs = ((Date.now() - ps.since) / 3600000).toFixed(1);
          const rj = (o) => Object.keys(o).length ? Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${String(k).replace(/[_*`\[\]]/g, ' ')} ${v}`).join(' · ') : 'none';
          const _tcfg = await getTradingConfig().catch(() => ({}));
          await sendTelegramLong(
            `🧪 *PURE MODE: ${pureModeEnabled ? '✅ ON' : '⛔ OFF'}* · build \`${BUILD_LABEL}\`\n` +
            `Entry: floors only (TA from ${PURE.TA_MIN}; tagged 30–39 / 40–49 / 50–59 / 60–69 / 70+) — floors D≥${PURE.FLOORS.D} M≥${PURE.FLOORS.M} S≥${PURE.FLOORS.S} B≥${PURE.FLOORS.B} T≥${PURE.FLOORS.T}, EPS stage ≤ ${PURE.EPS_MAX_STAGE} & raw < ${PURE.EPS_RAW_MAX}, Helius check\n` +
            `Re-entry: ${PURE.COOLDOWN_BARS}-bar cooldown, TA ≥ ${PURE.RE_TA_MIN}, RQS ≥ ${PURE.RQS_MIN}, ${PURE.CONFIRM_BARS}-bar confirmation (2 losses → TA ≥ ${PURE.WHIP2.ta} / RQS ≥ ${PURE.WHIP2.rqs}; 3 → off for the day)\n` +
            `Gates (paper): liquidity by age (${PURE.PROFILE.name} profile: 10k/15k/20k/30k), sellability (sells seen), supported pools, fresh data before entry, Helius mint check. Round-trip cost is logged, not enforced.\n` +
            `Exits: initial stop → DYNAMIC4 ratchet (v/a/q/c from the EPS score) · EPS stage 5 exit · rug/liquidity safety nets · daily loss limit 30%. No TP, no old trails, no time limit.\n\n` +
            `_Since restart (${hrs}h):_\n` +
            `Cleared the floors: *${ps.entryPassed}* → actually opened: *${ps.opened}* · stopped by a later gate: ${rj(ps.postRejects)}\n` +
            `Entry checks: *${ps.entryChecked}* · passed: *${ps.entryPassed}* (30–39: ${ps.bands.b30 || 0} · 40–49: ${ps.bands.b40 || 0} · 50–59: ${ps.bands.b50 || 0} · 60–69: ${ps.bands.b60 || 0} · 70+: ${ps.bands.b70 || 0}) · rejected by: ${rj(ps.entryRejects)}\n` +
            (() => {
              const d = pureDiag; if (!d.n) return '';
              const pc = (x) => Math.round(100 * x / d.n), av = (x, dp = 1) => (x / d.n).toFixed(dp);
              const top = [...d.top.values()].sort((a, b) => b.B - a.B).slice(0, 3).map(x => `B ${x.B} (TA ${x.ta}, M ${x.M})`).join(' · ');
              return `\n🔎 *Floor diagnostics* (${d.n} scored evaluations, each floor on its own)\n` +
                `Pass rate: D≥${PURE.FLOORS.D} ${pc(d.pass.D)}% · M≥${PURE.FLOORS.M} ${pc(d.pass.M)}% · S≥${PURE.FLOORS.S} ${pc(d.pass.S)}% · B≥${PURE.FLOORS.B} ${pc(d.pass.B)}% · T≥${PURE.FLOORS.T} ${pc(d.pass.T)}% · all five: *${d.all5}*\n` +
                `Average score: D ${av(d.sum.D)}/20 · M ${av(d.sum.M)}/20 · S ${av(d.sum.S)}/15 · B ${av(d.sum.B)}/25 · T ${av(d.sum.T)}/20\n` +
                `Buying pressure B spread: 0–2.5: ${d.bHist[0]} · 2.5–5: ${d.bHist[1]} · 5–7.5: ${d.bHist[2]} · 7.5–10: ${d.bHist[3]} · 10–12.5: ${d.bHist[4]} · 12.5+: ${d.bHist[5]} · best ${d.bMax}\n` +
                `B parts (avg of max): txn-ratio ${av(d.bParts.bvi)}/8 · net flow ${av(d.bParts.cvd)}/7 · acceleration ${av(d.bParts.bacc)}/5 · unique buyers 0/5 (no data)\n` +
                `M parts (avg of max): roc ${av(d.mParts.roc)}/7 · accel ${av(d.mParts.acc)}/5 · RSI ${av(d.mParts.rsi)}/4 · MACD ${av(d.mParts.macd)}/4\n` +
                (top ? `Highest B seen per coin: ${top}\n` : '') +
                `\n📐 *Floors by TA band* (evaluations · pass rate per floor · all five · exactly one floor short → which · avg points short when failing)\n` +
                ['30-39', '40-49', '50-59', '60-69', '70+'].map(bk => {
                  const b = pureBandDiag[bk]; if (!b.n) return `${bk}: no data\n`;
                  const pp = (k) => Math.round(100 * b.pass[k] / b.n) + '%';
                  const sh = (k) => { const f = b.n - b.pass[k]; return f ? (b.miss[k] / f).toFixed(1) : '0'; };
                  return `*${bk}*: ${b.n} evals · D ${pp('D')} M ${pp('M')} S ${pp('S')} B ${pp('B')} T ${pp('T')} · all five *${b.all5}*\n` +
                    `   0 floors short: ${b.fails[0]} · 1: ${b.fails[1]} (D ${b.only.D} M ${b.only.M} S ${b.only.S} B ${b.only.B} T ${b.only.T}) · 2: ${b.fails[2]} · 3+: ${b.fails[3] + b.fails[4] + b.fails[5]}\n` +
                    `   avg short by: D ${sh('D')} M ${sh('M')} S ${sh('S')} B ${sh('B')} T ${sh('T')}\n` +
                    `   if B floor were 0/2/4/5/6/8 → coins passing all five: ${[0, 2, 4, 5, 6, 8].map(x => b.whatIfB[x]).join(' / ')}\n`;
                }).join('') + '\n';
            })() +
            `Re-entry watching: *${pureReentryWatch.size}* now · armed ${ps.reWatched} · re-entered ${ps.reEntered} · dropped by cap ${ps.reExpired} · dropped dead (liq <25% of min for 2h) ${ps.reDead} · suspended ${ps.reSuspended}\n` +
            `Re-entry blocked by: ${rj(ps.reRejects)}\n` +
            `📡 Real trade flow: lookups ok ${_tfStats.ok}/${_tfStats.tries} · rate-limited ${_tfStats.r429} · errors ${_tfStats.err} · direction unreadable ${_tfStats.noMatch} · skipped (budget) ${_tfStats.budget} · paused ${_tfStats.paused} · entry checks that used it ${_tfStats.usedEntry} · coins with fresh flow now ${[...TRADE_FLOW.values()].filter(v => Date.now() - v.fetchedAt < 120000).length} · HTTP ${Object.entries(_tfStats.status).map(([k, v]) => k + '×' + v).join(' ') || '-'}\n` +
            (pureReentryWatch.size ? `Watch list (coin · mins since exit · age · liquidity vs minimum · TA · RQS · last block):\n` + [...pureReentryWatch.values()].slice(0, 12).map(w => `  ${w.symbol} · ${Math.round((Date.now() - w.exitTime) / 60000)}m · ${w.ageNow ? (w.ageNow < 120 ? Math.round(w.ageNow) + 'm' : (w.ageNow / 60).toFixed(1) + 'h') : '?'} · ${w.liqNow ? '$' + Math.round(w.liqNow / 1000) + 'k/$' + Math.round((w.minLiq || 0) / 1000) + 'k' : '?'} · TA ${w.taNow ?? '?'} · RQS ${w.rqsNow ?? '?'} · ${w.why || 'new'}\n`).join('') : '') +
            (ps.lastRqs.length ? `Recent RQS: ${ps.lastRqs.slice(-5).map(x => `${x.sym} ${x.rqs}`).join(' · ')}\n` : '') +
            `Open pure positions: *${open.length}* · peak open at once since restart: *${ps.peakOpen}* (no slot cap)\n` +
            `Size: ${PURE.SIZE.MIN_PCT}–${PURE.SIZE.MAX_PCT}% of pool liquidity by direction/momentum/trend (paper), never above your /setsize ceiling (now *$${(parseFloat(_tcfg?.positionSize) || POSITION_SIZE).toFixed(0)}*). OPEN MODE has no effect on pure trades.\n` +
            `Use \`/purenew on\` or \`/purenew off\`. Off = old logic for new entries (open pure positions keep the pure stop).`
          );
        } catch (e) { await sendTelegram(`⚠️ /purenew error: ${e.message}`); }
        return;
      }

      if (text === '/newta' || text.startsWith('/newta ')) {
        // Dec-12: switch / inspect the new 0–100 TA + EPS-stage model. OFF = the old TA/EPS exactly as before.
        try {
          const arg = text.split(/\s+/)[1] || '';
          if (arg === 'on' || arg === 'off') {
            newScoreEnabled = arg === 'on';
            taTrendCache.clear(); nsEpsCache.clear();
            await saveBypassFlags();
          }
          const b = nsStats.bands, ev = nsStats.evaluated, scored = ev - nsStats.noHistory;
          const hrs = ((Date.now() - nsStats.since) / 3600000).toFixed(1);
          await sendTelegram(
            `🧮 *NEW TA/EPS MODEL: ${newScoreEnabled ? '✅ ON' : '⛔ OFF (old TA/EPS)'}*\n` +
            `Entry: TA ≥ ${NS_TA_ENTRY_MIN}/100 and EPS stage ≤ ${NS_EPS_ENTRY_MAX_STAGE} · build \`${BUILD_LABEL}\`\n\n` +
            `_Since restart (${hrs}h):_\n` +
            `Evaluated: *${ev}* · too little history: *${nsStats.noHistory}* · scored: *${scored}*\n` +
            `Distinct coins: *${nsStats.coins.size}* · still without enough history now: *${nsStats.noHistCoins.size}*\n` +
            `Candle backfill (GeckoTerminal public API): tries ${_ohlcvStats.tries} · ok ${_ohlcvStats.ok} · empty ${_ohlcvStats.empty} · rate-limited ${_ohlcvStats.r429} · errors ${_ohlcvStats.err} · paused ${_ohlcvStats.paused} · over budget ${_ohlcvStats.throttled}\n` +
            `Backfill HTTP status codes: ${Object.keys(_ohlcvStats.status).length ? Object.entries(_ohlcvStats.status).map(([k, v]) => `${k}×${v}`).join(' · ') : 'none yet'}\n` +
            `TA bands — <40: ${b.lt40} · 40–49: ${b.b40} · 50–59: ${b.b50} · 60–64: ${b.b60} · *65–69: ${b.b65} · 70–79: ${b.b70} · 80+: ${b.b80}*\n` +
            `Blocked by EPS stage: ${nsStats.epsBlocked} · duplicate entries blocked: ${nsStats.dupBlocked}\n\n` +
            `Use \`/newta on\` or \`/newta off\` to switch. /epsdebug shows live scores on open positions.`
          );
        } catch (e) { await sendTelegram(`⚠️ /newta error: ${e.message}`); }
        return;
      }

      if (text === '/epsdebug') {
        // Dec-11: read-only — shows live TA + EPS for every open position, and the latest EPS changes
        try {
          const _open = await getOpenPositions();
          const lines = [`🔬 *TA / EPS DEBUG* — ${_open.length} open · build \`${BUILD_LABEL}\``, ''];
          for (const pos of _open.slice(0, 12)) {
            const _age = (pos.ageMinutes || 0) + (Date.now() - new Date(pos.enteredAt).getTime()) / 60000;
            const ta   = computeTATrendScore(pos.address, _age, null);
            const taTxt = ta && !ta.details?.reason
              ? (ta.scoreModel === 'new' ? `TA *${ta.taInternal}* (D${ta.taCats?.D} M${ta.taCats?.M} S${ta.taCats?.S} B${ta.taCats?.B} T${ta.taCats?.T})` : `TA *${ta.totalScore}* (dir ${ta.directionScore}/str ${ta.strengthScore})`)
              : `TA n/a (${ta?.details?.reason || 'no data'})`;
            const eps  = computeExitPressureScore(pos, pos.currentPrice || pos.entryPrice, _open);
            const _nd  = _lastEpsModel === 'new' ? nsEpsDetail.get('p:' + pos.id) : null;
            const _ndTxt = _nd ? ` [new: raw ${_nd.raw} · smoothed ${_nd.smoothed} · EX${_nd.cats.EX} MD${_nd.cats.MD} SP${_nd.cats.SP} DV${_nd.cats.DV} RV${_nd.cats.RV}]` : (_lastEpsModel === 'old' ? ' [old EPS — too little history]' : '');
            const hist = (priceHistory.get(pos.address) || []).length;
            const gain = pos.currentPrice ? ((pos.currentPrice - pos.entryPrice) / pos.entryPrice * 100).toFixed(1) : '?';
            lines.push(`*${pos.symbol}* ${pos.strategyLabel || ''}\n  entry TA ${pos.taInternalAtEntry ?? pos.taTotalScoreAtEntry ?? 'n/a'} → ${taTxt}\n  EPS now *${eps}* (peak ${pos.epsMaxScore || 0})${_ndTxt} · gain ${gain}% · price points ${hist}`);
          }
          if (_open.length === 0) lines.push('_No open positions._');
          lines.push('', '*Latest EPS changes:*', epsTraceLog.length ? epsTraceLog.slice(-10).join('\n') : '_none since restart_');
          await sendTelegram(lines.join('\n'));
        } catch (e) { await sendTelegram(`⚠️ /epsdebug error: ${e.message}`); }
        return;
      }

      if (text === '/resetstats') {
        // Dec-11: zero TODAY's counters (keeps startBalance). Used after the 838-trade glitch. Does not touch positions or the diag journal.
        try {
          const today = new Date().toISOString().slice(0, 10);
          const { stats } = await getCollections();
          const prev = await db.collection(stats).doc(today).get();
          const sb = prev.exists ? (prev.data().startBalance || 0) : 0;
          const zero = {
            date: today, startBalance: sb,
            realizedPnL: 0, trades: 0, wins: 0, losses: 0,
            autoPnL: 0, autoTrades: 0, autoWins: 0,
            manualPnL: 0, manualTrades: 0, manualWins: 0,
            dailyFees: 0, grossProfit: 0, grossLoss: 0, capitalDeployed: 0,
          };
          for (const k of STRATEGY_KEYS) { zero[`${k}_pnl`] = 0; zero[`${k}_trades`] = 0; zero[`${k}_wins`] = 0; }
          await db.collection(stats).doc(today).set(zero);
          _statsCache = null; _statsCacheAt = 0;
          _hourlyStats = _HOURLY_ZERO(); _hourlyStatsStart = Date.now();
          _dsCalls.length = 0;
          await sendTelegram(`🧹 *TODAY'S STATS RESET*\n\nCounters for ${today} are back to zero (trades, P&L, fees, capital used). Open positions and the /diagreport journal were not touched.`);
        } catch (e) { await sendTelegram(`⚠️ /resetstats failed: ${e.message}`); }
        return;
      }

      if (text === '/skiplp') {
        lpLockBypass = !lpLockBypass;
        await saveBypassFlags(); // ← persists across restarts
        const state = lpLockBypass ? 'BYPASSED ⚠️' : 'ACTIVE ✅';
        const icon  = lpLockBypass ? '⚠️' : '✅';
        await sendTelegram(
          `${icon} *LP LOCK CHECK: ${state}*\n\n` +
          (lpLockBypass
            ? `RugCheck security check is now *bypassed* (saved — survives restarts).\n\n` +
              `Bypassed: LP lock check, risk score gate, strict liq floor for unlocked LP.\n\n` +
              `*All coins that pass strategy scoring will now reach the quality gate.*\n\n` +
              `⚠️ _This skips rug protection. Send /skiplp again to restore._`
            : `LP lock check *restored* to normal (saved — survives restarts).\n\n` +
              `RugCheck security checks are active again.\n` +
              `Run /status to confirm.`
          )
        );
        continue;
      }

      // ── /skiptp <addr1> [addr2 …] — per-position TP bypass ──────────────────────
      // Toggles tpBypassed on each named position. When bypassed:
      //   • TP1 (capital recovery) is skipped
      //   • TP2 (50% sell at 2×/2.5×/3×) is skipped
      //   • Position rides on trailing SL only — full position exits when SL is hit
      // SL and trailing SL are NEVER affected. Send again with the same address to restore TP.
      if (text.startsWith('/skiptp ') || text === '/skiptp') {
        const rawAddrs = text.replace('/skiptp', '').trim();
        if (!rawAddrs) {
          await sendTelegram(
            `ℹ️ *Usage:* \`/skiptp <address1> [address2 …]\`\n\n` +
            `Pass one or more coin mint addresses (space-separated).\n` +
            `Sending the same address again restores TP.\n\n` +
            `Example: \`/skiptp ABC123… DEF456…\``
          );
          continue;
        }
        const addrs   = rawAddrs.split(/\s+/).filter(Boolean);
        const allPos  = await getOpenPositions();
        const lines   = [];
        for (const addr of addrs) {
          const pos = allPos.find(p => p.address === addr);
          if (!pos) {
            lines.push(`❓ \`${addr.slice(0,8)}…\` — not found in open positions`);
            continue;
          }
          const newVal = !pos.tpBypassed;
          try {
            await updatePosition(pos.id, { tpBypassed: newVal });
            // also update cache so the monitor sees it immediately
            pos.tpBypassed = newVal;
            if (newVal) {
              lines.push(
                `🚫 *${pos.symbol}* — TP *bypassed*\n` +
                `   Rides on trailing SL only. Send again to restore.\n` +
                `   🔗 [Chart](${pos.dexUrl})`
              );
            } else {
              lines.push(
                `✅ *${pos.symbol}* — TP *restored*\n` +
                `   TP1/TP2 active again.\n` +
                `   🔗 [Chart](${pos.dexUrl})`
              );
            }
          } catch(e) {
            lines.push(`⚠️ \`${addr.slice(0,8)}…\` — update failed: ${e.message}`);
          }
        }
        await sendTelegram(
          `📊 *TAKE PROFIT TOGGLE*\n\n` +
          lines.join('\n\n')
        );
        continue;
      }

      // ── /openmode — master switch: open ALL filters at once ─────────────────────
      // Sets globalGatesBypass=true, lpLockBypass=true, strategyFiltersActive=false
      // and persists to Firestore. Toggle again to restore all filters.
      if (text === '/openmode') {
        const allOpen = globalGatesBypass && lpLockBypass && !strategyFiltersActive;
        if (allOpen) {
          // All already open — restore everything
          globalGatesBypass     = false;
          lpLockBypass          = false;
          strategyFiltersActive = true;
        } else {
          // Open everything
          globalGatesBypass     = true;
          lpLockBypass          = true;
          strategyFiltersActive = false;
        }
        await saveBypassFlags();
        if (!allOpen) {
          await sendTelegram(
            `🔓 *OPEN MODE — ALL FILTERS BYPASSED*\n\n` +
            `All entry gates are now *open* (saved — survives restarts).\n\n` +
            `✅ Global gates: OFF\n` +
            `✅ LP/RugCheck: BYPASSED\n` +
            `✅ Strategy filters: OFF\n\n` +
            `The bot will now enter any coin that scores ≥ 1 on any strategy.\n` +
            `Use this to observe the market and validate the pipeline.\n\n` +
            `⚠️ _Paper mode observation — no real capital at risk._\n` +
            `Send /openmode again to restore all filters.\n\n` +
            `Individual controls still work: /skipgates · /skiplp · /skipstrats`
          );
        } else {
          await sendTelegram(
            `🔒 *FILTERS RESTORED — NORMAL MODE*\n\n` +
            `All entry filters are back to normal (saved — survives restarts).\n\n` +
            `✅ Global gates: ON\n` +
            `✅ LP/RugCheck: ACTIVE\n` +
            `✅ Strategy filters: ON\n\n` +
            `Run /status to confirm scanning is active.`
          );
        }
        continue;
      }

      // ── /diagnostic paper|real|off|status ─────────────────────────────────────
      // Bypasses ALL filters (keeps liq ≥ $8k), raises slot cap to DIAG_MAX_POSITIONS.
      //   paper → diagnostic filter, paper trades (safe — no real funds)
      //   real  → diagnostic filter, REAL Jupiter swaps (live test with real SOL)
      //   off   → restore all filters and gates
      //   (no arg / status) → show current state
      // Also accepts legacy /diagnostic on → treated as /diagnostic paper
      if (text === '/diagnostic' || text === '/diagnostic status' ||
          text === '/diagnostic paper' || text === '/diagnostic real' ||
          text === '/diagnostic off' || text === '/diagnostic on') {

        const diagArg = text.split(' ')[1] || '';

        if (!diagArg || diagArg === 'status') {
          // ── Status ──────────────────────────────────────────────────────────
          // Dec-1: Diagnostic mode permanently disabled. Paper mode IS the diagnostic.
          await sendTelegram(
            `📊 *PAPER TRADE JOURNAL — STATUS*\n\n` +
            `All paper trades are logged automatically.\n` +
            `Trades logged (since last clear): *${diagnosticTradeCount}*\n\n` +
            `Use /diagreport to view trade analysis.\n` +
            `Use /diagclear to start a fresh measurement period.`
          );

        } else if (diagArg === 'paper' || diagArg === 'on' || diagArg === 'real') {
          // ── Diagnostic mode permanently disabled (Dec-1) ────────────────────
          await sendTelegram(
            `ℹ️ *Diagnostic mode is disabled.*\n\n` +
            `The bot now logs *all paper trades* to the trade journal automatically — paper mode IS the diagnostic.\n\n` +
            `Use /diagreport to view trade analysis, or /diagclear to reset the counter.`
          );

        } else {
          // ── Off (no-op — diagnostic mode is already always off) ─────────────
          diagnosticMode        = false;
          diagnosticReal        = false;
          await sendTelegram(
            `✅ *Diagnostic mode is OFF* (and permanently so).\n\n` +
            `All paper trades are logged automatically to the trade journal.\n` +
            `Use /diagreport for analysis · /diagclear to reset.`
          );
        }
        continue;
      }

      // ── /diagreport — generate diagnostic analysis report ───────────────────────
      if (text === '/diagreport') {
        await sendTelegram(`📊 Generating diagnostic report... (querying ${diagnosticTradeCount} trades)`);
        await generateDiagnosticReport();
        continue;
      }

      // ── /diagclear — wipe all paper trade journal records and reset counter ────────
      // Use this to start a fresh measurement period.
      if (text === '/diagclear') {
        let cleared = 0;
        try {
          const snap = await db.collection('diagnostic_trades').get();
          if (!snap.empty) {
            const batch = db.batch();
            snap.docs.forEach(d => batch.delete(d.ref));
            await batch.commit();
            cleared = snap.size;
            invalidateDiagCache(); // force fresh read after wipe
          }
        } catch(e) {
          await sendTelegram(`❌ Error clearing trade journal: ${e.message}`);
          continue;
        }
        diagnosticTradeCount = 0;
        await sendTelegram(
          `🗑 *PAPER TRADE JOURNAL CLEARED*\n\n` +
          `${cleared} trade record${cleared !== 1 ? 's' : ''} wiped.\n` +
          `Counter reset to 0.\n\n` +
          `New paper trades will build a fresh dataset from this point.\n` +
          `Send /diagreport anytime for a fresh snapshot.`
        );
        continue;
      }

      // ── /manual | /auto | /pauseentry [on|off] — toggle manual-only mode ───────
      // Manual-only: bot fires alerts but skips enterPosition; manual queue still works.
      // /manual = manual-only on; /auto = back to full auto. Persists across restarts.
      if (text === '/manual' || text === '/auto' ||
          text === '/pauseentry' || text === '/pauseentry on' || text === '/pauseentry off') {
        if (text === '/manual' || text === '/pauseentry on')  autoEntryPaused = true;
        else if (text === '/auto' || text === '/pauseentry off') autoEntryPaused = false;
        else autoEntryPaused = !autoEntryPaused; // /pauseentry toggle
        await saveBypassFlags();
        if (autoEntryPaused) {
          await sendTelegram(
            `🖐 *MANUAL-ONLY MODE ON*\n\n` +
            `Auto-entry is *off* — the bot will not enter positions automatically.\n\n` +
            `You still get full signal alerts. Add tokens to the queue yourself via the dashboard or /enter [address].\n\n` +
            `Monitoring, stop-losses, partial closes and profit withdrawals on existing positions continue normally.\n\n` +
            `Send /auto to return to full auto-entry.`
          );
        } else {
          await sendTelegram(
            `🤖 *AUTO MODE ON*\n\n` +
            `The bot will now enter positions automatically when signals qualify.\n\n` +
            `Send /manual to switch back to manual-only.`
          );
        }
        continue;
      }

      // ── /slbase [30|50] — toggle SL trail mode ──────────────────────────────────
      // '30' = tight 6-phase (30%→5%), '50' = wide phase (50%→5% after recovery)
      // Existing positions keep whatever mode they were entered in.
      if (text === '/slbase' || text === '/slbase 30' || text === '/slbase 50') {
        if (text === '/slbase 30')      slTrailMode = '30';
        else if (text === '/slbase 50') slTrailMode = '50';
        else slTrailMode = slTrailMode === '30' ? '50' : '30'; // toggle
        await saveBypassFlags();
        if (slTrailMode === '30') {
          await sendTelegram(
            `📐 *SL TRAIL: TIGHT MODE (30%)*\n\n` +
            `New entries will use the 6-phase tight trail:\n` +
            `• Entry SL: −30% from entry price\n` +
            `• Tightens: 30%→25%→20%→15%→10%→5% (per +30% ATH gain)\n\n` +
            `_Existing positions keep their original trail mode._\n` +
            `Send /slbase to switch to wide 50% mode.`
          );
        } else {
          await sendTelegram(
            `📐 *SL TRAIL: WIDE MODE (50%)*\n\n` +
            `New entries will use the wide trail:\n` +
            `• Entry SL: −50% from entry price\n` +
            `• Flat 50% gap until +50% ATH gain (capital recovery)\n` +
            `• Then tightens: −5% per +20% ATH gain, floor at 5%\n\n` +
            `_Existing positions keep their original trail mode._\n` +
            `Send /slbase to switch to tight 30% mode.`
          );
        }
        continue;
      }

      // ── /hidden — show backgrounded positions with inline detail buttons ────────
      if (text === '/hidden') {
        const allPos    = await getOpenPositions();
        const bgCoins   = allPos.filter(p => p.backgrounded);
        if (!bgCoins.length) {
          await sendTelegram(`📦 *HIDDEN POSITIONS* — none right now\n\n_Dormant coins will appear here once backgrounded._`);
        } else {
          const lines = bgCoins.map((p, i) => {
            const price   = p.currentPrice || p.entryPrice;
            const gain    = (price - p.entryPrice) / p.entryPrice * 100;
            const holdH   = ((Date.now() - p.enteredAt) / 3600000).toFixed(1);
            return `${i + 1}. *${p.symbol}* ${p.strategyLabel} · ${gain >= 0 ? '+' : ''}${gain.toFixed(1)}% · ${holdH}h`;
          });
          const keyboard = bgCoins.map(p => [
            { text: `${p.symbol} · tap for details`, callback_data: `bg_view:${p.id}` }
          ]);
          await sendTelegramWithButtons(
            `📦 *HIDDEN POSITIONS* (${bgCoins.length})\n\n` +
            lines.join('\n') +
            `\n\n_SL/TP active on all. Tap any to see full details._`,
            keyboard
          );
        }
      }

      // ── /help ─────────────────────────────────────────────────────────────────
      if (text === '/help') {
        await sendTelegram(
          `📋 *MemeScan Bot Commands*\n\n` +
          `/status — P&L, mode, balance\n` +
          `/stats — daily revenue: profit, losses, fees, net\n` +
          `/watching — coins being monitored (near threshold)\n` +
          `/gates — gate rejection breakdown (since last heartbeat)\n` +
          `/hidden — view backgrounded positions (dormant slots)\n` +
          `/mode paper — switch to paper trading\n` +
          `/mode real — switch to real (Solana) trading\n` +
          `/wallets — list connected wallets\n` +
          `/addfunds 500 — add $500 to balance\n` +
          `/setsize 10 — set position size to $10\n` +
          `/clearall — force-close all open positions\n` +
          `/clearreal — delete ghost real-mode positions\n` +
          `/restart — reset daily loss counter\n` +
          `/queue <CA> — evaluate a contract address now\n\n` +
          `🔬 *Research Mode*\n` +
          `/diagnostic paper|real|off — bypass filters, test signal (paper=safe, real=live SOL)\n` +
          `/diagreport — generate trade analysis report now\n` +
          `/diagclear — wipe diagnostic trade history (fresh start, mode stays on)\n\n` +
          `🔓 *Filter Controls* _(saved — survive restarts)_\n` +
          `/openmode — open ALL filters at once (master toggle)\n` +
          `/pauseentry — pause auto-entry (signals still alert; enter manually)\n` +
          `/skipgates — toggle global entry gates\n` +
          `/skiplp — toggle LP/RugCheck security gate\n` +
          `/skipstrats — toggle per-strategy filters\n` +
          `/skiptp <addr> … — bypass TP1/TP2 for specific coins (SL always active)\n\n` +
          `💡 *MemeScan PRO Bridge*\n` +
          `Forward any PRO signal here → bot auto-evaluates if PRO score ≥ 80`
        );
      }

      // ── /queue <CA> — manually queue a contract address for immediate evaluation ──
      if (text.startsWith('/queue ')) {
        const ca = text.split(/\s+/)[1]?.trim();
        if (!ca || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca)) {
          await sendTelegram(
            `❌ Usage: \`/queue <contract_address>\`\n` +
            `Example: \`/queue CvRJ8MrnBpump\`\n` +
            `_Manual entries bypass bot filters and go straight in_`
          );
        } else {
          // Manual command — goes straight in, no filter checks (human override)
          await db.collection('paper_manual_queue').add({
            address: ca, status: 'pending',
            source: 'manual_command',
            queuedAt: Date.now(),
          });
          await sendTelegram(
            `✅ *Queued — entering shortly*\n` +
            `\`${ca.slice(0, 8)}…${ca.slice(-6)}\`\n` +
            `_Manual entries bypass bot filters and go straight in_`
          );
        }
      }

      // ── MemeScan PRO Signal Bridge ─────────────────────────────────────────────
      // Forward (or send) any MemeScan PRO signal to this chat.
      // Bot queues the CA for its own evaluation when the PRO score is ≥ 80.
      // Score < 80 is silently ignored so the chat stays clean.
      if (rawText.includes('MEMESCAN PRO SIGNAL') || rawText.includes('MemeScan PRO')) {
        try {
          const scoreMatch = rawText.match(/Score:\s*(\d+)\s*\/\s*100/i);
          const proScore   = scoreMatch ? parseInt(scoreMatch[1], 10) : 0;

          if (proScore >= 80) {
            // Extract CA — Solana base58 address, typically 43-44 chars
            const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
            let ca = null;
            for (const line of lines) {
              if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(line)) { ca = line; break; }
            }

            if (ca) {
              const existSnap = await db.collection('paper_manual_queue')
                .where('address', '==', ca).where('status', '==', 'pending').get();
              if (existSnap.empty) {
                await db.collection('paper_manual_queue').add({
                  address: ca, status: 'pending',
                  source: 'memscan_pro_signal',
                  proScore,
                  queuedAt: Date.now(),
                });
                // Nov-11: silent queue — no Telegram ack; bot speaks only on actual entry
                console.log(`[PRO-BRIDGE] queued ${ca.slice(0, 8)} (PRO ${proScore}/100)`);
              } else {
                // Nov-11: silent duplicate — already queued, bot is on it
                console.log(`[PRO-BRIDGE] ${ca.slice(0, 8)} already queued`);
              }
            } else {
              // Nov-11: silent parse failure — user forwarded signal without extractable CA
              console.log(`[PRO-BRIDGE] could not extract CA from PRO signal (score ${proScore})`);
            }
          }
          // score < 80 → silent ignore
          // Nov-11: auto-delete the PRO signal message so the chat stays clean
          await deleteTelegramMessage(chatId, update.message?.message_id).catch(() => {});
        } catch(e) { console.error('[PRO-BRIDGE]', e.message); }
      } // closes PRO bridge if block

      } catch(cmdErr) { // ── end per-message guard ────────────────────────────
        console.error(`[CMD] Error on update ${update.update_id}:`, cmdErr.message);
        await sendTelegram(`❌ Command error — please retry`).catch(() => {});
      }
    }
  } catch(e) {
    console.error('[TELEGRAM-POLL]', e.message);
  }
}

// ─── SURGE REINVESTMENT ──────────────────────────────────────────────────────
// Called after a surge exit. Opens two new positions from a capped portion of profit:
//   • Moon bag  (50%): tpDisabled, graduated SL 25% → 5% floor
//   • Normal    (50%): standard TP1/TP2/TP3 for the original strategy
//
// Reinvestment tiers (prevents pumping $3k back into a thin coin):
//   profit ≤ $100   → reinvest all (up to $100)
//   $100–$200       → reinvest flat $100
//   $200–$500       → reinvest $150
//   > $500          → reinvest 20%, capped at $200
//   Liquidity check → never reinvest more than 0.5% of pool liquidity
async function calcSurgeReinvest(totalPnL, liquidityUsd) {
  let base;
  if (totalPnL <= 100)       base = totalPnL;          // reinvest everything
  else if (totalPnL <= 200)  base = 100;               // flat $100
  else if (totalPnL <= 500)  base = 150;               // flat $150
  else                       base = Math.min(totalPnL * 0.20, 200); // 20%, max $200

  // Liquidity cap: never reinvest more than 0.5% of current pool liquidity
  // (avoids massive price impact on thin coins)
  if (liquidityUsd > 0) {
    const liqCap = liquidityUsd * 0.005; // 0.5% of pool
    if (liqCap < base) {
      console.log(`[SURGE REINVEST] Liquidity cap applied: $${base.toFixed(2)} → $${liqCap.toFixed(2)} (pool $${liquidityUsd.toFixed(0)})`);
      base = Math.max(liqCap, 20); // never less than $20 if we bother at all
    }
  }

  return Math.max(base, 0);
}

// openSurgeReinvest disabled — surge exit + reinvest mechanic removed.
// Profit protection is now handled entirely by the capital floor (100% gain → capital withdrawn)
// and the progressive trailing SL. No new position is ever opened at the surge peak price.
async function openSurgeReinvest(pos, exitPrice, totalPnL) {
  console.log(`[SURGE REINVEST] Disabled — ${pos.symbol} $${totalPnL?.toFixed(2)} profit rides via capital floor + trail`);
  return;
  // ── dead code below — kept for reference ──
  if (totalPnL <= 0) return;

  // Check slots
  const openPositions = await getVisiblePositions();
  const slotsLeft = MAX_POSITIONS - openPositions.length;
  if (slotsLeft < 1) {
    await sendTelegram(`⚠️ *SURGE REINVEST SKIPPED — ${pos.symbol}*\nNo open slots (${openPositions.length}/${MAX_POSITIONS})`);
    return;
  }

  // Fetch current liquidity for the coin to apply slippage cap
  let liquidityUsd = pos.liquidityAtEntry || 0;
  try {
    const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${pos.address}`);
    const d = JSON.parse(r.body);
    if (d.pairs?.length) {
      d.pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
      liquidityUsd = d.pairs[0].liquidity?.usd || liquidityUsd;
    }
  } catch(e) {
    console.warn(`[SURGE REINVEST] Could not fetch liquidity for ${pos.symbol}:`, e.message);
  }

  const reinvestAmt = await calcSurgeReinvest(totalPnL, liquidityUsd);
  if (reinvestAmt < 5) {
    await sendTelegram(`⚠️ *SURGE REINVEST SKIPPED — ${pos.symbol}*\nReinvest amount too small ($${reinvestAmt.toFixed(2)}) — pool liquidity too thin`);
    return;
  }
  const moonBagAmt  = reinvestAmt * SURGE_MOON_BAG_RATIO;
  const normalAmt   = reinvestAmt - moonBagAmt;
  const s           = STRATEGIES.find(st => st.id === pos.strategyId) || STRATEGIES[1];

  const baseDoc = {
    symbol: pos.symbol, name: pos.name, address: pos.address,
    chain: pos.chain, dexUrl: pos.dexUrl,
    strategyId: pos.strategyId, strategyLabel: pos.strategyLabel,
    entryPrice: exitPrice, peakPrice: exitPrice,
    currentSL: exitPrice * (1 - MOON_BAG_INITIAL_SL),
    sl:         exitPrice * (1 - MOON_BAG_INITIAL_SL),
    initialTrailPct: MOON_BAG_INITIAL_SL * 100,
    trailingActive: false, remaining: 1.0,
    tp1Hit: false, tp2Hit: false,
    partialStage: 0, recoveredAmount: 0, freeRide: false,
    youngCoin: false, surgeMomentum: false,
    status: 'open', enteredAt: Date.now(), pnl: 0,
    tradingMode: pos.tradingMode || 'paper',
    walletId: pos.walletId || null, walletLabel: pos.walletLabel || null,
    walletAddress: pos.walletAddress || null, walletChain: pos.walletChain || null,
    score: pos.score || 80, isManual: false, isReinvest: true,
  };

  // ── Moon bag ─────────────────────────────────────────────────────────────
  const { positions: _posCol } = await getCollections();
  const mbRef = db.collection(_posCol).doc();
  const moonBagDoc = {
    ...baseDoc, size: moonBagAmt,
    tp1: exitPrice * 1.30, tp2: exitPrice * 1.80, tp3: exitPrice * 3.00,
    tpDisabled: true,  // no TP exits — rides on graduated SL only
    isMoonBag: true, parentPositionId: pos.id,
  };
  await mbRef.set(moonBagDoc);

  // ── Normal TP position ────────────────────────────────────────────────────
  let normalRef = null;
  if (slotsLeft >= 2) {
    normalRef = db.collection(_posCol).doc();
    const normalDoc = {
      ...baseDoc, size: normalAmt,
      tp1: exitPrice * s.tp1x, tp2: exitPrice * s.tp2x, tp3: exitPrice * s.tp3x,
      sl: exitPrice * s.slx, currentSL: exitPrice * s.slx,
      initialTrailPct: s.initialTrailPct,
      tpDisabled: false, isMoonBag: false,
    };
    await normalRef.set(normalDoc);
  }

  // Invalidate cache so next monitor cycle picks up the new positions
  _posCacheAt = 0;

  const tpLine = slotsLeft >= 2
    ? `📈 *Normal $${normalAmt.toFixed(2)}*: TP1 +${((s.tp1x-1)*100).toFixed(0)}% → TP2 +${((s.tp2x-1)*100).toFixed(0)}% → TP3 +${((s.tp3x-1)*100).toFixed(0)}%`
    : `⚠️ Only 1 slot open — moon bag only`;

  const reinvestPct = ((reinvestAmt / totalPnL) * 100).toFixed(0);
  await sendTelegram(
    `♻️ *SURGE REINVEST — ${pos.symbol}*\n\n` +
    `💰 Total profit: *+$${totalPnL.toFixed(2)}* | Reinvesting ${reinvestPct}% = *$${reinvestAmt.toFixed(2)}*\n` +
    `💧 Pool liquidity: $${liquidityUsd > 0 ? (liquidityUsd/1000).toFixed(0)+'k' : 'unknown'}\n\n` +
    `🌕 *Moon Bag $${moonBagAmt.toFixed(2)}*:\n` +
    `   SL: 25% → 20% (+50%) → 15% (+100%) → 10% (+150%) → 5% (+250%)\n` +
    `   Pure ride — no TP exits, just gradual SL floor\n\n` +
    `${tpLine}\n\n🔗 [Chart](${pos.dexUrl})`
  );
  console.log(`[SURGE REINVEST] ${pos.symbol}: MoonBag $${moonBagAmt.toFixed(2)} + Normal $${slotsLeft>=2?normalAmt.toFixed(2):'SKIPPED (no slot)'}`);
}

// ─── PRICE HISTORY HELPERS ────────────────────────────────────────────────────
// Keeps the newest PRICE_HIST_MAX snapshots untouched; squeezes everything older into per-bucket first/low/high/last points.
function compactPriceHistory(hist) {
  const n = hist.length;
  if (n <= PRICE_HIST_MAX + 100) return hist;
  const nowTs = hist[n - 1].ts, cut = n - PRICE_HIST_MAX;
  const out = [];
  let i = 0;
  while (i < cut) {
    const bms = (nowTs - hist[i].ts) > PRICE_HIST_MAJ_AFTER ? PRICE_HIST_MAJB : PRICE_HIST_MINB;
    const b = Math.floor(hist[i].ts / bms);
    let j = i;
    while (j < cut && Math.floor(hist[j].ts / bms) === b) j++;
    if (j - i <= 4) { for (let k = i; k < j; k++) out.push(hist[k]); }
    else {
      let hi = i, lo = i;
      for (let k = i; k < j; k++) { if (hist[k].price > hist[hi].price) hi = k; if (hist[k].price < hist[lo].price) lo = k; }
      const keep = [...new Set([i, lo, hi, j - 1])].sort((a, c) => a - c);
      for (const k of keep) out.push(hist[k]);
    }
    i = j;
  }
  for (let k = cut; k < n; k++) out.push(hist[k]);
  return out.length > PRICE_HIST_TOTAL ? out.slice(-PRICE_HIST_TOTAL) : out;
}
let _phCalls = 0;
function recordPriceHistory(addr, price, score, vol = 0, buys = 0, sells = 0, liq = 0) {
  if (!price || price <= 0) return;
  let hist = priceHistory.get(addr) || [];
  hist.push({ price, score, ts: Date.now(), vol, buys, sells, liq: liq > 0 ? liq : 0 });
  if (hist.length > PRICE_HIST_MAX + 100) hist = compactPriceHistory(hist);
  priceHistory.set(addr, hist);
  if (++_phCalls % 3000 === 0) {      // memory guard: drop coins that have gone quiet
    const lim = Date.now() - PRICE_HIST_STALE_MS;
    for (const [a, h] of priceHistory) if (!h.length || h[h.length - 1].ts < lim) priceHistory.delete(a);
  }
}

// ── Dec-15: candle history survives restarts ─────────────────────────────────
// Coins the TA actually scored (plus open positions and re-entry watches) are saved to Firestore (collection ta_history, one doc per coin,
// points as a JSON string) every 10 min and again on shutdown. On start-up the saved history is loaded back if it is fresh enough.
// A gap between the last saved point and the restart makes the candle series jump, so history older than PH_LOAD_MAX_GAP_MS is not used.
const _phScored = new Map();               // addr → last time the TA / stop scored this coin
const _phSaved  = new Map();               // addr → ts of the last point already saved
const PH_COLL = 'ta_history', PH_SAVE_MS = 10 * 60_000, PH_SAVE_MAX_COINS = 30, PH_SAVE_MIN_PTS = 60;
const PH_SCORED_WINDOW_MS = 30 * 60_000, PH_LOAD_MAX_GAP_MS = 15 * 60_000, PH_DOC_MAX_CHARS = 900_000;
let _phSaving = false;
async function saveHistoryToFirestore(reason = 'timer') {
  if (!db || _phSaving) return 0;
  _phSaving = true;
  try {
    const now = Date.now();
    const want = new Set([...pureReentryWatch.keys()]);
    for (const [a, t] of [..._phScored.entries()].sort((x, y) => y[1] - x[1])) {
      if (now - t > PH_SCORED_WINDOW_MS) break;
      want.add(a); if (want.size >= PH_SAVE_MAX_COINS) break;
    }
    let n = 0; const jobs = [];
    for (const a of want) {
      const h = priceHistory.get(a);
      if (!h || h.length < PH_SAVE_MIN_PTS) continue;
      const lastTs = h[h.length - 1].ts;
      if (_phSaved.get(a) === lastTs) continue;                       // nothing new since the last save
      let pts = h.map(x => [x.ts, x.price, Math.round((x.vol || 0) * 100) / 100, x.buys || 0, x.sells || 0, Math.round(x.liq || 0)]);
      let str = JSON.stringify(pts);
      while (str.length > PH_DOC_MAX_CHARS) { pts = pts.slice(Math.floor(pts.length / 4)); str = JSON.stringify(pts); }
      jobs.push(db.collection(PH_COLL).doc(a).set({ addr: a, savedAt: now, n: pts.length, data: str }).then(() => { _phSaved.set(a, lastTs); n++; }));
    }
    await Promise.all(jobs);
    if (n) console.log(`[HIST-SAVE] ${reason}: saved ${n} coin histories`);
    return n;
  } catch (e) { console.log(`[HIST-SAVE] error: ${e.message}`); return 0; }
  finally { _phSaving = false; }
}
// Re-entry watch list + loss streaks + suspended-for-the-day coins (paper_config/pure_state). Saved when changed (checked every 60 s) and on shutdown.
// Confirmation counters (okBars) are not kept: after a restart every watched coin must confirm again; cooldown uses wall-clock exitTime so it carries over.
let _pureStateSaved = '';
async function savePureState(reason = 'timer') {
  if (!db) return;
  try {
    const watch = [...pureReentryWatch.entries()].map(([a, w]) => [a, { ...w, okBars: [] }]);
    const payload = JSON.stringify({ watch, streaks: [...pureLossStreak.entries()], suspended: [...pureSuspended.entries()] });
    if (payload === _pureStateSaved) return;
    await db.collection('paper_config').doc('pure_state').set({ savedAt: Date.now(), data: payload });
    _pureStateSaved = payload;
    if (reason !== 'timer') console.log(`[PURE-STATE] ${reason}: saved ${watch.length} watched coins`);
  } catch (e) { console.log(`[PURE-STATE] save error: ${e.message}`); }
}
async function loadPureState() {
  if (!db) return;
  try {
    const doc = await db.collection('paper_config').doc('pure_state').get();
    if (!doc.exists) { console.log('[PURE-STATE] nothing saved yet'); return; }
    const x = JSON.parse(doc.data().data || '{}');
    const day = pureDay();
    for (const [a, w] of (x.watch || [])) pureReentryWatch.set(a, { ...w, okBars: [] });
    for (const [a, v] of (x.streaks || [])) if (v && v.day === day) pureLossStreak.set(a, v);
    for (const [a, d] of (x.suspended || [])) if (d === day) pureSuspended.set(a, d);
    _pureStateSaved = JSON.stringify({ watch: [...pureReentryWatch.entries()].map(([a, w]) => [a, { ...w, okBars: [] }]), streaks: [...pureLossStreak.entries()], suspended: [...pureSuspended.entries()] });
    console.log(`[PURE-STATE] restored ${pureReentryWatch.size} watched coins, ${pureLossStreak.size} loss streaks, ${pureSuspended.size} suspended today`);
  } catch (e) { console.log(`[PURE-STATE] load error: ${e.message}`); }
}
// ── Dec-17 calibration engine (Manny): closed-loop feedback on the pure-mode entry settings ──────────────────────────────────────────────
// After every closed pure trade the engine files the trade (TA total, five TA parts, EPS at entry, net result after fees). A setting is moved
// ONE small step only when the trades that entered close to that setting's edge keep losing (>=3 trades, <=20% wins, avg < -5%). The next 5 trades
// judge the step; if they are worse it is reverted. Every BATCH of closed trades is checked against the target (avg net per trade, stage 1 = +1%,
// stage 2 = +3% after two passes; and avg win >= avg loss). When the target is met the engine only watches. If a day has fewer than minPerDay
// pure entries, the oldest tightening is relaxed one step. All limits are hard bounds; every change goes to Telegram. Off: /calib off.
const CALIB = {
  on: true, batch: 30, minPerDay: 10, stage: 1, passes: 0, met: false, targetOv: null,
  n: 0, trades: [], changes: [], hist: [], frozen: {}, since: {}, probation: null, lastBatchN: 0, lastBatch: null,
  dayKey: null, entriesToday: 0, entriesYesterday: null,
};
const CALIB_BASE = { FLOORS: { ...PURE.FLOORS }, TA_MIN: PURE.TA_MIN, EPS_RAW_MAX: PURE.EPS_RAW_MAX };
const CALIB_LIM = { D: [6, 14], M: [6, 14], S: [4, 10], B: [8, 16], T: [6, 14], TA: [30, 60], EPS: [10, 20] };
const CALIB_KEYS = ['D', 'M', 'S', 'B', 'T', 'TA', 'EPS'];
const calibGet = (k) => k === 'TA' ? PURE.TA_MIN : k === 'EPS' ? PURE.EPS_RAW_MAX : PURE.FLOORS[k];
const calibSet = (k, v) => { if (k === 'TA') PURE.TA_MIN = v; else if (k === 'EPS') PURE.EPS_RAW_MAX = v; else PURE.FLOORS[k] = v; };
const calibStep = (k) => k === 'TA' ? 2 : k === 'EPS' ? -2 : 1;
const calibName = (k) => k === 'TA' ? 'TA minimum' : k === 'EPS' ? 'EPS raw cap' : ({ D: 'Direction', M: 'Momentum', S: 'Structure', B: 'Buying pressure', T: 'Trend' })[k] + ' floor';
const calibTarget = () => CALIB.targetOv ?? (CALIB.stage >= 2 ? 3 : 1);
const calibCn = (t) => Math.min(t.net, 50);   // Dec-19: one trade counts at most +50% in any average (a fluke fill cannot carry a batch)
const calibIsDrain = (t) => t.x === 'LIQ_DRAINED' || t.x === 'RUG_DETECTED' || (t.x === undefined && t.net <= -90);   // pool emptied: no entry setting causes or prevents it
const calibAvg = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
function calibLog(msg) { CALIB.hist.push(new Date().toISOString().slice(5, 16).replace('T', ' ') + ' ' + msg); if (CALIB.hist.length > 40) CALIB.hist.shift(); }
function calibTell(msg) { sendTelegram(msg).catch(() => {}); }
// Is this trade in the "weak zone" of setting k (it entered close to the edge of that setting)?
function calibInZone(k, t) {
  if (k === 'TA') return t.ta !== null && t.ta < PURE.TA_MIN + 8;
  if (k === 'EPS') return t.er !== null && t.er >= PURE.EPS_RAW_MAX - 8;
  const v = t.c && t.c[k]; return typeof v === 'number' && v < PURE.FLOORS[k] + 3;
}
function calibZoneStats(k) {
  const from = CALIB.since[k] || 0;
  const z = CALIB.trades.filter(t => t.i > from && !calibIsDrain(t) && calibInZone(k, t)).slice(-40);
  return { n: z.length, wins: z.filter(t => t.net > 0).length, avg: calibAvg(z.map(calibCn)) };
}
function calibOnClose(rec) {
  const size = rec.size || 0; if (!size) return;
  const info = rec.pureInfo || {}, c = info.cats || rec.taCats || null;
  const t = { i: ++CALIB.n, ts: Date.now(), net: +((rec.pnl || 0) / size * 100).toFixed(2), ta: typeof info.ta === 'number' ? info.ta : (rec.taInternal ?? null),
    c: c ? { D: c.D ?? null, M: c.M ?? null, S: c.S ?? null, B: c.B ?? null, T: c.T ?? null } : null, er: typeof info.epsRaw === 'number' ? info.epsRaw : null, flow: info.flow || 'rolling', x: rec.exitReason || '' };
  CALIB.trades.push(t); if (CALIB.trades.length > 300) CALIB.trades.shift();
  // 1) judge a step taken earlier: the next 5 trades against the 5 before it
  const pr = CALIB.probation;
  if (pr && CALIB.n - pr.startN >= 5) {
    const after = CALIB.trades.filter(x => x.i > pr.startN).slice(0, 5).map(calibCn), a = calibAvg(after);
    if (a < pr.prevAvg - 1 && a < 0) {
      calibSet(pr.key, pr.from); CALIB.changes = CALIB.changes.filter(c2 => c2 !== pr.ch && c2.key !== pr.key); CALIB.frozen[pr.key] = CALIB.n + 20; CALIB.since[pr.key] = CALIB.n;
      calibLog(`REVERT ${pr.key} ${pr.to}→${pr.from}`);
      calibTell(`↩️ *Calibration reverted* — ${calibName(pr.key)} back to ${pr.from}.\nThe 5 trades after the change averaged ${a.toFixed(1)}% vs ${pr.prevAvg.toFixed(1)}% before. Frozen for 20 trades.`);
    } else { calibLog(`KEEP ${pr.key} ${pr.to} (next 5: ${a.toFixed(1)}% vs ${pr.prevAvg.toFixed(1)}%)`); }
    CALIB.probation = null;
  }
  // 2) batch review against the target
  if (CALIB.n - CALIB.lastBatchN >= CALIB.batch) calibBatch();
  // 3) one small step if a setting keeps losing at its edge (not while a step is on probation, not once the target is met)
  if (CALIB.on && !CALIB.met && !CALIB.probation && t.net < 0 && !calibIsDrain(t)) {
    let best = null;
    for (const k of CALIB_KEYS) {
      if ((CALIB.frozen[k] || 0) > CALIB.n || !calibInZone(k, t)) continue;
      const nx = calibGet(k) + calibStep(k), [lo, hi] = CALIB_LIM[k];
      if (nx < lo || nx > hi) continue;
      const s = calibZoneStats(k);
      if (s.n >= 4 && s.wins / s.n <= 0.2 && s.avg < -5) { const sc = s.n * Math.abs(s.avg); if (!best || sc > best.sc) best = { k, s, sc, nx }; }
    }
    if (best) {
      const k = best.k, from = calibGet(k), prev5 = CALIB.trades.slice(-6, -1).map(calibCn);
      calibSet(k, best.nx);
      const ch = { key: k, from, to: best.nx, t: Date.now() }; CALIB.changes.push(ch);
      CALIB.since[k] = CALIB.n; CALIB.probation = { key: k, from, to: best.nx, startN: CALIB.n, prevAvg: calibAvg(prev5), ch };
      calibLog(`STEP ${k} ${from}→${best.nx} (${best.s.n} edge trades, ${best.s.wins} won, avg ${best.s.avg.toFixed(1)}%)`);
      calibTell(`🎛 *Calibration step* — ${calibName(k)} ${from} → ${best.nx}\nReason: ${best.s.n} trades entered near that edge, ${best.s.wins} won, average ${best.s.avg.toFixed(1)}%.\nNext 5 trades will judge it (reverted if worse).`);
    }
  }
  calibSave().catch(() => {});
}
function calibBatch() {
  const b = CALIB.trades.filter(t => t.i > CALIB.lastBatchN).slice(0, CALIB.batch); if (b.length < CALIB.batch) return;
  CALIB.lastBatchN = b[b.length - 1].i;
  const w = b.filter(t => t.net > 0), l = b.filter(t => t.net <= 0), avg = calibAvg(b.map(calibCn)), aw = calibAvg(w.map(calibCn)), al = Math.abs(calibAvg(l.map(calibCn)));
  const tgt = calibTarget(), pass = avg >= tgt && (!l.length || aw >= al);
  CALIB.lastBatch = { at: Date.now(), n: b.length, avg, winPct: w.length / b.length * 100, aw, al, tgt, pass, stage: CALIB.stage };
  if (pass) { CALIB.passes++; if (CALIB.targetOv === null && CALIB.stage === 1 && CALIB.passes >= 2) { CALIB.stage = 2; CALIB.passes = 0; CALIB.met = false; } else if (CALIB.targetOv !== null || CALIB.stage === 2) CALIB.met = true; }
  else { CALIB.passes = 0; CALIB.met = false; }
  calibLog(`BATCH ${b.length}: avg ${avg.toFixed(1)}% win ${(w.length / b.length * 100).toFixed(0)}% target ${tgt}% → ${pass ? 'PASS' : 'below'}`);
  calibTell(`📊 *Calibration batch review* (${b.length} trades)\nAverage net per trade (each trade counted at most +50%): *${avg >= 0 ? '+' : ''}${avg.toFixed(2)}%* (target +${tgt}%) · wins ${w.length}/${b.length} (${(w.length / b.length * 100).toFixed(0)}%)\nAvg win ${aw.toFixed(1)}% · avg loss −${al.toFixed(1)}%\n` +
    `${pass ? (CALIB.met ? '✅ Target met — watching only, adjusting resumes if a batch falls short.' : `✅ Passed (${CALIB.passes}/2 at stage ${CALIB.stage}).`) : '⏳ Below target — adjusting continues.'}`);
}
// Day roll: too few entries yesterday → relax the oldest tightening one step
function calibDayCheck() {
  const d = pureDay(); if (CALIB.dayKey === d) return;
  if (CALIB.dayKey !== null) {
    CALIB.entriesYesterday = CALIB.entriesToday;
    if (CALIB.on && CALIB.entriesToday < CALIB.minPerDay && CALIB.changes.length && !CALIB.probation) {
      const ch = CALIB.changes[0], k = ch.key, back = calibGet(k) - calibStep(k);
      calibSet(k, back); CALIB.since[k] = CALIB.n;
      if ((calibStep(k) > 0 && back <= ch.from) || (calibStep(k) < 0 && back >= ch.from)) CALIB.changes.shift(); else ch.to = back;
      calibLog(`RELAX ${k} → ${back} (only ${CALIB.entriesToday} entries yesterday)`);
      calibTell(`🔓 *Calibration relaxed* — ${calibName(k)} → ${back}. Only ${CALIB.entriesToday} pure entries yesterday (minimum ${CALIB.minPerDay}).`);
    }
  }
  CALIB.dayKey = d; CALIB.entriesToday = 0; calibSave().catch(() => {});
}
function calibOpened() { calibDayCheck(); CALIB.entriesToday++; }
function calibStatusText() {
  const lb = CALIB.lastBatch, last = CALIB.trades.slice(-10);
  const vals = `D ${PURE.FLOORS.D} · M ${PURE.FLOORS.M} · S ${PURE.FLOORS.S} · B ${PURE.FLOORS.B} · T ${PURE.FLOORS.T} · TA min ${PURE.TA_MIN} · EPS raw cap ${PURE.EPS_RAW_MAX}`;
  const base = `D ${CALIB_BASE.FLOORS.D} · M ${CALIB_BASE.FLOORS.M} · S ${CALIB_BASE.FLOORS.S} · B ${CALIB_BASE.FLOORS.B} · T ${CALIB_BASE.FLOORS.T} · TA min ${CALIB_BASE.TA_MIN} · EPS raw cap ${CALIB_BASE.EPS_RAW_MAX}`;
  return `🎛 *Calibration engine* — ${CALIB.on ? 'ON' : 'OFF'}${CALIB.met ? ' · target met (watching)' : ''}\n` +
    `Target: avg net per trade ≥ +${calibTarget()}% after fees${CALIB.targetOv === null ? ` (stage ${CALIB.stage}; +1% → +3% after 2 passes)` : ' (set by you)'} and avg win ≥ avg loss · batch ${CALIB.batch} trades · minimum ${CALIB.minPerDay} entries/day\n` +
    `Trades seen: ${CALIB.n} · next review in ${Math.max(0, CALIB.batch - (CALIB.n - CALIB.lastBatchN))} trades · entries today ${CALIB.entriesToday}${CALIB.entriesYesterday !== null ? ` (yesterday ${CALIB.entriesYesterday})` : ''}\n` +
    `Now:  ${vals}\nSpec: ${base}\n` +
    (CALIB.changes.length ? `Active changes: ${CALIB.changes.map(c => `${c.key} ${c.from}→${calibGet(c.key)}`).join(', ')}\n` : 'Active changes: none\n') +
    (CALIB.probation ? `On probation: ${CALIB.probation.key} ${CALIB.probation.from}→${CALIB.probation.to} (${Math.max(0, 5 - (CALIB.n - CALIB.probation.startN))} trades left)\n` : '') +
    (lb ? `Last batch: avg ${lb.avg.toFixed(2)}% · win ${lb.winPct.toFixed(0)}% · avg win ${lb.aw.toFixed(1)}% · avg loss −${lb.al.toFixed(1)}% → ${lb.pass ? 'PASS' : 'below target'}\n` : 'No batch finished yet.\n') +
    (last.length ? `Last ${last.length} trades (net %): ${last.map(t => (t.net >= 0 ? '+' : '') + t.net.toFixed(0)).join(' ')}\n` : '') +
    (CALIB.hist.length ? `\nRecent log:\n${CALIB.hist.slice(-8).join('\n')}\n` : '') +
    `\nCommands: /calib on|off · /calib target N · /calib auto · /calib batch N · /calib min N · /calib reset`;
}
function calibCommand(arg, val) {
  const n = Number(val);
  if (arg === 'on' || arg === 'off') { CALIB.on = arg === 'on'; calibLog(`engine ${arg}`); }
  else if (arg === 'target' && Number.isFinite(n) && n > -50 && n < 100) { CALIB.targetOv = n; CALIB.met = false; CALIB.passes = 0; calibLog(`target set ${n}%`); }
  else if (arg === 'auto') { CALIB.targetOv = null; CALIB.met = false; calibLog('target back to staged'); }
  else if (arg === 'batch' && n >= 5 && n <= 200) { CALIB.batch = Math.round(n); calibLog(`batch ${CALIB.batch}`); }
  else if (arg === 'min' && n >= 0 && n <= 500) { CALIB.minPerDay = Math.round(n); calibLog(`min/day ${CALIB.minPerDay}`); }
  else if (arg === 'reset') { for (const k of CALIB_KEYS) calibSet(k, k === 'TA' ? CALIB_BASE.TA_MIN : k === 'EPS' ? CALIB_BASE.EPS_RAW_MAX : CALIB_BASE.FLOORS[k]); CALIB.changes = []; CALIB.probation = null; CALIB.frozen = {}; CALIB.since = Object.fromEntries(CALIB_KEYS.map(k => [k, CALIB.n])); CALIB.met = false; CALIB.stage = 1; CALIB.passes = 0; calibLog('reset to spec values'); }
  calibSave().catch(() => {});
  return calibStatusText();
}
let _calibSaved = '';
async function calibSave() {
  if (!db) return;
  try {
    const payload = JSON.stringify({ ...CALIB, values: { FLOORS: PURE.FLOORS, TA_MIN: PURE.TA_MIN, EPS_RAW_MAX: PURE.EPS_RAW_MAX } });
    if (payload === _calibSaved) return;
    await db.collection('paper_config').doc('calib_state').set({ savedAt: Date.now(), data: payload });
    _calibSaved = payload;
  } catch (e) { console.log(`[CALIB] save error: ${e.message}`); }
}
async function calibLoad() {
  CALIB.dayKey = pureDay();
  if (!db) return;
  try {
    const doc = await db.collection('paper_config').doc('calib_state').get();
    if (!doc.exists) { console.log('[CALIB] nothing saved yet'); return; }
    const x = JSON.parse(doc.data().data || '{}');
    for (const k of Object.keys(CALIB)) if (x[k] !== undefined) CALIB[k] = x[k];
    const v = x.values || {};
    for (const k of ['D', 'M', 'S', 'B', 'T']) if (v.FLOORS && Number.isFinite(v.FLOORS[k])) PURE.FLOORS[k] = Math.min(CALIB_LIM[k][1], Math.max(CALIB_LIM[k][0], v.FLOORS[k]));
    if (Number.isFinite(v.TA_MIN)) PURE.TA_MIN = Math.min(CALIB_LIM.TA[1], Math.max(CALIB_LIM.TA[0], v.TA_MIN));
    if (Number.isFinite(v.EPS_RAW_MAX)) PURE.EPS_RAW_MAX = Math.min(CALIB_LIM.EPS[1], Math.max(CALIB_LIM.EPS[0], v.EPS_RAW_MAX));
    CALIB.probation = null; if (CALIB.dayKey !== pureDay()) { /* day rolled while the bot was down: counted at the next entry/check */ }
    console.log(`[CALIB] restored: ${CALIB.n} trades, floors ${JSON.stringify(PURE.FLOORS)} TA_MIN ${PURE.TA_MIN} EPS cap ${PURE.EPS_RAW_MAX}`);
  } catch (e) { console.log(`[CALIB] load error: ${e.message}`); }
}

// ── Dec-20 profit lock + weakness exit for pure positions (Manny: "build it") ───────────────────────────────────────────────────────────
// 1) Profit lock: once a position's peak gain reaches `trigger`%, a second stop sits at max(minLock, frac × peak)% above entry (only ever moves up).
//    The position's stop is the HIGHER of this lock and the spec DYNAMIC4 stop, so the spec stop is never loosened.
// 2) Weakness exit: in profit by >= weakMinGain% while EPS stage >= weakStage → close now (keep the profit; do not wait for the stop).
// Departure from the written spec (the spec has no profit lock); switchable with /lock. Adaptive replay is stage 2 (not built yet).
const PLOCK = { on: true, trigger: 8, frac: 0.5, minLock: 4, weakOn: true, weakMinGain: 4, weakStage: 2, stats: { lockN: 0, lockSum: 0, weakN: 0, weakSum: 0 } };
const PLOCK_LIM = { trigger: [3, 40], frac: [0.2, 0.9], minLock: [2, 15], weakMinGain: [2, 20], weakStage: [1, 4] };
function pureLockStep(pos, price, stage) {
  const out = { raise: false, stop: 0, weak: false };
  if (!PLOCK.on || !(pos.entryPrice > 0) || !(price > 0)) return out;
  const peak = ((pos.pureH || price) / pos.entryPrice - 1) * 100, gain = (price / pos.entryPrice - 1) * 100;
  if (peak >= PLOCK.trigger) {
    const lockGain = Math.max(PLOCK.minLock, peak * PLOCK.frac), stop = pos.entryPrice * (1 + lockGain / 100);
    if (stop > (pos.lockStop || 0) * 1.0001) {
      pos.lockStop = stop; pos.lockPeak = peak;
      if (stop > (pos.currentSL || 0) * 1.0001) { out.raise = true; out.stop = stop; }
    }
  }
  if (PLOCK.weakOn && gain >= PLOCK.weakMinGain && (stage || 0) >= PLOCK.weakStage) out.weak = true;
  return out;
}
const pureLockIsHit = (pos) => !!pos.lockStop && (pos.currentSL || 0) <= pos.lockStop * 1.0001;
function pureLockText(pos) {
  if (!pos.lockStop || !(pos.entryPrice > 0)) return '';
  const g = (x) => ((x / pos.entryPrice - 1) * 100).toFixed(1);
  return `🔒 Profit lock: peak +${(pos.lockPeak || 0).toFixed(1)}% → lock +${g(pos.lockStop)}%${pos.specSL ? ` (spec stop alone was ${g(pos.specSL)}%)` : ''}\n`;
}
function pureLockRecord(pos) {
  if (!(pos.entryPrice > 0)) return null;
  const g = (x) => x ? +((x / pos.entryPrice - 1) * 100).toFixed(2) : null;
  return { on: PLOCK.on, trigger: PLOCK.trigger, frac: PLOCK.frac, peakGain: g(pos.pureH), lockGain: g(pos.lockStop), specStopGain: g(pos.specSL) };
}
function pureLockCount(reason, pnl, size) {
  const net = size ? pnl / size * 100 : 0;
  if (reason === 'PROFIT_LOCK') { PLOCK.stats.lockN++; PLOCK.stats.lockSum += net; }
  else if (reason === 'WEAKNESS_EXIT') { PLOCK.stats.weakN++; PLOCK.stats.weakSum += net; }
  else return;
  lockSave().catch(() => {});
}
function lockStatusText() {
  const st = PLOCK.stats, a = (s, n) => n ? (s / n >= 0 ? '+' : '') + (s / n).toFixed(1) + '%' : 'n/a';
  return `🔒 *Profit lock* — ${PLOCK.on ? 'ON' : 'OFF'} · weakness exit ${PLOCK.weakOn ? 'ON' : 'OFF'}\n` +
    `Lock: starts when a trade has been +${PLOCK.trigger}% above entry; stop then sits at ${Math.round(PLOCK.frac * 100)}% of the peak (minimum +${PLOCK.minLock}%), only moves up, never below the spec stop.\n` +
    `Weakness exit: in profit by at least +${PLOCK.weakMinGain}% and EPS stage ≥ ${PLOCK.weakStage} → close now.\n` +
    `Exits so far: profit lock ${st.lockN} (avg net ${a(st.lockSum, st.lockN)}) · weakness ${st.weakN} (avg net ${a(st.weakSum, st.weakN)})\n` +
    `Each closed trade stores peak gain, lock level and the spec stop level (see /diagreport).\n` +
    `Commands: /lock on|off · /lock weak on|off · /lock trigger N · /lock frac N (percent of peak) · /lock min N · /lock wmin N · /lock wstage N · /lock reset`;
}
function lockCommand(arg, v) {
  const n = Number(v), inr = (k, x) => Number.isFinite(x) && x >= PLOCK_LIM[k][0] && x <= PLOCK_LIM[k][1];
  if (arg === 'on' || arg === 'off') PLOCK.on = arg === 'on';
  else if (arg === 'weak' && (v === 'on' || v === 'off')) PLOCK.weakOn = v === 'on';
  else if (arg === 'trigger' && inr('trigger', n)) PLOCK.trigger = n;
  else if (arg === 'frac' && inr('frac', n / 100)) PLOCK.frac = n / 100;
  else if (arg === 'min' && inr('minLock', n)) PLOCK.minLock = n;
  else if (arg === 'wmin' && inr('weakMinGain', n)) PLOCK.weakMinGain = n;
  else if (arg === 'wstage' && inr('weakStage', n)) PLOCK.weakStage = Math.round(n);
  else if (arg === 'reset') Object.assign(PLOCK, { on: true, trigger: 8, frac: 0.5, minLock: 4, weakOn: true, weakMinGain: 4, weakStage: 2 });
  lockSave().catch(() => {});
  return lockStatusText();
}
let _lockSaved = '';
async function lockSave() {
  if (!db) return;
  try {
    const payload = JSON.stringify(PLOCK);
    if (payload === _lockSaved) return;
    await db.collection('paper_config').doc('lock_state').set({ savedAt: Date.now(), data: payload });
    _lockSaved = payload;
  } catch (e) { console.log(`[LOCK] save error: ${e.message}`); }
}
async function lockLoad() {
  if (!db) return;
  try {
    const doc = await db.collection('paper_config').doc('lock_state').get();
    if (!doc.exists) { console.log('[LOCK] nothing saved yet'); return; }
    const x = JSON.parse(doc.data().data || '{}');
    for (const k of ['on', 'weakOn']) if (typeof x[k] === 'boolean') PLOCK[k] = x[k];
    for (const k of Object.keys(PLOCK_LIM)) if (inRange(x[k], PLOCK_LIM[k])) PLOCK[k] = x[k];
    if (x.stats) PLOCK.stats = { lockN: x.stats.lockN || 0, lockSum: x.stats.lockSum || 0, weakN: x.stats.weakN || 0, weakSum: x.stats.weakSum || 0 };
    console.log(`[LOCK] restored: ${JSON.stringify({ ...PLOCK, stats: undefined })}`);
  } catch (e) { console.log(`[LOCK] load error: ${e.message}`); }
}
function inRange(x, r) { return Number.isFinite(x) && x >= r[0] && x <= r[1]; }

// ── Dec-23 drain confirmation (Manny: "Yes, build it") ───────────────────────────────────────────────────────────────────────────────────
// A pool counts as DRAINED only when liquidity stays under $2,500 on two readings at least 5 s apart (one bad DexScreener reading is not enough).
// A confirmed drain in PAPER mode fills at ~-99.9% (nothing can be sold into an empty pool); real mode is unchanged. Each drain stores the
// liquidity before, the readings and the seconds to confirm in the trade record (`liqDrain`), so the next report shows whether they are real.
const LIQ_DRAIN_CONFIRM_MS = 5000;
const liqDrainSeen = new Map();   // pos.id → { first, n, vals, before }
function liqDrainConfirmed(pos, liq) {
  const now = Date.now();
  let st = liqDrainSeen.get(pos.id);
  if (!st) { st = { first: now, last: 0, n: 0, vals: [], before: posLastLiq.get(pos.id) ?? null }; liqDrainSeen.set(pos.id, st); console.log(`[LIQ-DRAIN] ${pos.symbol}: first low reading $${liq < 1 ? '<1' : liq.toFixed(0)} (was $${st.before === null ? '?' : Math.round(st.before)}) — waiting for a second reading`); }
  if (now - st.last >= 1000) { st.last = now; st.n++; if (st.vals.length < 8) st.vals.push(liq < 1 ? 0 : Math.round(liq)); }
  return st.n >= 2 && now - st.first >= LIQ_DRAIN_CONFIRM_MS;
}
function liqDrainInfoFor(id) { const st = liqDrainSeen.get(id); return st ? { before: st.before, readings: st.vals, readingCount: st.n, secToConfirm: +((Date.now() - st.first) / 1000).toFixed(1) } : null; }
function liqDrainText(pos) { const d = pos.liqDrainInfo; return d ? `🔎 Confirmed on ${d.readingCount} readings over ${d.secToConfirm}s · liquidity before $${d.before === null ? '?' : Math.round(d.before)} → readings ${JSON.stringify(d.readings)}\n` : ''; }

// ── Dec-23 no-adopt list (Manny): /noadopt <address> keeps the orphan scan away from a token; /adopt <address> lets it back in ─────────
const NO_ADOPT = new Set();
async function noAdoptSave() {
  if (!db) return;
  try { await db.collection('paper_config').doc('no_adopt').set({ savedAt: Date.now(), list: [...NO_ADOPT] }); }
  catch (e) { console.log(`[NOADOPT] save error: ${e.message}`); }
}
async function noAdoptLoad() {
  if (!db) return;
  try {
    const doc = await db.collection('paper_config').doc('no_adopt').get();
    if (doc.exists) for (const a of (doc.data().list || [])) NO_ADOPT.add(a);
    if (NO_ADOPT.size) console.log(`[NOADOPT] restored ${NO_ADOPT.size} tokens`);
  } catch (e) { console.log(`[NOADOPT] load error: ${e.message}`); }
}
async function noAdoptCommand(parts) {
  const cmd = (parts[0] || '').toLowerCase(), a = parts[1];
  const valid = (x) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x || '');
  if (cmd === '/noadopt' && (!a || a.toLowerCase() === 'list')) return NO_ADOPT.size ? `🙈 *No-adopt list* (${NO_ADOPT.size}) — the bot will not adopt these:\n` + [...NO_ADOPT].map(x => `\`${x}\``).join('\n') + `\n\n/adopt <address> removes one.` : 'No-adopt list is empty: the bot adopts every token in its wallet worth $0.50 or more.\nUse /noadopt <token address> to keep it away from one.';
  if (!valid(a)) return cmd === '/adopt' ? 'Use /adopt <token address>' : 'Use /noadopt <token address>   (or /noadopt list)';
  if (cmd === '/noadopt') {
    NO_ADOPT.add(a); await noAdoptSave();
    let held = false; try { held = ((await getOpenPositions()) || []).some(p => p.address === a); } catch (_e) { /* ok */ }
    return `🙈 Added to no-adopt. The bot will not adopt this token.` + (held ? `\nNote: the bot already holds a position in it; that position keeps running with its stops. This only stops future adoption.` : '') + (MSL.has(a) ? `\nNote: it also has a /sl stop, which will now be alert-only because the bot will not adopt it.` : '');
  }
  if (!NO_ADOPT.delete(a)) return 'That token was not on the no-adopt list.';
  await noAdoptSave();
  try { if (((await getTradingConfig()).tradingMode || 'paper') === 'real') await detectAndRecoverOrphans(true); } catch (_e) { /* next scan */ }
  return '✅ Removed from no-adopt. If it is in the bot wallet (worth $1 or more) the bot adopts it now.';
}
// ── Dec-23 manual trailing stop (Manny): /sl <token address> <percent and/or price> ─────────────────────────────────────────────────────
// Any Solana token. Three forms:  (1) percent only  → stop = peak × (1 − pct), trails up from now.
//   (2) price + percent → stop starts at the price and stays there until peak × (1 − pct) rises above it, then trails at pct below each new high.
//   (3) price only → the bot reads the gap between today's price and your level and trails at that gap from the start.
// Held by the bot → the position is closed through the existing manual-close path (reason MANUAL_SL). Not held → Telegram alert (repeated, max 5).
// Dec-24 (Manny): a stop fires on the FIRST reading at or below it (no confirmation wait). Saved in paper_config/manual_sl.
const MSL = new Map();
const MSL_MAX = 30, MSL_CONFIRM_MS = 2000, MSL_ALERT_EVERY_MS = 30000, MSL_ALERT_MAX = 5;
const mslClean = (t) => String(t || '').replace(/[_*`\[\]]/g, ' ').trim();
function slParse(args) {
  let pct = null, price = null;
  for (const a of args) {
    if (/%$/.test(a)) { const n = Number(a.slice(0, -1)); if (!(n >= 1 && n <= 90)) return { err: 'Percent must be between 1% and 90%.' }; pct = n / 100; }
    else { const n = Number(a); if (!(n > 0) || !Number.isFinite(n)) return { err: `I could not read "${a}". Use a percent like 15% or a price like 0.0000865.` }; if (price !== null) return { err: 'Only one price please.' }; price = n; }
  }
  if (pct === null && price === null) return { err: 'Give a percent (15%), a price (0.0000865), or both.' };
  return { pct, price };
}
function slCreate(addr, symbol, cur, parsed, now = Date.now()) {
  const { pct, price } = parsed;
  if (price !== null && price >= cur) return { err: `Your price ${price} is not below the current price ${cur}. A stop must sit under the price.` };
  const s = { addr, symbol, created: now, createdPrice: cur, peak: cur, hadPos: false, belowFirst: 0, belowLast: 0, belowN: 0, alerts: 0, lastAlert: 0 };
  if (pct !== null && price === null) { s.mode = 'pct'; s.gap = pct; s.level = null; s.stop = cur * (1 - pct); }
  else if (pct !== null) { s.mode = 'both'; s.gap = pct; s.level = price; s.stop = price; }
  else { s.mode = 'price'; s.gap = 1 - price / cur; s.level = price; s.stop = price; }
  return { s, tight: s.gap < 0.03 };
}
// One reading. Returns { moved, hit }.
function slUpdate(s, price, now = Date.now()) {
  let moved = false;
  if (price > s.peak) s.peak = price;
  const trail = s.peak * (1 - s.gap);
  if (trail > s.stop * 1.00001) { s.stop = trail; moved = true; }
  let hit = false;
  if (price <= s.stop) {
    if (!s.belowFirst) { s.belowFirst = now; s.belowLast = now; s.belowN = 1; }
    else if (now - s.belowLast >= 1000) { s.belowLast = now; s.belowN++; }
    hit = true;   // Dec-24 (Manny): the FIRST reading at or below the stop fires it — no confirmation wait
  } else { s.belowFirst = 0; s.belowLast = 0; s.belowN = 0; }   // alert count is reset only by a real recovery (mslTick)
  return { moved, hit };
}
const slModeText = (s) => s.mode === 'pct' ? `trailing ${(s.gap * 100).toFixed(1)}% below the highest price` : s.mode === 'both' ? `fixed at your price until the price is ${(s.gap * 100).toFixed(1)}% above it, then trailing ${(s.gap * 100).toFixed(1)}% below the highest price` : `trailing with the gap I read from your level (${(s.gap * 100).toFixed(1)}%)`;
function slLine(s) { return `*${mslClean(s.symbol)}* \`${s.addr.slice(0, 6)}…${s.addr.slice(-4)}\` — stop $${fmtPrice(s.stop)} · high $${fmtPrice(s.peak)} · ${slModeText(s)}${s.hadPos ? ' · bot position: closes automatically' : ' · alert only'}`; }
// DexScreener: best (highest-liquidity) Solana pair per token, up to 30 tokens per call
async function mslPrices(addrs) {
  const out = new Map(); out.failed = false;
  for (let i = 0; i < addrs.length; i += 30) {
    try {
      const path = `/latest/dex/tokens/${addrs.slice(i, i + 30).join(',')}`;
      let r = await httpGet('api.dexscreener.com', path), j = null;
      try { if (r.status === 200) j = JSON.parse(r.body); } catch (_e) { j = null; }
      if (!j) {                                   // Dec-23: DexScreener did not answer properly -> retry once
        await new Promise(res => setTimeout(res, 700));
        r = await httpGet('api.dexscreener.com', path);
        try { if (r.status === 200) j = JSON.parse(r.body); } catch (_e) { j = null; }
      }
      if (!j) { out.failed = true; continue; }
      for (const p of (j.pairs || [])) {
        if (p.chainId !== 'solana' || !p.baseToken) continue;
        const a = p.baseToken.address, price = parseFloat(p.priceUsd || 0), liq = p.liquidity?.usd ?? 0;
        if (!(price > 0) || !addrs.includes(a)) continue;
        const prev = out.get(a); if (!prev || liq > prev.liq) out.set(a, { price, liq, symbol: p.baseToken.symbol || a.slice(0, 6), url: p.url, pair: p.pairAddress });
      }
    } catch (_e) { out.failed = true; /* next tick */ }
  }
  return out;
}
let _mslBusy = false, _mslSaved = '', _mslSavedAt = 0;
async function mslSave(force = false) {
  if (!db) return;
  try {
    if (!force && Date.now() - _mslSavedAt < 30000) return;
    const payload = JSON.stringify([...MSL.values()]);
    if (payload === _mslSaved) return;
    await db.collection('paper_config').doc('manual_sl').set({ savedAt: Date.now(), data: payload });
    _mslSaved = payload; _mslSavedAt = Date.now();
  } catch (e) { console.log(`[MSL] save error: ${e.message}`); }
}
async function mslLoad() {
  if (!db) return;
  try {
    const doc = await db.collection('paper_config').doc('manual_sl').get();
    if (!doc.exists) return;
    for (const s of JSON.parse(doc.data().data || '[]')) if (s && s.addr && s.stop > 0) MSL.set(s.addr, { ...s, belowFirst: 0, belowLast: 0, belowN: 0 });
    _mslSaved = JSON.stringify([...MSL.values()]);
    console.log(`[MSL] restored ${MSL.size} manual stops`);
  } catch (e) { console.log(`[MSL] load error: ${e.message}`); }
}
async function mslTick(pre) {
  if (!MSL.size || _mslBusy) return;
  _mslBusy = true;
  try {
    const prices = pre || await mslPrices([...MSL.keys()]);
    let positions = []; try { positions = (await getOpenPositions()) || []; } catch (_e) { /* keep going with alerts only */ }
    const now = Date.now();
    for (const s of [...MSL.values()]) {
      const q = prices.get(s.addr); if (!q) continue;
      let pos = positions.find(p => p.address === s.addr && !p.closeRequested && !stopClosing.has(p.id));
      if (pos) s.hadPos = true;
      else if (s.hadPos) { MSL.delete(s.addr); await mslSave(true); calibTellSafe(`ℹ️ Manual stop for *${mslClean(s.symbol)}* removed — the bot's position in it has closed.`); continue; }
      const r = slUpdate(s, q.price, now);
      if (s.hitActive) s.low = Math.min(s.low || q.price, q.price);
      // Dec-23 (Manny): alert-only stop, price rising again after a drop alert -> tell him, so he does not sell in panic. Re-arms the drop alerts.
      if (!r.hit && !pos && s.hitActive && q.price >= s.stop * 1.02) {
        s.hitActive = false; s.alerts = 0; s.recoverAlerts = (s.recoverAlerts || 0) + 1;
        await sendTelegram(`🟢 *PRICE RISING AGAIN*\n*${mslClean(s.symbol)}* $${fmtPrice(q.price)} is back above your stop $${fmtPrice(s.stop)} (+${((q.price / s.stop - 1) * 100).toFixed(1)}%` + (s.low ? `, +${((q.price / s.low - 1) * 100).toFixed(1)}% from the low $${fmtPrice(s.low)}` : '') + `).\nYour stop is still active, trailing ${(s.gap * 100).toFixed(1)}% below the high $${fmtPrice(s.peak)}. The earlier SELL NOW alerts no longer apply unless it falls under the stop again.\n${q.url ? `🔗 [Chart](${q.url})\n` : ''}\`/sl clear ${s.addr}\` to remove`).catch(() => {});
        s.low = null;
      }
      if (!r.hit) continue;
      if (!pos && GUARD.has(s.addr)) {   // Dec-25: token in the wallet guard (paper mode) — your stop sells it from the wallet; the stop is removed once the sale succeeds
        guardSell(GUARD.get(s.addr), 'MANUAL_SL', { stop: s.stop, peak: s.peak }, q.price).catch(() => {});
        continue;
      }
      if (!pos && now - (s.lastScan || 0) > 10000) {   // real mode: the token may sit in the bot wallet, not yet adopted
        s.lastScan = now;
        try {
          if (((await getTradingConfig()).tradingMode || 'paper') === 'real') {
            await detectAndRecoverOrphans(true);
            pos = ((await getOpenPositions()) || []).find(p => p.address === s.addr && !p.closeRequested);
            if (pos) s.hadPos = true;
          }
        } catch (_e) { /* fall through to the alert */ }
      }
      if (pos) {
        stopSellNow(pos, 'MANUAL_SL', { stop: s.stop, peak: s.peak, gapPct: +(s.gap * 100).toFixed(2), mode: s.mode }, q.price).catch(() => {});   // Dec-24: sells outright (not awaited: the checker keeps running)
        alertCooldown.set(s.addr, now);   // do not re-buy it for the usual 30-min window
        MSL.delete(s.addr); await mslSave(true);
        console.log(`[MSL] ${s.symbol}: stop $${s.stop} hit at $${q.price} — closing position`);
      } else if (now - s.lastAlert >= MSL_ALERT_EVERY_MS) {
        if (s.alerts >= MSL_ALERT_MAX) continue;   // 5 drop alerts per fall; the stop stays and the next alert you get is 'price rising again'
        s.alerts++; s.lastAlert = now; s.hitActive = true; s.low = Math.min(s.low || q.price, q.price);
        await sendTelegram(`🛑 *STOP HIT — SELL NOW* (${s.alerts}/${MSL_ALERT_MAX})\n*${mslClean(s.symbol)}* price $${fmtPrice(q.price)} is at or below your stop $${fmtPrice(s.stop)} (high $${fmtPrice(s.peak)}, gap ${(s.gap * 100).toFixed(1)}%)\nThe bot does not hold this token, so it cannot sell it for you.\n${q.url ? `🔗 [Chart](${q.url})\n` : ''}\`/sl clear ${s.addr}\` to remove`).catch(() => {});
      }
    }
    await mslSave();
  } catch (e) { console.log(`[MSL] tick error: ${e.message}`); }
  finally { _mslBusy = false; }
}
// ── Dec-24 (Manny): a stop sells OUTRIGHT — no waiting for the main monitor loop. Used by /sl <address> stops and the /sl all floor. ──
const stopClosing = new Set();   // position ids being sold right now (the monitor loop skips them)
async function stopSellNow(pos, reason, info, curPrice) {
  if (!pos || stopClosing.has(pos.id)) return true;
  stopClosing.add(pos.id);
  const isFloor = reason === 'FLOOR_SL';
  try {
    await sendTelegram(`⚡ *${isFloor ? 'FLOOR STOP' : 'MANUAL STOP'} HIT — SELLING NOW*\n*${mslClean(pos.symbol)}* price $${fmtPrice(curPrice)} ≤ stop $${fmtPrice(info.stop)} (high $${fmtPrice(info.peak)})`).catch(() => {});
    const isManual = !!pos.isManual;
    const exitFill = pos.tradingMode === 'paper' ? simulateFillPrice(curPrice, pos.size * pos.remaining, pos.liquidityAtEntry || 0, false) : curPrice;
    const exitPnl  = (exitFill - pos.entryPrice) / pos.entryPrice * pos.size * pos.remaining;
    const pnl      = (pos.pnl || 0) + exitPnl;
    const res = await realClose(pos, exitFill, reason, pnl);
    if (!res?.ok) {   // sale failed (quote, balance…): hand it to the main loop, which keeps retrying
      stopClosing.delete(pos.id);
      await savePositionSafe(pos.id, { closeRequested: true, closeReason: reason, manualSl: info });
      return false;
    }
    await updateDailyStats(exitPnl, exitPnl > 0, isManual, calcExitFeeUsd(pos, curPrice, exitFill, pos.remaining, res.exitImpactPct), pos.strategyId ?? null);
    enteredToday.delete(pos.address);
    await sendTelegram(
      `${isFloor ? '🛡 *FLOOR STOP HIT*' : '🛑 *MANUAL STOP HIT*'}\n*${pos.symbol}* ${pos.strategyLabel}\n` +
      `${isFloor ? 'Standing floor' : 'Your stop'} $${fmtPrice(info.stop)} (high $${fmtPrice(info.peak)}, gap ${info.gapPct}%) — the bot will not re-buy it for 30 min\n` +
      `${fmtTradeResult(pos.size, pnl)}\n📥 Exit price: $${fmtPrice(exitFill)}\n${pos.arrivalPrice ? `📍 vs arrival price $${fmtPrice(pos.arrivalPrice)}: ${exitFill >= pos.arrivalPrice ? '+' : ''}${((exitFill / pos.arrivalPrice - 1) * 100).toFixed(1)}%\n` : ''}🔗 [Chart](${pos.dexUrl})` +
      `${res.txHash ? `\n📡 [Tx](https://solscan.io/tx/${res.txHash})` : ''}`
    ).catch(() => {});
    return true;
  } catch (e) {
    console.log(`[STOP-SELL] ${pos.symbol}: ${e.message}`);
    stopClosing.delete(pos.id);
    await savePositionSafe(pos.id, { closeRequested: true, closeReason: reason, manualSl: info }).catch(() => {});
    return false;
  }
}
// ── Dec-24 standing trailing floor (Manny): /sl all <pct%> — every position the bot holds trails <pct> below its highest price. ──
// Separate checker (own 2 s price read + own close request), so it still works if the bot's built-in stop logic misbehaves. Never moves down.
// A coin with your own /sl <address> stop follows that stop instead. Closes through the manual-close path (reason FLOOR_SL, 30-min re-buy block).
const FLOOR = { pct: null, st: new Map() };   // st: position id → { peak, stop, gap, belowFirst, belowLast, belowN }
let _floorBusy = false, _floorSaved = '';
async function floorSave() {
  if (!db) return;
  try {
    const peaks = {}; for (const [id, v] of FLOOR.st) peaks[id] = v.peak;
    const payload = JSON.stringify({ pct: FLOOR.pct, peaks });
    if (payload === _floorSaved) return;
    await db.collection('paper_config').doc('floor_sl').set({ savedAt: Date.now(), data: payload });
    _floorSaved = payload;
  } catch (e) { console.log(`[FLOOR] save error: ${e.message}`); }
}
async function floorLoad() {
  if (!db) return;
  try {
    const doc = await db.collection('paper_config').doc('floor_sl').get();
    if (!doc.exists) return;
    const d = JSON.parse(doc.data().data || '{}');
    FLOOR.pct = d.pct > 0 ? d.pct : null;
    for (const [id, peak] of Object.entries(d.peaks || {})) if (peak > 0 && FLOOR.pct) FLOOR.st.set(id, { peak, gap: FLOOR.pct, stop: peak * (1 - FLOOR.pct), belowFirst: 0, belowLast: 0, belowN: 0 });
    _floorSaved = JSON.stringify({ pct: FLOOR.pct, peaks: d.peaks || {} });
    console.log(`[FLOOR] restored: ${FLOOR.pct ? (FLOOR.pct * 100).toFixed(1) + '% trailing floor' : 'off'}, ${FLOOR.st.size} peaks`);
  } catch (e) { console.log(`[FLOOR] load error: ${e.message}`); }
}
async function floorTick(pre) {
  if (!FLOOR.pct || _floorBusy) return;
  _floorBusy = true;
  try {
    const positions = ((await getOpenPositions()) || []).filter(p => p.address && p.tradingMode === 'real' && !p.closeRequested && !stopClosing.has(p.id) && !MSL.has(p.address));   // Dec-30 (Manny): real-money positions only; paper positions keep the bot's own stops
    const live = new Set(positions.map(p => p.id));
    let changed = false;
    for (const id of [...FLOOR.st.keys()]) if (!live.has(id)) { FLOOR.st.delete(id); changed = true; }
    if (!positions.length) { if (changed) await floorSave(); return; }
    const prices = pre || await mslPrices([...new Set(positions.map(p => p.address))]);
    const now = Date.now();
    for (const pos of positions) {
      const q = prices.get(pos.address); if (!q) continue;
      let st = FLOOR.st.get(pos.id);
      if (!st) {   // first sight: highest of the entry price, the bot's own recorded peak and the price now
        const peak = Math.max(pos.entryPrice || 0, pos.peakPrice || 0, q.price);
        st = { peak, gap: FLOOR.pct, stop: peak * (1 - FLOOR.pct), belowFirst: 0, belowLast: 0, belowN: 0 };
        FLOOR.st.set(pos.id, st); changed = true;
      }
      st.gap = FLOOR.pct; st.stop = st.peak * (1 - FLOOR.pct);   // follows the current /sl all percent
      const before = st.peak;
      const r = slUpdate(st, q.price, now);
      if (st.peak !== before) changed = true;
      if (!r.hit) continue;
      stopSellNow(pos, 'FLOOR_SL', { stop: st.stop, peak: st.peak, gapPct: +(st.gap * 100).toFixed(2), mode: 'floor' }, q.price).catch(() => {});   // Dec-24: sells outright
      alertCooldown.set(pos.address, now);
      FLOOR.st.delete(pos.id); changed = true;
      console.log(`[FLOOR] ${pos.symbol}: floor $${st.stop} hit at $${q.price} — closing position`);
    }
    if (changed) await floorSave();
  } catch (e) { console.log(`[FLOOR] tick error: ${e.message}`); }
  finally { _floorBusy = false; }
}
async function floorCommand(args) {
  const a = (args[0] || '').toLowerCase();
  if (!a) return FLOOR.pct
    ? `🛡 *Standing floor is ON*: ${(FLOOR.pct * 100).toFixed(1)}% below the highest price, for every REAL-money position the bot holds and every token in the wallet guard (${FLOOR.st.size} tracked now). Paper positions are not touched. A coin with your own /sl <address> stop follows that stop instead.\n/sl all off turns it off · /sl all 20% changes it.`
    : `🛡 *Standing floor is OFF.* /sl all 25% turns it on: every position the bot holds trails 25% below its highest price.`;
  if (a === 'off') { FLOOR.pct = null; FLOOR.st.clear(); await floorSave(); return '🛡 Standing floor turned OFF.'; }
  const parsed = slParse([a]); if (parsed.err) return parsed.err;
  if (parsed.pct === null) return 'Give a percent, for example /sl all 25%.';
  FLOOR.pct = parsed.pct; for (const st of FLOOR.st.values()) { st.gap = parsed.pct; st.stop = st.peak * (1 - parsed.pct); }   // Dec-27: highs already seen are kept; only the gap changes
  await floorSave();
  return `🛡 *Standing floor set: ${(FLOOR.pct * 100).toFixed(1)}%*\nEvery real-money position the bot holds, and every wallet-guard token (now and later), trails ${(FLOOR.pct * 100).toFixed(1)}% below its highest price, never moving down. If hit (the first price reading at or below it) the bot sells it. A coin with your own /sl <address> stop follows that stop instead.`;
}
// ── Dec-27 (Manny, option 1): the highest price since a token ARRIVED in the bot wallet, plus the price at arrival. ──
// Arrival = block time of the oldest transaction on the token account (Helius). High / arrival price = candles from the pool since then (GeckoTerminal).
// Tokens that arrived more than 24 h ago, or whose history is too long to read, are not looked up (MY GAP-FILL: a long-held token would otherwise be sold at once on an old high).
const ARRIVAL_MAX_MS = 24 * 3600 * 1000;
async function walletArrival(mint, tokenAccount, pairAddress) {
  try {
    if (!HELIUS_KEY || !tokenAccount || !pairAddress || !heliusBudgetOk()) return null;
    heliusSecStats.creditsToday++;
    const sigs = await heliusRpc('getSignaturesForAddress', [String(tokenAccount), { limit: 1000 }]);
    if (!Array.isArray(sigs) || !sigs.length || sigs.length >= 1000) return null;
    const t = (sigs[sigs.length - 1].blockTime || 0) * 1000;
    if (!t || Date.now() - t > ARRIVAL_MAX_MS) return null;
    const mins = (Date.now() - t) / 60000;
    const c = mins < 600 ? { tf: 'minute', agg: 1, sec: 60 } : { tf: 'minute', agg: 5, sec: 300 };   // ≤ 10 h on 1m candles, else 5m (limit 1000 candles)
    const limit = Math.min(1000, Math.ceil(mins * 60 / c.sec) + 3);
    const cs = await fetchOHLCV(pairAddress, 'solana', c.tf, c.agg, limit, 'entry');
    const out = { arrivedAt: t, arrivalPrice: null, high: null };
    if (!cs || !cs.length) return out;
    const i = cs.findIndex(x => x.ts + c.sec * 1000 > t);
    if (i < 0) return out;
    const k = cs[i];
    out.arrivalPrice = (t - k.ts) < c.sec * 500 ? k.open : k.close;
    out.high = Math.max(...cs.slice(i).map(x => x.high || 0));
    if (!(out.arrivalPrice > 0)) out.arrivalPrice = null;
    if (!(out.high > 0)) out.high = null;
    return out;
  } catch (e) { console.log(`[ARRIVAL] ${String(mint).slice(0, 6)}: ${e.message}`); return null; }
}
// ── Dec-25 WALLET GUARD (Manny): paper mode only. Any token worth ≥ $1 in the bot wallet is adopted by the guard and sold when its stop is hit. ──
// Stop = the /sl all percent (trailing below the highest price seen) or, if the floor is off, 50% trailing (my gap-fill = the standard adoption stop).
// A token with your own /sl <address> stop follows that stop (and is sold when it is hit). /noadopt keeps a token out. The guard has its own records
// (paper_config/wallet_guard, wallet_guard_history): nothing goes into paper positions or paper stats. In real mode the normal adoption takes over.
const GUARD = new Map();   // mint → { addr, symbol, adoptPrice, peak, stop, gap, belowFirst, belowLast, belowN, sellBusy, nextTry, walletId, addedAt }
const GUARD_MIN_USD = 1.00, GUARD_SCAN_MS = 15000, GUARD_DEFAULT_GAP = 0.50, GUARD_MAX = 30;
const guardSeen = new Map();   // mint → { next } skip repeated lookups of dust / no-pair mints
const guardSold = new Map();   // mint → time of our own sale (do not re-adopt a stale balance right after)
let _guardScanAt = 0, _guardScanBusy = false, _guardTickBusy = false, _guardSaved = '';
const guardGap = () => (FLOOR.pct > 0 ? FLOOR.pct : GUARD_DEFAULT_GAP);
async function guardSave() {
  if (!db) return;
  try {
    const payload = JSON.stringify([...GUARD.values()].map(g => ({ addr: g.addr, symbol: g.symbol, adoptPrice: g.adoptPrice, peak: g.peak, walletId: g.walletId, addedAt: g.addedAt, arrivalPrice: g.arrivalPrice || null, arrivedAt: g.arrivedAt || null })));
    if (payload === _guardSaved) return;
    await db.collection('paper_config').doc('wallet_guard').set({ savedAt: Date.now(), data: payload });
    _guardSaved = payload;
  } catch (e) { console.log(`[GUARD] save error: ${e.message}`); }
}
async function guardLoad() {
  if (!db) return;
  try {
    const doc = await db.collection('paper_config').doc('wallet_guard').get();
    if (!doc.exists) return;
    for (const g of JSON.parse(doc.data().data || '[]')) if (g && g.addr && g.peak > 0) GUARD.set(g.addr, { ...g, gap: guardGap(), stop: g.peak * (1 - guardGap()), belowFirst: 0, belowLast: 0, belowN: 0, sellBusy: false, nextTry: 0 });
    _guardSaved = JSON.stringify([...GUARD.values()].map(g => ({ addr: g.addr, symbol: g.symbol, adoptPrice: g.adoptPrice, peak: g.peak, walletId: g.walletId, addedAt: g.addedAt, arrivalPrice: g.arrivalPrice || null, arrivedAt: g.arrivedAt || null })));
    console.log(`[GUARD] restored ${GUARD.size} guarded tokens`);
  } catch (e) { console.log(`[GUARD] load error: ${e.message}`); }
}
// Scan the bot wallet. Paper mode only. force = true from /sl (so a token you just bought is picked up now).
async function guardScan(force = false) {
  if (_guardScanBusy) return 0;
  const now = Date.now();
  if (!force && now - _guardScanAt < GUARD_SCAN_MS) return 0;
  _guardScanBusy = true; _guardScanAt = now;
  let added = 0;
  try {
    const cfg = await getTradingConfig();
    if ((cfg.tradingMode || 'paper') === 'real') { if (GUARD.size) { GUARD.clear(); await guardSave(); } return 0; }   // real mode: normal adoption takes over
    const wallet = await selectWalletForChain('solana', cfg);
    if (!wallet) return 0;
    const pk = process.env[wallet.envKey + '_PRIVATE_KEY']; if (!pk || !SolanaWeb3) return 0;
    const keypair = parseSolanaKeypair(pk.trim());
    const { Connection, PublicKey } = SolanaWeb3;
    const connection = new Connection(SOL_RPC, 'confirmed');
    const bal = new Map();   // mint → { raw, decimals }
    let okRead = false;
    for (const progIdStr of [TOKEN_PROGRAM_ID_STR, TOKEN_2022_ID_STR]) {
      try {
        const { value } = await connection.getParsedTokenAccountsByOwner(keypair.publicKey, { programId: new PublicKey(progIdStr) });
        okRead = true;
        for (const a of value) {
          const info = a.account.data.parsed.info, raw = BigInt(info.tokenAmount?.amount || '0');
          if (raw === BigInt(0) || info.mint === SOL_MINT) continue;
          const prev = bal.get(info.mint); bal.set(info.mint, { raw: (prev ? prev.raw : BigInt(0)) + raw, decimals: info.tokenAmount?.decimals ?? 6, acct: prev ? prev.acct : String(a.pubkey) });
        }
      } catch (e) { console.warn(`[GUARD] token program ${progIdStr.slice(0, 8)} query failed: ${e.message}`); }
    }
    if (!okRead) return 0;
    let dirty = false;
    for (const mint of [...GUARD.keys()]) if (!bal.has(mint)) { GUARD.delete(mint); dirty = true; console.log(`[GUARD] ${mint.slice(0, 6)} no longer in the wallet — removed`); }   // sold or moved
    const cands = [...bal.keys()].filter(m => !GUARD.has(m) && !NO_ADOPT.has(m) && !((guardSold.get(m) || 0) > now - ORPHAN_RECENT_CLOSE_MS) && (guardSeen.get(m)?.next || 0) <= now);
    for (let i = 0; i < cands.length && GUARD.size < GUARD_MAX; i += 30) {
      const batch = cands.slice(i, i + 30), px = await mslPrices(batch);
      if (px.failed && !px.size) continue;
      for (const mint of batch) {
        const q = px.get(mint), b = bal.get(mint);
        if (!q) { guardSeen.set(mint, { next: now + 300000 }); continue; }
        const usd = Number(b.raw) / (10 ** b.decimals) * q.price;
        if (usd < GUARD_MIN_USD) { guardSeen.set(mint, { next: now + 60000 }); continue; }
        if (GUARD.size >= GUARD_MAX) break;
        const arr = await walletArrival(mint, b.acct, q.pair);   // Dec-27: high since the token arrived + price at arrival
        const peak0 = Math.max(q.price, arr?.high || 0);
        const g = { addr: mint, symbol: q.symbol, adoptPrice: q.price, peak: peak0, gap: guardGap(), stop: peak0 * (1 - guardGap()), belowFirst: 0, belowLast: 0, belowN: 0, sellBusy: false, nextTry: 0, walletId: wallet.id, addedAt: now, arrivalPrice: arr?.arrivalPrice || null, arrivedAt: arr?.arrivedAt || null };
        GUARD.set(mint, g); added++; dirty = true;
        const own = MSL.has(mint);
        await sendTelegram(`🛡 *WALLET GUARD — token adopted*\n*${mslClean(q.symbol)}* ≈ $${usd.toFixed(2)} at $${fmtPrice(q.price)}\n` +
          (arr && arr.arrivalPrice ? `📍 Arrived ${Math.round((now - arr.arrivedAt) / 60000)} min ago at $${fmtPrice(arr.arrivalPrice)} (${q.price >= arr.arrivalPrice ? '+' : ''}${((q.price / arr.arrivalPrice - 1) * 100).toFixed(1)}% now) · high since arrival $${fmtPrice(peak0)}\n` : `📍 Arrival time not found: the stop starts from the current price.\n`) +
          (own ? `Your own /sl stop applies to it.` : `Stop: ${(guardGap() * 100).toFixed(0)}% below the highest price (now $${fmtPrice(g.stop)}), ${FLOOR.pct > 0 ? 'your /sl all setting' : 'the default 50% because /sl all is off'}. ` + (g.stop >= q.price ? `⚠️ The price is already at or below the stop: the bot sells it now.` : `If it falls to the stop the bot sells it at once.`)) +
          `\n_/noadopt ${mint} keeps it out._`).catch(() => {});
      }
    }
    if (dirty) await guardSave();
  } catch (e) { console.log(`[GUARD] scan error: ${e.message}`); }
  finally { _guardScanBusy = false; }
  return added;
}
async function guardSell(g, reason, info, curPrice) {
  if (g.sellBusy || Date.now() < g.nextTry) return;
  g.sellBusy = true;
  try {
    if (!g.alerted) { g.alerted = true; await sendTelegram(`⚡ *WALLET GUARD — STOP HIT — SELLING NOW*\n*${mslClean(g.symbol)}* price $${fmtPrice(curPrice)} ≤ stop $${fmtPrice(info.stop)} (high $${fmtPrice(info.peak)})`).catch(() => {}); }
    const wallets = await getWallets();
    const wallet = wallets.find(w => w.id === g.walletId) || wallets.find(w => normaliseChain(w.chain) === 'solana' && w.active !== false);
    if (!wallet) { g.nextTry = Date.now() + 10000; return; }
    const res = await executeRealExit({ id: 'guard:' + g.addr, address: g.addr, chain: 'solana', symbol: g.symbol, remaining: 1.0, realTokenAmount: null }, wallet, curPrice);
    if (res && res.txHash) {
      const px = res.executedPrice || curPrice, chg = (px / g.adoptPrice - 1) * 100;
      GUARD.delete(g.addr); guardSold.set(g.addr, Date.now()); alertCooldown.set(g.addr, Date.now()); exitFailAlertAt.delete('guard:' + g.addr);
      if (MSL.has(g.addr)) { MSL.delete(g.addr); await mslSave(true); }
      await guardSave();
      if (db) db.collection('wallet_guard_history').add({ addr: g.addr, symbol: g.symbol, reason, adoptPrice: g.adoptPrice, peak: g.peak, stop: info.stop, exitPrice: px, tx: res.txHash, closedAt: Date.now() }).catch(() => {});
      await sendTelegram(`🛡 *WALLET GUARD — SOLD*\n*${mslClean(g.symbol)}* ${reason === 'MANUAL_SL' ? 'your /sl stop' : 'guard stop'} $${fmtPrice(info.stop)} (high $${fmtPrice(info.peak)})\n📥 Exit price: $${fmtPrice(px)} (${chg >= 0 ? '+' : ''}${chg.toFixed(1)}% vs the price when the guard adopted it)\n${g.arrivalPrice ? `📍 vs arrival price $${fmtPrice(g.arrivalPrice)}: ${px >= g.arrivalPrice ? '+' : ''}${((px / g.arrivalPrice - 1) * 100).toFixed(1)}%\n` : ''}📡 [Tx](https://solscan.io/tx/${res.txHash})`).catch(() => {});
      return;
    }
    const err = res?.error || 'Unknown error';
    if (err === 'Zero token balance — already sold?') {
      GUARD.delete(g.addr); await guardSave();
      await sendTelegram(`⚠️ *WALLET GUARD* — *${mslClean(g.symbol)}* is no longer in the wallet (zero balance). Removed from the guard.`).catch(() => {});
      return;
    }
    g.nextTry = Date.now() + 3000;   // retry quickly; alert at most once per 15 min
    if (Date.now() - (exitFailAlertAt.get('guard:' + g.addr) || 0) >= EXIT_FAIL_ALERT_MS) {
      exitFailAlertAt.set('guard:' + g.addr, Date.now());
      await sendTelegram(`⛔ *WALLET GUARD — sale failed*\n*${mslClean(g.symbol)}* — ${err}\n_Still holding it. The guard keeps retrying; next alert in 15 min if it still fails._`).catch(() => {});
    }
  } catch (e) { g.nextTry = Date.now() + 5000; console.log(`[GUARD] sell error ${g.symbol}: ${e.message}`); }
  finally { g.sellBusy = false; }
}
async function guardTick(pre) {
  if (!GUARD.size || _guardTickBusy) return;
  _guardTickBusy = true;
  try {
    const cfg = await getTradingConfig();
    if ((cfg.tradingMode || 'paper') === 'real') return;
    const prices = pre || await mslPrices([...GUARD.keys()]);
    const now = Date.now(); let dirty = false;
    for (const g of [...GUARD.values()]) {
      const q = prices.get(g.addr); if (!q) continue;
      if (MSL.has(g.addr)) { if (q.price > g.peak) { g.peak = q.price; dirty = true; } continue; }   // your own /sl stop governs this one (mslTick sells it)
      g.gap = guardGap(); g.stop = g.peak * (1 - g.gap);
      const before = g.peak, r = slUpdate(g, q.price, now);
      if (g.peak !== before) dirty = true;
      if (g.sellBusy) continue;
      if (r.hit) guardSell(g, 'GUARD_SL', { stop: g.stop, peak: g.peak }, q.price).catch(() => {});   // sells outright, not awaited
      else g.alerted = false;
    }
    if (dirty && now - (guardTick._saved || 0) > 30000) { guardTick._saved = now; await guardSave(); }
  } catch (e) { console.log(`[GUARD] tick error: ${e.message}`); }
  finally { _guardTickBusy = false; }
}
function guardCommand() {
  return GUARD.size ? `🛡 *Wallet guard* (${GUARD.size}) — paper mode, tokens in the bot wallet\n` + [...GUARD.values()].map(g => `*${mslClean(g.symbol)}* \`${g.addr.slice(0, 6)}…${g.addr.slice(-4)}\` — stop $${fmtPrice(g.stop)} · high $${fmtPrice(g.peak)} · ${(g.gap * 100).toFixed(0)}% trailing${MSL.has(g.addr) ? ' · your own /sl applies' : ''}`).join('\n') + `\n\nStop = your /sl all percent (50% when it is off). /noadopt <address> keeps a token out.`
    : `🛡 *Wallet guard* — no tokens guarded. In paper mode it adopts any token worth $1 or more in the bot wallet (checked every 15 s) and sells it if the stop is hit.`;
}
// ── Dec-27 /check <address> (Manny): read-only check of a token found outside the bot — Helius mint check + market data + trend read. ──
// Ends with buttons: tap to enter (manual entry, like the manual-mode signal) or "I bought it — adopt now" (real: orphan adoption, paper: wallet guard).
const checkState = new Map();   // address → { coin, t } for the buttons on the card (15 min)
const CHECK_TTL_MS = 15 * 60 * 1000;
async function checkFetchPair(addr) {
  const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${addr}`);
  const d = JSON.parse(r.body);
  const pairs = (d.pairs || []).filter(p => p.chainId === 'solana').sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  return { pair: pairs[0] || null, n: pairs.length };
}
function checkCoin(addr, pair) {
  const b = pair.txns?.m5?.buys || 0, sl = pair.txns?.m5?.sells || 0;
  return {
    symbol: pair.baseToken?.symbol || '?', name: pair.baseToken?.name || '', addr, chain: pair.chainId,
    price: parseFloat(pair.priceUsd || 0), liq: pair.liquidity?.usd || 0, mcap: pair.fdv || pair.marketCap || 0,
    score: 100, pairAddress: pair.pairAddress, dexUrl: `https://dexscreener.com/${pair.chainId}/${pair.pairAddress}`, strategy: MANUAL_STRATEGY,
    ageMinutes: pair.pairCreatedAt ? Math.max(0, (Date.now() - pair.pairCreatedAt) / 60000) : 99999,
    m5Buys: b, m5Txns: b + sl, buyPct: b + sl > 0 ? 100 * b / (b + sl) : 0,
    m5Ch: pair.priceChange?.m5 ?? 0, ch1: pair.priceChange?.h1 ?? null,
  };
}
async function checkCommand(addr) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr || '')) return { text: 'Use: /check <token address>\nIt checks the token with Helius (mint authority, freeze authority, holders), shows its market data and trend, and offers to enter it. It buys nothing by itself.' };
  const out = []; let heliusBlocked = false;
  // 1) Helius mint check (same function the entry gate uses)
  if (!HELIUS_KEY) out.push('🔑 *Helius mint check:* not available (HELIUS\\_API\\_KEY is not set).');
  else {
    const h = await heliusSecurityCheck(addr).catch(e => ({ ok: false, block: ['check failed: ' + e.message], blocked: true }));
    heliusBlocked = !!(h.ok && h.blocked);
    const prog = h.program === TOKEN_2022_ID_STR ? 'Token-2022' : h.program ? 'classic SPL' : '?';
    out.push(
      `🔑 *Helius mint check: ${!h.ok ? '⚠️ COULD NOT CHECK' : h.blocked ? '⛔ BLOCKED' : '✅ PASS'}*` +
      (h.block && h.block.length ? `\n   ${h.block.map(x => String(x).replace(/[_*`\[\]]/g, ' ')).join('\n   ')}` : '') +
      (h.ok ? `\n   Mint authority: ${h.mintAuth ? 'PRESENT ⚠️' : 'none ✅'} · Freeze authority: ${h.freezeAuth ? 'PRESENT ⚠️' : 'none ✅'}\n   Program: ${prog}${h.ext && h.ext.length ? ' · extensions: ' + h.ext.join(', ') : ''}` +
        (h.top1Pct != null ? `\n   Top holder ${h.top1Pct}% · top 10 hold ${h.top10Pct}% (info only)` : '') : ''));
  }
  // 2) Market data
  let coin = null;
  try {
    const { pair, n } = await checkFetchPair(addr);
    if (!pair) out.push('📊 *Market:* not found on DexScreener (no Solana pool yet).');
    else {
      coin = checkCoin(addr, pair);
      const ageTxt = coin.ageMinutes < 90 ? `${Math.round(coin.ageMinutes)} min` : coin.ageMinutes < 2880 ? `${(coin.ageMinutes / 60).toFixed(1)} h` : `${(coin.ageMinutes / 1440).toFixed(1)} d`;
      const pc = (v) => v == null ? '–' : `${v > 0 ? '+' : ''}${Number(v).toFixed(1)}%`;
      out.push(
        `📊 *${mslClean(coin.symbol)}* — ${mslClean(coin.name)}\n` +
        `💵 Price $${fmtPrice(coin.price)} · Liq $${Math.round(coin.liq).toLocaleString('en-US')} · MCap $${Math.round(coin.mcap).toLocaleString('en-US')}\n` +
        `⏱ Age ${ageTxt} · pool ${pair.dexId || '?'}${n > 1 ? ` (+${n - 1} more)` : ''}\n` +
        `📈 5m ${pc(pair.priceChange?.m5)} · 1h ${pc(pair.priceChange?.h1)} · 24h ${pc(pair.priceChange?.h24)} · 24h volume $${Math.round(pair.volume?.h24 || 0).toLocaleString('en-US')}\n` +
        `🔁 Last 5 min: ${pair.txns?.m5?.buys || 0} buys / ${pair.txns?.m5?.sells || 0} sells (${coin.m5Txns ? Math.round(coin.buyPct) + '% buys' : 'no trades'})`);
      // 3) Trend read (same classifier as the gate, read-only: does not touch the gate's counters)
      try {
        const r = await trendGetCandles(coin, addr, coin.pairAddress);
        const v = !r.candles || !r.candles.length ? { state: 'nodata', reason: r.young !== undefined ? `new coin: the bot has watched it ${r.young} of 22 candles` : r.paused ? 'candle API paused (rate limit)' : 'no candles available' }
          : trendClassify(r.candles, trendBuyShare(coin));
        out.push(`📐 *Trend* (${r.p?.label || '?'} candles): *${String(v.state).toUpperCase()}*${v.allow ? ' — dip inside an uptrend ✅' : ''}\n   ${String(v.reason || '').replace(/[_*`\[\]]/g, ' ')}`);
      } catch (e) { out.push(`📐 *Trend:* could not read (${String(e.message).slice(0, 80)}).`); }
    }
  } catch (e) { out.push(`📊 *Market:* DexScreener lookup failed (${String(e.message).slice(0, 80)}).`); }
  const text = out.join('\n\n') + `\n\n\`${addr}\`` + (coin ? `\n🔗 [Chart](${coin.dexUrl})` : '');
  if (!coin || !(coin.price > 0)) return { text };
  checkState.set(addr, { coin, t: Date.now() });
  for (const [k, v] of checkState) if (Date.now() - v.t > CHECK_TTL_MS) checkState.delete(k);
  const cfg = await getTradingConfig().catch(() => ({}));
  const size = calcDynamicPositionSize(coin.liq || 0, coin.mcap || 0, parseFloat(cfg.positionSize) || POSITION_SIZE);
  return { text: text + (heliusBlocked ? `\n\n⚠️ *The bot's own entry gate would refuse this token (Helius BLOCKED). A manual tap still enters it.*` : '') + `\n\n💰 Est. size if you enter: $${size.toFixed(0)} (${(cfg.tradingMode || 'paper') === 'real' ? 'REAL' : 'paper'} mode)`,
    buttons: [[{ text: `✅ Enter Trade ($${size.toFixed(0)})`, callback_data: `check_enter:${addr}` }, { text: '👛 I bought it — adopt now', callback_data: `check_adopt:${addr}` }]] };
}
// ── Dec-27 (Manny): ONE shared price loop for every stop (/sl <address>, the /sl all floor, the wallet guard). ──
// One DexScreener call per cycle covers all watched tokens (30 per call), every 0.5 s. If DexScreener answers badly the loop slows down (up to 2 s) and speeds up again when it recovers.
let _stopPollMs = 500, _stopOk = 0, _stopCycleBusy = false;
const stopLoopStats = { cycles: 0, slow: 0, last: 0 };
async function stopCycle() {
  if (_stopCycleBusy) return;
  _stopCycleBusy = true;
  try {
    const addrs = new Set([...MSL.keys(), ...GUARD.keys()]);
    if (FLOOR.pct > 0) { try { for (const p of ((await getOpenPositions()) || [])) if (p.address && p.tradingMode === 'real' && !p.closeRequested && !stopClosing.has(p.id)) addrs.add(p.address); } catch (_e) { /* next cycle */ } }
    if (!addrs.size) return;
    const prices = await mslPrices([...addrs]);
    stopLoopStats.cycles++; stopLoopStats.last = Date.now();
    if (prices.failed) { _stopPollMs = Math.min(2000, _stopPollMs * 2); _stopOk = 0; stopLoopStats.slow++; }
    else if (_stopPollMs > 500 && ++_stopOk >= 20) { _stopPollMs = Math.max(500, _stopPollMs / 2); _stopOk = 0; }
    if (prices.failed && !prices.size) return;
    await Promise.all([mslTick(prices).catch(() => {}), floorTick(prices).catch(() => {}), guardTick(prices).catch(() => {})]);
  } catch (e) { console.log(`[STOPS] cycle error: ${e.message}`); }
  finally { _stopCycleBusy = false; }
}
function stopLoopStart() { stopCycle().finally(() => setTimeout(stopLoopStart, _stopPollMs)); }
const calibTellSafe = (m) => sendTelegram(m).catch(() => {});
async function mslCommand(parts) {
  const sub = (parts[1] || '').toLowerCase();
  if (!sub || sub === 'list') return MSL.size ? `🛑 *Manual stops* (${MSL.size})\n` + [...MSL.values()].map(slLine).join('\n') + `\n\n/sl clear <address|all> · /sl <address> 15% · /sl <address> 0.0000865 · /sl <address> 0.0000865 15%` : 'No manual stops set.\nUse /sl <token address> 15%  or  /sl <token address> 0.0000865  or  /sl <token address> 0.0000865 15%';
  if (sub === 'all') return floorCommand(parts.slice(2));
  if (sub === 'clear') {
    const t = parts[2]; if (!t) return 'Use /sl clear <token address> or /sl clear all';
    if (String(t).toLowerCase() === 'all') { const n = MSL.size; MSL.clear(); await mslSave(true); return `Cleared ${n} manual stops.`; }
    if (!MSL.delete(t)) return 'No manual stop for that address.'; await mslSave(true); return 'Manual stop cleared.';
  }
  const addr = parts[1];
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return 'That does not look like a Solana token address. Use /sl <token address> 15%  or  /sl <token address> 0.0000865  or both.';
  const parsed = slParse(parts.slice(2)); if (parsed.err) return parsed.err;
  if (!MSL.has(addr) && MSL.size >= MSL_MAX) return `Limit of ${MSL_MAX} manual stops reached. Clear one first.`;
  const _pm = await mslPrices([addr]), q = _pm.get(addr);
  if (!q) return _pm.failed ? 'DexScreener did not answer (I tried twice). Nothing was changed. Send the command again in a few seconds.' : 'DexScreener has no Solana pair for that address. Check the address (a brand-new token can take a few minutes to appear).';
  const c = slCreate(addr, q.symbol, q.price, parsed); if (c.err) return c.err;
  const had = MSL.has(addr); let pos = null; try { pos = ((await getOpenPositions()) || []).find(p => p.address === addr); } catch (_e) { /* ok */ }
  MSL.set(addr, c.s);                       // set BEFORE the scan so the 24 h exclusion is lifted for this token
  let adopted = false, realMode = false;
  try {
    realMode = ((await getTradingConfig()).tradingMode || 'paper') === 'real';
    if (!realMode && !pos) await guardScan(true);   // Dec-25: paper mode — let the wallet guard pick the token up now
    if (realMode && !pos) {
      await detectAndRecoverOrphans(true);
      pos = ((await getOpenPositions()) || []).find(p => p.address === addr); adopted = !!pos;
    }
  } catch (_e) { /* alert-only */ }
  c.s.hadPos = !!pos; await mslSave(true);
  return `✅ *Stop ${had ? 'replaced' : 'set'}*\n*${mslClean(q.symbol)}* now $${fmtPrice(q.price)}\n🛑 Stop $${fmtPrice(c.s.stop)} (${((1 - c.s.stop / q.price) * 100).toFixed(1)}% below the price) — ${slModeText(c.s)}\n` +
    (GUARD.has(addr) ? `🛡 This token is in the bot wallet and the wallet guard holds it: the bot sells it from the wallet if your stop is hit (the stop is then removed).`
         : pos ? `${adopted ? '♻️ Found in the bot wallet and adopted. ' : ''}The bot holds this token: it will sell it if the stop is hit (the first price reading at or below it).`
         : realMode && NO_ADOPT.has(addr) ? `This token is on your no-adopt list, so the bot will not sell it: alert-only. /adopt ${addr} lets the bot adopt and sell it.`
         : realMode ? `Not in the bot's active wallet (or worth under $1): you get a Telegram alert if the stop is hit (up to ${MSL_ALERT_MAX}, 30 s apart), and another if the price rises back above it. If you buy it into the bot wallet later, the bot adopts it and sells it.`
         : `Paper mode has no wallet, so this is alert-only: you get a Telegram alert if the stop is hit (up to ${MSL_ALERT_MAX}, 30 s apart), and another if the price rises back above it.`) +
    (c.tight ? `\n⚠️ A gap under 3% is tight — normal noise can hit it. Add a percent (e.g. ${addr.slice(0, 4)}… 0.0000865 8%) for a wider trailing gap.` : '');
}

async function loadHistoryFromFirestore() {
  if (!db) return;
  try {
    const snap = await db.collection(PH_COLL).get();
    const now = Date.now();
    let loaded = 0, stale = 0, pts = 0;
    for (const d of snap.docs) {
      const x = d.data() || {};
      try {
        if (!x.data || now - (x.savedAt || 0) > PRICE_HIST_STALE_MS) { await d.ref.delete(); stale++; continue; }
        const arr = JSON.parse(x.data);
        if (!Array.isArray(arr) || !arr.length) { await d.ref.delete(); stale++; continue; }
        const lastTs = arr[arr.length - 1][0];
        if (now - lastTs > PH_LOAD_MAX_GAP_MS) { stale++; continue; }   // too old: a gap would distort the candles (kept until 6 h, then deleted)
        const hist = arr.map(r => ({ ts: r[0], price: r[1], score: 0, vol: r[2] || 0, buys: r[3] || 0, sells: r[4] || 0, liq: r[5] || 0 }));
        if (!priceHistory.has(d.id)) { priceHistory.set(d.id, hist); _phSaved.set(d.id, lastTs); loaded++; pts += hist.length; }
      } catch (_e) { /* skip bad doc */ }
    }
    console.log(`[HIST-LOAD] restored ${loaded} coin histories (${pts} points); ${stale} too old/removed; gap limit ${PH_LOAD_MAX_GAP_MS / 60000} min`);
  } catch (e) { console.log(`[HIST-LOAD] error: ${e.message}`); }
}

// True = last N prices consistently rising (momentum confirmed)
// null = not enough data yet
function isTrendingUp(addr, points = PRICE_HIST_TREND) {
  const hist = priceHistory.get(addr);
  if (!hist || hist.length < points) return null;
  const tail = hist.slice(-points);
  for (let i = 1; i < tail.length; i++) {
    if (tail[i].price < tail[i-1].price * 0.998) return false;
  }
  return true;
}

// True = coin dipped then recovered >= 5% from local minimum
// null = not enough data
function isRebounding(addr) {
  const hist = priceHistory.get(addr);
  if (!hist || hist.length < PRICE_HIST_TREND) return null;
  const prices = hist.map(h => h.price);
  const minPrice = Math.min(...prices);
  const minIdx   = prices.lastIndexOf(minPrice);
  const curPrice = prices[prices.length - 1];
  if (minIdx === prices.length - 1) return false;
  return (curPrice - minPrice) / minPrice >= PRICE_HIST_REBOUND_PCT;
}

// True = last N prices ALL declining (active downtrend — the only hard block)
function isDeclining(addr, points = PRICE_HIST_TREND) {
  const hist = priceHistory.get(addr);
  if (!hist || hist.length < points) return false;
  const tail = hist.slice(-points);
  for (let i = 1; i < tail.length; i++) {
    if (tail[i].price > tail[i-1].price * 1.002) return false; // allow 0.2% noise
  }
  return true; // every reading lower than the last
}

// Returns a quality label for logging
function priceQualityLabel(addr) {
  if (isTrendingUp(addr) === true) return '📈 TREND';
  if (isRebounding(addr) === true) return '🔄 REBOUND';
  if (isDeclining(addr))           return '📉 DECLINING';
  const hist = priceHistory.get(addr);
  if (!hist || hist.length < PRICE_HIST_TREND) return '🆕 NEW';
  return '➡️ STABLE';
}

// ─── HH/HL TREND FILTER (Nov-30) ─────────────────────────────────────────────
// Entries only on coins showing Higher High → Higher Low structure.
// Exhaustion = new peak < previous peak → tighten to 5% trail → blacklist.

/** Age-appropriate candle timeframe (user spec: <1h=1min, 1-6h=5min, 6-24h=50min, 24h+=60min) */
function getCandleMs(ageMinutes) {
  if (ageMinutes < 60)   return 60_000;
  if (ageMinutes < 360)  return 5 * 60_000;
  if (ageMinutes < 1440) return 50 * 60_000;
  return 60 * 60_000;
}

/** Build OHLC candles from stored 15s price snapshots */
function buildCandlesFromHistory(addr, candleMs) {
  const hist = priceHistory.get(addr) || [];
  const candles = [];
  for (const snap of hist) {
    const start = Math.floor(snap.ts / candleMs) * candleMs;
    const last  = candles[candles.length - 1];
    if (last && last.ts === start) {
      last.high  = Math.max(last.high, snap.price);
      last.low   = Math.min(last.low,  snap.price);
      last.close = snap.price;
    } else {
      candles.push({ ts: start, open: snap.price, high: snap.price, low: snap.price, close: snap.price });
    }
  }
  return candles;
}

/**
 * Detect HH/HL structure in candles.
 * Rule: Initial Low → any Peak (HH, ≥3% above low) → Pullback Low where Low2 > InitLow (HL confirmed)
 * Returns { canEnter, peakHigh, hlPrice, initLow }
 */
function analyzeSwings(candles) {
  if (candles.length < 3) return { canEnter: false };
  let initLow  = candles[0].low;
  let peakHigh = 0;
  let peakIdx  = -1;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    // Keep updating initial low until we see a meaningful peak
    if (peakIdx < 0 && c.low < initLow) initLow = c.low;
    if (c.high > peakHigh) { peakHigh = c.high; peakIdx = i; }
  }
  // Peak must be at least 3% above initial low to be meaningful
  if (peakIdx < 0 || peakHigh < initLow * 1.03) return { canEnter: false };
  // After the peak: find the Higher Low (above initLow, below peakHigh)
  let hlPrice = null;
  for (let i = peakIdx + 1; i < candles.length; i++) {
    const c = candles[i];
    if (c.low > initLow && c.low < peakHigh * 0.98) {
      if (hlPrice === null || c.low < hlPrice) hlPrice = c.low;
    }
  }
  return { canEnter: hlPrice !== null, peakHigh, hlPrice, initLow };
}

/** Standard RSI(14) from candle closes; returns null if fewer than 15 candles */
function calcRSI(candles, period = 14) {
  const closes = candles.map(c => c.close);
  if (closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/**
 * Synthetic HH/HL check for older coins (6h+) without enough candle history.
 * Uses DexScreener % change fields as a proxy: ch6 as the recent HH signal,
 * ch1 as the HL signal (pulled back from ch6 high but not fully reversed).
 */
function checkHHHLSynthetic(result) {
  const { m5Ch, ch1, ch6, ch24, ageMinutes } = result;
  if (ageMinutes < 1440) {
    // 6-24h: use 6h peak vs 1h pullback
    if (ch6 == null || ch1 == null) return false;
    const hasHH      = ch6 > 5;
    const hasHL      = ch1 < ch6 * 0.75 && ch1 > -15;
    const recovering = (m5Ch ?? 0) >= -1;
    return hasHH && hasHL && recovering;
  } else {
    // 24h+: use whichever of 24h/6h is higher as the peak reference
    if (ch24 == null || ch6 == null) return false;
    const peak  = Math.max(ch6, ch24);
    if (peak < 10) return false;
    const hasHL = (ch1 ?? 0) < peak * 0.5 && (ch1 ?? 0) > -20;
    return hasHL && (m5Ch ?? 0) >= -1;
  }
}

/**
 * Master HH/HL check: build candles from local history; fall back to synthetic for older coins.
 * Returns { canEnter, peakHigh?, hlPrice?, rsi?, fromCandles }
 */
function computeHHHL(addr, ageMinutes, result) {
  try {
    const candleMs  = getCandleMs(ageMinutes);
    const candles   = buildCandlesFromHistory(addr, candleMs);
    if (candles.length >= 3) {
      // Nov-30: lowered 4→3 — analyzeSwings already handles 3-candle sets natively
      const swing = analyzeSwings(candles);
      const rsi   = calcRSI(candles);
      return { ...swing, rsi, fromCandles: true };
    }
    if (candles.length >= 1 && result) {
      // Nov-30: 1–2 candle proxy — coin is still building history (< 2 min old on 1-min candles).
      // analyzeSwings needs 3 candles; use m5Ch as a lightweight stand-in:
      //   -5% ≤ m5Ch ≤ 20% → not crashing, not at extreme top → allow while history accumulates.
      // HH/HL full evaluation kicks in automatically once 3 candles are present.
      const { m5Ch } = result;
      const canEnter = (m5Ch ?? 0) >= -5 && (m5Ch ?? 0) <= 20;
      return { canEnter, rsi: null, fromCandles: false };
    }
    if (ageMinutes >= 360 && result) {
      // No candle history yet for an older coin — use % change proxy
      return { canEnter: checkHHHLSynthetic(result), rsi: null, fromCandles: false };
    }
    return { canEnter: false, rsi: null, fromCandles: false };
  } catch(e) {
    return { canEnter: false, rsi: null, fromCandles: false };
  }
}

/**
 * Per-tick exhaustion detector for open positions.
 * Tracks peak → pullback → recovery pattern in memory on pos object.
 * Returns true (once) when recovery peak is significantly lower than the original peak → exhaustion.
 */
function checkPositionExhaustion(pos, currentPrice) {
  const gain = (currentPrice - pos.entryPrice) / pos.entryPrice * 100;
  if (pos._hhhlPeak1        == null) pos._hhhlPeak1        = 0;
  if (pos._hhhlInPullback   == null) pos._hhhlInPullback    = false;
  if (pos._hhhlPullbackLow  == null) pos._hhhlPullbackLow   = gain;
  if (pos._hhhlExhausted)            return false; // already flagged

  if (!pos._hhhlInPullback) {
    if (gain > pos._hhhlPeak1) pos._hhhlPeak1 = gain;
    // Pullback: dropped 4%+ from a peak of at least 8%
    if (pos._hhhlPeak1 >= 8 && gain < pos._hhhlPeak1 - 4) {
      pos._hhhlInPullback   = true;
      pos._hhhlPullbackLow  = gain;
    }
  } else {
    if (gain < pos._hhhlPullbackLow) pos._hhhlPullbackLow = gain;
    // Recovery: price bounced 2%+ from pullback low
    if (gain > pos._hhhlPullbackLow + 2) {
      if (gain >= pos._hhhlPeak1) {
        // New high — continuation, reset tracking
        pos._hhhlPeak1       = gain;
        pos._hhhlInPullback  = false;
        pos._hhhlPullbackLow = gain;
      } else if (gain < pos._hhhlPeak1 * 0.9) {
        // Failed to reach previous peak (>10% gap) — Lower High = exhaustion
        pos._hhhlExhausted = true;
        return true;
      }
    }
  }
  return false;
}

// ─── SURGE_CATCH PULLBACK GATE ────────────────────────────────────────────────
// Called for every SURGE_CATCH candidate in the entry loop.
// Returns true → enter now.  false → keep watching (or discard if dumped).
//
// State machine per coin (stored in surgeWatchlist):
//   1. FIRST SIGHT: add to watchlist at current price (the peak) — don't enter yet.
//   2. RISING FURTHER: update peak price, reset pullback tracking.
//   3. PULLBACK (5–35% below peak): track pullback low.
//   4. BOUNCE (3%+ recovery from pullback low): enter the position.
//   5. DUMP (>35% below peak): discard — not a pullback, a collapse.
//   6. EXPIRY (25 min): discard — surge faded, no good entry appeared.
//
// Mutates coin._pulledBackPct / coin._bouncedPct so the Telegram entry message
// can mention the pullback details when returning true.
function checkSurgePullback(coin, pullbackMin = SURGE_PULLBACK_MIN, bounceConfirm = SURGE_BOUNCE_CONFIRM) {
  const addr  = coin.addr;
  const price = coin.price;
  const now   = Date.now();

  let entry = surgeWatchlist.get(addr);

  // ── FIRST SIGHT ──────────────────────────────────────────────────────────────
  if (!entry) {
    surgeWatchlist.set(addr, {
      symbol:           coin.symbol,
      peakPrice:        price,
      pullbackLow:      Infinity,
      pullbackDetected: false,
      watchedSince:     now,
    });
    console.log(`[SURGE-WATCH] ${coin.symbol} — added at $${fmtPrice(price)}, waiting for pullback`);
    return false; // don't enter on first sight — wait for the dip
  }

  // ── EXPIRY CHECK ─────────────────────────────────────────────────────────────
  if (now - entry.watchedSince > SURGE_WATCH_EXPIRY_MS) {
    surgeWatchlist.delete(addr);
    console.log(`[SURGE-WATCH] ${coin.symbol} — expired after 3 min without entry`);
    return false;
  }

  // ── BUY-RATE CONFIRMATION: enter without pullback if momentum is sustained ────
  // Requires: watched ≥1 min + strong buy rate + healthy avg trade + uptrend
  const watchedMs = now - entry.watchedSince;
  if (
    watchedMs >= SURGE_CONFIRM_MIN_MS &&
    coin.m5BuyRate  >= SURGE_BUY_RATE_MIN  &&
    coin.avgTrade   >= SURGE_AVG_TRADE_MIN &&
    isTrendingUp(addr, 3)
  ) {
    coin._buyRateEntry = true;
    console.log(`[SURGE-WATCH] ${coin.symbol} — BUY-RATE CONFIRMED ✅ ${coin.m5BuyRate.toFixed(1)}/min buys, avgTrade $${coin.avgTrade?.toFixed(0)}, trend up — ENTERING`);
    surgeWatchlist.delete(addr);
    return true; // ✅ enter on sustained momentum
  }

  // ── STILL RISING: update peak ─────────────────────────────────────────────────
  if (price >= entry.peakPrice) {
    entry.peakPrice        = price;
    entry.pullbackLow      = Infinity;
    entry.pullbackDetected = false;
    console.log(`[SURGE-WATCH] ${coin.symbol} — new peak $${fmtPrice(price)}, still surging`);
    return false;
  }

  const dropFromPeak = (entry.peakPrice - price) / entry.peakPrice;

  // ── DUMP GUARD: too deep, not a healthy pullback ──────────────────────────────
  if (dropFromPeak > SURGE_PULLBACK_MAX) {
    surgeWatchlist.delete(addr);
    console.log(`[SURGE-WATCH] ${coin.symbol} — dumped ${(dropFromPeak*100).toFixed(1)}% from peak — aborting watch`);
    return false;
  }

  // ── PULLBACK ZONE ─────────────────────────────────────────────────────────────
  if (dropFromPeak >= pullbackMin) {
    entry.pullbackDetected = true;
    if (price < entry.pullbackLow) entry.pullbackLow = price; // track the deepest dip

    // ── BOUNCE CONFIRMATION: recovering from pullback low ─────────────────────
    if (entry.pullbackLow < Infinity) {
      const bounceFromLow = (price - entry.pullbackLow) / entry.pullbackLow;
      if (bounceFromLow >= bounceConfirm) {
        // Bounce confirmed — enter now!
        coin._pulledBackPct = (dropFromPeak  * 100).toFixed(1);
        coin._bouncedPct    = (bounceFromLow * 100).toFixed(1);
        console.log(`[SURGE-WATCH] ${coin.symbol} — BOUNCE ✅ pulled back ${coin._pulledBackPct}% then bounced ${coin._bouncedPct}% — ENTERING`);
        surgeWatchlist.delete(addr);
        return true; // ✅ enter position
      }
      console.log(`[SURGE-WATCH] ${coin.symbol} — pullback ${(dropFromPeak*100).toFixed(1)}% | bounce ${(bounceFromLow*100).toFixed(1)}% (need ${(bounceConfirm*100).toFixed(0)}%)`);
    } else {
      console.log(`[SURGE-WATCH] ${coin.symbol} — in pullback ${(dropFromPeak*100).toFixed(1)}% below peak — tracking low`);
    }
    return false;
  }

  // ── SMALL DIP: not yet in pullback zone ──────────────────────────────────────
  console.log(`[SURGE-WATCH] ${coin.symbol} — ${(dropFromPeak*100).toFixed(1)}% below peak — waiting for ≥${(pullbackMin*100).toFixed(0)}% pullback`);
  return false;
}

// ─── RUGCHECK HELPER ─────────────────────────────────────────────────────────
// Calls api.rugcheck.xyz for one Solana token.
// Returns { lpLocked, riskScore, ts } or null on error (caller fails open).
// Defensive: handles both the native RugCheck report structure and wrapper APIs.
async function checkRugCheck(addr, symbol) {
  const cached = rugCheckCache.get(addr);
  if (cached && Date.now() - cached.ts < RUGCHECK_TTL) return cached;

  try {
    const r = await httpGet('api.rugcheck.xyz', `/v1/tokens/${addr}/report`);
    if (r.status !== 200) {
      console.warn(`[RUGCHECK] ${symbol} (${addr.slice(0,8)}…) — HTTP ${r.status}`);
      return null;
    }
    const d = JSON.parse(r.body);

    // ── Extract LP lock ────────────────────────────────────────────────────
    // Native RugCheck report: markets[].lp.lpLocked (percentage) or markets[].lp.lpBurned
    // Wrapper APIs: lp_locked boolean
    let lpLocked = false;
    if (Array.isArray(d.markets)) {
      for (const m of d.markets) {
        const lp = m.lp || m.lpInfo || {};
        if ((lp.lpLocked > 0) || (lp.lpBurned > 0)) { lpLocked = true; break; }
      }
    }
    if (!lpLocked && d.lp_locked === true) lpLocked = true;

    // ── Extract risk score (normalise to 0–100) ───────────────────────────
    // Native RugCheck: 'score' on 0–65535 scale (inverted — lower = riskier)
    // Some wrappers expose risk_score 0–100 directly
    let riskScore = 50; // default to mid-risk if unknown
    if (typeof d.score === 'number') {
      // Native scale is 0–65535; normalise to 0–100 risk (invert: high score = good = low risk)
      riskScore = Math.max(0, Math.min(100, Math.round(100 - (d.score / 65535) * 100)));
    } else if (typeof d.risk_score === 'number') {
      riskScore = Math.min(100, d.risk_score);
    }

    // ── Mint/freeze signals from RugCheck risks ───────────────────────────
    const risks = d.risks || d.warnings || [];
    const hasCriticalRisk = risks.some(r => /mint|freeze|rug/i.test(r.name || r.label || ''));

    // ── Level 3: Top holder concentration ────────────────────────────────
    // RugCheck returns topHolders array sorted descending by pct.
    // If top wallet holds >50% of supply it can rug solo at any moment.
    let topHolderPct = null;
    if (Array.isArray(d.topHolders) && d.topHolders.length > 0) {
      topHolderPct = parseFloat(d.topHolders[0].pct) || null;
    }

    const result = { lpLocked, riskScore, hasCriticalRisk, topHolderPct, ts: Date.now() };
    rugCheckCache.set(addr, result);
    const holderStr = topHolderPct !== null ? `, top holder ${topHolderPct.toFixed(1)}%` : '';
    console.log(`[RUGCHECK] ${symbol} (${addr.slice(0,8)}…) — LP ${lpLocked ? 'LOCKED ✅' : 'UNLOCKED ⚠️'}, risk ${riskScore}/100${holderStr}`);
    return result;
  } catch(e) {
    console.warn(`[RUGCHECK] ${symbol} (${addr.slice(0,8)}…) error: ${e.message} — failing open`);
    return null;
  }
}

// ─── LP PROBATION HELPERS ────────────────────────────────────────────────────
function addToProbation(coin, rugScore) {
  if (lpProbationCoins.has(coin.addr)) return; // already tracked

  // Drop oldest if at cap
  if (lpProbationCoins.size >= LP_PROBATION_MAX) {
    let oldestAddr = null, oldestAt = Infinity;
    for (const [a, e] of lpProbationCoins) {
      if (e.addedAt < oldestAt) { oldestAt = e.addedAt; oldestAddr = a; }
    }
    if (oldestAddr) {
      console.log(`[PROBATION] Cap reached — dropping oldest (${lpProbationCoins.get(oldestAddr).symbol})`);
      lpProbationCoins.delete(oldestAddr);
    }
  }

  lpProbationCoins.set(coin.addr, {
    symbol:      coin.symbol,
    addedAt:     Date.now(),
    lastChecked: Date.now(),
    rugScore,
    liq:         coin.liq,
    mcLiqRatio:  coin.mcLiqRatio,
    strategyId:  coin.strategy?.id,
  });
}

// Called from the main scan interval — rechecks probation coins every 5 min.
// If LP gets locked → clears caches so the next normal scan picks the coin up.
async function processLpProbation() {
  if (!lpProbationCoins.size) return;
  const now = Date.now();
  let checked = 0;

  for (const [addr, entry] of lpProbationCoins) {
    // Expire after 90 min
    if (now - entry.addedAt > LP_PROBATION_MAX_MS) {
      lpProbationCoins.delete(addr);
      console.log(`[PROBATION] ⏰ ${entry.symbol} — 90 min elapsed, LP still unlocked, dropped`);
      continue;
    }
    // Only recheck every 5 min
    if (now - entry.lastChecked < LP_PROBATION_RECHECK_MS) continue;

    entry.lastChecked = now;
    checked++;

    // Bust RugCheck cache so we get a fresh read
    rugCheckCache.delete(addr);
    const rc = await checkRugCheck(addr, entry.symbol);
    if (!rc) continue; // RugCheck unavailable — keep on probation

    if (rc.lpLocked) {
      // LP is now locked — clear all caches, next scan will pick it up normally
      lpProbationCoins.delete(addr);
      lpLockCache.delete(addr);
      rugCheckCache.delete(addr);
      console.log(`[PROBATION] 🔓 ${entry.symbol} — LP LOCKED, cleared for entry on next scan`);
      await sendTelegram(
        `🔓 *LP LOCKED* — *${entry.symbol}*\n` +
        `Was on probation · LP lock now confirmed\n` +
        `_Will be picked up on next scan_`
      ).catch(() => {});
    } else {
      const ageMin = Math.floor((now - entry.addedAt) / 60000);
      console.log(`[PROBATION] 🕐 ${entry.symbol} — still unlocked (${ageMin}m in, ${LP_PROBATION_MAX - lpProbationCoins.size + 1} slots remaining)`);
    }

    await sleep(300); // pace RugCheck calls
  }

  if (checked > 0) console.log(`[PROBATION] Rechecked ${checked} probation coins · ${lpProbationCoins.size} still pending`);
}

// ─── LP LOCK + SECURITY FILTER ───────────────────────────────────────────────
// Security filter — RugCheck LP lock check (Solana-native, GoPlus removed Nov-11):
//   Nov-14: Rug risk ceiling RESTORED at 80 (removed Nov-13, back Nov-14).
//   1. RugCheck unavailable (rc-fail) → liq+ratio filter only (no risk check)
//   2. LP locked → pass unconditionally
//   3. pump.fun bonding-curve → pass unconditionally (no traditional LP pool)
//   3.5. PumpSwap graduated → pass if risk ≤ 80, reject if > 80
//   4. LP unlocked + risk ≤ 80 + liq ≥ minLiq + ratio ≤ 30× → PASS
//   4r. LP unlocked + risk > 80 OR thin pool / bad ratio → hard block
//
// EVM chains: fail open (no checker after GoPlus removal).
// Results cached 10 min.
async function filterByLpLock(matches) {
  const passed   = new Set();
  const toCheck  = [];

  for (const coin of matches) {
    const cached = lpLockCache.get(coin.addr);
    if (cached && Date.now() - cached.ts < LP_LOCK_TTL) {
      if (cached.locked) passed.add(coin.addr);
      continue;
    }
    toCheck.push(coin);
  }

  if (!toCheck.length) return matches.filter(c => passed.has(c.addr));

  for (const coin of toCheck) {
    const chain    = (coin.chain || '').toLowerCase();
    const isSolana = chain === 'solana';

    // ── Non-Solana: no checker available — fail open ──────────────────────
    if (!isSolana) {
      lpLockCache.set(coin.addr, { locked: true, ts: Date.now() });
      passed.add(coin.addr);
      continue;
    }

    // ── RugCheck — LP lock + risk score + holder concentration (Solana) ───
    // Nov-26: disabled — slow RPC makes rug detection fire after major damage; re-enable with QuickNode
    if (!RUG_DETECT_ENABLED) {
      lpLockCache.set(coin.addr, { locked: true, ts: Date.now() });
      passed.add(coin.addr);
      continue;
    }
    const rc = await checkRugCheck(coin.addr, coin.symbol);
    lpPeriodStats.checked++;

    // Level 3: Holder concentration — top wallet >50% = can rug solo instantly.
    // Not applied to pump.fun bonding curve (the curve contract inherently holds supply).
    if (rc && !coin.isPumpFun && rc.topHolderPct !== null && rc.topHolderPct > 50) {
      console.log(`[RUGCHECK] ❌ ${coin.symbol} — top holder ${rc.topHolderPct.toFixed(1)}% > 50%, rejected`);
      lpPeriodStats.failRisk++;
      lpLockCache.set(coin.addr, { locked: false, ts: Date.now() });
      continue;
    }

    if (!rc) {
      // RugCheck unavailable — apply liq+ratio only (no auto-reject, no auto-pass)
      lpPeriodStats.rcFail++;
      // Trending coins earn a relaxed strict floor — their platform-vetting compensates
      // for lower LP. 1 platform → minLiqLocked; 2+ platforms → minLiqLocked × 0.65.
      const _rcBaseLiq    = coin.strategy?.minLiq || Infinity;
      const _rcLockedLiq  = coin.strategy?.minLiqLocked || _rcBaseLiq;
      const _rcTrendTier  = coin._trendingPlatforms || 0;
      const rcFailStrictLiq = _rcTrendTier >= 2
        ? Math.round(_rcLockedLiq * 0.65)
        : _rcTrendTier === 1
        ? _rcLockedLiq
        : _rcBaseLiq;
      const rcFailStrictRatio = ANTI_MANIP_MC_LIQ_RATIO_MAX;
      const rcFailLiqOk       = coin.liq >= rcFailStrictLiq;
      const rcFailRatioOk     = (coin.mcLiqRatio || 999) <= rcFailStrictRatio;
      if (!rcFailLiqOk) {
        console.log(`[RUGCHECK] ❌ ${coin.symbol} — rc-fail, liq $${coin.liq.toFixed(0)} < $${rcFailStrictLiq}${_rcTrendTier > 0 ? ` (trending:${_rcTrendTier} relaxed)` : ''}, rejected`);
        lpPeriodStats.failLiq++;
        lpLockCache.set(coin.addr, { locked: false, ts: Date.now() });
      } else if (!rcFailRatioOk) {
        console.log(`[RUGCHECK] ❌ ${coin.symbol} — rc-fail, MC/Liq ${(coin.mcLiqRatio||0).toFixed(1)}× > ${rcFailStrictRatio}×, rejected`);
        lpPeriodStats.failRatio++;
        lpLockCache.set(coin.addr, { locked: false, ts: Date.now() });
      } else {
        console.log(`[RUGCHECK] ✅ ${coin.symbol} — rc-fail, liq+ratio OK ($${coin.liq.toFixed(0)}), PASSED`);
        lpPeriodStats.passed++;
        lpLockCache.set(coin.addr, { locked: true, ts: Date.now() });
        passed.add(coin.addr);
      }
      continue;
    }

    // ── 2: LP locked — pass ─────────────────────────────────────────────
    if (rc.lpLocked) {
      console.log(`[RUGCHECK] ✅ ${coin.symbol} — LP locked, risk ${rc.riskScore}/100, PASSED`);
      lpPeriodStats.passed++;
      lpLockCache.set(coin.addr, { locked: true, ts: Date.now() });
      passed.add(coin.addr);
      continue;
    }

    // ── 3: pump.fun bonding-curve — no traditional LP ───────────────────
    // Bonding-curve tokens have no separate LP pool; risk score is the
    // only rug signal available. Already passed gate 1 above (≤maxRiskScore).
    // Nov-11: applies to ANY strategy, not just PS (all strategies compete freely).
    if (coin.isPumpFun) {
      console.log(`[RUGCHECK] ✅ ${coin.symbol} — pump.fun bonding-curve (${coin.strategy?.label}), risk ${rc.riskScore}/100, PASSED`);
      lpPeriodStats.passed++;
      lpLockCache.set(coin.addr, { locked: true, ts: Date.now() });
      passed.add(coin.addr);
      continue;
    }

    // ── 3.5: PumpSwap graduated coins — no traditional LP lock in this ecosystem ─
    // PumpSwap (pump.fun graduated) pools almost never have locked LP; requiring
    // it blocks every PumpSwap coin. Pass on risk score alone (≤ 40).
    // Nov-12: gate added so PumpSwap scans actually yield entries.
    const isPumpSwap = ['pumpswap','pump_amm','pump-amm','pump_swap','pump-swap']
      .includes((coin.dexId || '').toLowerCase());
    if (isPumpSwap) {
      // Nov-30: risk ceiling raised 80→85 (universal threshold — TA gate handles trend quality)
      if (rc.riskScore > 85) {
        console.log(`[RUGCHECK] ❌ ${coin.symbol} — PumpSwap graduated, risk ${rc.riskScore}/100 > 85, rejected`);
        lpPeriodStats.failRisk++;
        lpLockCache.set(coin.addr, { locked: false, ts: Date.now() });
      } else {
        console.log(`[RUGCHECK] ✅ ${coin.symbol} — PumpSwap graduated, risk ${rc.riskScore}/100 ≤ 85, PASSED`);
        lpPeriodStats.passed++;
        lpLockCache.set(coin.addr, { locked: true, ts: Date.now() });
        passed.add(coin.addr);
      }
      continue;
    }

    // ── 4: LP NOT locked — pass on risk score alone if floors met, else reject ─
    // Nov-12: removed probation; waiting for LP lock almost never triggered an
    // entry in practice (Raydium meme coins rarely lock within 90 min). Coins
    // that clear risk (≤ 40) + liq + ratio floors pass directly — same logic as
    // gate 3.5 for PumpSwap but now extended to all DEXes.
    // Nov-14: rug risk ceiling restored at 80 — risk checked first, then liq+ratio
    // Nov-15: trending coins earn a relaxed strict floor — platform-vetting compensates
    // for lower LP. 1 platform → minLiqLocked; 2+ platforms → minLiqLocked × 0.65.
    const _baseLiq    = coin.strategy?.minLiq || Infinity;
    const _lockedLiq  = coin.strategy?.minLiqLocked || _baseLiq;
    const _trendTier  = coin._trendingPlatforms || 0;
    const strictLiq   = _trendTier >= 2
      ? Math.round(_lockedLiq * 0.65)
      : _trendTier === 1
      ? _lockedLiq
      : _baseLiq;
    const strictRatio = ANTI_MANIP_MC_LIQ_RATIO_MAX; // 30×
    const riskOk      = rc.riskScore <= 85; // Nov-30: 80→85 universal threshold
    const liqOk       = coin.liq >= strictLiq;
    const ratioOk     = (coin.mcLiqRatio || 999) <= strictRatio;

    if (!riskOk) {
      console.log(`[RUGCHECK] ❌ ${coin.symbol} — LP unlocked, risk ${rc.riskScore}/100 > 85, rejected`);
      lpPeriodStats.failRisk++;
      lpLockCache.set(coin.addr, { locked: false, ts: Date.now() });
    } else if (!liqOk) {
      console.log(`[RUGCHECK] ❌ ${coin.symbol} — LP unlocked, liq $${coin.liq.toFixed(0)} < $${strictLiq} strict floor${_trendTier > 0 ? ` (trending:${_trendTier} relaxed)` : ''}, rejected`);
      lpPeriodStats.failLiq++;
      lpLockCache.set(coin.addr, { locked: false, ts: Date.now() });
    } else if (!ratioOk) {
      console.log(`[RUGCHECK] ❌ ${coin.symbol} — LP unlocked, MC/Liq ${(coin.mcLiqRatio||0).toFixed(1)}× > ${strictRatio}×, rejected`);
      lpPeriodStats.failRatio++;
      lpLockCache.set(coin.addr, { locked: false, ts: Date.now() });
    } else {
      console.log(`[RUGCHECK] ✅ ${coin.symbol} — LP unlocked, risk ${rc.riskScore}/100 ≤ 85, liq $${coin.liq.toFixed(0)}${_trendTier > 0 ? ` [trending:${_trendTier} floor=$${strictLiq}]` : ''}, PASSED`);
      lpPeriodStats.passed++;
      lpLockCache.set(coin.addr, { locked: true, ts: Date.now() });
      passed.add(coin.addr);
    }
    await sleep(200); // pace RugCheck calls
  }

  return matches.filter(c => passed.has(c.addr));
}

// ─── ORPHAN TOKEN RECOVERY ────────────────────────────────────────────────────
// Finds wallet tokens with no open real_positions record and creates monitoring
// positions for them. Runs every 60s automatically + instantly on /recover.
// Covers: bot-entered tokens whose Firestore write silently failed, and tokens
// the trader bought manually outside the bot.
const TOKEN_PROGRAM_ID_STR  = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_ID_STR     = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ORPHAN_MIN_USD        = 1.00;  // Dec-24 (Manny): was 0.50 — ignore dust below $1 until it rises to ≥ $1
const ORPHAN_RECENT_CLOSE_MS = 3 * 60 * 1000;   // Dec-23: replaces the 24 h exclusion — only guards against re-adopting a token whose sell has not yet cleared from the balance
let lastOrphanScan = 0;
const ORPHAN_SCAN_INTERVAL  = 5000; // Nov-28: 60s→5s — detect orphans within 5 seconds

async function detectAndRecoverOrphans(force = false) {
  const cfg = await getTradingConfig();
  if ((cfg.tradingMode || 'paper') !== 'real') return 0; // real mode only

  const now = Date.now();
  if (!force && now - lastOrphanScan < ORPHAN_SCAN_INTERVAL) return 0;
  lastOrphanScan = now;

  try {
    const { Connection, PublicKey } = SolanaWeb3;

    // Get active Solana wallet
    const wallet = await selectWalletForChain('solana', cfg);
    if (!wallet) return 0;
    const pk = process.env[wallet.envKey + '_PRIVATE_KEY'];
    if (!pk) return 0;
    const keypair = parseSolanaKeypair(pk.trim());

    const connection = new Connection(SOL_RPC, 'confirmed');

    // Get ALL token accounts for this wallet (both SPL programs)
    const allTokenAccounts = [];
    for (const progIdStr of [TOKEN_PROGRAM_ID_STR, TOKEN_2022_ID_STR]) {
      try {
        const { value } = await connection.getParsedTokenAccountsByOwner(
          keypair.publicKey,
          { programId: new PublicKey(progIdStr) }
        );
        allTokenAccounts.push(...value);
      } catch(e) {
        console.warn(`[ORPHAN] Token program ${progIdStr.slice(0,8)} query failed: ${e.message}`);
      }
    }
    if (!allTokenAccounts.length) return 0;

    // Get currently tracked open positions
    const openPositions = await getOpenPositions();
    const trackedAddresses = new Set(openPositions.map(p => (p.address || '').toLowerCase()));

    // Get recently closed positions (last 24 h) — don't re-open these
    const { history, positions } = await getCollections();
    const yesterday = Date.now() - ORPHAN_RECENT_CLOSE_MS;   // Dec-23: was 24 h; now only a short guard against a stale balance read right after the bot's own sell
    let recentlyClosed = new Set();
    try {
      const rcSnap = await db.collection(history).where('closedAt', '>=', yesterday).get();
      rcSnap.docs.forEach(d => {
        const addr = (d.data().address || '').toLowerCase();
        if (addr) recentlyClosed.add(addr);
      });
    } catch(e) {
      console.warn('[ORPHAN] Could not read recent history:', e.message);
    }

    // Find orphan token accounts
    const orphans = [];
    for (const acct of allTokenAccounts) {
      const info = acct.account?.data?.parsed?.info;
      if (!info) continue;
      const mintAddress = info.mint;
      const rawBalance  = BigInt(info.tokenAmount?.amount || '0');
      if (rawBalance === BigInt(0)) continue;
      if (mintAddress === SOL_MINT) continue;
      if (trackedAddresses.has(mintAddress.toLowerCase())) continue;
      if (NO_ADOPT.has(mintAddress)) continue;                                 // Dec-23: /noadopt list (Manny)
      if (recentlyClosed.has(mintAddress.toLowerCase())) continue;             // only the last few minutes (see ORPHAN_RECENT_CLOSE_MS)
      orphans.push({
        mintAddress,
        rawBalance,
        decimals: info.tokenAmount?.decimals ?? 6,
        tokenAccount: acct.pubkey ? String(acct.pubkey) : null,   // Dec-27: for the arrival lookup
      });
    }
    if (!orphans.length) return 0;

    // For each orphan: fetch price, verify USD value, create recovery position
    let recovered = 0;
    for (const orphan of orphans) {
      try {
        const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${orphan.mintAddress}`);
        const d = JSON.parse(r.body);
        const pairs = (d.pairs || []).filter(p => p.chainId === 'solana');
        if (!pairs.length) {
          console.log(`[ORPHAN] No DexScreener pairs for ${orphan.mintAddress} — skipping`);
          continue;
        }
        pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
        const best  = pairs[0];
        const price = parseFloat(best.priceUsd || '0');
        if (!price) continue;

        const humanBalance = Number(orphan.rawBalance) / (10 ** orphan.decimals);
        const usdValue = humanBalance * price;
        if (usdValue < ORPHAN_MIN_USD) {
          console.log(`[ORPHAN] ${best.baseToken?.symbol || orphan.mintAddress.slice(0,8)} dust ($${usdValue.toFixed(4)}) — skipping`);
          continue;
        }

        const symbol  = best.baseToken?.symbol || orphan.mintAddress.slice(0, 8);
        const dexUrl  = best.url || `https://dexscreener.com/solana/${orphan.mintAddress}`;
        const liq     = best.liquidity?.usd   || 0;
        const mcap    = parseFloat(best.marketCap || best.fdv || 0);

        const arr  = await walletArrival(orphan.mintAddress, orphan.tokenAccount, best.pairAddress);   // Dec-27: high since the token arrived
        const peak = Math.max(price, arr?.high || 0);
        const slAt = peak * (slTrailMode === '50' ? 0.50 : 0.70);
        // Create recovery position — entry = current price, SL = 50% below the highest price since arrival (current price when unknown)
        const ref = db.collection(positions).doc();
        const recoveryPos = {
          symbol,
          address:           orphan.mintAddress,
          chain:             'solana',
          entryPrice:        price,
          currentSL:         slAt,
          peakPrice:         peak,
          arrivalPrice:      arr?.arrivalPrice || null,
          arrivedAt:         arr?.arrivedAt || null,
          size:              usdValue,
          remaining:         1.0,
          pnl:               0,
          status:            'open',
          tradingMode:       'real',
          walletId:          wallet.id,
          walletLabel:       wallet.label   || 'Wallet 1',
          walletAddress:     wallet.address || null,
          walletChain:       'solana',
          enteredAt:         Date.now(),
          dexUrl,
          isOrphanRecovery:  true,
          orphanRecoveredAt: Date.now(),
          realTokenAmount:   orphan.rawBalance.toString(),
          capitalWithdrawn:  false,
          strategyId:        -1,
          strategyLabel:     '♻️ Recovered',
          liquidityAtEntry:  liq,
          mcap,
          slTrailMode:       slTrailMode,
          trailPct:          slTrailMode === '50' ? 50 : 30,
        };

        await ref.set(recoveryPos);
        if (_posCache) _posCache.push({ id: ref.id, ...recoveryPos });
        recovered++;

        await sendTelegram(
          `♻️ *ORPHAN TOKEN RECOVERED*\n\n` +
          `*${symbol}* found in wallet with no position record.\n\n` +
          `💵 Est. value: *$${usdValue.toFixed(2)}*\n` +
          `📈 Current price: $${fmtPrice(price)}\n` +
          (arr && arr.arrivalPrice ? `📍 Arrived ${Math.round((Date.now() - arr.arrivedAt) / 60000)} min ago at $${fmtPrice(arr.arrivalPrice)} (${price >= arr.arrivalPrice ? '+' : ''}${((price / arr.arrivalPrice - 1) * 100).toFixed(1)}% now) · high since arrival $${fmtPrice(peak)}\n` : `📍 Arrival time not found: the stop starts from the current price.\n`) +
          `🛑 SL set at: $${fmtPrice(slAt)} (${slTrailMode === '50' ? '50' : '30'}% below the high)${slAt >= price ? ' ⚠️ price is already at or below it — the bot sells now' : ''}\n\n` +
          `Bot is now monitoring with standard SL/TP rules.\n` +
          `Stop-loss base = highest price since arrival. SL trails up as price rises.\n` +
          `🔗 [Chart](${dexUrl})`
        ).catch(() => {});
        console.log(`[ORPHAN] ♻️ Recovered ${symbol} ($${usdValue.toFixed(2)}) price $${fmtPrice(price)} SL $${fmtPrice(slAt)} (peak $${fmtPrice(peak)})`);

        await sleep(500); // pace DexScreener calls
      } catch(orphanErr) {
        console.warn(`[ORPHAN] Failed to recover ${orphan.mintAddress.slice(0,8)}: ${orphanErr.message}`);
      }
    }
    return recovered;
  } catch(e) {
    console.error('[ORPHAN] detectAndRecoverOrphans error:', e.message);
    return 0;
  }
}

async function monitorPositions() {
  if (!(await isBotRunning())) return;

  // Check for day-restart, period transitions, and add-funds requests
  await checkDayRestart();
  await checkTradingPeriod();
  const cfg = await getTradingConfig();
  await checkAddFunds(cfg);

  // Auto-detect wallet tokens with no position record (rate-limited to once/min)
  await detectAndRecoverOrphans().catch(e => console.warn('[ORPHAN]', e.message));

  const positions = await getOpenPositions();
  if (!positions.length) return;

  // ── MANUAL CLOSE REQUESTS — processed FIRST, even when bot is halted ──────
  // This ensures "Sell Now" on the dashboard always works regardless of daily
  // loss limit state. Without this, closeRequested was silently ignored after
  // the daily limit return below.
  for (const pos of positions) {
    if (!pos.closeRequested) continue;
    if (stopClosing.has(pos.id)) continue;   // Dec-24: being sold right now by a stop
    const isManual = !!pos.isManual;
    const price    = await getCurrentPrice(pos.address, pos.chain) || pos.entryPrice;
    const exitFillPriceManual = pos.tradingMode === 'paper'
      ? simulateFillPrice(price, pos.size * pos.remaining, pos.liquidityAtEntry || 0, false)
      : price;
    const exitPnl  = (exitFillPriceManual - pos.entryPrice) / pos.entryPrice * pos.size * pos.remaining;
    const pnl      = (pos.pnl || 0) + exitPnl;
    const _isFloor = pos.closeReason === 'FLOOR_SL';   // Dec-24: closed by the standing floor
    const _isMsl = pos.closeReason === 'MANUAL_SL' || _isFloor;   // Dec-23: closed by your /sl stop
    const _result = await realClose(pos, exitFillPriceManual, _isFloor ? 'FLOOR_SL' : _isMsl ? 'MANUAL_SL' : 'MANUAL_CLOSE', pnl);
    if (!_result?.ok) continue;
    await updateDailyStats(exitPnl, exitPnl > 0, isManual, calcExitFeeUsd(pos, price, exitFillPriceManual, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
    enteredToday.delete(pos.address);
    await sendTelegram(
      `${_isFloor ? '🛡 *FLOOR STOP HIT*' : _isMsl ? '🛑 *MANUAL STOP HIT*' : '🚫 *MANUAL CLOSE*'}\n*${pos.symbol}* ${pos.strategyLabel}\n` +
      `${_isMsl && pos.manualSl ? `${_isFloor ? 'Standing floor' : 'Your stop'} $${fmtPrice(pos.manualSl.stop)} (high $${fmtPrice(pos.manualSl.peak)}, gap ${pos.manualSl.gapPct}%) — the bot will not re-buy it for 30 min\n` : ''}` +
      `${fmtTradeResult(pos.size, pnl)}\n` +
      `📥 Exit price: $${fmtPrice(exitFillPriceManual)}\n🔗 [Chart](${pos.dexUrl})` +
      `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
    );
  }

  // Refresh list after manual closes
  const remaining_positions = await getOpenPositions();
  if (!remaining_positions.length) return;

  const stats = await getDailyStats();
  // Diagnostic mode runs outside the daily loss limit — bypassed entirely so the
  // 1,000-trade research trial is not interrupted by normal daily P&L boundaries.
  const _dayBase = (pureModeEnabled && stats.capitalFirstN > 0) ? stats.capitalFirstN : stats.startBalance;   // Dec-14: pure — base = first 30 entries' capital
  if (!diagnosticMode && stats.realizedPnL / _dayBase <= DAILY_LOSS_LIMIT) {
    if (!dayHaltedToday) {
      // First time crossing the limit this session — close all and notify
      console.log('[BOT] Daily loss limit hit — closing all positions');
      dayHaltedToday = true;
      for (const pos of remaining_positions) {
        if (stopClosing.has(pos.id)) continue;
        const price         = await getCurrentPrice(pos.address, pos.chain) || pos.entryPrice;
        const exitFillPrice = pos.tradingMode === 'paper'
          ? simulateFillPrice(price, pos.size * pos.remaining, pos.liquidityAtEntry || 0, false)
          : price;
        const exitPnl       = (exitFillPrice - pos.entryPrice) / pos.entryPrice * pos.size * pos.remaining;
        const pnl           = (pos.pnl || 0) + exitPnl;
        const _result = await realClose(pos, exitFillPrice, 'DAILY_LIMIT', pnl);
        if (!_result?.ok) continue;
        await updateDailyStats(exitPnl, exitPnl > 0, !!pos.isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
        await sendTelegram(`🚨 *DAILY LOSS LIMIT*\n*${pos.symbol}* ${pos.strategyLabel}\n${fmtTradeResult(pos.size, pnl)}` +
          `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`);
      }
      const lostPct = Math.abs((stats.realizedPnL / _dayBase) * 100).toFixed(1);
      await sendTelegram(
        `🛑 *BOT HALTED — Daily ${lostPct}% loss limit reached*\n\n` +
        `All positions closed. No new entries today.\n\n` +
        `▶️ *To restart the day:*\n` +
        `• Send */restart* here\n` +
        `• Or tap Restart Day on the dashboard\n\n` +
        `_Loss counter resets. Previous P&L is locked for records._`
      );
    }
    return;
  }

  // Track coins where rug emergency exit fired this tick — skip normal processing
  const rugExitedThisTick = new Set();

  // ── BATCH PRICE FETCH ─────────────────────────────────────────────────────
  // One Dexscreener call for all positions (instead of N sequential calls).
  // Enables 500ms polling without exceeding rate limits.
  const priceCache = await batchFetchPricesForPositions(remaining_positions);

  for (const pos of remaining_positions) {
    if (stopClosing.has(pos.id)) continue;   // Dec-24: being sold right now by a stop
    const isManual = !!pos.isManual;

    // Skip if already emergency-exited this tick (rug on same coin, multiple positions)
    if (rugExitedThisTick.has(pos.address)) continue;

    // Auto-close after 7 days
    if (!pos.pure && Date.now() - pos.enteredAt > 7 * 86400000) {   // Dec-14: pure trades have no time limit (spec has none)
      const price   = (priceCache.get(pos.address)?.price) || pos.entryPrice;
      const exitFillPriceExp = pos.tradingMode === 'paper'
        ? simulateFillPrice(price, pos.size * pos.remaining, pos.liquidityAtEntry || 0, false)
        : price;
      const exitPnl = (exitFillPriceExp - pos.entryPrice) / pos.entryPrice * pos.size * pos.remaining;
      const pnl     = (pos.pnl || 0) + exitPnl;  // total including any earlier partial exits
      const _result = await realClose(pos, exitFillPriceExp, 'EXPIRED', pnl);
      if (!_result?.ok) continue;
      await updateDailyStats(exitPnl, exitPnl > 0, isManual, calcExitFeeUsd(pos, price, exitFillPriceExp, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
      await sendTelegram(`⏰ *EXPIRED* — *${pos.symbol}* ${pos.strategyLabel}\n${fmtTradeResult(pos.size, pnl)}\n📥 Exit: $${fmtPrice(exitFillPriceExp)}\n🔗 [Chart](${pos.dexUrl})` +
        `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`);
      enteredToday.delete(pos.address);
      continue;
    }

    const { price, liq: currentLiq } = priceCache.get(pos.address) || { price: null, liq: null };
    // Dec-10: keep price history alive for OPEN positions (EPS needs it); record every ~15s
    try {
      if (price && price > 0) {
        const _ph = priceHistory.get(pos.address);
        const _lastTs = _ph && _ph.length ? _ph[_ph.length - 1].ts : 0;
        if (Date.now() - _lastTs >= (pos.pure ? 2000 : 12000)) {   // Dec-17 (Manny): open pure positions are recorded every 2 s (was 12 s) so EPS sees a dump sooner
          const _pc = priceCache.get(pos.address);
          const _lastVol = _ph && _ph.length ? _ph[_ph.length - 1].vol : 0;
          recordPriceHistory(pos.address, price, 0, (_pc?.m5Vol ?? _lastVol) || 0, _pc?.m5Buys || 0, _pc?.m5Sells || 0, _pc?.liq ?? currentLiq ?? 0);
        }
      }
    } catch (_e) { /* non-fatal */ }
    if (!price || price <= 0) continue;

    // ── LIQUIDITY DRAIN EXIT ──────────────────────────────────────────────────
    // If pool liquidity drops below $2,500 we can no longer exit at any real price.
    // PumpSwap coins get a 4-min grace window (secondary Raydium migration may cause
    // a temporary collapse that is NOT a rug). All other DEXes exit immediately.
    if (currentLiq !== null && currentLiq >= 2500) liqDrainSeen.delete(pos.id);   // liquidity is back: the low reading was a glitch
    if (currentLiq !== null && currentLiq < 2500 && !closingNow.has(pos.id) && (pos.isUngraduated || liqDrainConfirmed(pos, currentLiq))) {
      if (pos.isUngraduated) {
        // ── PumpSwap: apply graduation grace window ──────────────────────────
        const _now     = Date.now();
        const _prevLiq = posLastLiq.get(pos.id) ?? currentLiq;
        if (!graduationGrace.has(pos.id) && _prevLiq >= 2500) {
          // Sudden drop from healthy liq — may be a graduation migration, not a rug
          const _expiresAt = _now + 4 * 60 * 1000;
          graduationGrace.set(pos.id, _expiresAt);
          console.log(`[GRAD] ${pos.symbol}: liq collapsed $${_prevLiq.toFixed(0)}→$${currentLiq < 1 ? '<1' : currentLiq.toFixed(0)} — 4-min grace started`);
          const _suspGainPct = ((price - pos.entryPrice) / pos.entryPrice * 100).toFixed(1);
          const _suspSign    = parseFloat(_suspGainPct) >= 0 ? '+' : '';
          await sendTelegram(
            `⏳ *GRADUATION SUSPECTED — ${pos.symbol}*\n\n` +
            `💧 Liq collapsed to $${currentLiq < 1 ? '<1' : currentLiq.toFixed(0)} — PumpSwap→Raydium migration possible\n` +
            `📊 Position now: *${_suspSign}${_suspGainPct}%*\n` +
            `⏱️ Holding 4-min grace window\n` +
            `🔗 [Chart](${pos.dexUrl})`
          ).catch(() => {});
          // Fall through — normal SL/TP processing continues during grace
        } else if (graduationGrace.has(pos.id) && _now < graduationGrace.get(pos.id)) {
          // Grace active, not expired — keep watching; fall through to normal processing
        } else {
          // Grace expired and liq still < $2,500 — real rug confirmed, exit now
          graduationGrace.delete(pos.id);
          closingNow.add(pos.id);
          try {
            let exitFillPrice = pos.tradingMode === 'paper'
              ? simulateFillPrice(price, pos.size * pos.remaining, currentLiq, false)
              : price;
            pos.liqDrainInfo = liqDrainInfoFor(pos.id); if (pos.tradingMode === 'paper') { const _tl = pos.entryPrice * 0.001; if (exitFillPrice > _tl) { console.log(`[LIQ-DRAINED] ${pos.symbol}: paper fill ${exitFillPrice} -> total loss ${_tl} (a drained pool cannot be sold into)`); exitFillPrice = _tl; } }   // Dec-23 (Manny): confirmed drain = total loss in paper
            const exitPnL = (exitFillPrice - pos.entryPrice) / pos.entryPrice * pos.size * pos.remaining;
            const pnl     = (pos.pnl || 0) + exitPnL;
            const _result = await realClose(pos, exitFillPrice, 'LIQ_DRAINED', pnl);
            if (!_result?.ok) continue;
            await updateDailyStats(exitPnL, exitPnL > 0, !!pos.isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
            await sendTelegram(
              `⚠️ *LIQ DRAINED — EMERGENCY EXIT*\n\n` +
              `*${pos.symbol}* ${pos.strategyLabel}\n` +
              `💧 Liquidity collapsed to $${currentLiq < 1 ? '<1' : currentLiq.toFixed(0)} — rug pull confirmed\n` +
              `${liqDrainText(pos)}` +
              `⏱️ 4-min grace window expired — not a graduation\n` +
              `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
              `${fmtTradeResult(pos.size, pnl)}\n🔗 [Chart](${pos.dexUrl})` +
              `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
            );
            enteredToday.delete(pos.address);
            console.log(`[BOT] LIQ_DRAINED(post-grace) ${pos.symbol}: liq=$${currentLiq?.toFixed(0)}`);
          } catch(e) {
            console.error(`[BOT] LIQ_DRAINED close failed for ${pos.symbol}:`, e);
            closingNow.delete(pos.id);
          }
          continue;
        }
      } else {
        // ── Raydium / Meteora / Orca: fully settled — exit immediately ───────
        closingNow.add(pos.id);
        try {
          let exitFillPrice = pos.tradingMode === 'paper'
            ? simulateFillPrice(price, pos.size * pos.remaining, currentLiq, false)
            : price;
          pos.liqDrainInfo = liqDrainInfoFor(pos.id); if (pos.tradingMode === 'paper') { const _tl = pos.entryPrice * 0.001; if (exitFillPrice > _tl) { console.log(`[LIQ-DRAINED] ${pos.symbol}: paper fill ${exitFillPrice} -> total loss ${_tl} (a drained pool cannot be sold into)`); exitFillPrice = _tl; } }   // Dec-23 (Manny): confirmed drain = total loss in paper
          const exitPnL = (exitFillPrice - pos.entryPrice) / pos.entryPrice * pos.size * pos.remaining;
          const pnl     = (pos.pnl || 0) + exitPnL;
          const _result = await realClose(pos, exitFillPrice, 'LIQ_DRAINED', pnl);
          if (!_result?.ok) continue;
          await updateDailyStats(exitPnL, exitPnL > 0, !!pos.isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
          await sendTelegram(
            `⚠️ *LIQ DRAINED — EMERGENCY EXIT*\n\n` +
            `*${pos.symbol}* ${pos.strategyLabel}\n` +
            `💧 Liquidity collapsed to $${currentLiq < 1 ? '<1' : currentLiq.toFixed(0)} — rug pull risk\n` +
            `${liqDrainText(pos)}` +
            `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
            `${fmtTradeResult(pos.size, pnl)}\n🔗 [Chart](${pos.dexUrl})` +
            `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
          );
          enteredToday.delete(pos.address);
          console.log(`[BOT] LIQ_DRAINED ${pos.symbol}: liq=$${currentLiq?.toFixed(0)}`);
        } catch(e) {
          console.error(`[BOT] LIQ_DRAINED close failed for ${pos.symbol}:`, e);
          closingNow.delete(pos.id);
        }
        continue;
      }
    }
    // Nov-24: Graduation confirmed when liq recovers during grace window.
    // Exit at the new Raydium price with GRADUATED label (Option 1 — don't follow to Raydium).
    if (graduationGrace.has(pos.id) && currentLiq !== null && currentLiq >= 2500) {
      graduationGrace.delete(pos.id);
      console.log(`[GRAD] ${pos.symbol}: liq recovered to $${currentLiq.toFixed(0)} — graduation confirmed, closing`);
      if (!closingNow.has(pos.id)) {
        closingNow.add(pos.id);
        try {
          const gradFill = pos.tradingMode === 'paper'
            ? simulateFillPrice(price, pos.size * pos.remaining, currentLiq, false)
            : price;
          const gradPnl  = (gradFill - pos.entryPrice) / pos.entryPrice * pos.size * pos.remaining;
          const pnl      = (pos.pnl || 0) + gradPnl;
          const _result  = await realClose(pos, gradFill, 'GRADUATED', pnl);
          if (_result?.ok) {
            await updateDailyStats(gradPnl, gradPnl > 0, false, calcExitFeeUsd(pos, price, gradFill, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
            const gradGainPct = ((gradFill - pos.entryPrice) / pos.entryPrice * 100).toFixed(1);
            const gradSign    = parseFloat(gradGainPct) >= 0 ? '+' : '';
            await sendTelegram(
              `🎓 *GRADUATED — POSITION CLOSED*\n\n` +
              `*${pos.symbol}* ${pos.strategyLabel}\n` +
              `✅ Bonding curve complete — migrated to Raydium\n` +
              `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(gradFill)}\n` +
              `💰 P&L: *${gradSign}${gradGainPct}%*\n` +
              `${fmtTradeResult(pos.size, pnl)}\n🔗 [Chart](${pos.dexUrl})` +
              `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
            );
            enteredToday.delete(pos.address);
          }
        } catch(e) {
          console.error(`[GRAD] Exit failed for ${pos.symbol}:`, e);
          closingNow.delete(pos.id);
        }
        continue;
      }
    }
    if (currentLiq !== null) posLastLiq.set(pos.id, currentLiq);

    // ── SC RUG DETECTION ──────────────────────────────────────────────────────
    // Surge Catch only: young coins can rug in seconds — monitor a 15s price window.
    // 30%+ drop in 15s = rug signal.
    //   1st signal → capital protection + tighten SL
    //   2nd+ signal → exit ALL positions on this coin immediately
    // Nov-26: disabled via RUG_DETECT_ENABLED — slow RPC fires after damage; re-enable with QuickNode
    if (RUG_DETECT_ENABLED && pos.strategyId === 2 && !pos.isMoonBag && !closingNow.has(pos.id)) {
      const addr = pos.address;
      const now  = Date.now();

      // Maintain 15s rolling window in memory
      let win = scPriceWindow.get(addr) || [];
      win.push({ price, ts: now });
      win = win.filter(e => now - e.ts <= SC_RUG_WINDOW_MS + 3000); // keep 18s max
      scPriceWindow.set(addr, win);

      // Need at least 4 entries (~12s) before firing to avoid early-tick false positives
      if (win.length >= 4) {
        // Compare to the oldest entry in the window (closest to 15s ago)
        const refEntry = win[0];
        const drop = refEntry.price > 0 ? (refEntry.price - price) / refEntry.price : 0;

        if (drop >= SC_RUG_DROP_PCT) {
          const prevCount  = scRugSignals.get(addr) || 0;
          const sigCount   = prevCount + 1;
          scRugSignals.set(addr, sigCount);
          console.log(`[RUG] ${pos.symbol} signal #${sigCount}: ${(drop*100).toFixed(0)}% drop in ${Math.round((now - refEntry.ts)/1000)}s`);

          if (sigCount >= SC_RUG_EXIT_CNT) {
            // ── EMERGENCY EXIT — all positions on this coin ──────────────────
            const allOnCoin = remaining_positions.filter(p =>
              p.address === addr && !closingNow.has(p.id) && !rugExitedThisTick.has(p.address)
            );
            rugExitedThisTick.add(addr);
            scPriceWindow.delete(addr);
            scRugSignals.delete(addr);

            for (const rugPos of allOnCoin) {
              if (closingNow.has(rugPos.id)) continue;
              closingNow.add(rugPos.id);
              try {
                const rugFill  = rugPos.tradingMode === 'paper'
                  ? simulateFillPrice(price, rugPos.size * rugPos.remaining, rugPos.liquidityAtEntry || 0, false)
                  : price;
                const rugGain  = (rugFill - rugPos.entryPrice) / rugPos.entryPrice;
                const rugPnL   = rugGain * rugPos.size * rugPos.remaining + (rugPos.pnl || 0);
                const _result = await realClose(rugPos, rugFill, 'RUG_EMERGENCY', rugPnL);
                if (!_result?.ok) continue;
                await updateDailyStats(rugPnL, false, rugPos.isManual || false,
                  calcExitFeeUsd(rugPos, price, rugFill, rugPos.remaining, _result.exitImpactPct), rugPos.strategyId ?? null);
                await sendTelegram(
                  `🚨 *RUG EMERGENCY EXIT*\n\n` +
                  `*${rugPos.symbol}* ${rugPos.strategyLabel}\n` +
                  `📉 *${(drop*100).toFixed(0)}% crash in ${Math.round((now - refEntry.ts)/1000)}s* (signal #${sigCount})\n` +
                  `📥 Entry: $${fmtPrice(rugPos.entryPrice)} → Exit: $${fmtPrice(rugFill)}\n` +
                  `${fmtTradeResult(rugPos.size, rugPnL)}\n🔗 [Chart](${rugPos.dexUrl})` +
                  `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
                );
              } finally {
                closingNow.delete(rugPos.id);
              }
            }
            continue; // skip normal processing for this pos (already closed)

          } else {
            // ── SIGNAL #1: capital protection + tighten SL ──────────────────
            const capUpdates = {};
            if (!pos.capitalWithdrawn && pos.remaining > 0.01 && claimStage(pos.id, 'rugcap')) {
              const totalRecovered = pos.recoveredAmount || 0;
              const stillNeeded    = pos.size - totalRecovered;
              if (stillNeeded > 0.01) {
                const rugFill   = pos.tradingMode === 'paper'
                  ? simulateFillPrice(price, pos.size * pos.remaining, pos.liquidityAtEntry || 0, false)
                  : price;
                const rugFillGain = (rugFill - pos.entryPrice) / pos.entryPrice;
                const curValue   = pos.remaining * pos.size * (price / pos.entryPrice);
                const capFrac    = Math.min(pos.remaining, stillNeeded / curValue);
                const proceeds   = capFrac * pos.size * (rugFill / pos.entryPrice);
                const partPnL    = rugFillGain * pos.size * capFrac;
                capUpdates.capitalWithdrawn     = true;
                capUpdates.capitalWithdrawPrice = price;
                capUpdates.capitalWithdrawnAt   = price;
                capUpdates.remaining            = pos.remaining - capFrac;
                capUpdates.recoveredAmount      = totalRecovered + proceeds;
                capUpdates.pnl                  = (pos.pnl || 0) + partPnL;
                capUpdates.tpDisabled           = true;
                await updateDailyStats(partPnL, true, isManual,
                  calcExitFeeUsd(pos, price, rugFill, capFrac), pos.strategyId ?? null);
              } else {
                capUpdates.capitalWithdrawn     = true;
                capUpdates.capitalWithdrawPrice = price;
                capUpdates.capitalWithdrawnAt   = price;
                capUpdates.tpDisabled           = true;
              }
            }
            // Tighten SL to current price × 0.90 (10% buffer) — above existing SL
            const tightenedSL = price * 0.90;
            if (tightenedSL > (pos.currentSL || 0)) {
              capUpdates.currentSL      = tightenedSL;
              capUpdates.trailingActive = true;
            }
            if (Object.keys(capUpdates).length > 0) {
              Object.assign(pos, capUpdates);
              await savePositionSafe(pos.id, capUpdates);
            }
            await sendTelegram(
              `⚠️ *RUG SIGNAL #1 — ${pos.symbol}*\n\n` +
              `📉 *${(drop*100).toFixed(0)}% drop in ${Math.round((now - refEntry.ts)/1000)}s*\n` +
              `🛡️ Capital protection applied\n` +
              `🛑 SL tightened to $${fmtPrice(price * 0.90)} (10% buffer)\n` +
              `⚠️ *One more signal = emergency exit*\n🔗 [Chart](${pos.dexUrl})`
            );
          }
        }
      }
    }
    // ── END SC RUG DETECTION ──────────────────────────────────────────────────

    // Store currentPrice in Firestore so dashboard doesn't depend on browser-side DexScreener fetch.
    // Only write when price moved ≥ 0.5% to limit Firestore writes.
    // Nov-19: skip in diagnostic mode — no dashboard watching, and 100 slots × every scan burns quota fast.
    const lastStored = pos.currentPrice || 0;
    if (!diagnosticMode && (!lastStored || Math.abs(price - lastStored) / lastStored > 0.005)) {
      pos.currentPrice = price; // patch cache immediately
      await updatePosition(pos.id, { currentPrice: price, priceUpdatedAt: Date.now() });
    }

    const gain    = (price - pos.entryPrice) / pos.entryPrice; // e.g. 0.50 = +50%
    const gainPct = gain * 100;
    let updates   = {};
    let alertMsg  = null;

    // Paper mode: compute realistic exit fill price (exit slippage + fee).
    // This is used for P&L recording only — SL/TP/peak comparisons still use raw price.
    const exitFillPrice = pos.tradingMode === 'paper'
      ? simulateFillPrice(price, pos.size * pos.remaining, pos.liquidityAtEntry || 0, false)
      : price;
    // Gain computed from simulated fill (what we'd actually receive)
    const fillGain = (exitFillPrice - pos.entryPrice) / pos.entryPrice;

    // ── PEAK PRICE TRACKER ─────────────────────────────────────────────────
    // Track highest price seen — used for rug detection & trailing SL base
    const peak = pos.peakPrice || pos.entryPrice;
    if (price > peak * 1.05) {          // only write to Firestore every 5% rise
      updates.peakPrice = price;
      pos.peakPrice = price;            // patch cache immediately
    }
    const currentPeak = pos.peakPrice || peak;
    posPeakSample(pos, price);   // Dec-17: exact high / low after entry, for the trade record

    // Surge exit + reinvest removed — positions now ride via capital floor + progressive trail.
    // At 100% gain the capital floor withdraws the original capital; profit continues trailing.
    // (Any legacy Firestore positions with surgeMomentum:true simply continue with normal TP/SL.)

    // ── SURGE_CATCH STALE EXIT — rotate slots for fresh surges ────────────
    // If a SURGE_CATCH position (strategyId 2) hasn't auto-switched to surge
    // mode (surgeMomentum) and the initial move has faded, free the slot.
    //   • Gain < 30% (surge fizzled) + profitable + age ≥ 10 min → exit, take profit
    //   • At a loss + age ≥ 15 min → exit, accept the small loss
    // If gain ≥ 30% the surge is still alive — leave it to ride (auto-switch
    // will kick in at 40% or normal TPs will handle it).
    if (pos.strategyId === 2 && !pos.isMoonBag && !pos.surgeMomentum && !pos.pure) {
      const ageMs               = Date.now() - pos.enteredAt;
      const STALE_PROFIT_MS     = 10 * 60 * 1000; // 10 min — exit if profitable & faded
      const STALE_LOSS_MS       = 15 * 60 * 1000; // 15 min — exit even at a loss
      const SURGE_ACTIVE_THRESH = 0.30;            // ≥30% gain → surge still live, hold

      const surgeStillLive = gain >= SURGE_ACTIVE_THRESH;

      if (!surgeStillLive) {
        if (ageMs >= STALE_PROFIT_MS && gain > 0) {
          // Profitable but surge faded — take profit, free the slot
          if (closingNow.has(pos.id)) continue;
          closingNow.add(pos.id);
          try {
            const exitPnl = fillGain * pos.size * pos.remaining;
            const pnl     = (pos.pnl || 0) + exitPnl;
            const _result = await realClose(pos, exitFillPrice, 'SURGE_STALE_PROFIT', pnl);
            if (!_result?.ok) continue;
            await updateDailyStats(exitPnl, true, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
            enteredToday.delete(pos.address);
            await sendTelegram(
              `⏱ *SURGE FADED — QUICK EXIT*\n\n` +
              `*${pos.symbol}* ${pos.strategyLabel}\n` +
              `📊 Held ${Math.round(ageMs/60000)}min — surge didn't continue\n` +
              `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
              `💰 P&L: *+$${pnl.toFixed(2)}* (+${gainPct.toFixed(1)}%) | Slot freed\n🔗 [Chart](${pos.dexUrl})` +
              `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
            );
          } finally {
            closingNow.delete(pos.id);
          }
          continue;
        }

        if (ageMs >= STALE_LOSS_MS && gain < 0) {
          // At a loss and going nowhere — cut it, free the slot
          if (closingNow.has(pos.id)) continue;
          closingNow.add(pos.id);
          try {
            const exitPnl = fillGain * pos.size * pos.remaining;
            const pnl     = (pos.pnl || 0) + exitPnl;
            const _result = await realClose(pos, exitFillPrice, 'SURGE_STALE_LOSS', pnl);
            if (!_result?.ok) continue;
            await updateDailyStats(exitPnl, false, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
            // Loss exit — keep in enteredToday (blocked for the rest of the day)
            await sendTelegram(
              `⏱ *SURGE STALE — EXIT WITH LOSS*\n\n` +
              `*${pos.symbol}* ${pos.strategyLabel}\n` +
              `📉 ${gainPct.toFixed(1)}% after ${Math.round(ageMs/60000)}min — no recovery\n` +
              `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
              `💸 P&L: *$${pnl.toFixed(2)}* | Slot freed for new surges\n🔗 [Chart](${pos.dexUrl})` +
              `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
            );
          } finally {
            closingNow.delete(pos.id);
          }
          continue;
        }
      }
    }

    // ── RANGE-TRADE EXIT (Bottom Bounce id 0, Active Momentum id 1, Old Recovery id 3) ──
    // PROFIT-FIRST cycling: when movement is slow (<5% in 30 min), identify the S/R
    // range and extract consistent small profits instead of sitting flat.
    //   • At resistance + declining → exit now, watch for support re-entry
    //   • At resistance + still rising → hold, tighten SL (never sell into strength)
    if ([0, 1, 3].includes(pos.strategyId) && !pos.tpDisabled && !pos.pure && gain > RANGE_MIN_EXIT_GAIN) {
      const ageMs = Date.now() - pos.enteredAt;
      if (ageMs >= RANGE_SLOW_MIN_AGE) {
        const hist = priceHistory.get(pos.address) || [];
        // Find the price snapshot from ~30 min ago to measure progress
        const cutoff30 = Date.now() - RANGE_SLOW_MIN_AGE;
        const snap30   = hist.slice().reverse().find(h => h.ts <= cutoff30);
        const priceAt30 = snap30 ? snap30.price : pos.entryPrice;
        const gainSince30 = (price - priceAt30) / priceAt30;
        const isSlowMovement = Math.abs(gainSince30) < RANGE_SLOW_GAIN_MAX;

        if (isSlowMovement && hist.length >= 4) {
          // Build S/R range from recent price history
          const recentSnaps = hist.slice(-12);
          const recentHigh  = Math.max(...recentSnaps.map(h => h.price));
          const recentLow   = Math.min(...recentSnaps.map(h => h.price));

          // Keep a running range on the position (grows as we see more data)
          const rangeHigh = Math.max(pos.rangeHigh || recentHigh, recentHigh);
          const rangeLow  = Math.min(pos.rangeLow  || recentLow,  recentLow);
          if (rangeHigh !== pos.rangeHigh) { updates.rangeHigh = rangeHigh; pos.rangeHigh = rangeHigh; }
          if (rangeLow  !== pos.rangeLow)  { updates.rangeLow  = rangeLow;  pos.rangeLow  = rangeLow; }

          const atResistance = price >= rangeHigh * RANGE_RESISTANCE_PCT;
          if (atResistance) {
            const declining = isDeclining(pos.address, 3);
            const rising    = isTrendingUp(pos.address, 3);

            if (declining && !rising) {
              // Fading at resistance — take profit, free slot, watch for support bounce
              if (closingNow.has(pos.id)) continue;
              closingNow.add(pos.id);
              try {
                const exitPnl = fillGain * pos.size * pos.remaining;
                const pnl     = (pos.pnl || 0) + exitPnl;
                const _result = await realClose(pos, exitFillPrice, 'RANGE_EXIT', pnl);
                if (!_result?.ok) continue;
                await updateDailyStats(exitPnl, true, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
                enteredToday.delete(pos.address);
                rangeReentryWatchlist.set(pos.address, {
                  symbol: pos.symbol, strategyId: pos.strategyId, strategyLabel: pos.strategyLabel,
                  supportLevel: rangeLow, exitPrice: exitFillPrice, exitTime: Date.now(), dexUrl: pos.dexUrl,
                });
                await sendTelegram(
                  `🔄 *RANGE EXIT — PROFIT LOCKED*\n*${pos.symbol}* ${pos.strategyLabel}\n` +
                  `📊 At resistance $${fmtPrice(rangeHigh)}, momentum declining\n` +
                  `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
                  `💰 P&L: *+$${pnl.toFixed(2)}* (+${gainPct.toFixed(1)}%)\n` +
                  `👀 Watching for re-entry near $${fmtPrice(rangeLow)}\n🔗 [Chart](${pos.dexUrl})` +
                  `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
                );
              } finally {
                closingNow.delete(pos.id);
              }
              continue;

            } else if (rising) {
              // Uptrend still intact at resistance — hold, tighten SL to protect gain
              const tightSL = Math.max(pos.currentSL, price * 0.97);
              if (tightSL > (updates.currentSL ?? pos.currentSL) * 1.005) {
                updates.currentSL    = tightSL;
                updates.trailingActive = true;
                if (!pos.rangeHoldAlert) {
                  updates.rangeHoldAlert = true;
                  alertMsg = `📈 *RANGE HOLD — TREND STRONG*\n*${pos.symbol}* ${pos.strategyLabel}\n` +
                    `At resistance $${fmtPrice(rangeHigh)} but uptrend confirmed — holding full position\n` +
                    `🔒 SL tightened to $${fmtPrice(tightSL)}\n🔗 [Chart](${pos.dexUrl})`;
                }
              }
            }
          }
        }
      }
    }

    // ── RUG DETECTION — EMERGENCY EXIT ────────────────────────────────────
    // If price crashes >40% from peak in a single 5s tick AND we were profitable,
    // exit immediately before it goes to near-zero.
    // Nov-24: Skip during graduation grace — pump.fun price collapses on PumpSwap→Raydium
    // migration (looks like a rug but isn't). Grace window handles the outcome: liq recovery
    // → GRADUATED exit, grace expiry → LIQ_DRAINED exit.
    if (!graduationGrace.has(pos.id) && currentPeak > pos.entryPrice * 1.15 && price < currentPeak * 0.60) {
      // Guard against concurrent monitor ticks closing the same position twice
      if (closingNow.has(pos.id)) continue;
      closingNow.add(pos.id);
      try {
        const exitPnl = fillGain * pos.size * pos.remaining;
        const pnl     = (pos.pnl || 0) + exitPnl;  // total including any earlier partial exits
        const _result = await realClose(pos, exitFillPrice, 'RUG_DETECTED', pnl);
        if (!_result?.ok) continue;
        await updateDailyStats(exitPnl, exitPnl > 0, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
        recentSLCoins.set(pos.address, Date.now()); // block re-entry for 6h
        const dropPct = ((price / currentPeak - 1) * 100).toFixed(0);
        await sendTelegram(
          `⚠️ *RUG DETECTED — EMERGENCY EXIT*\n\n` +
          `*${pos.symbol}* ${pos.strategyLabel}\n` +
          `📉 Dropped *${dropPct}%* from peak in one tick\n` +
          `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
          `${fmtTradeResult(pos.size, pnl)}\n🔗 [Chart](${pos.dexUrl})` +
          `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
        );
        console.log(`[BOT] RUG_DETECTED ${pos.symbol}: peak $${fmtPrice(currentPeak)} → now $${fmtPrice(price)} (${dropPct}%)`);
      } finally {
        closingNow.delete(pos.id);
      }
      continue;
    }

    // ── PURE MODE EXITS (Dec-14) — spec DYNAMIC4 stop + EPS stage-5 latch; every old layer below is skipped ──
    if (pos.pure) {
      try {
        if (closingNow.has(pos.id)) continue;
        pos.pureH = Math.max(pos.pureH || 0, pos.entryPrice, pos.peakPrice || 0, price);
        if (pos.pairAddress) tfFetch(pos.address, pos.pairAddress, pos.chain, 'pos').catch(() => {});   // Dec-17: real trade flow for EPS (background, never blocks the tick)
        let _st = null;
        try { _st = computeExitPressureScoreNew(pos); } catch (_e) { /* keep last stage */ }
        if (_st !== null && _st !== undefined) pos.pureStage = _st;
        const stage = pos.pureStage ?? 0;
        // Dec-16: peak EPS for pure trades (the old exit code that tracked it is skipped) + a compact EPS path for the trade record
        if (stage > (pos.epsMaxScore || 0)) { pos.epsMaxScore = stage; updates.epsMaxScore = stage; }
        posEpsLast.set(pos.id, { score: stage, t: Date.now() });
        { const _d0 = nsEpsDetail.get('p:' + pos.id); pureDbgSample(pos, stage, _d0 ? _d0.smoothed : null, price, _d0); }
        { const _det = nsEpsDetail.get('p:' + pos.id); if (_det && _det.smoothed !== undefined) pureDynUpdate(pos.id, _det.smoothed, stage, Date.now()); }
        const _pClose = async (reason, label) => {
          closingNow.add(pos.id);
          try {
            const exitPnl = fillGain * pos.size * pos.remaining;
            const pnl     = (pos.pnl || 0) + exitPnl;
            const _pathTxt = pureDbgPath(pos.id);   // read BEFORE realClose (the trade record takes and clears it)
            const _ls = (pureDbg.get(pos.id)?.samples || []).slice(-1)[0];
            const _partsTxt = _ls && _ls[4] !== null ? `raw ${_ls[4]} = exhaustion ${_ls[5]} + momentum-decay ${_ls[6]} + selling ${_ls[7]} + divergence ${_ls[8]} + reversal ${_ls[9]}` : 'n/a';
            const _pk = posPeakTrack.get(pos.id);
            const _tfc = TRADE_FLOW.get(pos.address), _flowTxt = _tfc && Date.now() - _tfc.fetchedAt < 120000 ? `real trades (${Math.round((Date.now() - _tfc.fetchedAt) / 1000)}s old)` : 'rolling 5-min totals';
            const _prevTxt = _pk && _pk.prevP ? `$${fmtPrice(_pk.prevP)} ${((Date.now() - _pk.prevT) / 1000).toFixed(1)}s earlier` : 'n/a';
            { const _g = pureDbgGet(pos.id); _g.trigger = pos.currentSL; _g.tick = price; _g.fill = exitFillPrice; _g.prevPrice = _pk?.prevP ?? null; _g.prevAgeSec = _pk?.prevT ? Math.round((Date.now() - _pk.prevT) / 100) / 10 : null; }   // Dec-16: stop level vs price seen vs fill
            const _result = await realClose(pos, exitFillPrice, reason, pnl);
            if (!_result?.ok) return false;
            pureLockCount(reason, pnl, pos.size);
            await updateDailyStats(exitPnl, pnl > 0, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
            // Dec-14: no slippage-based "rug" rule. A real rug is handled by RUG_DETECTED / the Helius re-check; everything else re-enters on merit.
            const note = pureRegisterExit(pos, exitFillPrice, pnl, reason, false);
            console.log(`[PURE] ${pos.symbol} ${reason} pnl $${pnl.toFixed(2)} stage ${stage} → re-entry: ${note}`);
            await sendTelegram(
              `${label}\n\n*${pos.symbol}* ${pos.strategyLabel} · _pure mode_\n` +
              `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
              `🛑 Stop: $${fmtPrice(pos.currentSL)} · price seen $${fmtPrice(price)} · fill $${fmtPrice(exitFillPrice)} (${((exitFillPrice / pos.currentSL - 1) * 100).toFixed(1)}% vs stop) · EPS stage ${stage} · peak $${fmtPrice(pos.pureH)}\n` +
              `${pureLockText(pos)}📈 EPS path (s=seconds since entry): ${_pathTxt}\n🧩 Last EPS parts: ${_partsTxt}\n📡 Flow data: ${_flowTxt}\n⏱ Previous price reading: ${_prevTxt} · readings ${_pk?.n ?? '?'} · longest gap between readings ${_pk?.maxGap ? (_pk.maxGap / 1000).toFixed(1) + 's' : '?'}\n` +
              `${fmtTradeResult(pos.size, pnl)}\n🔁 Re-entry: ${note}\n🔗 [Chart](${pos.dexUrl})` +
              `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
            );
            return true;
          } finally { closingNow.delete(pos.id); }
        };
        if (stage >= 5) { await _pClose('EPS_EXIT', '🚨 *EPS STAGE 5 — FORCED EXIT*'); continue; }
        if (!pos.specSL) pos.specSL = pos.currentSL || 0;   // Dec-20: stop the spec alone would have had (to see what the profit lock changed)
        const ds = pureStopCalc(pos, price, Math.min(stage, 4));
        if (ds && ds.stop > (pos.specSL || 0)) pos.specSL = ds.stop;
        if (ds && ds.stop > (pos.currentSL || 0) * 1.001) {
          pos.currentSL = ds.stop; pos.trailingActive = true;
          updates.currentSL = ds.stop; updates.trailingActive = true; updates.pureH = pos.pureH;
          console.log(`[PURE-STOP] ${pos.symbol} stage ${ds.stage} ATR ${ds.atrPct.toFixed(2)}% F ${ds.F.toFixed(2)} (v ${ds.v.toFixed(2)} a ${ds.a.toFixed(2)} q ${ds.q.toFixed(2)} c ${ds.c.toFixed(2)}) d ${ds.d.toFixed(2)}% H ${fmtPrice(ds.H)} → stop ${fmtPrice(ds.stop)}`);
        }
        // Dec-20 profit lock: raise the stop to the lock level once the peak is high enough; close in profit on EPS weakness
        { const _lk = pureLockStep(pos, price, stage);
          if (_lk.raise) { pos.currentSL = _lk.stop; pos.trailingActive = true; updates.currentSL = _lk.stop; updates.trailingActive = true; updates.pureH = pos.pureH; updates.lockStop = pos.lockStop; updates.lockPeak = pos.lockPeak; updates.specSL = pos.specSL; console.log(`[PURE-LOCK] ${pos.symbol} peak +${(pos.lockPeak || 0).toFixed(1)}% → stop locked at ${fmtPrice(_lk.stop)} (+${((_lk.stop / pos.entryPrice - 1) * 100).toFixed(1)}%)`); }
          if (_lk.weak) { await _pClose('WEAKNESS_EXIT', '⚠️ *WEAKNESS EXIT — closed in profit*'); continue; } }
        if (price <= pos.currentSL) { const _byLock = pureLockIsHit(pos); await _pClose(_byLock ? 'PROFIT_LOCK' : 'STOP_LOSS', _byLock ? '🔒 *PROFIT LOCK HIT*' : '🛑 *STOP HIT*'); continue; }   // includes a freshly tightened stop at/above price
        if (Object.keys(updates).length > 0) await savePositionSafe(pos.id, updates);
      } catch (pe) { console.error(`[PURE] ${pos.symbol} monitor error:`, pe.message); closingNow.delete(pos.id); }
      continue;
    }

    // ── MOMENTUM EXHAUSTION EXIT ───────────────────────────────────────────────
    // Exits early when SL gap >10% + 2-of-3 bearish signals fire simultaneously:
    //   1. RSI > 65 and declining   2. MACD declining   3. 2 consecutive red candles
    // Prevents sitting through a full reversal when the trade already has gains.
    if (!closingNow.has(pos.id) && gainPct > 0) {
      const slGapPct = pos.currentSL > 0 ? (price - pos.currentSL) / price * 100 : 0;
      if (slGapPct > 10) {
        try {
          const exPairAddr = pos.pairAddress || getPairAddressFromDexUrl(pos.dexUrl);
          const exCandles  = exPairAddr
            ? await fetchCoinCandles(exPairAddr, pos.ageMinutes || (pos.coinAgeDays || 0) * 1440 || 60, 'position')
            : [];
          if (exCandles.length >= 5) {
            const exRSI  = computeRSI(exCandles);
            const exMACD = computeMACD(exCandles);
            const last3  = exCandles.slice(-3);
            const last2Red = last3.length >= 2 &&
              last3[last3.length - 1].close < last3[last3.length - 1].open &&
              last3[last3.length - 2].close < last3[last3.length - 2].open;
            let signals = 0;
            if (exRSI !== null && exRSI > 65) {
              const prevRSI = computeRSI(exCandles.slice(0, -1));
              if (prevRSI !== null && exRSI < prevRSI) signals++;
            }
            if (exMACD !== null && exMACD.declining) signals++;
            if (last2Red) signals++;
            if (signals >= 2) {
              closingNow.add(pos.id);
              try {
                const exPnl    = fillGain * pos.size * pos.remaining;
                const totalPnl = (pos.pnl || 0) + exPnl;
                const _res     = await realClose(pos, exitFillPrice, 'MOMENTUM_EXHAUSTION', totalPnl);
                if (!_res?.ok) {
                  closingNow.delete(pos.id);
                } else {
                  await updateDailyStats(exPnl, totalPnl >= 0, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _res.exitImpactPct), pos.strategyId ?? null);
                  await sendTelegram(
                    `📊 *MOMENTUM EXHAUSTION EXIT*\n\n` +
                    `*${pos.symbol}* ${pos.strategyLabel}\n` +
                    `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
                    `📊 RSI: ${exRSI?.toFixed(0) ?? '?'} | MACD: ${exMACD?.declining ? '↓' : '→'} | 2-Red: ${last2Red ? '✅' : '❌'}\n` +
                    `Signals: ${signals}/3 | SL gap: ${slGapPct.toFixed(1)}%\n` +
                    `💰 P&L: ${totalPnl >= 0 ? '+' : ''}${totalPnl.toFixed(2)} USD`
                  );
                  continue;
                }
              } catch (exErr) {
                closingNow.delete(pos.id);
                console.error(`[MOMENTUM-EXIT] ${pos.symbol} close error:`, exErr.message);
              }
            }
          }
        } catch (exErr) {
          console.error(`[MOMENTUM-EXIT] ${pos.symbol} candle error:`, exErr.message);
        }
      }
    }

    // ── STOP LOSS ──────────────────────────────────────────────────────────
    if (price <= pos.currentSL) {
      // Guard against concurrent monitor ticks closing the same position twice
      if (closingNow.has(pos.id)) continue;
      closingNow.add(pos.id);
      try {
        const exitPnl = fillGain * pos.size * pos.remaining;
        const pnl     = (pos.pnl || 0) + exitPnl;  // total including any earlier partial TP exits
        const _result = await realClose(pos, exitFillPrice, 'STOP_LOSS', pnl);
        if (!_result?.ok) { closingNow.delete(pos.id); continue; }
        await updateDailyStats(exitPnl, false, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
        // Slippage check — lifted here so it's available for both loss and profit paths
        const slippagePct = pos.currentSL > 0
          ? (pos.currentSL - exitFillPrice) / pos.currentSL
          : 0;
        const highSlippage = slippagePct > 0.10;
        if (pnl <= 0) {
          // Loss SL — allow same-day re-entry for ALL strategies as soon as indicators
          // qualify again (a stop loss doesn't permanently invalidate the coin).
          // Exception: if fill slipped >10% below the SL price (rug-like behaviour —
          // price blew through the stop), block 6h regardless of strategy.
          if (!highSlippage) {
            // Normal loss — free the coin; re-entry fires when scan indicators reset
            enteredToday.delete(pos.address);
          } else {
            // High-slippage exit (rug-like) — block 6h to avoid chasing a falling knife
            recentSLCoins.set(pos.address, Date.now());
          }
          // SL cooldown: 15-min block then h1>+2% gate on regular-scan re-entries (Nov-28)
          slReentryCooldown.set(pos.address, { exitPrice: exitFillPrice, exitTime: Date.now() });
          // Re-entry block: 15-min evaluation window — requires originalTAScore+1 to re-enter.
          // If not achieved within 15 min, the cleanup loop upgrades to 6h hard block.
          const _reqScore = Math.min((pos.taTotalScoreAtEntry ?? 5) + 1, 9);
          reentryBlock.set(pos.address, {
            unblockAt:      Date.now() + 15 * 60 * 1000,
            reason:         'loss_sl_pending',
            requiredTAScore: _reqScore,
            originalTAScore: pos.taTotalScoreAtEntry ?? 5,
          });
          console.log(`[REENTRY] ⏳ ${pos.symbol} 15min window (need score≥${_reqScore}) after loss SL (pnl $${pnl.toFixed(2)})`);
        } else {
          // Profitable trailing SL (capital secured, positive P&L) — allow same-day re-entry
          enteredToday.delete(pos.address);
          // Re-entry block: 5-min cooldown after profit trail — prevents immediate same-scan re-entry
          reentryBlock.set(pos.address, { unblockAt: Date.now() + 5 * 60 * 1000, reason: 'profit_trail' });
          console.log(`[REENTRY] ⏳ ${pos.symbol} 5min cooldown after profit trail (pnl $${pnl.toFixed(2)})`);
        }
        // ── MOMENTUM RE-ENTRY WATCH ───────────────────────────────────────────
        // For AM(1), SC(2), PS(4): if loss ≤ 10% and not rug-slippage,
        // watch for higher-low reversal within 30 min and auto-re-enter.
        const pnlPct = pos.size > 0 ? pnl / pos.size : 0;
        if (MOMENTUM_REENTRY_STRATEGIES.has(pos.strategyId)
            && pnlPct >= MOMENTUM_REENTRY_MAX_LOSS
            && !highSlippage) {
          // Record structural low/high from recent price history at time of exit
          const hist         = priceHistory.get(pos.address) || [];
          const recentPrices = hist.slice(-20).map(h => h.price).filter(p => p > 0);
          const snapshotLow  = recentPrices.length > 0
            ? Math.min(...recentPrices)
            : pos.entryPrice;
          const snapshotHigh = recentPrices.length > 0
            ? Math.max(...recentPrices)
            : pos.entryPrice;
          // BB(0) and OR(3) are patient strategies — no time limit on the watch.
          // AM(1), SC(2), PS(4) are momentum plays — expire after 30 min.
          const isPatient = pos.strategyId === 0 || pos.strategyId === 3;
          momentumReentryWatch.set(pos.address, {
            symbol: pos.symbol, strategyId: pos.strategyId, strategyLabel: pos.strategyLabel,
            dexUrl: pos.dexUrl, chain: pos.chain, liq: pos.liq || 0, mcap: pos.mcap || 0,
            score: pos.botScore || 60, ageMinutes: pos.ageMinutes || 60,
            pairAddress: pos.pairAddress || getPairAddressFromDexUrl(pos.dexUrl) || '',
            snapshotLow,
            snapshotHigh,                // peak price before SL (used for lower-high gate on re-entry)
            postExitLow: exitFillPrice,  // tracks lowest price seen after exit
            postExitHigh: exitFillPrice, // tracks highest price seen after exit (bounce peak)
            exitPrice: exitFillPrice,
            exitTime: Date.now(),
            expiry: isPatient ? Infinity : Date.now() + MOMENTUM_REENTRY_WINDOW_MS,
            isPatient,
            pnlPct,
          });
          console.log(`[MREENTRY] ${pos.symbol} — watching for higher-low re-entry | snapshotLow:$${fmtPrice(snapshotLow)} exitPrice:$${fmtPrice(exitFillPrice)} pnl:${(pnlPct*100).toFixed(1)}%`);
        }
        await sendTelegram(
          `🛑 *STOP LOSS HIT*\n\n` +
          `*${pos.symbol}* ${pos.strategyLabel}\n` +
          `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
          `🛑 SL: $${fmtPrice(pos.currentSL)} | Trail: ${pos.trailPct != null ? pos.trailPct : '—'}%\n` +
          `${fmtTradeResult(pos.size, pnl)}\n🔗 [Chart](${pos.dexUrl})` +
          `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
        );
      } finally {
        closingNow.delete(pos.id);
      }
      continue;
    }

    // ══════════════════════════════════════════════════════════════════════
    // ── PROGRESSIVE FLOOR SYSTEM — Milestone Floor Lock (Nov-25) ─────────
    // notionalGain: dollar gain on FULL original position (as if we still held
    // everything). Used as the universal milestone reference even after partial
    // sells — milestones advance as coin climbs and lock floors behind it.
    //
    // Floor fires when notionalGain drops below the locked floor level:
    //   Pre-TP1  → full exit (pos.remaining ≈ 1.0)
    //   Post-TP1 → partial exit (pos.remaining ≈ 0.33)
    // ══════════════════════════════════════════════════════════════════════
    {
      const tcfg         = getTierConfig(pos.tier || 1);
      const notionalGain = gain * pos.size;  // $ gain on full position from entry
      let floorIdx       = (pos.floorMilestoneIdx != null) ? pos.floorMilestoneIdx : -1;
      let activeFloor    = (pos.activeFloor   != null) ? pos.activeFloor   : null;
      let milestoneChanged = false;

      // Advance milestones in ascending order as coin climbs
      for (let i = floorIdx + 1; i < tcfg.milestones.length; i++) {
        const ms        = tcfg.milestones[i];
        const msGainDlr = ms.gainPct * pos.size;  // milestone threshold in dollars
        if (notionalGain >= msGainDlr) {
          const newFloor = msGainDlr * (1 - ms.trailPct);  // floor below this milestone
          if (newFloor > (activeFloor || 0)) {
            activeFloor   = newFloor;
            floorIdx      = i;
            milestoneChanged = true;
          }
        } else {
          break;  // milestones are ordered; stop at first unmet
        }
      }

      // Persist new milestone state
      if (milestoneChanged) {
        updates.activeFloor       = activeFloor;
        updates.floorMilestoneIdx = floorIdx;
        pos.activeFloor           = activeFloor;
        pos.floorMilestoneIdx     = floorIdx;
        const ms = tcfg.milestones[floorIdx];
        if (alertOnce(`${pos.id}:floor:${floorIdx}`)) sendTelegram(
          `🔒 *FLOOR LOCKED — ${pos.symbol}*\n` +
          `Milestone: +${(ms.gainPct * 100).toFixed(0)}% | Floor: *$${activeFloor.toFixed(2)}* gain protected\n` +
          `📊 Tier ${pos.tier || 1} | ${pos.strategyLabel}\n🔗 [Chart](${pos.dexUrl})`
        ).catch(() => {});
        console.log(`[FLOOR] ${pos.symbol} milestone ${floorIdx+1} locked — floor $${activeFloor.toFixed(2)} (notionalGain $${notionalGain.toFixed(2)})`);
      }

      // ── PRE-TP1 GAIN-TRAIL (Nov-28, updated Nov-29) ─────────────────────────
      // When gain crosses 50% of tp1GainPct, start trailing SL at 80% of running
      // peak notional gain — locks in 80% of whatever the best gain seen so far is.
      //
      //   Tier 1 (TP1=+50%): trail engages at +25% | floor = gain × 80%
      //   Tier 2 (TP1=+40%): trail engages at +20% | floor = gain × 80%
      //   Tier 3 (TP1=+30%): trail engages at +15% | floor = gain × 80%
      //
      // "Peak" is handled by the activeFloor ratchet — it only moves up, never down,
      // so computing 80% of CURRENT notionalGain and comparing to activeFloor gives
      // the 80%-of-peak effect without needing a separate peak tracker.
      //
      // Gated pre-TP1 and when tpBypassed (tpBypassed rides to trailing SL only).
      // After TP1 (capitalWithdrawn=true), the POST-TP1 stepped trail takes over.
      // ─────────────────────────────────────────────────────────────────────────
      if (!pos.capitalWithdrawn && !pos.tpBypassed) {
        const preTrailPct       = (pos.tp1GainPct || 50) / 100 * 0.50; // 50% of TP1 (Nov-29: lowered from 80%)
        const preTrailThreshold = preTrailPct * pos.size;               // dollar threshold
        if (notionalGain >= preTrailThreshold) {
          const trailFloor = notionalGain * 0.80; // 80% of current gain (Nov-29: lowered from 90%)
          if (trailFloor > (activeFloor || 0)) {
            const wasInactive      = !pos.preTrailActive;
            activeFloor            = trailFloor;
            updates.activeFloor    = trailFloor;
            pos.activeFloor        = trailFloor;
            if (wasInactive) {
              updates.preTrailActive = true;
              pos.preTrailActive     = true;
              if (alertOnce(`${pos.id}:pretrail`)) sendTelegram(
                `🔒 *PRE-TP1 TRAIL ACTIVE — ${pos.symbol}*\n\n` +
                `Gain crossed +${(preTrailPct * 100).toFixed(0)}% — SL now trails at 80% of peak\n` +
                `📊 Current gain: *+${gainPct.toFixed(1)}%* | Floor locked: *$${trailFloor.toFixed(2)}*\n` +
                `🎯 Rides to TP1 at +${pos.tp1GainPct || 50}% — floor rises as coin climbs\n` +
                `🔗 [Chart](${pos.dexUrl})`
              ).catch(() => {});
              console.log(`[PRE-TRAIL] ${pos.symbol} trail active: notional $${notionalGain.toFixed(2)}, floor $${trailFloor.toFixed(2)} (Tier ${pos.tier||1} TP1=${pos.tp1GainPct||50}%)`);
            }
          }
        }
      }

      // ── POST-TP1 STEPPED TRAIL (Nov-29) ─────────────────────────────────────
      // After TP1 sell (capitalWithdrawn=true), replace milestone-only approach with
      // a price-based stepped trail that starts loose and tightens as coin climbs:
      //
      //   Allowance starts at 60% drawdown from current gain (locked: 40%)
      //   Every +20% above TP1 price  → tighten by 5% (locked increases)
      //   Minimum allowance:   10%    → locked floor = 90% of peak notional gain
      //   RSI > 88 override:    5%    → TODO: wire per-tick RSI when available
      //
      //   Tier 1 (TP1=+50%):
      //     Just after TP1: allow 60% drop → lock gain×0.40 (floor at +20% from entry)
      //     TP1+20%  (+70% total): allow 55% → lock gain×0.45
      //     TP1+40%  (+90% total): allow 50% → lock gain×0.50
      //     TP1+100% (+150% total): allow 30% → lock gain×0.70
      //     TP1+200% (+250% total): allow 10% → lock gain×0.90 (max protection)
      //
      // The activeFloor ratchet (never goes down) gives the peak-tracking effect.
      // ─────────────────────────────────────────────────────────────────────────
      if (pos.capitalWithdrawn && !pos.tpBypassed) {
        const tp1Price        = pos.entryPrice * (1 + (pos.tp1GainPct || 50) / 100);
        const pctAboveTP1     = (price - tp1Price) / tp1Price;          // may be negative if below TP1
        const steps           = Math.max(0, Math.floor(pctAboveTP1 / 0.20));
        const trailAllowance  = Math.max(0.10, 0.60 - steps * 0.05);   // 60% → 10%
        const steppedFloor    = notionalGain * (1 - trailAllowance);    // lock (1-allowance) of gain
        if (steppedFloor > (activeFloor || 0)) {
          const wasFirst     = activeFloor === null || !pos.postTrailActive;
          activeFloor        = steppedFloor;
          updates.activeFloor = steppedFloor;
          pos.activeFloor    = steppedFloor;
          if (wasFirst) {
            updates.postTrailActive = true;
            pos.postTrailActive     = true;
          }
          sendTelegram(
            `📈 *POST-TP1 TRAIL — ${pos.symbol}*\n\n` +
            `Step ${steps} (+${(pctAboveTP1 * 100).toFixed(0)}% above TP1) | Allowance: ${(trailAllowance * 100).toFixed(0)}% drawdown\n` +
            `🔒 Floor locked: *$${steppedFloor.toFixed(2)}* | Gain: +${gainPct.toFixed(1)}%\n` +
            `🎯 Tightens 5% every +20% above TP1 → min 10% allowance\n` +
            `🔗 [Chart](${pos.dexUrl})`
          ).catch(() => {});
          console.log(`[POST-TRAIL] ${pos.symbol} step ${steps} (+${(pctAboveTP1*100).toFixed(0)}% above TP1) allow ${(trailAllowance*100).toFixed(0)}% — floor $${steppedFloor.toFixed(2)}`);
        }
      }

      // Floor exit: notionalGain dropped below locked floor → sell remaining
      if (activeFloor !== null && notionalGain < activeFloor && !closingNow.has(pos.id)) {
        closingNow.add(pos.id);
        try {
          const exitPnl = fillGain * pos.size * pos.remaining;
          const pnl     = (pos.pnl || 0) + exitPnl;
          const preTP1  = !pos.capitalWithdrawn;
          const reason  = preTP1 ? 'FLOOR_PRE_TP1' : 'FLOOR_POST_TP1';
          const _result = await realClose(pos, exitFillPrice, reason, pnl);
          if (!_result?.ok) { closingNow.delete(pos.id); continue; }
          await updateDailyStats(exitPnl, exitPnl > 0, isManual, calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct), pos.strategyId ?? null);
          enteredToday.delete(pos.address);
          // Re-entry block: 30s after planned floor exit — prevents same-scan re-entry
          reentryBlock.set(pos.address, { unblockAt: Date.now() + 30 * 1000, reason: 'planned_tp' });
          await sendTelegram(
            `🔒 *FLOOR EXIT — ${pos.symbol}*\n\n` +
            `*${pos.strategyLabel}*\n` +
            `📉 Gain dropped below floor *$${activeFloor.toFixed(2)}*\n` +
            `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
            `${preTP1 ? '⚡ Pre-TP1 reversal — full exit' : '🏁 Post-TP1 — remaining sold'}\n` +
            `${fmtTradeResult(pos.size, pnl)}\n🔗 [Chart](${pos.dexUrl})` +
            `${_result.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_result.txHash})` : ''}`
          );
          console.log(`[FLOOR_EXIT] ${pos.symbol} — notional $${notionalGain.toFixed(2)} < floor $${activeFloor.toFixed(2)} | ${reason} | pnl $${pnl.toFixed(2)}`);
        } finally {
          closingNow.delete(pos.id);
        }
        continue;
      }
    }

    // ══════════════════════════════════════════════════════════════════════
    // ── CAPITAL WITHDRAWAL (TP1 — tier-based gain threshold) ─────────────
    // Sell the minimum fraction needed to recover original capital ($pos.size).
    // Tier 1: +50% | Tier 2: +40% | Tier 3: +30%
    // Skipped when pos.tpBypassed=true (/skiptp command) — position rides on trailing SL only.
    // ══════════════════════════════════════════════════════════════════════
    if (!pos.tpBypassed && !pos.capitalWithdrawn) {
      const capThreshold = (pos.tp1GainPct || 50) / 100; // tier-based TP1 gain %
      if (gain >= capThreshold && pos.remaining > 0.01) {
        const totalRecovered = pos.recoveredAmount || 0;
        const stillNeeded    = pos.size - totalRecovered; // capital still at risk
        if (stillNeeded > 0.01) {
          // Sell the minimum fraction needed to bring total recovered >= pos.size.
          // At +50%: capitalFrac = size / (remaining × size × 1.5) = 1/1.5 = 0.667
          const currentValue = pos.remaining * pos.size * (price / pos.entryPrice);
          const capitalFrac  = Math.min(pos.remaining, stillNeeded / currentValue);
          const proceeds     = capitalFrac * pos.size * (exitFillPrice / pos.entryPrice);
          const partPnL      = fillGain * pos.size * capitalFrac;
          const newRemaining = pos.remaining - capitalFrac;
          const newRecovered = totalRecovered + proceeds;
          const capUpdates   = {
            capitalWithdrawn:    true,
            capitalWithdrawPrice: price,
            capitalWithdrawnAt:  price,  // used for progressive withdrawal trigger
            remaining:           newRemaining,
            recoveredAmount:     newRecovered,
            pnl:                 (pos.pnl || 0) + partPnL,
            tpDisabled:          true, // TP sells done — profit trail takes over
          };
          // Dec-11: claim TP1 in memory BEFORE the first await so no other tick can repeat the sale
          let _cSell = { ok: false };
          const _tp1Claimed = claimStage(pos.id, 'tp1');
          if (_tp1Claimed) {
            try { _cSell = await realPartialSell(pos, capitalFrac, exitFillPrice); }
            catch (e) { console.warn(`[TP1] ${pos.symbol} sell error: ${e.message}`); }
            if (!_cSell.ok) releaseStage(pos.id, 'tp1'); // sale did not happen — allow a retry
          }
          if (_tp1Claimed && _cSell.ok) {
            Object.assign(pos, capUpdates);                 // memory first
            await savePositionSafe(pos.id, capUpdates);     // never throws; retried in background
            try { await updateDailyStats(partPnL, true, isManual, calcExitFeeUsd(pos, price, exitFillPrice, capitalFrac, _cSell.exitImpactPct), pos.strategyId ?? null); }
            catch (e) { console.warn(`[TP1] ${pos.symbol} stats write failed: ${e.message}`); }
            alertMsg = `🛡️ *CAPITAL RECOVERED — TP1*\n\n` +
              `*${pos.symbol}* ${pos.strategyLabel}\n` +
              `📥 Entry: $${fmtPrice(pos.entryPrice)} | Trigger: +${((pos.tp1GainPct||50)).toFixed(0)}% (Tier ${pos.tier||1})\n` +
              `💰 Sold ${(capitalFrac * 100).toFixed(1)}% → recovered $${newRecovered.toFixed(2)}\n` +
              `🎯 ${(newRemaining * 100).toFixed(1)}% remains — TP2 at +${pos.tp2GainPct||200}% · then floor trail\n` +
              `🔗 [Chart](${pos.dexUrl})` +
              `${_cSell.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_cSell.txHash})` : ''}`;
          }
        } else {
          // Prior TP sells already recovered full capital — just flip the flag
          const capUpdates = {
            capitalWithdrawn:   true,
            capitalWithdrawPrice: price,
            capitalWithdrawnAt: price,
            tpDisabled:         true,
          };
          Object.assign(pos, capUpdates);
          await savePositionSafe(pos.id, capUpdates);
        }
      }
    }

    // ══════════════════════════════════════════════════════════════════════
    // ── PROGRESSIVE PROFIT WITHDRAWALS (Nov-12) ──────────────────────────
    // After capital recovery (+50%), extract profits in up to 5 × $20 chunks:
    //   • 1st withdrawal: when price doubles from capitalWithdrawnAt
    //   • 2nd–5th:        every +50% above the last withdrawal price
    // After 5 withdrawals (5×20% = 100% of original position in profit): moon bag.
    // Each sells just enough of remaining to realize 20% of original position size.
    // ══════════════════════════════════════════════════════════════════════
    if (false) { // Nov-19: replaced by SL tightening in 3-phase system (was progressive withdrawals)
      const wCount        = pos.withdrawalCount || 0;
      const originalSize  = pos.originalPositionSize || pos.size;
      const withdrawGoal  = originalSize * 0.20; // $20 per trigger on $100 position

      let shouldWithdraw = false;
      if (wCount === 0) {
        // 1st: when price doubles from capital withdrawal price
        const refP = pos.capitalWithdrawnAt || pos.capitalWithdrawPrice || (pos.entryPrice * 1.50);
        shouldWithdraw = price >= refP * 2.0;
      } else {
        // 2nd–5th: every +50% from last withdrawal price
        shouldWithdraw = !!(pos.lastWithdrawalPrice && price >= pos.lastWithdrawalPrice * 1.50);
      }

      if (shouldWithdraw) {
        const curValue   = pos.remaining * pos.size * (price / pos.entryPrice);
        const closeRatio = Math.min(pos.remaining - 0.001, withdrawGoal / curValue);
        if (closeRatio > 0.001) {
          const wFill        = pos.tradingMode === 'paper'
            ? simulateFillPrice(price, pos.size * closeRatio, pos.liquidityAtEntry || 0, false)
            : price;
          const wGain        = (wFill - pos.entryPrice) / pos.entryPrice;
          const partPnL      = wGain * pos.size * closeRatio;
          const newRemaining = +(pos.remaining - closeRatio).toFixed(6);
          const newCount     = wCount + 1;
          const toMoonBag    = newCount >= 5;
          const wUpdates     = {
            remaining:          newRemaining,
            pnl:                (pos.pnl || 0) + partPnL,
            withdrawalCount:    newCount,
            lastWithdrawalPrice: price,
            isMoonBag:          toMoonBag,
          };
          const _wSell = await realPartialSell(pos, closeRatio, wFill);
          if (_wSell.ok) {
            await updatePosition(pos.id, wUpdates);
            await updateDailyStats(partPnL, true, isManual, calcExitFeeUsd(pos, price, wFill, closeRatio, _wSell.exitImpactPct), pos.strategyId ?? null);
            Object.assign(pos, wUpdates);
            await sendTelegram(
              `💰 *PROFIT WITHDRAWAL ${newCount}/5*\n\n` +
              `*${pos.symbol}* ${pos.strategyLabel}\n` +
              `📥 Entry: $${fmtPrice(pos.entryPrice)} | Now: +${gainPct.toFixed(1)}%\n` +
              `💸 Sold ${(closeRatio*100).toFixed(1)}% → locked *$${partPnL.toFixed(2)}*\n` +
              `🎯 ${(newRemaining*100).toFixed(1)}% remains${toMoonBag ? '\n🌕 *MOON BAG MODE — 20% trailing SL from ATH*' : ` — next at $${fmtPrice(price * 1.50)}`}\n` +
              `🔗 [Chart](${pos.dexUrl})` +
              `${_wSell.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_wSell.txHash})` : ''}`
            );
            console.log(`[BOT] PROFIT_WITHDRAWAL ${newCount}/5 ${pos.symbol}: +${gainPct.toFixed(1)}%, sold ${(closeRatio*100).toFixed(1)}%, locked $${partPnL.toFixed(2)}`);
          }
        }
      }
    }

    // ══════════════════════════════════════════════════════════════════════
    // ── TP2: take 50% of gain at tp2GainPct milestone → moon bag remainder
    // Tier 1: +200% gain (3×) | Tier 2: +150% (2.5×) | Tier 3: +100% (2×)
    // Sell 50% of what's left → remaining becomes moon bag at 10% trail.
    // ══════════════════════════════════════════════════════════════════════
    const tp2MultRef = 1 + (pos.tp2GainPct || 200) / 100;
    if (!pos.tpBypassed && pos.capitalWithdrawn && !pos.tp2Hit && price >= pos.entryPrice * tp2MultRef && pos.remaining > 0.01) {
      const tp2Frac      = pos.remaining * 0.50;   // sell 50% of what's left
      const tp2FillPrice = pos.tradingMode === 'paper'
        ? simulateFillPrice(price, pos.size * tp2Frac, pos.liquidityAtEntry || 0, false)
        : exitFillPrice;
      const tp2Gain      = (tp2FillPrice - pos.entryPrice) / pos.entryPrice;
      const tp2PnL       = tp2Gain * pos.size * tp2Frac;
      const newRemaining = +(pos.remaining - tp2Frac).toFixed(6);
      const tp2Updates   = {
        tp2Hit:          true,
        remaining:       newRemaining,
        pnl:             (pos.pnl || 0) + tp2PnL,
        isMoonBag:       true,          // remaining becomes moon bag
        moonBagTrailPct: 0.10,          // 10% from ATH — tightens to 5% on exhaustion
        moonBagEnteredAt: Date.now(),
        moonBagPeakGain: gainPct,       // gainPct when moon bag started (exhaustion reference)
      };
      // Dec-11: claim TP2 before the first await (same once-only rule as TP1)
      let _tp2Sell = { ok: false };
      const _tp2Claimed = claimStage(pos.id, 'tp2');
      if (_tp2Claimed) {
        try { _tp2Sell = await realPartialSell(pos, tp2Frac, tp2FillPrice); }
        catch (e) { console.warn(`[TP2] ${pos.symbol} sell error: ${e.message}`); }
        if (!_tp2Sell.ok) releaseStage(pos.id, 'tp2');
      }
      if (_tp2Claimed && _tp2Sell.ok) {
        Object.assign(pos, tp2Updates);
        await savePositionSafe(pos.id, tp2Updates);
        try { await updateDailyStats(tp2PnL, true, isManual, calcExitFeeUsd(pos, price, tp2FillPrice, tp2Frac, _tp2Sell.exitImpactPct), pos.strategyId ?? null); }
        catch (e) { console.warn(`[TP2] ${pos.symbol} stats write failed: ${e.message}`); }
        alertMsg = `💰 *PROFIT SECURED — TP2*\n\n` +
          `*${pos.symbol}* ${pos.strategyLabel}\n` +
          `📥 Entry: $${fmtPrice(pos.entryPrice)} | Now: +${gainPct.toFixed(1)}% (Tier ${pos.tier||1})\n` +
          `💸 Sold ${(tp2Frac * 100).toFixed(1)}% → locked *$${tp2PnL.toFixed(2)}*\n` +
          `🌕 ${(newRemaining * 100).toFixed(1)}% moon bag — 10% trail from ATH\n` +
          `🔗 [Chart](${pos.dexUrl})` +
          `${_tp2Sell.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_tp2Sell.txHash})` : ''}`;
        console.log(`[BOT] TP2 ${pos.symbol}: +${gainPct.toFixed(1)}%, locked $${tp2PnL.toFixed(2)}, ${(newRemaining*100).toFixed(1)}% moon bag`);
      }
    }

    // ══════════════════════════════════════════════════════════════════════
    // ── STRATEGY 5 — PROFIT HALVING at 4× entry (300% gain) ─────────────
    // After capital recovery, sell 50% of remaining at 4× — locks substantial
    // profit while letting the other 50% ride the -10% floor trail to max upside.
    // Fires once (s5ProfitHalved flag prevents repeat).
    // ══════════════════════════════════════════════════════════════════════
    if (false) { // Nov-19: replaced by SL tightening in 3-phase system (was S5 profit halving)
      const halveFrac    = 0.50;
      const amountSold   = halveFrac * pos.remaining;
      const halveExit    = pos.tradingMode === 'paper'
        ? simulateFillPrice(price, pos.size * amountSold, pos.liquidityAtEntry || 0, false)
        : price;
      const proceeds     = amountSold * pos.size * (halveExit / pos.entryPrice);
      const partPnL      = fillGain * pos.size * amountSold;
      const newRemaining = +(pos.remaining * (1 - halveFrac)).toFixed(6);
      const halvUpdates  = {
        s5ProfitHalved: true,
        remaining:      newRemaining,
        pnl:            (pos.pnl || 0) + partPnL,
      };
      const _hSell = await realPartialSell(pos, halveFrac, halveExit);
      if (_hSell.ok) {
        await updatePosition(pos.id, halvUpdates);
        await updateDailyStats(partPnL, true, isManual, calcExitFeeUsd(pos, price, halveExit, amountSold, _hSell.exitImpactPct), pos.strategyId ?? null);
        Object.assign(pos, halvUpdates);
        await sendTelegram(
          `📤 *PROFIT HALVED — LOCKED*\n\n` +
          `*${pos.symbol}* ${pos.strategyLabel}\n` +
          `📥 Entry: $${fmtPrice(pos.entryPrice)} | Now: 4× (+${gainPct.toFixed(0)}%)\n` +
          `💰 Sold 50% → $${proceeds.toFixed(2)} locked\n` +
          `🎯 ${(newRemaining * 100).toFixed(1)}% remains — riding −10% trail\n` +
          `🔗 [Chart](${pos.dexUrl})` +
          `${_hSell.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_hSell.txHash})` : ''}`
        );
        console.log(`[BOT] S5_PROFIT_HALVED ${pos.symbol}: +${gainPct.toFixed(0)}%, locked $${proceeds.toFixed(2)}, ${(newRemaining*100).toFixed(1)}% remains`);
      }
    }

    // ── RESISTANCE EXIT — 50% partial at estimated overhead resistance ─────────
    // Computed at entry from h1/h6/h24 DexScreener data. Fires once per position.
    // Takes 50% — locks profit at the first overhead wall, lets rest ride with SL/trail.
    if (false) { // Nov-19: exits only via SL tightening (was resistance partial exit)
      // exitFrac = fraction of *remaining* to sell (0.50 = sell half of what's left)
      const exitFrac      = Math.min(RESISTANCE_EXIT_FRAC, 1 - 0.01 / pos.remaining);
      const amountSold    = exitFrac * pos.remaining;          // as fraction of original position
      const exitFillPrice = pos.tradingMode === 'paper'
        ? simulateFillPrice(price, pos.size * amountSold, pos.liquidityAtEntry || 0, false)
        : price;
      const partPnL      = (exitFillPrice - pos.entryPrice) / pos.entryPrice * pos.size * amountSold;
      const newRemaining = +(pos.remaining * (1 - exitFrac)).toFixed(6);
      const resistUpdates = {
        resistanceHit: true,
        remaining:     newRemaining,
        pnl:           (pos.pnl || 0) + partPnL,
      };
      const _reSell = await realPartialSell(pos, exitFrac, exitFillPrice);
      if (_reSell.ok) {
        await updatePosition(pos.id, resistUpdates);
        await updateDailyStats(partPnL, true, isManual, calcExitFeeUsd(pos, price, exitFillPrice, amountSold, _reSell.exitImpactPct), pos.strategyId ?? null);
        Object.assign(pos, resistUpdates);
        await sendTelegram(
          `🧱 *RESISTANCE — PARTIAL EXIT*\n\n` +
          `*${pos.symbol}* ${pos.strategyLabel}\n` +
          `📐 Resistance hit at $${fmtPrice(pos.resistancePrice)}\n` +
          `📥 Entry: $${fmtPrice(pos.entryPrice)} → Exit: $${fmtPrice(exitFillPrice)}\n` +
          `💰 P&L (${(exitFrac*100).toFixed(0)}%): *${partPnL >= 0 ? '+' : ''}$${partPnL.toFixed(2)}*\n` +
          `📊 ${(newRemaining * 100).toFixed(0)}% remains — riding with SL & trail\n` +
          `🔗 [Chart](${pos.dexUrl})` +
          `${_reSell.txHash ? `\n📡 [Tx](https://solscan.io/tx/${_reSell.txHash})` : ''}`
        );
        console.log(`[BOT] RESISTANCE_EXIT ${pos.symbol}: hit $${fmtPrice(pos.resistancePrice)}, pnL +$${partPnL.toFixed(2)}`);
      }
    }

    // ── TP EXITS REMOVED ─────────────────────────────────────────────────────
    // All TP exits replaced by universal trailing SL.
    // Capital is recovered at +100% via CAPITAL WITHDRAWAL above.
    // Everything else rides via progressive trailing SL below.
    // ─────────────────────────────────────────────────────────────────────────

    // ══════════════════════════════════════════════════════════════════════
    // ── LOWER-HIGH TIGHTENING (swing structure guard) ────────────────────
    // If the most recent swing high is LOWER than the previous swing high
    // (i.e. a "lower high" pattern — classic downtrend signal), tighten SL
    // to 5% immediately regardless of trail phase.
    // When price subsequently sets a new high above lhPrevPeak, the tight
    // SL is released and normal trailing resumes.
    // ══════════════════════════════════════════════════════════════════════
    if (!pos.isDiagnostic && !pos.backgrounded) {
      try {
        const lhCandles = buildVirtualCandles(pos.address, 4); // 1-min candles
        if (lhCandles.length >= 5) {
          const { highs: lhHighs } = detectSwingPoints(lhCandles, 2);

          // ── Release tight SL if price broke above the previous peak ──────
          if (pos.lhTightened && pos.lhPrevPeak && price > pos.lhPrevPeak) {
            const relMsg = `📈 *SWING RECOVERY — ${pos.symbol}*\n` +
              `Price $${fmtPrice(price)} exceeded prev peak $${fmtPrice(pos.lhPrevPeak)}\n` +
              `Lower-high guard released — resuming normal trail\n🔗 [Chart](${pos.dexUrl})`;
            updates.lhTightened = false;
            updates.lhPrevPeak  = null;
            pos.lhTightened     = false;
            pos.lhPrevPeak      = null;
            sendTelegram(relMsg).catch(() => {});
            console.log(`[LH-GUARD] ${pos.symbol} — recovery above prev peak $${fmtPrice(pos.lhPrevPeak)}, releasing tight SL`);
          }

          // ── Detect lower-high pattern and tighten SL ─────────────────────
          if (!pos.lhTightened && lhHighs.length >= 2) {
            const lastHigh = lhHighs[lhHighs.length - 1].price;
            const prevHigh = lhHighs[lhHighs.length - 2].price;
            if (lastHigh < prevHigh) {
              // Lower high confirmed — tighten SL to 5% below current price
              const tightSL = price * 0.95;
              if (tightSL > (updates.currentSL ?? pos.currentSL ?? 0)) {
                updates.currentSL  = tightSL;
                updates.lhTightened = true;
                updates.lhPrevPeak  = prevHigh; // release when price > this
                pos.lhTightened     = true;
                pos.lhPrevPeak      = prevHigh;
                const tightMsg = `⚠️ *LOWER-HIGH DETECTED — ${pos.symbol}*\n` +
                  `Swing high: $${fmtPrice(lastHigh)} < prev: $${fmtPrice(prevHigh)}\n` +
                  `SL tightened to 5% → $${fmtPrice(tightSL)}\n` +
                  `Will release when price > $${fmtPrice(prevHigh)}\n🔗 [Chart](${pos.dexUrl})`;
                sendTelegram(tightMsg).catch(() => {});
                console.log(`[LH-GUARD] ${pos.symbol} — lower high ($${fmtPrice(lastHigh)} < $${fmtPrice(prevHigh)}), SL tightened to $${fmtPrice(tightSL)}`);
              }
            }
          }
        }
      } catch(lhErr) {
        // Swing detection failure is non-critical — continue with normal SL
        console.log(`[LH-GUARD] ${pos.symbol} — swing check error: ${lhErr.message}`);
      }
    }

    // ══════════════════════════════════════════════════════════════════════
    // ── SL TRAIL — 6-phase tightening (Nov-20) ───────────────────────────
    // ATH gain:  0–30%  → gap 30%  SL = ATH × 0.70
    //           30–60%  → gap 25%  SL = ATH × 0.75
    //           60–90%  → gap 20%  SL = ATH × 0.80
    //          90–120%  → gap 15%  SL = ATH × 0.85
    //         120–150%  → gap 10%  SL = ATH × 0.90
    //            150%+  → gap  5%  SL = ATH × 0.95  ← floor
    // SL only ever moves UP (ratchet). No separate phase for capital recovery.
    // Diagnostic: Phase 1 (ATHGain<30%) = ATH×0.50; Phase 2 = 60% gap trail
    // Moon bag: flat 20% below ATH — SL = ATH × 0.80. Never comes down.
    // ══════════════════════════════════════════════════════════════════════
    if (gainPct > 0) {
      let newSL;
      const slFloor        = pos.slFloor || pos.preEntryPrice || pos.entryPrice * 0.97;
      const trailThreshold = 5;     // all strategies: trail activates at +5% ATH gain
      const gapStart       = 0.60;  // all strategies: gap starts at 60%

      if (pos.isDiagnostic) {
        // ── DIAGNOSTIC TRAIL ─────────────────────────────────────────────
        // Phase 1 (ATHGain < 30%): SL = ATH × (1 − entrySLPct%)  [tier-based]
        // Phase 2 (ATHGain ≥ 30%): standard 60% tightening trail
        // Floor system handles the actual exits once milestones are reached.
        const ATHd        = currentPeak;
        const ATHGainPctD = (ATHd - pos.entryPrice) / pos.entryPrice * 100;
        const entrySLFrac = (pos.entrySLPct || 50) / 100;
        if (ATHGainPctD >= 30) {
          const stepsD  = Math.max(0, Math.floor((ATHGainPctD - 5) / 10));
          const gapPctD = Math.max(0.05, gapStart - stepsD * 0.05);
          newSL = pos.entryPrice + (1 - gapPctD) * (ATHd - pos.entryPrice);
        } else {
          newSL = ATHd * (1 - entrySLFrac);  // Tier 1=50%, Tier 2=40%, Tier 3=30%
        }
        newSL = Math.max(slFloor, newSL);

      } else if (pos.isMoonBag) {
        // ── MOON BAG: 10% trailing from ATH → tighten to 5% on exhaustion ─
        // moonBagTrailPct starts at 0.10; flips to 0.05 when coin goes dormant.
        const mbTrail = pos.moonBagTrailPct || 0.10;
        newSL = currentPeak * (1 - mbTrail);

        // Exhaustion detection: in moon bag > 30 min + gain not extending above entry
        if (mbTrail > 0.05 && pos.moonBagEnteredAt) {
          const moonBagAgeMin = (Date.now() - pos.moonBagEnteredAt) / 60000;
          const mbPeakGain    = pos.moonBagPeakGain || gainPct;
          // Exhausted: > 30 min old AND current gain < 110% of gain when moon bag started
          if (moonBagAgeMin > 30 && gainPct < mbPeakGain * 1.10) {
            updates.moonBagTrailPct = 0.05;
            pos.moonBagTrailPct     = 0.05;
            newSL = currentPeak * 0.95;  // 5% from ATH
            sendTelegram(
              `🌙 *MOON BAG EXHAUSTION — ${pos.symbol}*\n` +
              `Trail tightened: 10% → *5%* | Age: ${moonBagAgeMin.toFixed(0)}min\n` +
              `SL now: $${fmtPrice(newSL)} | Gain: +${gainPct.toFixed(1)}%\n🔗 [Chart](${pos.dexUrl})`
            ).catch(() => {});
            console.log(`[MOONBAG] ${pos.symbol} exhaustion — trail 10%→5%, SL $${fmtPrice(newSL)}`);
          }
        }

      } else {
        // ── SL TRAIL — integer arithmetic (float-safe, Nov-20) ──────────
        // pos.slTrailMode = '30' (default): 30%→25%→20%→15%→10%→5% per 30% ATH gain
        // pos.slTrailMode = '50': flat 50% until +50% ATH gain, then −5% per +20% gain
        // SL = ATH × (1 − gapPct/100). Only moves UP (ratchet via Math.max).
        // Integer comparisons prevent JS float drift (0.30−0.05−0.05 ≠ 0.20 exactly).
        const ATH        = currentPeak;
        const ATHGainPct = (ATH - pos.entryPrice) / pos.entryPrice * 100;
        const posMode    = pos.slTrailMode || '30';

        // Work in integer percentages — no floating-point drift
        let gapPct;
        if (posMode === '50') {
          // Wide system: flat 50% until capital recovered (+50%), then −5% per +20% ATH gain
          gapPct = Math.max(5, 50 - Math.max(0, Math.floor((ATHGainPct - 50) / 20)) * 5);
        } else {
          // Tight system: −5% per +30% ATH gain, starting at 30%
          gapPct = Math.max(5, 30 - Math.floor(ATHGainPct / 30) * 5);
        }
        const gap = gapPct / 100;

        newSL = Math.max(pos.currentSL ?? 0, ATH * (1 - gap));

        // Persist trail state; notify on tighten — integer comparison, no float drift
        const prevGapPct = pos.trailPct != null ? Math.round(pos.trailPct) : (posMode === '50' ? 50 : 30);
        if (gapPct < prevGapPct) {
          updates.trailPct    = gapPct;
          updates.tightenBase = ATH;
          pos.trailPct        = gapPct;
          pos.tightenBase     = ATH;
          if (alertOnce(`${pos.id}:tighten:${gapPct}`)) sendTelegram(`📐 *SL TIGHTENED — ${pos.symbol}*\n` +
            `Gap: ${prevGapPct}% → *${gapPct}%* | Floor: 5%\n` +
            `ATH: $${fmtPrice(ATH)} | Gain: +${ATHGainPct.toFixed(1)}%\n🔗 [Chart](${pos.dexUrl})`
          ).catch(() => {});
        }

        // ── HH/HL EXHAUSTION OVERRIDE (Nov-30) ───────────────────────────────
        // If this position made a first significant peak, pulled back, then failed
        // to make a new high → Lower High detected → force trail to 5% immediately.
        if (!pos.hhhlExhausted && gainPct >= 5 && checkPositionExhaustion(pos, price)) {
          pos.hhhlExhausted    = true;
          updates.hhhlExhausted = true;
          gapPct = 5;
          newSL  = Math.max(pos.currentSL ?? 0, ATH * 0.95);
          updates.trailPct  = 5;
          pos.trailPct      = 5;
          console.log(`[HHHL] ${pos.symbol} exhaustion — lower high detected, trail forced to 5%`);
          sendTelegram(
            `📉 *HH/HL EXHAUSTION — ${pos.symbol}*\n` +
            `New peak failed to exceed previous — trend weakening\n` +
            `Trail tightened to *5%* | ATH: $${fmtPrice(ATH)} | SL: $${fmtPrice(newSL)}\n` +
            `Gain: +${gainPct.toFixed(1)}%\n🔗 [Chart](${pos.dexUrl})`
          ).catch(() => {});
        }
      }

      if (newSL !== undefined) {
        const currentSL = updates.currentSL ?? pos.currentSL;
        // Only write if SL moved ≥ 0.5% — prevents thousands of tiny writes per day
        if (newSL > currentSL * 1.005) {
          updates.currentSL      = newSL;
          updates.trailingActive = true;
        }
      }
    }

    // ── RSI-ADAPTIVE TRAILING SL ────────────────────────────────────────────────
    // Tightens the SL based on RSI overbought zones (ratchet — only ever tightens).
    // Price-confirmation rule:
    //   • RSI zone triggers AND last candle green > 1% → tighten immediately
    //   • RSI zone triggers alone → set rsiTightenPending, tighten on next candle
    if (!closingNow.has(pos.id) && gainPct > 0) {
      try {
        const raPairAddr = pos.pairAddress || getPairAddressFromDexUrl(pos.dexUrl);
        const raCandles  = raPairAddr
          ? await fetchCoinCandles(raPairAddr, pos.ageMinutes || (pos.coinAgeDays || 0) * 1440 || 60, 'position')
          : [];
        if (raCandles.length >= 15) {
          const raRSI        = computeRSI(raCandles);
          const currentSLNow = updates.currentSL ?? pos.currentSL;
          if (raRSI !== null) {
            const targetGap  = getRSIAdaptiveSLPct(raRSI);
            const rsiBasedSL = price * (1 - targetGap);
            if (rsiBasedSL > currentSLNow * 1.001) {
              const lastC        = raCandles[raCandles.length - 1];
              const priceConfirm = lastC.open > 0 && (lastC.close - lastC.open) / lastC.open > 0.01;
              if (priceConfirm) {
                // RSI zone + green candle → tighten immediately
                updates.currentSL         = rsiBasedSL;
                updates.trailingActive    = true;
                updates.rsiTightenPending = false;
                console.log(`[RSI-SL] ${pos.symbol} — tightened to $${fmtPrice(rsiBasedSL)} (RSI ${raRSI.toFixed(0)}, gap ${(targetGap * 100).toFixed(0)}%)`);
              } else if (pos.rsiTightenPending) {
                // 2nd candle — tighten even without price move
                updates.currentSL         = rsiBasedSL;
                updates.trailingActive    = true;
                updates.rsiTightenPending = false;
                console.log(`[RSI-SL] ${pos.symbol} — tightened on 2nd candle to $${fmtPrice(rsiBasedSL)} (RSI ${raRSI.toFixed(0)})`);
              } else {
                // 1st candle — wait for price confirmation next tick
                updates.rsiTightenPending = true;
              }
            } else if (pos.rsiTightenPending) {
              // RSI-based SL no longer better — clear pending
              updates.rsiTightenPending = false;
            }
          }
        }
      } catch (raErr) {
        console.error(`[RSI-SL] ${pos.symbol} error:`, raErr.message);
      }
    }

    // ── EXIT PRESSURE SCORE (EPS) — Dec-1 ────────────────────────────────────
    // Composite 0–5 bearish exit signal computed after all SL/TP checks.
    // Score 5: force-exit immediately (overrides everything, including grace).
    // Score 4 + strong entry TA (≥7): 10-min grace period — watch to see which
    //   force dominates (entry strength vs exit pressure) before acting.
    // Score 1–3 (or score 4 without strong TA): progressive SL tighten.
    // Score 0: hold, normal operation.
    // Skip if position is already being closed this tick.
    if (!closingNow.has(pos.id)) {
      try {
        const epsScore     = computeExitPressureScore(pos, price, remaining_positions);
        const _epsModelUsed = _lastEpsModel;   // Dec-12: grace period was built for the old EPS; the new stage 4 tightens immediately
        // Dec-10: EPS trace — log every change so we can verify it fires
        const _epsPrev = posEpsLast.get(pos.id);
        if (!_epsPrev || _epsPrev.score !== epsScore) {
          epsTraceLog.push(`${new Date().toISOString().slice(11,19)} ${pos.symbol} EPS ${_epsPrev ? _epsPrev.score : '-'}→${epsScore} gain ${((price - pos.entryPrice) / pos.entryPrice * 100).toFixed(1)}%`);
          if (epsTraceLog.length > 15) epsTraceLog.shift();
          console.log(`[EPS-TRACE] ${pos.symbol} id=${pos.id} EPS ${_epsPrev ? _epsPrev.score : '-'}→${epsScore} price=${price} gain=${((price - pos.entryPrice) / pos.entryPrice * 100).toFixed(1)}%`);
        }
        posEpsLast.set(pos.id, { score: epsScore, t: Date.now() });
        const EPS_GRACE_MS = 10 * 60 * 1000;  // 10 minutes
        const entryTAScore = pos.taTotalScoreAtEntry ?? 0;
        const graceStart   = pos.epsGraceStart ? new Date(pos.epsGraceStart).getTime() : 0;
        const inGrace      = graceStart > 0;
        const graceAge     = inGrace ? Date.now() - graceStart : 0;

        // Track highest EPS score reached for this position (diagnostic reporting)
        if (epsScore >= 1) {
          updates.epsMaxScore = Math.max(epsScore, pos.epsMaxScore || 0);
        }

        if (epsScore >= 5) {
          // ── FORCE EXIT — always, even during grace ──────────────────────
          console.log(`[EPS] 🚨 ${pos.symbol} score=${epsScore} — FORCE EXIT${inGrace ? ' (overrides grace)' : ''}`);
          closingNow.add(pos.id);
          try {
            const exitFillPrice = price;
            const fillGain  = (exitFillPrice - pos.entryPrice) / pos.entryPrice;
            const exitPnl   = fillGain * pos.size * pos.remaining;
            const pnl       = (pos.pnl || 0) + exitPnl;
            const _result   = await realClose(pos, exitFillPrice, 'EPS_EXIT', pnl);
            if (!_result?.ok) { closingNow.delete(pos.id); }
            else {
              await updateDailyStats(exitPnl, false, false,
                calcExitFeeUsd(pos, price, exitFillPrice, pos.remaining, _result.exitImpactPct),
                pos.strategyId ?? null);
              const epsMsg = `🚨 *EPS FORCE EXIT* ${pos.symbol}\nAll ${epsScore} reversal signals confirmed.\nP&L: ${exitPnl >= 0 ? '+' : ''}${exitPnl.toFixed(2)} USD`;
              await sendTelegram(epsMsg);
            }
          } catch (epsErr) {
            console.error(`[EPS] Force-exit error ${pos.symbol}:`, epsErr.message);
            closingNow.delete(pos.id);
          }
          continue;  // skip updatePosition — position is closed

        } else if (inGrace) {
          // ── GRACE PERIOD ACTIVE — monitor conflict resolution ───────────
          if (epsScore <= 2) {
            // Entry strength is dominating — EPS receded, clear grace and hold
            updates.epsGraceStart = null;
            console.log(`[EPS-GRACE] ✅ ${pos.symbol} EPS dropped to ${epsScore} in grace — entry TA winning, hold`);

          } else if (epsScore === 3) {
            // Partial improvement — clear grace, apply score-3 tighten and monitor normally
            updates.epsGraceStart = null;
            const epsSL = Math.max(price * 0.95, updates.currentSL ?? pos.currentSL ?? 0);
            if (epsSL > (updates.currentSL ?? pos.currentSL ?? 0) * 1.001) {
              updates.currentSL      = epsSL;
              updates.trailingActive = true;
              updates.epsTightened   = true;
            }
            console.log(`[EPS-GRACE] ⚠️ ${pos.symbol} EPS=${epsScore} — grace ended (partial recovery), SL tightened ×0.95`);

          } else if (graceAge >= EPS_GRACE_MS) {
            // Grace expired at EPS=4 — no recovery, apply ultra tighten and exit grace
            updates.epsGraceStart = null;
            const epsSL = Math.max(price * 0.93, updates.currentSL ?? pos.currentSL ?? 0);
            if (epsSL > (updates.currentSL ?? pos.currentSL ?? 0) * 1.001) {
              updates.currentSL      = epsSL;
              updates.trailingActive = true;
              updates.epsTightened   = true;
            }
            console.log(`[EPS-GRACE] ⏰ ${pos.symbol} 10min grace expired at EPS=${epsScore} — no recovery, ultra tighten ×0.93`);

          } else {
            // Still within grace window, EPS=4, holding — log remaining time
            const minsLeft = Math.ceil((EPS_GRACE_MS - graceAge) / 60000);
            console.log(`[EPS-GRACE] ⏳ ${pos.symbol} EPS=${epsScore} TA=${entryTAScore} — observing (${minsLeft}min remaining)`);
          }

        } else if (epsScore === 4 && entryTAScore >= 7 && _epsModelUsed !== 'new') {
          // ── GRACE TRIGGER — EPS=4 but entry TA was strong ──────────────
          // Don't tighten yet; give the position 10 min to show which force wins.
          updates.epsGraceStart     = new Date().toISOString();
          updates.epsGraceActivated = true;  // permanent flag — never cleared, for diagnostics
          console.log(`[EPS-GRACE] 🕐 ${pos.symbol} EPS=${epsScore} vs strong entry TA=${entryTAScore} — 10min grace started`);

        } else if (epsScore >= 1) {
          // ── NORMAL EPS TIGHTEN — no grace applicable ────────────────────
          // Score 1→×0.97, 2→×0.96, 3→×0.95, 4→×0.93 (EPS=4 only reaches here if entryTA<7)
          const tightPct = epsScore >= 4 ? 0.93
                         : epsScore === 3 ? 0.95
                         : epsScore === 2 ? 0.96
                         :                  0.97;
          const epsSL = Math.max(price * tightPct, updates.currentSL ?? pos.currentSL ?? 0);
          if (epsSL > (updates.currentSL ?? pos.currentSL ?? 0) * 1.001) {
            updates.currentSL      = epsSL;
            updates.trailingActive = true;
            updates.epsTightened   = true;
            console.log(`[EPS] ⚠️ ${pos.symbol} score=${epsScore} SL tightened to ${epsSL.toFixed(6)} (${((1 - tightPct) * 100).toFixed(0)}% below price)`);
          }
        }
      } catch (epsErr) {
        console.error(`[EPS] ${pos.symbol} error:`, epsErr.message);
      }
    }

    if (Object.keys(updates).length > 0) await savePositionSafe(pos.id, updates); // Dec-11: never throws; failed saves are retried in the background
    if (alertMsg) await sendTelegram(alertMsg);

    // ── BACKGROUND SLOT MANAGEMENT ─────────────────────────────────────────────
    // Backgrounded positions: SL/TP still processed above; check for reactivation.
    // Visible positions: check if they've gone dormant and should be backgrounded.
    if (pos.backgrounded) {
      // ── Reactivation check: +50% gain within a rolling 1-hour window ─────────
      const { positions: posCol } = await getCollections();
      const bgNow = Date.now();
      let refPrice = pos.bgHourlyRefPrice || pos.entryPrice;
      let refAt    = pos.bgHourlyRefAt    || pos.backgroundedAt || bgNow;

      // Roll the reference price every hour
      if (bgNow - refAt >= BG_REACTIVATE_WIN_MS) {
        refPrice = price;
        refAt    = bgNow;
        await db.collection(posCol).doc(pos.id).update({
          bgHourlyRefPrice: refPrice,
          bgHourlyRefAt:    refAt,
        });
        if (_posCache) {
          const cp = _posCache.find(p => p.id === pos.id);
          if (cp) { cp.bgHourlyRefPrice = refPrice; cp.bgHourlyRefAt = refAt; }
        }
      }

      if (price >= refPrice * (1 + BG_REACTIVATE_GAIN)) {
        // Find the most dormant visible position to swap to background
        const allOpen   = await getOpenPositions();
        const visible   = allOpen.filter(p => !p.backgrounded && p.id !== pos.id);
        // "Most dormant" = lowest current gain. Use stored currentPrice for speed.
        const dormant = visible.sort((a, b) => {
          const gA = ((a.currentPrice || a.entryPrice) - a.entryPrice) / a.entryPrice;
          const gB = ((b.currentPrice || b.entryPrice) - b.entryPrice) / b.entryPrice;
          return gA - gB;
        })[0] || null;
        await reactivatePosition(pos, dormant);
      }
    } else {
      // ── Dormancy check: should this visible position be backgrounded? ─────────
      if (!closingNow.has(pos.id)) {
        const holdMs    = Date.now() - pos.enteredAt;
        const isAMSC    = pos.strategyId === 1 || pos.strategyId === 2;
        const isBBOR    = pos.strategyId === 0 || pos.strategyId === 3;
        const timeout   = isAMSC ? BG_AMSC_TIMEOUT_MS : BG_BBOR_TIMEOUT_MS;
        const minGain   = isAMSC ? BG_AMSC_MIN_GAIN   : BG_BBOR_MIN_GAIN;

        if (holdMs >= timeout && gain < minGain) {
          await backgroundPosition(pos, gainPct);
        }
      }
    }
    // ── END BACKGROUND SLOT MANAGEMENT ────────────────────────────────────────
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ─── TRENDING FETCHER ─────────────────────────────────────────────────────────
// Fetches top 200 trending coins from pump.fun and Birdeye every 5 min.
// Builds trendingAddrs: Map<addr_lowercase, platform_count>.
// DexScreener boosts are merged separately per scan (already fetched there).
// ─────────────────────────────────────────────────────────────────────────────
async function fetchTrendingAddrs() {
  const now = Date.now();
  if (now - trendingLastFetch < TRENDING_TTL_MS) return; // still fresh — skip
  trendingLastFetch = now; // claim the slot immediately to prevent concurrent fetches

  const fresh = new Map();

  // ── Platform 1a: pump.fun — top 200 most recently traded coins ─────────────
  try {
    const r = await httpGet(
      'frontend-api.pump.fun',
      '/coins?offset=0&limit=200&sort=last_trade_unix_time&order=DESC'
    );
    const coins = JSON.parse(r.body);
    const list  = Array.isArray(coins) ? coins : [];
    let grad1a = 0;
    for (const c of list) {
      const addr = (c.mint || '').toLowerCase();
      if (!addr) continue;
      // Graduated tokens get weight 5 — these are SC/AM's target market.
      // raydium_pool = old graduation path (Raydium AMM)
      // pump_pool    = new graduation path (PumpSwap AMM, pump.fun's own DEX)
      const isGraduated = !!(c.raydium_pool || c.pump_pool);
      const w = isGraduated ? 5 : 1;
      fresh.set(addr, (fresh.get(addr) || 0) + w);
      if (isGraduated) grad1a++;
    }
    console.log(`[TRENDING] pump.fun (recent): ${list.length} coins (${grad1a} graduated)`);
  } catch(e) { console.log(`[TRENDING] pump.fun (recent) error: ${e.message}`); }

  // ── Platform 1b: pump.fun movers — top 100 by market cap (most active SC pool)
  // These are the coins with the most momentum — Surge Catch hunts from this list.
  try {
    const r = await httpGet(
      'frontend-api.pump.fun',
      '/coins?offset=0&limit=100&sort=market_cap&order=DESC'
    );
    const coins = JSON.parse(r.body);
    const list  = Array.isArray(coins) ? coins : [];
    let grad1b = 0;
    for (const c of list) {
      const addr = (c.mint || '').toLowerCase();
      if (!addr) continue;
      const isGraduated2 = !!(c.raydium_pool || c.pump_pool);
      const w = isGraduated2 ? 5 : 1;
      fresh.set(addr, (fresh.get(addr) || 0) + w);
      if (isGraduated2) grad1b++;
    }
    console.log(`[TRENDING] pump.fun (movers/mcap): ${list.length} coins (${grad1b} graduated)`);
  } catch(e) { console.log(`[TRENDING] pump.fun (movers) error: ${e.message}`); }

  // ── Platform 2: DexScreener — latest new token profiles (infant surge feed) ──
  // /token-profiles/latest/v1 surfaces newly listed tokens — these are the coins
  // that appear in "New Trending" screener views (coins 10–90 min old with explosive
  // early momentum). Perfect pool for Surge Catch to hunt from.
  try {
    const r = await httpGet(
      'api.dexscreener.com',
      '/token-profiles/latest/v1'
    );
    const profiles = JSON.parse(r.body);
    const list = Array.isArray(profiles) ? profiles : [];
    let added = 0;
    for (const p of list) {
      // Only Solana tokens
      if ((p.chainId || '').toLowerCase() !== 'solana') continue;
      const addr = (p.tokenAddress || '').toLowerCase();
      if (addr) { fresh.set(addr, (fresh.get(addr) || 0) + 1); added++; }
    }
    console.log(`[TRENDING] DexScreener new profiles: ${added} Solana tokens`);
  } catch(e) { console.log(`[TRENDING] DexScreener new profiles error: ${e.message}`); }

  // ── Platform 3: Birdeye — top 200 trending tokens on Solana ─────────────────
  const birdeyeKey = process.env.BIRDEYE_KEY || '';
  if (birdeyeKey) {
    try {
      const r = await httpGet(
        'public-api.birdeye.so',
        '/defi/token_trending?sort_by=rank&sort_type=asc&offset=0&limit=200&chain=solana',
        { 'X-API-KEY': birdeyeKey }
      );
      const d      = JSON.parse(r.body);
      const tokens = d?.data?.tokens || (Array.isArray(d?.data) ? d.data : []);
      for (const t of tokens) {
        const addr = (t.address || '').toLowerCase();
        if (addr) fresh.set(addr, (fresh.get(addr) || 0) + 1);
      }
      console.log(`[TRENDING] Birdeye: ${tokens.length} trending coins`);
    } catch(e) { console.log(`[TRENDING] Birdeye error: ${e.message}`); }
  } else {
    console.log('[TRENDING] Birdeye: no API key — skipping');
  }

  trendingAddrs = fresh;
  console.log(`[TRENDING] Cache updated: ${fresh.size} unique trending addrs (pump.fun + DexScreener new + Birdeye)`);
}

// ─── BACKGROUND SLOT HELPERS ─────────────────────────────────────────────────

async function backgroundPosition(pos, gainPct) {
  const { positions } = await getCollections();
  const now = Date.now();
  await db.collection(positions).doc(pos.id).update({
    backgrounded:       true,
    backgroundedAt:     now,
    bgHourlyRefPrice:   pos.currentPrice || pos.entryPrice,
    bgHourlyRefAt:      now,
  });
  if (_posCache) {
    const p = _posCache.find(p => p.id === pos.id);
    if (p) Object.assign(p, { backgrounded: true, backgroundedAt: now });
  }
  const holdH = ((now - pos.enteredAt) / 3600000).toFixed(1);
  await sendTelegram(
    `📦 *BACKGROUNDED* — *${pos.symbol}* ${pos.strategyLabel}\n` +
    `Held ${holdH}h · Gain: ${gainPct >= 0 ? '+' : ''}${gainPct.toFixed(1)}%\n` +
    `_SL/TP still active · /hidden to review_`
  );
  console.log(`[BG] ${pos.symbol} backgrounded after ${holdH}h (gain ${gainPct.toFixed(1)}%)`);
}

async function reactivatePosition(bgPos, mostDormantVisible) {
  const { positions } = await getCollections();
  const now = Date.now();
  // Bring background coin back to visible
  await db.collection(positions).doc(bgPos.id).update({
    backgrounded:    false,
    reactivatedAt:   now,
  });
  if (_posCache) {
    const p = _posCache.find(p => p.id === bgPos.id);
    if (p) { p.backgrounded = false; p.reactivatedAt = now; }
  }
  // Push the most dormant visible coin to background
  if (mostDormantVisible) {
    await db.collection(positions).doc(mostDormantVisible.id).update({
      backgrounded:     true,
      backgroundedAt:   now,
      bgHourlyRefPrice: mostDormantVisible.currentPrice || mostDormantVisible.entryPrice,
      bgHourlyRefAt:    now,
    });
    if (_posCache) {
      const p = _posCache.find(p => p.id === mostDormantVisible.id);
      if (p) Object.assign(p, { backgrounded: true, backgroundedAt: now });
    }
    await sendTelegram(
      `🔄 *REACTIVATED* — *${bgPos.symbol}* ${bgPos.strategyLabel}\n` +
      `+50% surge detected · Back on dashboard\n` +
      `📦 Swapped out: *${mostDormantVisible.symbol}* (most dormant)`
    );
  } else {
    await sendTelegram(
      `🔄 *REACTIVATED* — *${bgPos.symbol}* ${bgPos.strategyLabel}\n` +
      `+50% surge detected · Back on dashboard`
    );
  }
  console.log(`[BG] ${bgPos.symbol} reactivated — swapped ${mostDormantVisible?.symbol || 'nobody'} to background`);
}

// ─── CANDIDATE POOL REFRESH ──────────────────────────────────────────────────
// Source: GeckoTerminal trending pools (organic momentum, 6H) + new pools on
// Solana — 5 pages × 20 = up to 100 from each list.  Each GT pool address is
// looked up on DexScreener for full pair data (m5Txns etc).  DexScreener boost
// tokens are added on top.  Called every 3 min by scanForEntries(); results are
// cached in _candidatePool / _candidatePoolMap so the 15-second evaluation loop
// never touches any external API directly.
async function refreshCandidatePool() {
  console.log('[POOL] Refreshing candidate pool — GeckoTerminal trending + new pools...');
  const seen          = new Set();
  const candidates    = [];
  // graduatedSeen: token addresses for which a graduated-DEX pair is already in
  // candidates — prevents the seen check from blocking a graduated pair when the
  // same address appeared earlier as a pump.fun bonding-curve pair.
  const graduatedSeen = new Set();
  const dexBoostAddrs = new Set(); // merged into trending map below

  // ── GeckoTerminal — trending Solana pools (multi-duration) ──────────────────
  // Three windows: 1h (hot right now), 6h (sustained momentum), 24h (older coins).
  // Each window surfaces different coins — combined gives broader age coverage.
  // Pages 1-5 × 20 results × 3 durations = up to 300 trending pools.
  // Nov-30: added 1h + 24h durations alongside existing 6h (Option A pool expansion).
  const MAX_FDV_USD     = 10_000_000; // skip coins with FDV > $10M (too large for $50 position to move meaningfully)
  const gtTrendingPools = [];
  for (const duration of ['1h', '6h', '24h']) {
    for (let page = 1; page <= 5; page++) {
      try {
        const r = await httpGet('api.coingecko.com', `/api/v3/onchain/networks/solana/trending_pools?duration=${duration}&page=${page}`);
        if (r.status === 401 || r.status === 403) {
          console.log(`[POOL] GT trending ${duration}: HTTP ${r.status} — API key required`); break;
        }
        const d     = JSON.parse(r.body);
        const pools = d.data || [];
        gtTrendingPools.push(...pools);
        console.log(`[POOL] GT trending ${duration} page ${page}: ${pools.length} pools`);
        if (pools.length < 20) break;
      } catch(e) { console.log(`[POOL] GT trending ${duration} page ${page} error: ${e.message}`); break; }
      await sleep(200);
    }
  }

  // ── GeckoTerminal — new Solana pools ───────────────────────────────────────
  // Newly launched coins gaining traction — equivalent to DexScreener "New Trending" tab.
  // Nov-30: expanded from 5 pages to 10 (Option A pool expansion — more fresh launches).
  const gtNewPools = [];
  for (let page = 1; page <= 10; page++) {
    try {
      const r = await httpGet('api.coingecko.com', `/api/v3/onchain/networks/solana/new_pools?page=${page}`);
      if (r.status === 401 || r.status === 403) {
        console.log(`[POOL] GeckoTerminal new: HTTP ${r.status} — API key may be required`); break;
      }
      const d     = JSON.parse(r.body);
      const pools = d.data || [];
      gtNewPools.push(...pools);
      console.log(`[POOL] GT new page ${page}: ${pools.length} pools`);
      if (pools.length < 20) break;
    } catch(e) { console.log(`[POOL] GT new page ${page} error: ${e.message}`); break; }
    await sleep(200);
  }

  // ── Fetch DexScreener pair data for each GeckoTerminal pool ───────────────
  // GT pool address = Raydium / PumpSwap pair address → lookup full pair data
  // including m5Txns which GeckoTerminal does not expose directly.
  const gtAllPools  = [...gtTrendingPools, ...gtNewPools];
  const gtPoolAddrs = new Set();
  let fdvFiltered   = 0;
  let dexFetched    = 0;

  for (const pool of gtAllPools) {
    const a        = pool.attributes || {};
    const poolAddr = a.address || '';
    if (!poolAddr || gtPoolAddrs.has(poolAddr)) continue;

    // FDV filter — skip established large-cap coins; $50 position can't move them
    const fdv = parseFloat(a.fdv_usd) || 0;
    if (fdv > MAX_FDV_USD) { fdvFiltered++; continue; }

    gtPoolAddrs.add(poolAddr);

    try {
      const r    = await httpGet('api.dexscreener.com', `/latest/dex/pairs/solana/${poolAddr}`);
      const d    = JSON.parse(r.body);
      const pair = d.pair || (d.pairs || [])[0];
      if (pair) {
        const tokenAddr = pair.baseToken?.address || '';
        if (tokenAddr && !seen.has(tokenAddr)) {
          seen.add(tokenAddr); candidates.push(pair);
          if (ALLOWED_DEXES.has(pair.dexId)) graduatedSeen.add(tokenAddr);
          dexFetched++;
        }
      }
    } catch(e) {}
    await sleep(100);
  }
  console.log(`[POOL] GT → DexScreener: ${dexFetched} pairs | ${fdvFiltered} skipped (FDV > $${(MAX_FDV_USD/1e6).toFixed(0)}M) | ${gtTrendingPools.length} trending + ${gtNewPools.length} new pools`);

  // ── DexScreener Boosted Tokens ─────────────────────────────────────────────
  const boostEndpoints = ['/token-boosts/top/v1', '/token-boosts/latest/v1'];
  for (const boostEp of boostEndpoints) {
    try {
      const r = await httpGet('api.dexscreener.com', boostEp);
      const d = JSON.parse(r.body);
      const boosted = Array.isArray(d) ? d : [];
      const solanaBoosted = boosted.filter(b => b.chainId === 'solana').slice(0, 50);
      console.log(`[POOL] Boosted (${boostEp.split('/')[1]}): ${boosted.length} total, ${solanaBoosted.length} Solana`);
      for (const b of solanaBoosted) {
        const addr = b.tokenAddress || '';
        if (!addr || graduatedSeen.has(addr)) continue;
        seen.add(addr);
        dexBoostAddrs.add(addr.toLowerCase());
        try {
          const r2 = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${addr}`);
          const d2 = JSON.parse(r2.body);
          const graduatedPair = (d2.pairs || []).find(p => ALLOWED_DEXES.has(p.dexId));
          const targetPair    = graduatedPair || (d2.pairs || [])[0];
          if (targetPair) {
            const a2 = targetPair.baseToken?.address || '';
            if (a2 && !graduatedSeen.has(a2)) {
              seen.add(a2); candidates.push(targetPair);
              if (ALLOWED_DEXES.has(targetPair.dexId)) graduatedSeen.add(a2);
            }
          }
        } catch(e) {}
        await sleep(80);
      }
    } catch(e) { console.log(`[POOL] Boosted endpoint error (${boostEp}): ${e.message}`); }
  }

  // ── Trending cross-reference ───────────────────────────────────────────────
  await fetchTrendingAddrs();
  const scanTrendingMap = new Map(trendingAddrs);
  for (const a of dexBoostAddrs) {
    scanTrendingMap.set(a, (scanTrendingMap.get(a) || 0) + 1);
  }
  const trendingTotal = scanTrendingMap.size;
  if (trendingTotal > 0) console.log(`[POOL] ${trendingTotal} addrs in trending map (${dexBoostAddrs.size} DexBoost + pump.fun + Birdeye)`);

  // ── Trending passes 1 & 2 — fetch individual token pairs ──────────────────
  {
    const gradAddrs = [...scanTrendingMap.entries()]
      .filter(([, w]) => w >= 5)
      .sort((a, b) => b[1] - a[1])
      .map(([addr]) => addr)
      .filter(a => !graduatedSeen.has(a))
      .slice(0, 50);

    const otherAddrs = [...scanTrendingMap.entries()]
      .filter(([, w]) => w < 5)
      .sort((a, b) => b[1] - a[1])
      .map(([addr]) => addr)
      .filter(a => !seen.has(a))
      .slice(0, 50);

    const totalFetch = gradAddrs.length + otherAddrs.length;
    if (totalFetch > 0) {
      console.log(`[POOL] Fetching ${totalFetch} addrs (${gradAddrs.length} grad pass + ${otherAddrs.length} other trending)`);
      let fetched = 0;

      // Pass 1: graduated coins — look for best graduated-DEX pair
      for (const ta of gradAddrs) {
        try {
          const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${ta}`);
          const d = JSON.parse(r.body);
          const graduatedPair = (d.pairs || []).find(p => ALLOWED_DEXES.has(p.dexId));
          if (graduatedPair) {
            const a = graduatedPair.baseToken?.address || '';
            if (a && !graduatedSeen.has(a)) {
              seen.add(a); graduatedSeen.add(a); candidates.push(graduatedPair); fetched++;
            }
          }
        } catch(e) {}
        await sleep(80);
      }

      // Pass 2: non-graduated trending
      for (const ta of otherAddrs) {
        try {
          const r = await httpGet('api.dexscreener.com', `/latest/dex/tokens/${ta}`);
          const d = JSON.parse(r.body);
          for (const p of (d.pairs || []).slice(0, 2)) {
            const a = p.baseToken?.address || '';
            if (a && !seen.has(a)) {
              seen.add(a); candidates.push(p); fetched++;
              if (ALLOWED_DEXES.has(p.dexId)) graduatedSeen.add(a);
            }
          }
        } catch(e) {}
        await sleep(80);
      }

      console.log(`[POOL] Added ${fetched} new candidates from trending feeds`);
    }
  }

  // ── Commit to module-level cache ───────────────────────────────────────────
  _candidatePool    = candidates;
  _candidatePoolMap = scanTrendingMap;
  _candidatePoolAt  = Date.now();
  // Nov-30: Per-source breakdown so we can see which feeds are actually contributing
  console.log(`[POOL] ✅ Cache committed: ${candidates.length} total candidates`);
  console.log(`[POOL]   GT trending: ${gtTrendingPools.length} pools (1h+6h+24h) → ${dexFetched} pairs via DexScreener`);
  console.log(`[POOL]   GT new:      ${gtNewPools.length} pools`);
  console.log(`[POOL]   Trending map: ${scanTrendingMap.size} addrs (DexBoost + pump.fun + Birdeye)`);
}

// ─── SCANNER ─────────────────────────────────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════
async function scanForEntries() {
  if (!(await isBotRunning())) return;
  // Fast in-memory check — no Firestore read needed when already halted
  // Diagnostic mode bypasses the daily halt — research trial must not be gated by daily P&L.
  if (dayHaltedToday && !diagnosticMode) {
    await checkDayRestart(); // check if user sent /restart
    return;
  }
  await checkTradingPeriod();
  const positions = await getVisiblePositions();
  const _pm = pureModeEnabled;   // Dec-14: pure mode — old slot caps, score threshold and old blocks are set aside
  const _maxPos = _pm ? Infinity : (diagnosticMode ? DIAG_MAX_POSITIONS : MAX_POSITIONS);
  if (_pm && positions.length > (pureStats.peakOpen || 0)) pureStats.peakOpen = positions.length;
  if (positions.length >= _maxPos) return;

  const vacantSlots = _maxPos - positions.length;

  // Count open slots per strategy
  const slotCount = {};
  STRATEGIES.forEach(s => slotCount[s.id] = 0);
  positions.forEach(p => { if (p.strategyId != null) slotCount[p.strategyId]++; });

  const openStrategies = _pm ? STRATEGIES : STRATEGIES.filter(s => slotCount[s.id] < s.maxSlots);
  if (!openStrategies.length) return;

  // ── Score threshold — slight relief (−5) when 5+ slots empty, floor at 30 ──
  // Nov-12: fixed bug — was Math.max(MIN_SCORE, MIN_SCORE-5) which always = MIN_SCORE.
  // Now correctly lowers to MIN_SCORE-5 (40) when 5+ slots are vacant.
  const scoreThreshold = vacantSlots >= 5 ? Math.max(30, MIN_SCORE - 5) : MIN_SCORE;
  if (vacantSlots >= 3) console.log(`[BOT] ${vacantSlots} slots vacant — score threshold: ${scoreThreshold}`);

  // ── Candidate pool — refreshed every 3 min; evaluation runs every 15s against cache ──
  // This decouples the 100+ DexScreener API calls (fetch phase) from the fast
  // detectStrategy evaluation loop — fixing the rate-limiting root cause of 0 candidates.
  if (Date.now() - _candidatePoolAt > CANDIDATE_POOL_TTL) {
    console.log('[POOL] Cache stale — refreshing DexScreener candidates...');
    await refreshCandidatePool();
  }
  const candidates      = _candidatePool;
  const scanTrendingMap = _candidatePoolMap;

  // Clean up expired SL blocks (older than 6h)
  const nowTs = Date.now();
  for (const [addr, ts] of recentSLCoins) {
    if (nowTs - ts > SL_BLOCK_MS) recentSLCoins.delete(addr);
  }
  // Clean up / upgrade expired re-entry blocks
  for (const [addr, blk] of reentryBlock) {
    if (nowTs >= blk.unblockAt) {
      if (blk.reason === 'loss_sl_pending') {
        // 15-min window expired without qualifying TA score → upgrade to 6h hard block
        reentryBlock.set(addr, { unblockAt: nowTs + 6 * 60 * 60 * 1000, reason: 'loss_sl_6h' });
        console.log(`[REENTRY] 🔒 ${addr.slice(0,8)} 15min window expired without score≥${blk.requiredTAScore} → 6h block`);
      } else {
        reentryBlock.delete(addr);
      }
    }
  }

  // Score and match each candidate to a strategy
  // Use both address and mint fields to catch duplicates regardless of which was stored
  const openAddrs = new Set([
    ...positions.map(p => p.address).filter(Boolean),
    ...positions.map(p => p.mint).filter(Boolean),
  ]);
  const matches          = [];
  const watchingCoins    = []; // near-miss coins for the periodic monitoring report
  let nearMissCount = 0;

  for (const pair of candidates) {
    const addr = pair.baseToken?.address || '';
    if (openAddrs.has(addr) || recentSLCoins.has(addr)) continue;
    if (_pm ? (pureReentryWatch.has(addr) || pureSuspended.get(addr) === pureDay()) : enteredToday.has(addr)) continue;   // pure: exited coins return only through the spec re-entry watch
    // Re-entry block gate: skip coins recently exited (profit_trail/planned_tp/loss_sl_6h)
    // loss_sl_pending gets a pass here — it goes through to the TA gate for elevated-score eval.
    const _rblk = _pm ? null : reentryBlock.get(addr);
    if (_rblk && nowTs < _rblk.unblockAt && _rblk.reason !== 'loss_sl_pending') {
      if (diagnosticMode) {
        const minsLeft = Math.ceil((_rblk.unblockAt - nowTs) / 60000);
        console.log(`[REENTRY] ⛔ ${addr.slice(0, 8)} blocked (${_rblk.reason}) for ${minsLeft}min more`);
      }
      gateStats.live++;
      continue;
    }
    // Expired non-pending blocks: delete; expired loss_sl_pending: handled by cleanup above
    if (_rblk && nowTs >= _rblk.unblockAt && _rblk.reason !== 'loss_sl_pending') {
      reentryBlock.delete(addr);
    }

    const result = detectStrategy(pair, openStrategies);
    if (result) {
      // Tiered threshold: trending presence lowers the bar
      // Base: MIN_SCORE | On 1 platform: −4 | On 2+ platforms: −8 (always relative to base)
      const addrLower  = (result.addr || '').toLowerCase();
      const trendCount = scanTrendingMap.get(addrLower) || 0;
      const effectiveThreshold = _pm ? 0 : trendCount >= 2
        ? Math.max(30, scoreThreshold - 8)
        : trendCount === 1
        ? Math.max(34, scoreThreshold - 4)
        : scoreThreshold;

      // ── TA BONUS (RSI + EMA + Bollinger + Volume, up to +20) ───────────────
      // Computed before the threshold check so it can lift near-miss coins over the bar.
      // Only run when the coin is within striking distance (base score ≥ threshold - 20).
      // Virtual candles (PS/SC/AM <6h): instant in-memory — no API call.
      // GeckoTerminal fetch (BB/OR/AM ≥6h): async, 60-s cached to avoid repeat calls.
      if (!_pm && result.score >= effectiveThreshold - 20) {
        const taBonus = await computeTAScore(result);
        if (taBonus > 0) {
          result.score    = Math.min(result.score + taBonus, 120); // allow up to 120 with TA bonus
          result._taBonus = taBonus;
        }
      }

      if (result.score >= effectiveThreshold) {
        if (trendCount > 0) result._trendingPlatforms = trendCount; // attach badge for Telegram
        // Record price snapshot for trend/rebound tracking (also store volume/buys for TA indicators)
        const price = parseFloat(pair.priceUsd || 0);
        const m5Sells = (result.m5Txns || 0) - (result.m5Buys || 0);
        recordPriceHistory(result.addr, price, result.score, result.m5Vol || 0, result.m5Buys || 0, Math.max(0, m5Sells), result.liq || 0);

        // ── TA TREND GATE (Nov-30) ────────────────────────────────────────────
        // Primary entry gate: multi-indicator TA scoring replaces HH/HL + RSI.
        // Dir(≥2) + Str(≥1-2) required; thresholds scale with candle count.
        await seedHistoryFromOHLCV(result);
        const taState = computeTATrendScore(result.addr, result.ageMinutes || 0, result);
        nsRecordEval(taState, result.addr);
        if (!taState.canEnter && !(pureModeEnabled && taState.scoreModel === 'new' && taState.entryMode !== 'noHistory')) {   // Dec-15: pure mode decides below-65 coins itself
          gateStats.hhhl++;
          if (diagnosticMode) {
            const d = taState.details;
            console.log(`[TA-GATE] ❌ ${result.symbol} dir:${taState.directionScore}/str:${taState.strengthScore} [${taState.entryMode}] ema:${d.ema} macd:${d.macd} bb:${d.bbDir} slope:${d.linSlope} di:${d.di} adx:${d.adx} bb✓:${d.bbStr} obv:${d.obv} rsi:${d.rsi} n:${d.candles}`);
          }
          continue;
        }
        if (taState.scoreModel === 'new') console.log(`[NEWTA] ✅ ${result.symbol} TA=${taState.taInternal} ${JSON.stringify(taState.taCats)} parts=${JSON.stringify(taState.details.parts)}`);
        console.log(`[TA-GATE] ✅ ${result.symbol} dir:${taState.directionScore}/str:${taState.strengthScore}=${taState.totalScore} [${taState.entryMode}] atr:${taState.atr?.toFixed(8) ?? 'n/a'} | ema:${taState.details.ema} macd:${taState.details.macd} slope:${taState.details.linSlope} obv:${taState.details.obv} rsi:${taState.details.rsi}`);
        coinSwingState.set(result.addr, { ...taState, updatedAt: Date.now() });

        // ── 15-MIN RE-ENTRY WINDOW: elevated TA score check ──────────────────
        // Coins with an active loss_sl_pending block must rescore at originalScore+1.
        // Coins that pass are cleared and allowed to re-enter; those that fail stay
        // blocked until the 15-min window expires, then the cleanup upgrades to 6h.
        const _pendingBlk = _pm ? null : reentryBlock.get(result.addr);
        if (_pendingBlk && _pendingBlk.reason === 'loss_sl_pending') {
          if (taState.totalScore >= _pendingBlk.requiredTAScore) {
            reentryBlock.delete(result.addr);
            console.log(`[REENTRY] ✅ ${result.symbol} 15min window PASSED: score ${taState.totalScore}≥${_pendingBlk.requiredTAScore} (was ${_pendingBlk.originalTAScore}) → allowing re-entry`);
          } else {
            const _minsLeft = Math.ceil((_pendingBlk.unblockAt - nowTs) / 60000);
            console.log(`[REENTRY] ⏳ ${result.symbol} 15min gate: score ${taState.totalScore}/${_pendingBlk.requiredTAScore} needed (${_minsLeft}min left)`);
            gateStats.live++;
            continue;
          }
        }

        // ── STRATEGY MINIMUM TA SCORE GATES ──────────────────────────────────
        // PS (Pump Spec, id=4): requires totalScore ≥ 6 — weak trend filter.
        // AM gate (was ≥7) and age-weighted gate removed Dec-2 — EPS/TA signals
        // will govern those entries instead; data collection continues.
        if (!_pm && result.strategy.id === 4 && taState.totalScore < 6) {
          console.log(`[PS-GATE] ❌ ${result.symbol} TA score ${taState.totalScore}/6 required for PS — skipped`);
          gateStats.hhhl++;
          continue;
        }

        // ── EPS ENTRY GATE (Dec-1) ────────────────────────────────────────────
        // Even with a strong TA score, if the coin already shows ≥3 bearish
        // exhaustion signals (RSI divergence, RVol exhaustion, CMF negative,
        // SAR flip), entering now means buying into an already-reversing move.
        // Correlation defense is excluded at entry (no position exists yet).
        // We pass an empty array for allPositions to skip that signal naturally.
        if (!_pm) {   // Dec-14: pure mode uses ONLY the new EPS (checked in the pure gate below); the old gate could fall back to the old EPS
          const _epsEntryStub  = { addr: result.addr, symbol: result.symbol, entryTime: null, ageMinutes: result.ageMinutes || 0 };
          const _epsEntryScore = computeExitPressureScore(_epsEntryStub, result.price || 0, []);
          const _epsModelNow   = _lastEpsModel;
          // Dec-12: new model = stage 0–1 only (spec); old model keeps its original "block at 3"
          const _epsBlockAt    = _epsModelNow === 'new' ? NS_EPS_ENTRY_MAX_STAGE + 1 : 3;
          nsEntryEps.set(result.addr, { stage: _epsEntryScore, raw: nsEpsDetail.get('c:' + result.addr)?.smoothed ?? null, model: _epsModelNow, t: Date.now() });
          if (_epsEntryScore >= _epsBlockAt) {
            console.log(`[EPS-GATE] ❌ ${result.symbol} EPS=${_epsEntryScore}/${_epsModelNow === 'new' ? 5 : 4} [${_epsModelNow}] at entry — exhaustion/reversal, skipped`);
            gateStats.hhhl++;
            nsStats.epsBlocked++;
            continue;
          }
          if (_epsEntryScore >= 1) {
            console.log(`[EPS-GATE] ⚠️ ${result.symbol} EPS=${_epsEntryScore}/${_epsModelNow === 'new' ? 5 : 4} [${_epsModelNow}] at entry — proceeding with caution`);
          }
        }

        // ── HELIUS SAFETY GATE (Dec-13) — on-chain mint check, fail-closed ───────────────────────────
        // Only coins that already cleared TA + EPS reach here, so this costs ~3 credits for a handful of coins a day.
        {
          const _hs = await heliusSecurityCheck(result.addr);
          if (_hs.blocked) {
            console.log(`[HELIUS-GATE] ❌ ${result.symbol} blocked: ${_hs.block.join('; ')}`);
            gateStats.hhhl++;
            continue;
          }
          console.log(`[HELIUS-GATE] ✅ ${result.symbol} mint/freeze revoked · top1 ${_hs.top1Pct ?? '?'}% top10 ${_hs.top10Pct ?? '?'}% (info only)`);
        }

        // ── PURE MODE ENTRY GATE (Dec-14) — spec entry: TA≥70, category floors, EPS stage≤1 & raw<20 ──
        if (pureModeEnabled) {
          pureStats.entryChecked++;
          let _pe = pureEvalEntry(result.addr, result.ageMinutes || 0);
          // Dec-17: buying pressure decides here → read the real trades before judging (1 call, shared budget; falls back to the rolling totals if unavailable)
          if ((_pe.ok || _pe.why === 'floor_B') && result.pairAddress && await tfFetch(result.addr, result.pairAddress, result.chain, 'entry')) {
            nsEpsCache.delete('c:' + result.addr);
            _pe = pureEvalEntry(result.addr, result.ageMinutes || 0, PURE.TA_MIN, true);
            if (_pe.flow === 'trades') _tfStats.usedEntry++;
          }
          if (!_pe.ok) {
            pureRej(pureStats.entryRejects, _pe.why);
            console.log(`[PURE-GATE] ❌ ${result.symbol} ${_pe.why}${_pe.ta !== undefined ? ` TA=${_pe.ta}` : ''}${_pe.eps !== undefined ? ` EPS=${_pe.eps}/${_pe.epsRaw}` : ''}`);
            gateStats.hhhl++;
            continue;
          }
          pureStats.entryPassed++;
          { const _b = _pe.ta >= 70 ? 'b70' : _pe.ta >= 60 ? 'b60' : _pe.ta >= 50 ? 'b50' : _pe.ta >= 40 ? 'b40' : 'b30'; pureStats.bands[_b] = (pureStats.bands[_b] || 0) + 1; }
          nsEntryEps.set(result.addr, { stage: _pe.eps, raw: _pe.epsRaw, model: 'new', t: Date.now() });
          pureEntrySnap.set(result.addr, { ta: _pe.ta, cats: _pe.cats, eps: _pe.eps, epsRaw: _pe.epsRaw, ctx: _pe.ctx || null, flow: _pe.flow || 'rolling', t: Date.now() });
          console.log(`[PURE-GATE] ✅ ${result.symbol} TA=${_pe.ta} ${JSON.stringify(_pe.cats)} EPS=${_pe.eps}/${_pe.epsRaw}`);
        }

        // Track strategy distribution for period stats
        const _stratKeys = ['bb','am','sc','or','ps'];
        const _sk = _stratKeys[result.strategy.id];
        if (_sk !== undefined) stratPeriodStats[_sk]++;
        matches.push(result);
      } else {
        nearMissCount++;
        // Log near misses for visibility
        if (result.score >= 40) {
          const trendNote = trendCount > 0 ? ` [trending:${trendCount}]` : '';
          console.log(`[NEAR MISS] ${result.symbol}: ${result.strategy.label} score ${result.score} (need ${effectiveThreshold}${trendNote}) | m5:${result.m5Ch?.toFixed(1)}% m5txns:${result.m5Txns} h1:${result.ch1?.toFixed(1)}% buy:${result.buyPct?.toFixed(0)}%`);
        }
        // Collect near-misses for on-demand /watching command: score ≥60, or trending with score ≥50
        if (result.score >= 60 || (trendCount > 0 && result.score >= 50)) {
          watchingCoins.push(result);
        }
      }
    }
  }

  // Always log scan summary so Fly.io logs show activity
  console.log(`[SCAN] #${scanCount}: ${candidates.length} candidates → ${matches.length} above threshold, ${nearMissCount} near misses (threshold: ${scoreThreshold})`);
  // ── GATE DIAGNOSTIC (temporary — shows which filter is blocking all coins) ──
  if (gateStats.total > 0) {
    const g = gateStats;
    const bypassNote = [
      globalGatesBypass      ? 'GLOBAL BYPASSED' : '',
      tierGateBypass         ? 'TIERS BYPASSED'  : '',
      !strategyFiltersActive ? 'STRATS BYPASSED' : '',
      lpLockBypass           ? 'LP BYPASSED'     : '',
    ].filter(Boolean).join(' + ');
    const bypassPrefix = bypassNote ? ` [${bypassNote}]` : '';
    console.log(`[SCAN-DIAG]${bypassPrefix} ratio:${g.ratio} noAct:${g.noAct} dex:${g.dex} noMatch:${g.noMatch} | honey:${g.honey} chain:${g.chain} liqFloor:${g.liqFloor} price:${g.price} age:${g.age} | ta-gate:${g.hhhl||0} | (removed: mom:${g.mom} dead:${g.dead} young:${g.young} avgT:${g.avgT} txns:${g.txns} rsi:${g.rsi||0} live:${g.live}) | TOTAL:${g.total}`);
    // Accumulate into period stats before resetting (period stats are flushed to Telegram on heartbeat)
    Object.keys(gateStats).forEach(k => { gatePeriodStats[k] = (gatePeriodStats[k] || 0) + gateStats[k]; });
    Object.keys(gateStats).forEach(k => { gateStats[k] = 0; });
  }

  // ── PERIODIC "WATCHING" REPORT — every 60 scans (~15 min) ───────────────────
  // Tells Telegram what the bot is monitoring but has NOT entered yet.
  // Score ≥ 60 = on radar (strong signal, monitoring). Score ≥ MIN_SCORE = entered (separate message).
  // This answers: "are those 3 coins qualified or just monitoring?" — here they are NOT.
  // Periodic scan report suppressed — use /watching command for on-demand monitoring status
  watchingCoinsSnapshot = [...watchingCoins]; // keep latest for /watching command

  // Sort: trending/rebounding coins first, then by score
  matches.sort((a, b) => {
    const qa = isTrendingUp(a.addr) === true || isRebounding(a.addr) === true ? 1 : 0;
    const qb = isTrendingUp(b.addr) === true || isRebounding(b.addr) === true ? 1 : 0;
    if (qb !== qa) return qb - qa; // quality coins first
    return b.score - a.score;      // then by score
  });

  // Filter by LP lock (batch GoPlus check per chain)
  if (matches.length > 0) console.log(`[SCAN] ${candidates.length} candidates → ${matches.length} scored matches`);
  let lockedMatches;
  if (lpLockBypass || (pureModeEnabled && pureIsPaper())) {   // Dec-15: the old LP-lock gate is not part of the spec — off for paper pure trades even when OPEN MODE is off
    lockedMatches = matches;
    if (matches.length > 0) console.log(`[LP LOCK] ⚠️ BYPASSED — passing all ${matches.length} matches through (diagnostic mode)`);
  } else {
    lockedMatches = await filterByLpLock(matches);
    if (matches.length > 0) {
      const dropped = matches.length - lockedMatches.length;
      if (dropped > 0) console.log(`[LP LOCK] ${dropped}/${matches.length} matches skipped — LP not locked`);
      else console.log(`[LP LOCK] All ${lockedMatches.length} matches passed LP check`);
    }
  }

  // Apply price quality gate: only block coins in confirmed active decline
  // (all last 3 price points dropping). Trending, rebounding, stable, or new coins
  // all pass. High-confidence signals (score ≥ 85) always pass regardless.
  const qualityMatches = lockedMatches.filter(coin => {
    if (_pm) return true;   // Dec-14: price-quality gate set aside in pure mode
    if (coin.score >= 85) return true; // always pass high-confidence signals
    if (isDeclining(coin.addr)) {
      console.log(`[QUALITY] ❌ ${coin.symbol} — ${priceQualityLabel(coin.addr)}, skipped`);
      return false;
    }
    const label = priceQualityLabel(coin.addr);
    if (label !== '🆕 NEW') console.log(`[QUALITY] ✅ ${coin.symbol} — ${label}`);
    return true;
  });

  // ── Periodic gate-stat reset (every 20 scans ≈ 5 min) ───────────────────────
  // Stats are reset periodically to prevent unbounded accumulation.
  // The Telegram heartbeat has been removed — use /status or /gates for on-demand info.
  if (scanCount % 20 === 0) {
    // Reset period stats
    Object.keys(gatePeriodStats).forEach(k => { gatePeriodStats[k] = 0; });
    Object.keys(lpPeriodStats).forEach(k => { lpPeriodStats[k] = 0; });
    Object.keys(stratPeriodStats).forEach(k => { stratPeriodStats[k] = 0; });
    Object.keys(gateSimStats).forEach(k => { gateSimStats[k] = 0; });
  }

  const usedThisScan = new Set();

  // ── RANGE RE-ENTRY: flag quality coins that bounced off support after range exit ──
  // These coins already scored, passed LP gate, and appeared in qualityMatches.
  // If they match our watchlist and show a support bounce, mark for direct entry
  // (bypassing the pullback gate — we know the range and this IS the entry signal).
  for (const coin of qualityMatches) {
    const w = rangeReentryWatchlist.get(coin.addr);
    if (!w) continue;
    // Expire old watchlist entries
    if (Date.now() - w.exitTime > RANGE_REENTRY_WINDOW) {
      rangeReentryWatchlist.delete(coin.addr);
      continue;
    }
    // Already in a position for this coin — watchlist entry is stale
    if (positions.find(p => p.address === coin.addr)) {
      rangeReentryWatchlist.delete(coin.addr);
      continue;
    }
    // Price near support level and bouncing back up?
    const atSupport = coin.price <= w.supportLevel * RANGE_SUPPORT_PCT;
    const bouncing  = isRebounding(coin.addr);
    const rising    = isTrendingUp(coin.addr, 3);
    if (atSupport && (bouncing || rising)) {
      coin._rangeReentry = true; // bypass pullback gate — this IS the re-entry signal
      console.log(`[RANGE-REENTRY] ${coin.symbol} bouncing from support $${fmtPrice(w.supportLevel)} — flagged for entry`);
    }
  }

  // Load cfg once for the entry loop (position ceiling + tiered entry gate)
  const _entryCfg = await getTradingConfig().catch(() => ({}));
  const _entryCeiling = parseFloat(_entryCfg.positionSize) || POSITION_SIZE;

  // Apply session filters (age/mcap/vol/liq restrictions set by user via /filter)
  // Nov-23: diagnostic mode now respects session filters too — previously bypassed them,
  // making /filter commands have zero effect on diagnostic results. The 8k liq floor
  // is enforced separately in detectStrategy(), so it is preserved regardless.
  const filteredMatches = applySessionFilters(qualityMatches);
  if (filteredMatches.length < qualityMatches.length) {
    console.log(`[SESSION-FILTER] ${qualityMatches.length - filteredMatches.length}/${qualityMatches.length} matches dropped by session filters (${fmtSessionFilters().replace(/\n/g,' | ')})`);
  }

  try { trendPrefetch(filteredMatches); } catch (_e) { /* prefetch is best-effort */ }   // Dec-24: warm the trend-gate candle cache
  for (const coin of filteredMatches) {
    if (positions.length >= _maxPos) break;
    if (usedThisScan.has(coin.addr)) continue;
    // Entry cooldown: only blocks when NOT paused (paused path uses its own cooldown)
    const last = alertCooldown.get(coin.addr) || 0;
    if (!_pm && !autoEntryPaused && Date.now() - last < 30 * 60 * 1000) continue;
    // Manual-mode window gate: max MANUAL_MAX_ALERTS per MANUAL_WINDOW_MS; resets after window expires
    if (autoEntryPaused) {
      const ms = manualAlertState.get(coin.addr);
      if (ms) {
        const windowAge = Date.now() - ms.windowStart;
        if (windowAge < MANUAL_WINDOW_MS && (ms.count >= MANUAL_MAX_ALERTS || ms.skipped)) continue;
        if (windowAge >= MANUAL_WINDOW_MS) manualAlertState.delete(coin.addr); // new window
      }
    }
    // Check slot still available (may have been filled earlier in this loop) — bypassed in diagnostic mode
    if (!_pm && !diagnosticMode && slotCount[coin.strategy.id] >= coin.strategy.maxSlots) continue;

    // ── Tiered entry gate (age + transaction rate by position size) ───────────
    // Uses the actual dynamic size (liq × 1% × MC multiplier, capped at ceiling)
    // so a $100 ceiling on a thin-liquidity coin isn't forced into the $50+ age tier.
    {
      const _age      = coin.ageMinutes || 0;
      const _buysMin  = (coin.m5Buys  || 0) / 5;  // buys per minute
      const _sellsMin = (coin.m5Sells || 0) / 5;  // sells per minute
      const _sz       = calcDynamicPositionSize(coin.liq || 0, coin.mcap || 0, _entryCeiling);
      let _tierBlock  = null;

      if (_sz < 5) {
        // $1–$4: need ≥1 buy/min + ≥1 sell/min — confirms 2-sided trading (Nov-19: lowered from 3 buys/min)
        if (_buysMin  < 1) _tierBlock = `buys/min ${_buysMin.toFixed(1)} < 1 (tier $1–$4)`;
        else if (_sellsMin < 1) _tierBlock = `sells/min ${_sellsMin.toFixed(1)} < 1 (tier $1–$4)`;
      } else if (_sz < 10) {
        // $5–$9: coin must be ≥5 min old (no txn minimum)
        if (_age < 5) _tierBlock = `age ${_age.toFixed(1)}min < 5 (tier $5–$9)`;
      } else if (_sz < 20) {
        // $10–$19: coin must be ≥15 min old (no txn minimum)
        if (_age < 15) _tierBlock = `age ${_age.toFixed(1)}min < 15 (tier $10–$19)`;
      } else if (_sz < 50) {
        // $20–$49: coin must be ≥15 min old (no txn minimum)
        if (_age < 15) _tierBlock = `age ${_age.toFixed(1)}min < 15 (tier $20–$49)`;
      } else {
        // $50+: coin must be ≥20 min old (no txn minimum)
        if (_age < 20) _tierBlock = `age ${_age.toFixed(1)}min < 20 (tier $50+)`;
      }

      if (_tierBlock && !_pm && !diagnosticMode && !globalGatesBypass && !tierGateBypass) {
        console.log(`[TIER-GATE] BLOCKED ${coin.symbol} — ${_tierBlock} (dynSize=$${_sz.toFixed(2)} ceiling=$${_entryCeiling})`);
        usedThisScan.add(coin.addr);
        continue;
      }
    }

    // ── RANGE-TOP GUARD (id 1 / id 2 only) ─────────────────────────────────────
    // If the bot has seen this coin ≥5 times AND its current price is in the top
    // 20% of the observed price range, the coin is ranging — we're about to buy
    // the top of a spike that will retrace.  Skip and wait for a lower entry.
    if (!_pm && (coin.strategy.id === 1 || coin.strategy.id === 2)) {
      const hist = priceHistory.get(coin.addr) || [];
      if (hist.length >= 5) {
        const prices  = hist.map(h => h.price);
        const minP    = Math.min(...prices);
        const maxP    = Math.max(...prices);
        const rangeSize = maxP - minP;
        if (rangeSize > minP * 0.08) { // meaningful oscillation (>8% swing observed)
          const posInRange = (coin.price - minP) / rangeSize;
          if (posInRange > 0.80 && !diagnosticMode) {
            console.log(`[RANGE-TOP] ${coin.symbol} — price in top ${(posInRange*100).toFixed(0)}% of range ($${fmtPrice(minP)}–$${fmtPrice(maxP)}) — skipping range-top entry`);
            usedThisScan.add(coin.addr);
            continue;
          }
        }
      }
    }

    // ── SL RE-ENTRY COOLDOWN GATE (Nov-28) ───────────────────────────────────────
    // Block re-entry of coins recently stopped out at a loss unless:
    //   within 15 min AND price > SL exit price (quick recovery / wick), OR
    //   after  15 min AND h1 > +2% (upward structure confirmed)
    // Nov-29: bypass-proof — globalGatesBypass no longer skips this gate.
    if (!_pm && !diagnosticMode && !coin._momentumReentry && TREND.mode !== 'on') {   // Dec-23: rule 1 of 3 lifted when the trend gate is ON
      if (!checkSLReentryCooldown(coin)) {
        const rec     = slReentryCooldown.get(coin.addr);
        const elapsed = rec ? Date.now() - rec.exitTime : 0;
        const inBlk   = elapsed < SL_REENTRY_BLOCK_MS;
        console.log(
          `[SL-COOLDOWN] ${coin.symbol} — blocked: ` +
          (inBlk
            ? `within 15min, price $${fmtPrice(coin.price)} ≤ SL exit $${fmtPrice(rec?.exitPrice)}`
            : `h1 ${(coin.ch1||0).toFixed(1)}% ≤ ${SL_REENTRY_H1_PCT}% gate`)
        );
        usedThisScan.add(coin.addr);
        continue;
      }
    }
    // Clear the record on successful pass-through (position will be fresh from here)
    if (slReentryCooldown.has(coin.addr)) slReentryCooldown.delete(coin.addr);

    // ── BUILD signal alert fields (used for both entered and paused-entry alerts) ──
    const s = coin.strategy;
    const isYoung = s.id === 1 && (coin.ageMinutes || 0) < 60;
    const ageLabel = coin.ageMinutes < 60
      ? `${Math.round(coin.ageMinutes)}min old`
      : `${(coin.ageDays * 24).toFixed(1)}h old`;
    const tpInfo = isYoung
      ? `⚡ *YOUNG COIN MODE* (${ageLabel}) — quick exits:\n` +
        `🎯 +10%: sell 30% | +20%: sell 30% | +30%: sell 30%\n` +
        `🏁 10% remains on 5% tight trailing SL\n`
      : s.usePartialProfit
        ? `🎯 Stage 1 (+50%): sell 25%\n🎯 Stage 2 (+100%): sell 30%\n🎯 Stage 3 (+200%): sell 15% → free ride\n`
        : s.tp1x
          ? `🎯 TP1: $${fmtPrice(coin.price * s.tp1x)} (+${((s.tp1x-1)*100).toFixed(0)}%) → 50%\n` +
            `🎯 TP2: $${fmtPrice(coin.price * s.tp2x)} (+${((s.tp2x-1)*100).toFixed(0)}%) → 30%\n` +
            `🎯 TP3: $${fmtPrice(coin.price * s.tp3x)} (+${((s.tp3x-1)*100).toFixed(0)}%) → 20%\n`
          : `🎯 SL: 50% trail · capital out +50% · tightens 5%/+20% → 5% floor\n`;
    const pumpBadge     = coin.isPumpFun ? `🎪 Pump.fun${isYoung?' · YOUNG COIN':''}\n` : '';
    const trendBadge    = coin._trendingPlatforms
      ? `🔥 Trending on ${coin._trendingPlatforms} platform${coin._trendingPlatforms > 1 ? 's' : ''} (score threshold lowered)\n`
      : '';
    const pullbackBadge = coin._pulledBackPct
      ? `📉 Pullback entry: -${coin._pulledBackPct}% → +${coin._bouncedPct}% bounce\n`
      : '';
    const explosiveBadge = coin._explosiveEntry
      ? `⚡ Explosive trend — immediate entry (m5:+${coin.m5Ch?.toFixed(1)}% h1:+${coin.ch1?.toFixed(1)}%)\n`
      : '';
    const rangeReentryBadge = coin._rangeReentry
      ? `🔄 Range re-entry — support bounce confirmed\n`
      : '';
    const taBadge = coin._taBonus
      ? `📐 TA boost: +${coin._taBonus}pts (RSI/EMA/BB/Volume)\n`
      : '';

    // ── MANUAL MODE: send signal with inline Enter / Skip buttons ────────────────
    // Diagnostic mode bypasses the pause — research trial must enter positions freely.
    // PARTIAL-AUTO: trend-confirmed coins (previously in a position today) bypass the
    // manual gate and auto-enter even in manual mode — they've already proven themselves.
    if (autoEntryPaused && !diagnosticMode) {
      const isTrendConfirmed = trendConfirmedAddrs.has((coin.addr || '').toLowerCase());

      if (!isTrendConfirmed) {
        // ── Unknown coin in manual mode → show Enter / Skip buttons ────────────
        usedThisScan.add(coin.addr);

        // Update (or create) the 5-min window state for this coin
        const existing   = manualAlertState.get(coin.addr);
        const alertState = existing || { count: 0, windowStart: Date.now(), coin, s, skipped: false };
        alertState.count++;
        alertState.coin = coin;   // freshen coin data each alert
        alertState.s    = s;
        manualAlertState.set(coin.addr, alertState);

        const alertN  = alertState.count;
        const msLeft  = Math.max(1, Math.ceil((MANUAL_WINDOW_MS - (Date.now() - alertState.windowStart)) / 60000));
        const header  = alertN === 1
          ? `🎯 *MANUAL SIGNAL — tap to enter*`
          : `🔔 *SIGNAL (${alertN}/${MANUAL_MAX_ALERTS}) — still qualifying*`;

        const posSize = calcDynamicPositionSize(coin.liq || 0, coin.mcap || 0, _entryCeiling);

        await sendTelegramWithButtons(
          `${header}\n\n` +
          `*${coin.symbol}* — ${coin.name}\n` +
          `${s.label} · Strategy score ${coin.score}/100\n` +
          entryGateLine(coin.addr, coin.symbol) +
          `${pumpBadge}` +
          `${trendBadge}` +
          `${pullbackBadge}` +
          `${explosiveBadge}` +
          `${rangeReentryBadge}` +
          `${taBadge}` +
          `💡 ${s.desc}\n\n` +
          `💵 Price: $${fmtPrice(coin.price)}\n` +
          `💰 Est. size: $${posSize.toFixed(0)}\n` +
          `📊 Buy%: ${coin.buyPct.toFixed(0)}% | Liq: $${(coin.liq/1000).toFixed(0)}k\n` +
          `📈 Age: ${ageLabel} | m5: ${coin.m5Ch>0?'+':''}${coin.m5Ch.toFixed(1)}% | h1: ${coin.ch1!=null?(coin.ch1>0?'+':'')+coin.ch1.toFixed(1)+'%':'<1h'}\n\n` +
          `🔗 [Chart](${coin.dexUrl})\n` +
          `⏳ _Window: ~${msLeft}min left_`,
          [
            [
              { text: `✅ Enter Trade ($${posSize.toFixed(0)})`, callback_data: `manual_enter:${coin.addr}` },
              { text: `❌ Skip`,                                  callback_data: `manual_skip:${coin.addr}`  },
            ]
          ]
        );
        console.log(`[MANUAL] ${coin.symbol} alert ${alertN}/${MANUAL_MAX_ALERTS} (${msLeft}min left in window)`);
        continue;
      }

      // ── Trend-confirmed in manual mode → auto-enter (partial auto) ─────────
      coin._trendReentry = true;
      console.log(`[PARTIAL-AUTO] ${coin.symbol} — trend confirmed, auto-entering in manual mode`);
    }

    // ── RACE GUARD: claim coin BEFORE the first await ────────────────────────
    // enteredToday + usedThisScan must be claimed synchronously before ANY await
    // in this code path.  Without this, a concurrent scan tick that fires while
    // we are suspended at checkEntryGate (below) will pass the enteredToday.has()
    // check and also enter the same coin — producing duplicate positions and double
    // losses as observed with BADEND (Nov-29).
    // Rolled back (enteredToday.delete) on any gate-block or enterPosition failure.
    enteredToday.add(coin.addr);
    usedThisScan.add(coin.addr);

    // ── RSI/MACD entry gate (age-appropriate candles) ─────────────────────────
    // UNIVERSAL (Nov-29): RSI > 85 or RSI < 25 blocked bypass-proof via gate.universalBlock.
    // MACD removed as hard gate — soft signal only via TA scoring.
    // Manipulation spike check (gate.pass) runs only when globalGatesBypass is off.
    // Fails open on API errors (checkEntryGate returns pass:true on throw).
    if (coin.pairAddress && !_pm) {   // Dec-14: RSI/manipulation entry gate set aside in pure mode (TA scoring + EPS cover it)
      const gate = await checkEntryGate(coin.pairAddress, coin.ageMinutes || 60, coin.addr);
      // Store RSI snapshot for entry Telegram message (always, even on block)
      coin._entryRSI     = gate.rsi;
      coin._entryMACDDir = gate.macdDir;
      if (gate.universalBlock) {
        console.log(`[RSI-GATE] ${coin.symbol} — ${gate.reason}`);
        enteredToday.delete(coin.addr); // release — gate blocked, coin not entered
        continue;
      }
      if (!globalGatesBypass && !gate.pass) {
        console.log(`[ENTRY-GATE] ${coin.symbol} — blocked: ${gate.reason}`);
        if (_pm) pureRej(pureStats.postRejects, String(gate.reason || 'gate').replace(/[^A-Za-z0-9 _:.-]/g, '').slice(0, 28));
        enteredToday.delete(coin.addr); // release — gate blocked, coin not entered
        continue;
      }
    }

    // Dec-14 PURE: spec "stale data blocks entry" — re-read the pool right before buying (the candidate cache can be minutes old).
    if (_pm) {
      const _fr = await pureFreshPair(coin);
      if (!_fr) { pureRej(pureStats.entryRejects, 'stale_data'); console.log(`[PURE-GATE] ❌ ${coin.symbol} no fresh pool data right before entry`); enteredToday.delete(coin.addr); continue; }
      coin.price = _fr.price; coin.liq = _fr.liq; coin.mcap = _fr.mcap || coin.mcap; coin.m5Ch = _fr.m5Ch;
      if (_fr.pairAddress) coin.pairAddress = _fr.pairAddress;
      if (pureIsPaper() && coin.liq < pureMinLiq(coin.ageMinutes || 0)) { pureRej(pureStats.entryRejects, 'liq_fresh'); console.log(`[PURE-GATE] ❌ ${coin.symbol} liquidity $${coin.liq.toFixed(0)} below spec minimum on fresh data`); enteredToday.delete(coin.addr); continue; }
      const _snapC = pureEntrySnap.get(coin.addr);
      if (_snapC) {
        let _cap = POSITION_SIZE; try { _cap = parseFloat((await getTradingConfig()).positionSize) || POSITION_SIZE; } catch (_e) { /* keep env default */ }
        const _sz = Math.max(POS_FLOOR, Math.min(coin.liq * pureSizePct(_snapC.cats) / 100, _cap));   // same ceiling enterPosition will apply
        _snapC.rt = +pureRoundTripPct(_sz, coin.liq).toFixed(2);   // logged, NOT enforced (see DECISIONS.md: conflicts with 1–2% sizing)
        console.log(`[PURE-COST] ${coin.symbol} est. round trip ${_snapC.rt}% at $${_sz.toFixed(0)} (spec ${PURE.PROFILE.name} cap ${PURE.PROFILE.RT_COST_MAX_PCT}% — not enforced)`);
      }
    }
    const pos = await enterPosition(coin);
    if (!pos) {
      if (_pm) pureRej(pureStats.postRejects, 'enter_null');
      enteredToday.delete(coin.addr); // no position created — release the reservation
      continue; // null = real mode with no matching wallet for this chain
    }
    if (pos.pure) { pureStats.opened++; try { calibOpened(); } catch (_e) { /* engine must never block an entry */ } }
    alertCooldown.set(coin.addr, Date.now()); // set AFTER successful entry to avoid 30-min lockout on failure
    positions.push(pos);
    slotCount[coin.strategy.id]++;
    if (coin._rangeReentry) rangeReentryWatchlist.delete(coin.addr); // watchlist fulfilled

    const modeHeader = coin._trendReentry
      ? (pos.tradingMode === 'real'
          ? `⚡ *AUTO RE-ENTRY — REAL (trend confirmed)*`
          : `⚡ *AUTO RE-ENTRY — PAPER (trend confirmed)*`)
      : (pos.tradingMode === 'real'
          ? `💰 *BOT ENTERED — REAL TRADE*`
          : `✅ *BOT ENTERED — PAPER TRADE*`);
    // Note: "BOT ENTERED" = the bot has already bought this position.
    //       This is NOT a suggestion or monitoring alert.
    //       Compare with "👀 MONITORING" messages which are NOT entered.
    await sendTelegram(
      `${modeHeader}\n\n` +
      `*${coin.symbol}* — ${coin.name}\n` +
      (pos.pure ? '' : `${s.label} · Strategy score ${coin.score}/100\n`) +      // Dec-15: old strategy label/score/badges are not shown on pure trades
      entryGateLine(coin.addr, coin.symbol) +
      (pos.pure ? '' : `${pumpBadge}${trendBadge}${pullbackBadge}${explosiveBadge}${rangeReentryBadge}${taBadge}💡 ${s.desc}\n`) + '\n' +
      `💵 Entry: $${fmtPrice(coin.price)}\n` +
      `💰 Position: ${pos.sizeNote || '$'+pos.size}${pos.walletLabel ? ` · ${pos.walletLabel}` : ''}\n` +
      `📊 Buy%: ${coin.buyPct.toFixed(0)}% | Liq: $${(coin.liq/1000).toFixed(0)}k\n` +
      `📈 Age: ${ageLabel} | m5: ${coin.m5Ch>0?'+':''}${coin.m5Ch.toFixed(1)}% | h1: ${coin.ch1!=null?(coin.ch1>0?'+':'')+coin.ch1.toFixed(1)+'%':'<1h'}\n` +
      (pos.pure ? '\n' : `🧠 RSI@entry: ${coin._entryRSI ?? '—'} | MACD: ${coin._entryMACDDir ?? '—'} | ${getLiqBucket(coin.liq||0)} liq | ${getAgeBucket(coin.ageMinutes||0)}\n\n`) +
      (pos.pure
        ? `🧪 *Pure mode* · TA ${pos.pureInfo?.ta ?? '?'} (${pos.pureInfo?.band ?? '?'}) · EPS stage ${pos.pureInfo?.eps ?? '?'} (raw ${pos.pureInfo?.epsRaw ?? '?'})\n🛑 Initial stop: $${fmtPrice(pos.sl)} (${((1 - pos.sl / pos.entryPrice) * 100).toFixed(1)}% below) · then the spec stop ratchets with EPS stage\n💸 Est. round-trip cost ${pos.pureInfo?.rtCostPct ?? '?'}% (spec cap ${PURE.PROFILE.RT_COST_MAX_PCT}%, not enforced)\n\n`
        : tpInfo + `🛑 SL: $${fmtPrice(pos.sl)} | Trail: ${pos.trailPct}% → floors at 5%\n\n`) +
      `\`${coin.addr}\`\n🔗 [Chart](${coin.dexUrl})`
    );
    console.log(`[BOT] Entered ${coin.symbol} via ${s.label} at $${coin.price}`);
  }

  // Process pullback watchlist — check BB and OR coins waiting for support bounce
  await processPullbackWatchlist(positions, slotCount, usedThisScan);

  // Process momentum re-entry — check AM/SC/PS coins after SL for higher-low reversal
  await processMomentumReentry(positions);

  // Pure mode: spec RQS re-entry (cooldown, TA/EPS/RQS, confirmation, fresh Helius check)
  await processPureReentry(positions);
}

// ─── HOURLY SUMMARY ───────────────────────────────────────────────────────────
// Build a per-tier breakdown string from daily stats doc
// Returns lines like: 🥇 BB  +$12.34  5T 80%W  or  🔴 SC  -$2.10  3T 33%W
function buildTierBreakdown(stats) {
  const tiers = [
    { key: 'bb', label: 'Bottom Bounce' },
    { key: 'am', label: 'Act. Momentum' },
    { key: 'sc', label: 'Surge Catch'   },
    { key: 'or', label: 'Open Range'    },
    { key: 'ps', label: 'Pump Spec'     },
  ];
  const rows = tiers
    .map(t => {
      const pnl    = stats[`${t.key}_pnl`]    || 0;
      const trades = stats[`${t.key}_trades`] || 0;
      const wins   = stats[`${t.key}_wins`]   || 0;
      return { label: t.label, pnl, trades, wins };
    })
    .filter(r => r.trades > 0)
    .sort((a, b) => b.pnl - a.pnl);

  if (rows.length === 0) return '  (no trades yet)';

  return rows.map((r, i) => {
    const wr   = r.trades > 0 ? Math.round(r.wins / r.trades * 100) : 0;
    const sign = r.pnl >= 0 ? '+' : '';
    const icon = i === 0 && r.pnl > 0 ? '🥇' : r.pnl >= 0 ? '✅' : '🔴';
    return `  ${icon} ${r.label.padEnd(14)} ${sign}$${r.pnl.toFixed(2)}  ${r.trades}T  ${wr}%W`;
  }).join('\n');
}

async function sendHourlySummary() {
  // ── Capture and reset hourly stats FIRST ──────────────────────────────────
  const h          = { ..._hourlyStats };       // snapshot of the just-ended hour
  const hStartTime = _hourlyStatsStart;
  _hourlyStats      = _HOURLY_ZERO();           // reset for next hour
  _hourlyStatsStart = Date.now();

  // ── Today's cumulative data ────────────────────────────────────────────────
  const stats     = await getDailyStats();
  const positions = await getOpenPositions();
  const slotCount = {};
  STRATEGIES.forEach(s => slotCount[s.id] = 0);
  positions.forEach(p => { if (p.strategyId != null) slotCount[p.strategyId]++; });

  const grossProfit = stats.grossProfit    || 0;
  const grossLoss   = stats.grossLoss      || 0;
  const fees        = stats.dailyFees      || 0;
  const netRevenue  = grossProfit - grossLoss - fees;
  const capital     = stats.capitalDeployed || 0;
  const winRate     = stats.trades > 0 ? ((stats.wins / stats.trades) * 100).toFixed(0) : '—';

  // ── Time labels (UTC = Ghana time) ─────────────────────────────────────────
  const now         = new Date();
  const dateStr     = now.toISOString().slice(0, 10);  // e.g. "Dec 1" formatted below
  const months      = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const dateLabel   = `${months[now.getUTCMonth()]} ${now.getUTCDate()}`;
  const nowHH       = String(now.getUTCHours()).padStart(2,'0');
  const nowMM       = String(now.getUTCMinutes()).padStart(2,'0');
  const hStartDate  = new Date(hStartTime);
  const hStartHH    = String(hStartDate.getUTCHours()).padStart(2,'0');
  const hStartMM    = String(hStartDate.getUTCMinutes()).padStart(2,'0');
  const hourWindow  = `${hStartHH}:${hStartMM}–${nowHH}:${nowMM}`;

  // ── Today's tier breakdown ─────────────────────────────────────────────────
  const todayTier  = buildTierBreakdown(stats);

  // ── Last-hour tier breakdown (from in-memory snapshot) ────────────────────
  const hourTierRows = [
    { key: 'bb', label: 'Bottom Bounce' },
    { key: 'am', label: 'Act. Momentum' },
    { key: 'sc', label: 'Surge Catch'   },
    { key: 'or', label: 'Open Range'    },
    { key: 'ps', label: 'Pump Spec'     },
  ]
    .map(t => ({ label: t.label, pnl: h[`${t.key}_pnl`] || 0, trades: h[`${t.key}_trades`] || 0, wins: h[`${t.key}_wins`] || 0 }))
    .filter(r => r.trades > 0)
    .sort((a, b) => b.pnl - a.pnl);

  const hourTier = hourTierRows.length > 0
    ? hourTierRows.map((r, i) => {
        const wr   = r.trades > 0 ? Math.round(r.wins / r.trades * 100) : 0;
        const sign = r.pnl >= 0 ? '+' : '';
        const icon = i === 0 && r.pnl > 0 ? '🥇' : r.pnl >= 0 ? '✅' : '🔴';
        return `  ${icon} ${r.label.padEnd(14)} ${sign}$${r.pnl.toFixed(2)}  ${r.trades}T  ${wr}%W`;
      }).join('\n')
    : '  (no closes this hour)';

  // ── Last-hour summary line ─────────────────────────────────────────────────
  const hNet     = h.grossProfit - h.grossLoss - h.fees;
  const hWinRate = h.trades > 0 ? Math.round(h.wins / h.trades * 100) : null;
  const hWinLine = h.trades > 0
    ? `📈 Win rate: ${hWinRate}% (${h.wins}W/${h.losses}L) · ${h.trades} trades`
    : `📈 No closes this hour`;

  // ── Slots ──────────────────────────────────────────────────────────────────
  const slotLines = STRATEGIES.map(s => `  ${s.label}: ${slotCount[s.id]}/${s.maxSlots}`).join('\n');

  // ── Diagnostic paper section (last 1h actual closes) ──────────────────────
  let diagSection = '';
  try {
    const oneHourAgo     = Date.now() - 3600000;
    const _allDiagTrades = await getDiagTrades();
    const diagPaperTrades = _allDiagTrades
      .filter(t => (t.tradingMode === 'paper' || !t.tradingMode) && (t.closedAt || 0) >= oneHourAgo);
    if (diagPaperTrades.length > 0) {
      const dWins   = diagPaperTrades.filter(t => t.pnl > 0).length;
      const dLosses = diagPaperTrades.filter(t => t.pnl <= 0).length;
      const dPnl    = diagPaperTrades.reduce((s, t) => s + (t.pnl || 0), 0);
      const dWR     = Math.round(dWins / diagPaperTrades.length * 100);
      const dSign   = dPnl >= 0 ? '+' : '';
      const openDiag = positions.filter(p => p.tradingMode !== 'real').length;
      diagSection =
        `\n─────────────────────\n` +
        `📋 *PAPER TRADES (last 1h)*\n` +
        `Closed: ${diagPaperTrades.length} trades · Open: ${openDiag}\n` +
        `P&L: ${dSign}$${dPnl.toFixed(2)} · Win rate: ${dWR}% (${dWins}W/${dLosses}L)`;
    } else {
      const openDiag = positions.filter(p => p.tradingMode !== 'real').length;
      if (openDiag > 0) {
        diagSection = `\n─────────────────────\n📋 *PAPER TRADES* — ${openDiag} open, no closes this hour`;
      }
    }
  } catch (e) {
    console.warn('[HOURLY] diag section error:', e.message);
  }

  await sendTelegram(
    `📊 *MEMESCAN — HOURLY*\n` +
    `📅 ${dateLabel} · ${nowHH}:${nowMM} UTC\n\n` +

    `━━ *TODAY (since 00:00)* ━━\n` +
    `✅ Gross profit:  +$${grossProfit.toFixed(2)}\n` +
    `❌ Gross loss:    -$${grossLoss.toFixed(2)}\n` +
    `💸 Fees paid:     -$${fees.toFixed(2)}\n` +
    `─────────────────────\n` +
    `🏆 Net today:   ${netRevenue>=0?'+':''}$${netRevenue.toFixed(2)}\n` +
    `📈 Win rate: ${winRate}% (${stats.wins}W/${stats.losses||0}L)\n` +
    `💼 Capital used: $${capital.toFixed(2)}\n` +
    `🔓 Positions: ${positions.length}/${MAX_POSITIONS}\n\n` +
    `*Tier P&L (today):*\n${todayTier}\n\n` +

    `━━ *LAST HOUR (${hourWindow})* ━━\n` +
    `✅ Profit:  +$${h.grossProfit.toFixed(2)}\n` +
    `❌ Loss:    -$${h.grossLoss.toFixed(2)}\n` +
    `💸 Fees:    -$${h.fees.toFixed(2)}\n` +
    `─────────────────────\n` +
    `🏆 Net hour: ${hNet>=0?'+':''}$${hNet.toFixed(2)}\n` +
    `${hWinLine}\n\n` +
    `*Tier (last hour):*\n${hourTier}\n\n` +

    `*Slots:*\n${slotLines}` +
    diagSection
  );
}

// ─── MAIN LOOP ────────────────────────────────────────────────────────────────
async function main() {
  console.log('[BOT] MemeScan PRO — 4-Strategy Bot starting...');
  // Log env var presence (not values) so Fly.io logs show what's configured
  // Mask TELEGRAM_CHAT: show first 3 + last 3 chars so we can spot whitespace issues
  // without exposing the full ID in logs (it's not a secret but good hygiene)
  const chatMask = TELEGRAM_CHAT.length >= 6
    ? TELEGRAM_CHAT.slice(0, 3) + '…' + TELEGRAM_CHAT.slice(-3) + ` (${TELEGRAM_CHAT.length} chars)`
    : `"${TELEGRAM_CHAT}" (${TELEGRAM_CHAT.length} chars)`;
  console.log('[BOT] Env check:',
    'TELEGRAM_TOKEN=' + (TELEGRAM_TOKEN ? '✓' : '✗ MISSING'),
    'TELEGRAM_CHAT='  + (TELEGRAM_CHAT  ? chatMask : '✗ MISSING'),
    'FIREBASE_PROJECT=' + (process.env.FIREBASE_PROJECT_ID ? '✓' : '✗ MISSING'),
    'FIREBASE_EMAIL='   + (process.env.FIREBASE_CLIENT_EMAIL ? '✓' : '✗ MISSING'),
    'FIREBASE_KEY='     + (process.env.FIREBASE_PRIVATE_KEY ? '✓' : '✗ MISSING'),
  );

  // Skip all queued Telegram messages so old /start /help etc. don't replay
  await drainTelegramQueue();

  // First thing: announce we're alive (before any Firestore calls)
  await sendTelegram(`🟡 *BOT STARTING...* Firebase: ${firebaseError ? '❌ ' + firebaseError : '✅ connected'}`);

  if (firebaseError) {
    await sendTelegram(`🔴 *FIREBASE ERROR — bot cannot trade*\n\`${firebaseError}\`\n\nFix secrets then restart.`);
    // Keep process alive so Fly.io doesn't roll back — poll Telegram every 30s
    setInterval(() => pollTelegramCommands().catch(() => {}), 30000);
    return; // exits main() but setInterval keeps Node.js alive
  }

  let startCfg, startMode, wallets;
  try {
    startCfg  = await getTradingConfig();
    startMode = (startCfg.tradingMode || 'paper').toUpperCase();
    wallets   = await getWallets();
  } catch(e) {
    await sendTelegram(`🔴 *FIRESTORE ERROR*\n\`${e.message}\`\n\nBot cannot start — check Firebase project permissions.`);
    // Keep process alive so Fly.io doesn't roll back — poll Telegram every 30s
    setInterval(() => pollTelegramCommands().catch(() => {}), 30000);
    return; // exits main() but setInterval keeps Node.js alive
  }

  // ── Restore persisted bypass flags (Nov-12) ────────────────────────────────
  // Flags are now saved to Firestore so they survive restarts.
  globalGatesBypass     = startCfg.gatesOpen ?? false;
  tierGateBypass        = startCfg.tierGateOpen ?? false; // default false = tier gate ON
  lpLockBypass          = !!startCfg.lpOpen;
  strategyFiltersActive = !(startCfg.stratsSkipped ?? true); // Nov-19: default OFF — only age/mcap guards active
  autoEntryPaused          = !!startCfg.autoEntryPaused;
  slTrailMode              = startCfg.slTrailMode || '30';
  if (typeof startCfg.newScoreEnabled === 'boolean') newScoreEnabled = startCfg.newScoreEnabled; // Dec-12: default ON
  if (typeof startCfg.pureModeEnabled === 'boolean') pureModeEnabled = startCfg.pureModeEnabled;   // Dec-14: default ON
  diagnosticMode           = false; // Dec-1: permanently disabled — paper mode IS the diagnostic
  diagnosticReal           = false;
  diagnosticTradeCount     = startCfg.diagTradeCount || 0;
  lastAnnouncedPeriodKey   = startCfg.currentPeriod?.key || null; // don't re-announce on restart
  if (startCfg.sessionFilters) sessionFilters = { ...sessionFilters, ...startCfg.sessionFilters };

  // ── Restore trend-confirmed addresses + enteredToday from today's history ───
  // trendConfirmedAddrs: coins that exited today are eligible for auto re-entry in manual mode.
  // enteredToday: prevents re-entering coins already traded today after a restart.
  //   Without this, a coin that was entered and hit SL before a restart would not
  //   appear in enteredToday (cleared by restart) and could be immediately re-entered.
  try {
    const todayStart = new Date(); todayStart.setUTCHours(0, 0, 0, 0);
    const { history } = await getCollections();
    const todaySnap  = await db.collection(history).where('closedAt', '>=', todayStart.getTime()).get();
    todaySnap.docs.forEach(d => {
      const data = d.data();
      const addr = (data.address || '').toLowerCase();
      if (!addr) return;
      trendConfirmedAddrs.add(addr);    // eligible for partial-auto re-entry
      // Only block full re-entry for loss exits (SL/FLOOR) — TP exits may legitimately re-enter
      if (data.exitReason && (data.exitReason.includes('SL') || data.exitReason.includes('FLOOR'))) {
        enteredToday.add(addr);
      }
    });
    if (trendConfirmedAddrs.size > 0)
      console.log(`[BOT] Restored ${trendConfirmedAddrs.size} trend-confirmed addr(s), ${enteredToday.size} SL-blocked addr(s) from today's history`);
  } catch(e) {
    console.warn('[BOT] Could not restore today\'s history:', e.message);
  }

  await loadHistoryFromFirestore();                      // Dec-15: candle history from before the restart
  await loadPureState();                                 // Dec-15: re-entry watch list, loss streaks, suspended coins
  await trendLoad();                                     // Dec-23: trend gate state
  setInterval(() => { trendSave().catch(() => {}); }, 300000);
  setInterval(() => { trendPrefetchTick().catch(() => {}); }, 2500);
  await noAdoptLoad();                                   // Dec-23: no-adopt list
  await mslLoad();                                       // Dec-23: manual trailing stops
  await floorLoad();                                     // Dec-24: standing trailing floor
  await guardLoad();                                     // Dec-25: wallet guard (paper mode)
  setInterval(() => { guardScan().catch(() => {}); }, 5000);
  stopLoopStart();                                       // Dec-27: one shared 0.5 s price loop for /sl, the floor and the guard
  await lockLoad();                                      // Dec-20: profit-lock settings
  await calibLoad();                                     // Dec-17: calibration engine state + calibrated floors
  setInterval(() => { try { calibDayCheck(); } catch (_e) {} calibSave().catch(() => {}); }, 300_000);
  setInterval(() => { saveHistoryToFirestore('timer').catch(() => {}); }, PH_SAVE_MS);
  setInterval(() => { savePureState('timer').catch(() => {}); }, 60_000);

  if (globalGatesBypass || lpLockBypass || !strategyFiltersActive) {
    const active = [
      globalGatesBypass      ? '⚠️ Global gates: BYPASSED' : null,
      lpLockBypass           ? '⚠️ LP/RugCheck: BYPASSED'  : null,
      !strategyFiltersActive ? '⚠️ Strategy filters: OFF'  : null,
    ].filter(Boolean).join('\n');
    await sendTelegram(`⚠️ *OPEN MODE ACTIVE* (restored from last session)\n\n${active}\n\nSend /openmode to restore all filters, or /status to confirm.`);
  }
  const walletLine = wallets.length
    ? `👛 ${wallets.length} wallet(s): ${wallets.map(w => w.chain).join(', ')}`
    : `👛 No wallets configured (/wallets to set up)`;

  const slotLines = STRATEGIES.map(s => `${s.label}: ${s.maxSlots} slot${s.maxSlots !== 1 ? 's' : ''}`).join('\n');

  await sendTelegram(
    `✅ *MemeScan PRO — 4-STRATEGY BOT LIVE*\n\n` +
    `${slotLines}\n\n` +
    `💰 Sizing: pure trades ${PURE.SIZE.MIN_PCT}–${PURE.SIZE.MAX_PCT}% of liquidity (no cap) · other entries liq × 1% (max $${POSITION_SIZE}) · 🛑 Daily limit: 30%\n` +
    `🎛 Mode: *${startMode}*\n` +
    `🧪 Pure mode: *${pureModeEnabled ? 'ON' : 'OFF'}* (/purenew)\n` +
    `🧮 Scoring: *${newScoreEnabled ? `NEW TA≥${NS_TA_ENTRY_MIN} · EPS stage≤${NS_EPS_ENTRY_MAX_STAGE}` : 'OLD'}* (/newta)\n` +
    `${walletLine}\n` +
    `⏱ Scanning every 15 seconds\n\n` +
    `_/help for all commands_`
  );

  let lastHourly = Date.now();

  setInterval(async () => {
    try { await monitorPositions(); }
    catch(e) { console.error('[MONITOR]', e.message); }
  }, PRICE_CHECK);

  await sleep(7500);

  // Fast queue loop — checks for manual entries every 5 s so dashboard Add Now
  // is processed almost immediately without waiting for the full 15 s scan cycle.
  setInterval(async () => {
    try { await processManualQueue(); }
    catch(e) { console.error('[QUEUE]', e.message); }
  }, 5000);

  setInterval(async () => {
    try {
      scanCount++;
      await scanForEntries();
      if (scanCount % 4 === 0) console.log(`[BOT] Scan #${scanCount}`);
    } catch(e) { console.error('[SCANNER]', e.message); }
  }, SCAN_INTERVAL);

  setInterval(async () => {
    if (Date.now() - lastHourly >= 3600000) {
      lastHourly = Date.now();
      try { await sendHourlySummary(); } catch(e) {}
    }
  }, 60000);

  // Poll for /restart and /status Telegram commands every 30 s
  setInterval(async () => {
    try { await pollTelegramCommands(); } catch(e) {}
  }, 30000);
}

main().catch(e => {
  console.error('[FATAL] Uncaught error in main():', e);
  // Do NOT call process.exit — keep process alive so Fly.io doesn't roll back
  // Try to send Telegram alert, then keep polling
  sendTelegram(`🔴 *BOT FATAL ERROR*\n\`${e.message}\`\n\nProcess staying alive — restart manually if needed.`)
    .catch(() => {});
  setInterval(() => {}, 60000); // keepalive — prevents Node.js from exiting
  // Dec-11: write any buffered position fields before the process stops (Fly sends SIGINT/SIGTERM on deploy)
  for (const _sig of ['SIGTERM', 'SIGINT']) {
    process.on(_sig, () => { flushAllPosWrites().catch(() => {}).finally(() => process.exit(0)); setTimeout(() => process.exit(0), 4000).unref(); });
  }
});

// Dec-15: Fly sends SIGTERM on every deploy. Save candle history and buffered position writes first (the old handler only existed inside the fatal-error path).
let _shuttingDown = false;
for (const _sig of ['SIGTERM', 'SIGINT']) {
  process.on(_sig, () => {
    if (_shuttingDown) return; _shuttingDown = true;
    Promise.allSettled([saveHistoryToFirestore('shutdown'), savePureState('shutdown'), calibSave(), flushAllPosWrites()]).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 4500).unref();
  });
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────
function fmtPrice(p) {
  if (!p || isNaN(p)) return '—';
  if (p < 0.000001) return p.toExponential(3);
  if (p < 0.01)     return p.toPrecision(4);
  return p.toFixed(4);
}

// Trade result summary: "💵 Entered $100.00 → Returned $102.40 (+$2.40, +2.4%)"
// Used in every final-close notification so the user can see at a glance
// what they put in and what came back (or didn't).
function fmtTradeResult(size, totalPnl) {
  const returned = size + totalPnl;
  const pct      = size > 0 ? (totalPnl / size * 100) : 0;
  const sign     = totalPnl >= 0 ? '+' : '';
  return `💵 Entered $${size.toFixed(2)} → Returned $${returned.toFixed(2)} (${sign}$${totalPnl.toFixed(2)}, ${sign}${pct.toFixed(1)}%)`;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** Send a Telegram message, splitting into ≤3900-char chunks if it exceeds the API limit. */
async function sendTelegramLong(text) {
  const MAX = 3900;
  if (!text || text.length <= MAX) { await sendTelegram(text); return; }
  const lines = text.split('\n');
  let chunk   = '';
  for (const line of lines) {
    const next = chunk ? chunk + '\n' + line : line;
    if (next.length > MAX) {
      if (chunk) { await sendTelegram(chunk); await sleep(600); }
      chunk = line;
    } else {
      chunk = next;
    }
  }
  if (chunk) await sendTelegram(chunk);
}

async function deleteTelegramMessage(chatId, messageId) {
  if (!TELEGRAM_TOKEN || !chatId || !messageId) return;
  const body = JSON.stringify({ chat_id: chatId, message_id: messageId });
  return new Promise(resolve => {
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_TOKEN}/deleteMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 10000,
    }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
    });
    req.on('error', e => { console.error('[TG-DEL]', e.message); resolve(null); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body); req.end();
  });
}

async function sendTelegram(text, _plain = false) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT) return;
  const payload = { chat_id: TELEGRAM_CHAT, text, disable_web_page_preview: true };
  if (!_plain) payload.parse_mode = 'Markdown';
  const body = JSON.stringify(payload);
  const out = await new Promise(resolve => {
    const req = https.request({
      hostname:'api.telegram.org',
      path:`/bot${TELEGRAM_TOKEN}/sendMessage`,
      method:'POST',
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
      timeout:10000,
    }, res => {
      let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(d));
    });
    req.on('error', e => { console.error('[TG]',e.message); resolve(null); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body); req.end();
  });
  // Dec-14: Markdown parse failure used to drop the message silently — resend as plain text instead
  if (!_plain && typeof out === 'string' && out.includes("can't parse entities")) {
    console.log('[TG] Markdown parse error — resending as plain text');
    return sendTelegram(text, true);
  }
  return out;
}

async function sendTelegramWithButtons(text, inlineKeyboard) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT) return;
  const body = JSON.stringify({
    chat_id: TELEGRAM_CHAT, text,
    parse_mode: 'Markdown', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
  return new Promise(resolve => {
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_TOKEN}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 10000,
    }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
    });
    req.on('error', e => { console.error('[TG]', e.message); resolve(null); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body); req.end();
  });
}

async function answerCallbackQuery(callbackQueryId, text = '') {
  if (!TELEGRAM_TOKEN) return;
  const body = JSON.stringify({ callback_query_id: callbackQueryId, text });
  return new Promise(resolve => {
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_TOKEN}/answerCallbackQuery`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 5000,
    }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
    });
    req.on('error', e => { console.error('[TG-CBQ]', e.message); resolve(null); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body); req.end();
  });
}

function httpGet(hostname, path, extraHeaders = {}) {
  return new Promise(resolve => {
    const req = https.request({
      hostname, path, method:'GET', timeout:10000,
      headers:{'Accept':'application/json','User-Agent':'Mozilla/5.0', ...extraHeaders},
    }, res => {
      let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve({status:res.statusCode,body:d}));
    });
    req.on('error', (e) => { console.error(`[HTTP] Network error → ${hostname}: ${e.message}`); resolve({status:500,body:'{}'}); });
    req.on('timeout', () => { req.destroy(); console.error(`[HTTP] Timeout → ${hostname}`); resolve({status:504,body:'{}'}); });
    req.end();
  });
}
