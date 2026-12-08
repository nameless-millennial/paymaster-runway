import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCOUNT_DEPLOYED,
  DEPOSITED,
  USER_OP_EVENT,
  alertFor,
  costStats,
  decodeDeposits,
  decodeOps,
  peakHour,
  runway,
  topicFor,
} from "./lib.mjs";

const PM = "0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0";
const OTHER = "0x1111111111111111111111111111111111111111";
const word = (n) => BigInt(n).toString(16).padStart(64, "0");

function opLog({ hash, paymaster = PM, cost, gas = 200000, success = 1, block = 1000 }) {
  return {
    blockNumber: "0x" + block.toString(16),
    topics: [USER_OP_EVENT, hash, topicFor("0x2222222222222222222222222222222222222222"), topicFor(paymaster)],
    data: "0x" + word(0) + word(success) + word(cost) + word(gas),
  };
}

test("decodeOps keeps only this paymaster and marks first sends", () => {
  const logs = [
    opLog({ hash: "0xaa", cost: 359n * 10n ** 12n }),
    { blockNumber: "0x3e8", topics: [ACCOUNT_DEPLOYED, "0xaa"], data: "0x" },
    opLog({ hash: "0xbb", cost: 200n * 10n ** 12n }),
    opLog({ hash: "0xcc", cost: 999n, paymaster: OTHER }),
  ];
  const ops = decodeOps(logs, PM);
  assert.equal(ops.length, 2);
  assert.equal(ops[0].firstSend, true);
  assert.equal(ops[1].firstSend, false);
  assert.equal(ops[0].cost, 359n * 10n ** 12n);
  assert.equal(ops[0].success, true);
});

test("decodeDeposits reads refills for this paymaster", () => {
  const logs = [
    { blockNumber: "0x10", topics: [DEPOSITED, topicFor(PM)], data: "0x" + word(5n * 10n ** 18n), transactionHash: "0x01" },
    { blockNumber: "0x11", topics: [DEPOSITED, topicFor(OTHER)], data: "0x" + word(1), transactionHash: "0x02" },
  ];
  const d = decodeDeposits(logs, PM);
  assert.equal(d.length, 1);
  assert.equal(d[0].total, 5n * 10n ** 18n);
});

test("costStats returns mean, median and p95", () => {
  const ops = [1n, 2n, 3n, 4n, 100n].map((cost) => ({ cost }));
  const s = costStats(ops);
  assert.equal(s.count, 5);
  assert.equal(s.total, 110n);
  assert.equal(s.mean, 22n);
  assert.equal(s.median, 3n);
  assert.equal(s.p95, 100n);
});

test("runway: 1 RUSD a day against a 10 RUSD deposit", () => {
  const half = 5n * 10n ** 17n;
  const ops = [
    { block: 1000, cost: half, success: true, firstSend: true },
    { block: 2000, cost: half, success: true, firstSend: false },
  ];
  const r = runway({
    ops,
    deposit: 10n * 10n ** 18n,
    windowMs: 86_400_000,
    lowThreshold: 10n ** 18n,
    assumedCostPerOp: 2n * 10n ** 14n,
  });
  assert.equal(r.burnPerDay, 1);
  assert.equal(r.daysLeft, 10);
  assert.equal(r.daysUntilWarning, 9);
  assert.equal(r.warningLeadDays, 1);
  assert.equal(r.opsLeft.atAssumedCost, 50000);
  assert.equal(r.opsLeft.atObservedMean, 20);
  assert.equal(r.costs.firstSend.count, 1);
});

test("runway: no activity means no estimate, not a divide by zero", () => {
  const r = runway({
    ops: [],
    deposit: 10n ** 18n,
    windowMs: 86_400_000,
    lowThreshold: 10n ** 18n,
    assumedCostPerOp: 2n * 10n ** 14n,
  });
  assert.equal(r.daysLeft, Infinity);
  assert.equal(r.opsInWindow, 0);
  assert.equal(r.costs.all, null);
});

test("peakHour finds the busiest clock hour by spend", () => {
  const H = 3_600_000;
  const ops = [
    { block: 10 * H + 5, cost: 1n },
    { block: 11 * H + 1, cost: 5n },
    { block: 11 * H + 9, cost: 5n },
    { block: 12 * H + 2, cost: 3n },
  ];
  const p = peakHour(ops);
  assert.equal(p.start, 11 * H);
  assert.equal(p.ops, 2);
  assert.equal(p.spent, 10n);
  assert.equal(peakHour([]), null);
});

test("runway at a given peak: 2 RUSD an hour against 90 RUSD", () => {
  const r = runway({
    ops: [],
    deposit: 90n * 10n ** 18n,
    windowMs: 86_400_000,
    lowThreshold: 10n ** 18n,
    assumedCostPerOp: 2n * 10n ** 14n,
    peakRusdPerHour: 2,
  });
  assert.equal(r.atPeak.hoursLeft, 45);
  assert.equal(r.atPeak.warningLeadMinutes, 30);
  assert.equal(r.atPeak.source, "given");
});

test("alertFor steps: 7 days, 48 hours, 24 hours", () => {
  const at = (lastHourRusd) => alertFor({ depositRusd: 100, lastHourRusd, avgHourRusd: lastHourRusd }).level;
  assert.equal(at(0), "ok");
  assert.equal(at(0.5), "ok"); // 200 hours left
  assert.equal(at(1), "warn-7d"); // 100 hours
  assert.equal(at(2.5), "warn-48h"); // 40 hours
  assert.equal(at(5), "call"); // 20 hours
});

test("alertFor flags a 10x jump over the window average", () => {
  assert.equal(alertFor({ depositRusd: 100, lastHourRusd: 0.1, avgHourRusd: 0.01 }).jump, true);
  assert.equal(alertFor({ depositRusd: 100, lastHourRusd: 0.05, avgHourRusd: 0.01 }).jump, false);
  assert.equal(alertFor({ depositRusd: 100, lastHourRusd: 0, avgHourRusd: 0 }).jump, false);
});

test("runway reads the last hour from nowMs: Nov 29 style burst warns at 48 hours", () => {
  const H = 3_600_000;
  const now = 100 * H;
  const ops = [{ block: now - 1000, cost: 215n * 10n ** 16n, success: true, firstSend: false }];
  const r = runway({
    ops,
    deposit: 9157n * 10n ** 16n,
    windowMs: 24 * H,
    lowThreshold: 10n ** 18n,
    assumedCostPerOp: 2n * 10n ** 14n,
    nowMs: now,
  });
  assert.equal(r.alert.level, "warn-48h");
  assert.equal(r.alert.jump, true);
});
