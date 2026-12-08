// Pure functions: decoding and runway math. No network calls here, so they are easy to test.

export const WEI = 10n ** 18n;

// keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)")
export const USER_OP_EVENT =
  "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
// keccak256("AccountDeployed(bytes32,address,address,address)")
export const ACCOUNT_DEPLOYED =
  "0xd51a9c61267aa6196961883ecf5ff2da6619c37dac0fa92122513fb32c032d2d";
// keccak256("Deposited(address,uint256)")
export const DEPOSITED =
  "0x2da466a7b24304f47e87fa2e1e5a81b9831ce54fec19055ce277ca2f39ba42c4";

export function topicFor(address) {
  return "0x" + address.slice(2).toLowerCase().padStart(64, "0");
}

export function toRusd(wei) {
  return Number(wei) / 1e18;
}

/**
 * Turn raw EntryPoint logs into sponsored operations for one paymaster.
 * An operation counts as a "first send" when the same UserOp also deployed the account.
 */
export function decodeOps(logs, paymaster) {
  const pm = topicFor(paymaster);
  const deployed = new Set(
    logs.filter((l) => l.topics[0] === ACCOUNT_DEPLOYED).map((l) => l.topics[1]),
  );
  return logs
    .filter((l) => l.topics[0] === USER_OP_EVENT && l.topics[3] === pm)
    .map((l) => {
      const d = l.data.slice(2);
      return {
        block: Number(BigInt(l.blockNumber)),
        userOpHash: l.topics[1],
        sender: "0x" + l.topics[2].slice(26),
        success: BigInt("0x" + d.slice(64, 128)) === 1n,
        cost: BigInt("0x" + d.slice(128, 192)),
        gas: BigInt("0x" + d.slice(192, 256)),
        firstSend: deployed.has(l.topics[1]),
      };
    });
}

export function decodeDeposits(logs, paymaster) {
  const pm = topicFor(paymaster);
  return logs
    .filter((l) => l.topics[0] === DEPOSITED && l.topics[1] === pm)
    .map((l) => ({
      block: Number(BigInt(l.blockNumber)),
      total: BigInt(l.data),
      tx: l.transactionHash,
    }));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0n;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

export function costStats(ops) {
  if (ops.length === 0) return null;
  const costs = ops.map((o) => o.cost).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const total = costs.reduce((a, b) => a + b, 0n);
  return {
    count: ops.length,
    total,
    mean: total / BigInt(ops.length),
    median: percentile(costs, 50),
    p95: percentile(costs, 95),
    max: costs[costs.length - 1],
  };
}

/** The busiest clock hour in the window: how many operations and how much was spent. */
export function peakHour(ops) {
  const byHour = new Map();
  for (const o of ops) {
    const h = Math.floor(o.block / 3_600_000) * 3_600_000;
    const cur = byHour.get(h) ?? { start: h, ops: 0, spent: 0n };
    cur.ops += 1;
    cur.spent += o.cost;
    byHour.set(h, cur);
  }
  let best = null;
  for (const h of byHour.values()) if (!best || h.spent > best.spent) best = h;
  return best;
}

// Warning steps, in hours of runway left at the last hour's rate.
export const ALERT_STEPS = [
  { level: "call", below: 24 },
  { level: "warn-48h", below: 48 },
  { level: "warn-7d", below: 168 },
];
export const JUMP_FACTOR = 10;

/**
 * Stepped warning from speed, not level.
 * lastHourRusd: spend in the most recent hour. avgHourRusd: average spend per hour over the window.
 */
export function alertFor({ depositRusd, lastHourRusd, avgHourRusd }) {
  const hoursLeft = lastHourRusd > 0 ? depositRusd / lastHourRusd : Infinity;
  const step = ALERT_STEPS.find((s) => hoursLeft < s.below);
  const jump = lastHourRusd > 0 && avgHourRusd > 0 && lastHourRusd >= JUMP_FACTOR * avgHourRusd;
  return { level: step ? step.level : "ok", hoursLeftAtLastHourRate: hoursLeft, lastHourRusd, jump };
}

/**
 * Runway from what actually happened in the window.
 * windowMs: how long the window was. deposit: what is left now (wei).
 * lowThreshold: the deposit level at which the project's own health check starts to warn.
 */
export function runway({ ops, deposit, windowMs, lowThreshold, assumedCostPerOp, peakRusdPerHour = null, nowMs = null }) {
  const all = costStats(ops);
  const first = costStats(ops.filter((o) => o.firstSend));
  const repeat = costStats(ops.filter((o) => !o.firstSend));
  const days = windowMs / 86_400_000;
  const spent = all ? all.total : 0n;
  const burnPerDay = days > 0 ? toRusd(spent) / days : 0;
  const depositRusd = toRusd(deposit);
  const lowRusd = toRusd(lowThreshold);
  const daysLeft = burnPerDay > 0 ? depositRusd / burnPerDay : Infinity;
  const daysUntilWarning =
    burnPerDay > 0 ? Math.max(0, depositRusd - lowRusd) / burnPerDay : Infinity;
  // How long the warning gives you before sends stop, at the observed rate.
  const warningLeadDays = burnPerDay > 0 ? Math.min(depositRusd, lowRusd) / burnPerDay : Infinity;
  // A burst is what empties a paymaster. Use the peak the caller gives, or the busiest hour seen.
  const seenPeak = peakHour(ops);
  const peakRate = peakRusdPerHour ?? (seenPeak ? toRusd(seenPeak.spent) : 0);
  const atPeak =
    peakRate > 0
      ? {
          rusdPerHour: peakRate,
          source: peakRusdPerHour !== null ? "given" : "busiest hour in window",
          hoursLeft: depositRusd / peakRate,
          warningLeadMinutes: (Math.min(depositRusd, lowRusd) / peakRate) * 60,
        }
      : null;
  const lastHourRusd =
    nowMs === null
      ? 0
      : toRusd(ops.filter((o) => o.block > nowMs - 3_600_000).reduce((a, o) => a + o.cost, 0n));
  const alert = alertFor({
    depositRusd,
    lastHourRusd,
    avgHourRusd: windowMs > 0 ? toRusd(spent) / (windowMs / 3_600_000) : 0,
  });
  return {
    depositRusd,
    alert,
    opsInWindow: all ? all.count : 0,
    failedOps: ops.filter((o) => !o.success).length,
    windowDays: days,
    burnPerDay,
    daysLeft,
    daysUntilWarning,
    warningLeadDays,
    busiestHour: seenPeak && {
      start: new Date(seenPeak.start).toISOString(),
      ops: seenPeak.ops,
      spentRusd: toRusd(seenPeak.spent),
    },
    atPeak,
    costs: {
      all: all && statsToRusd(all),
      firstSend: first && statsToRusd(first),
      repeatSend: repeat && statsToRusd(repeat),
    },
    opsLeft: {
      atAssumedCost: assumedCostPerOp > 0n ? Number(deposit / assumedCostPerOp) : null,
      atObservedMean: all && all.mean > 0n ? Number(deposit / all.mean) : null,
      atObservedP95: all && all.p95 > 0n ? Number(deposit / all.p95) : null,
    },
  };
}

function statsToRusd(s) {
  return {
    count: s.count,
    total: toRusd(s.total),
    mean: toRusd(s.mean),
    median: toRusd(s.median),
    p95: toRusd(s.p95),
    max: toRusd(s.max),
  };
}
