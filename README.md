# paymaster-runway

How long can a shared ERC-4337 paymaster keep sponsoring gas?

A read-only check. It reads the paymaster's deposit and every sponsored operation from the chain, then reports the real cost per operation, the burn rate and the runway. It needs no key and sends no transaction. No dependencies.

Defaults point at the public paymaster behind [Simple](https://github.com/superdupersimple/simple) on Radius.

## Run it

```bash
node runway.mjs
```

```bash
node runway.mjs --hours 72 --peak 2.15
```

Needs Node 20 or later.

| Option | What it does |
| --- | --- |
| `--hours N` | Window to measure. Default 24. |
| `--peak N` | Also show the runway at a known peak, in RUSD per hour. |
| `--json` | Machine-readable output. |
| `--alert` | Exit with code 1 on a warning step or a 10x jump in hourly spend. |
| `--min-days N` | Exit with code 1 if the runway at the observed rate is shorter than N days. |
| `--min-peak-hours N` | Exit with code 1 if the runway at peak is shorter than N hours. |
| `--rpc`, `--paymaster`, `--entry-point` | Point it at another chain or paymaster. |

## Example output

Checked 2026-12-08 at 19:17 UTC.

```
Deposit left          91.5728 RUSD
Sponsored operations  2 (0 failed)
Spent per day         0.0007 RUSD
Runway at this rate   136,121 days

At peak (2.15 RUSD per hour, given)
  Runway              42.6 hours
  Warning to empty    28 minutes

Operations left
  at the project's assumed 0.0002  457,863
  at the observed mean             272,242
  at the observed p95              255,221
```

## Why I built it

Simple's maintainer wrote in [#123](https://github.com/superdupersimple/simple/issues/123) that shared sponsorship is an operational dependency and asked for deposit health and a refill policy. The project accepted it as future work in [#128](https://github.com/superdupersimple/simple/issues/128). I wanted real numbers to size that work, so I measured.

## What I measured

On 2026-12-08, against the Simple paymaster `0xeAe0528eCfa059D96421268dc8FaeC7DcAf5b9F0`.

1. **Quiet days are fine.** Over Nov 30 to Dec 8 (834 sends) the paymaster spent 0.023 RUSD a day. The deposit lasts for years at that rate.
2. **Bursts set the real runway.** On Nov 29 it spent 7.71 RUSD in about 6 hours after it was refilled, and 2.15 RUSD in the busiest hour. At that rate today's deposit lasts about 43 hours.
3. **A warning tied to the level comes late in a burst.** The health check warns below 1 RUSD. At the Nov 29 peak that is 28 minutes before sends stop. A warning tied to speed would have come about 3 days earlier. `--alert` does that check.
4. **A first send costs 1.8x a repeat send.** A repeat send cost 0.000192 RUSD at the median, close to the 0.0002 the health check assumes. A first send, which also deploys the account, cost 0.000359.
5. **So "sends left" runs high.** The health check says 457,863. At the measured mean it is about 380,000. If the traffic is all new wallets it is about 255,000.

## Warning steps

`--alert` looks at the hours left at the last hour's rate and exits with code 1 on any step:

| Step | Hours left at the last hour's rate |
| --- | --- |
| `warn-7d` | under 168 |
| `warn-48h` | under 48 |
| `call` | under 24 |

It also flags a jump when the last hour's spend is 10x the window's hourly average. Run it on a schedule and wire the exit code to whatever tells a person.

## How it works

- Deposit: `EntryPoint.balanceOf(paymaster)`.
- Operations: `UserOperationEvent` logs from the EntryPoint, filtered to this paymaster. `actualGasCost` is what the paymaster paid.
- First send: the same operation also emitted `AccountDeployed`.
- Refills: `Deposited` logs for the paymaster.
- On Radius a block number is a millisecond timestamp and `eth_getLogs` accepts 1,000,000 blocks per call, so the scan walks the window in steps of that size.

## Limits

- It measures the past. A new kind of traffic changes the cost mix.
- Long windows over busy days are slow because the public RPC limits requests.
- The 0.0002 assumed cost and the 1 RUSD warning level are Simple's values on 2026-12-08. They are constants at the top of `runway.mjs`.

## Tests

```bash
node --test
```

## About

An independent look at public chain data. Not affiliated with Simple, Brale or SBC. Corrections welcome in an issue.

By @nameless-millennial. Special guest appearance by Claude. MIT license.
