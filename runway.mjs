#!/usr/bin/env node
// paymaster-runway: how long can a shared ERC-4337 paymaster keep sponsoring gas?
// Read-only. It needs no key and sends no transaction.
//
//   node runway.mjs                 last 24 hours
//   node runway.mjs --hours 72      a longer window
//   node runway.mjs --json          machine-readable output
//   node runway.mjs --peak 2.15      also show the runway at a known peak (RUSD per hour)
//   node runway.mjs --min-days 30   exit with code 1 if the runway is shorter than 30 days
//   node runway.mjs --min-peak-hours 24   exit with code 1 if the runway at peak is shorter
//   node runway.mjs --alert         exit with code 1 on any warning step or a 10x jump in hourly spend

import {
  ACCOUNT_DEPLOYED,
  DEPOSITED,
  USER_OP_EVENT,
  decodeDeposits,
  decodeOps,
  runway,
  toRusd,
  topicFor,
} from "./lib.mjs";

// Defaults are the public values from superdupersimple/simple (docs/paymaster-funding.md).
const DEFAULTS = {
  rpc: "https://rpc.radiustech.xyz",
  entryPoint: "0xfA15FF1e8e3a66737fb161e4f9Fa8935daD7B04F",
  paymaster: "0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0",
  hours: 24,
  // On Radius a block number is a millisecond timestamp and eth_getLogs accepts 1,000,000 blocks.
  step: 1_000_000,
  // The project's own numbers: 0.0002 RUSD per operation, warning below 1 RUSD.
  assumedCost: 200_000_000_000_000n,
  lowThreshold: 1_000_000_000_000_000_000n,
};

function parseArgs(argv) {
  const o = { ...DEFAULTS, json: false, minDays: null, peak: null, minPeakHours: null, alert: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--json") o.json = true;
    else if (a === "--hours") o.hours = Number(next());
    else if (a === "--rpc") o.rpc = next();
    else if (a === "--paymaster") o.paymaster = next();
    else if (a === "--entry-point") o.entryPoint = next();
    else if (a === "--min-days") o.minDays = Number(next());
    else if (a === "--alert") o.alert = true;
    else if (a === "--peak") o.peak = Number(next());
    else if (a === "--min-peak-hours") o.minPeakHours = Number(next());
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node runway.mjs [--hours 24] [--peak RUSD_PER_HOUR] [--json] [--alert] [--min-days N] [--min-peak-hours N] [--rpc URL] [--paymaster 0x..] [--entry-point 0x..]",
      );
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  if (!Number.isFinite(o.hours) || o.hours <= 0) {
    console.error("--hours must be a positive number");
    process.exit(2);
  }
  return o;
}

async function rpc(url, method, params) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const body = await res.json();
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    } catch (e) {
      lastError = e;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function main() {
  const o = parseArgs(process.argv);
  const latest = Number(BigInt(await rpc(o.rpc, "eth_blockNumber", [])));
  const windowMs = o.hours * 3_600_000;
  const from = latest - windowMs;

  const deposit = BigInt(
    await rpc(o.rpc, "eth_call", [
      { to: o.entryPoint, data: "0x70a08231" + topicFor(o.paymaster).slice(2) },
      "latest",
    ]),
  );

  const logs = [];
  for (let b = from; b <= latest; b += o.step) {
    const to = Math.min(b + o.step - 1, latest);
    const chunk = await rpc(o.rpc, "eth_getLogs", [
      {
        address: o.entryPoint,
        fromBlock: "0x" + b.toString(16),
        toBlock: "0x" + to.toString(16),
        topics: [[USER_OP_EVENT, ACCOUNT_DEPLOYED, DEPOSITED]],
      },
    ]);
    logs.push(...chunk);
  }

  const ops = decodeOps(logs, o.paymaster);
  const deposits = decodeDeposits(logs, o.paymaster);
  const r = runway({
    ops,
    deposit,
    windowMs,
    lowThreshold: o.lowThreshold,
    assumedCostPerOp: o.assumedCost,
    peakRusdPerHour: o.peak,
    nowMs: latest,
  });
  const out = {
    checkedAt: new Date(latest).toISOString(),
    paymaster: o.paymaster,
    windowHours: o.hours,
    ...r,
    refillsInWindow: deposits.map((d) => ({
      at: new Date(d.block).toISOString(),
      depositAfter: toRusd(d.total),
      tx: d.tx,
    })),
  };

  if (o.json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    print(out);
  }
  if (o.alert && (out.alert.level !== "ok" || out.alert.jump)) process.exit(1);
  if (o.minDays !== null && out.daysLeft < o.minDays) process.exit(1);
  if (o.minPeakHours !== null && out.atPeak && out.atPeak.hoursLeft < o.minPeakHours) process.exit(1);
}

const f = (n, d = 2) =>
  n === Infinity ? "no spend seen" : n.toLocaleString("en-US", { maximumFractionDigits: d });

function print(o) {
  const c = o.costs;
  console.log(`Paymaster ${o.paymaster}`);
  console.log(`Checked   ${o.checkedAt} (last ${o.windowHours} hours)\n`);
  console.log(`Deposit left          ${f(o.depositRusd, 4)} RUSD`);
  console.log(`Sponsored operations  ${o.opsInWindow} (${o.failedOps} failed)`);
  console.log(`Spent per day         ${f(o.burnPerDay, 4)} RUSD`);
  console.log(`Runway at this rate   ${f(o.daysLeft, 0)} days`);
  console.log(`Days until warning    ${f(o.daysUntilWarning, 0)} (warning starts below 1 RUSD)`);
  console.log(`Warning to empty      ${f(o.warningLeadDays, 1)} days\n`);
  const a = o.alert;
  console.log(`Alert                 ${a.level}${a.jump ? " + 10x jump in hourly spend" : ""}`);
  console.log(`  Last hour           ${f(a.lastHourRusd, 4)} RUSD spent, ${f(a.hoursLeftAtLastHourRate, 1)}${a.hoursLeftAtLastHourRate === Infinity ? "" : " hours left at that rate"}\n`);
  if (o.atPeak) {
    console.log(`At peak (${f(o.atPeak.rusdPerHour, 2)} RUSD per hour, ${o.atPeak.source})`);
    console.log(`  Runway              ${f(o.atPeak.hoursLeft, 1)} hours`);
    console.log(`  Warning to empty    ${f(o.atPeak.warningLeadMinutes, 0)} minutes\n`);
  }
  if (c.all) {
    console.log("Cost per operation (RUSD)      count    mean      median    p95");
    for (const [label, s] of [
      ["all", c.all],
      ["first send (deploys account)", c.firstSend],
      ["repeat send", c.repeatSend],
    ]) {
      if (!s) continue;
      console.log(
        `  ${label.padEnd(28)} ${String(s.count).padStart(5)}    ${s.mean.toFixed(6)}  ${s.median.toFixed(6)}  ${s.p95.toFixed(6)}`,
      );
    }
    console.log("");
  }
  console.log("Operations left");
  console.log(`  at the project's assumed 0.0002  ${f(o.opsLeft.atAssumedCost ?? 0, 0)}`);
  if (o.opsLeft.atObservedMean !== null) {
    console.log(`  at the observed mean             ${f(o.opsLeft.atObservedMean, 0)}`);
    console.log(`  at the observed p95              ${f(o.opsLeft.atObservedP95, 0)}`);
  }
  for (const d of o.refillsInWindow) {
    console.log(`\nRefill at ${d.at}: deposit after ${f(d.depositAfter, 4)} RUSD`);
  }
}

main().catch((e) => {
  console.error(`paymaster-runway failed: ${e.message}`);
  process.exit(2);
});
