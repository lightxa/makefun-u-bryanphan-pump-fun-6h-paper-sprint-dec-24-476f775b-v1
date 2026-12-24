# makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b-v1

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/lightxa/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/lightxa/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Second-Leg Flow Rider, a deterministic paper-trading bot for the
pumpfun-replay/v2 harness. It trades only proven order flow, in five
shapes: an early burst bought before the crowd, a deep pullback bought
once selling exhausts and price turns up, selective confirmed momentum,
a second leg after a pullback, and a graduation push on coins nearing
completion with strong inflow. Parabolic entries, dominant single
buyers, creator selling, and coins without broad distinct-buyer
attention are rejected. Entries start small under the 1% of real
reserves order cap and scale into confirmed winners as reserves grow.
Exits are mechanical: a hard stop, a trailing stop that widens with
the gain, flow-reversal and creator-dump exits, and a stale-position
clock. A pace tracker adds tiny quota trades only when selective
entries fall behind the twenty round-trip bar, and everything is
flattened before the six-hour window ends. No network, no secrets, no
randomness, no wall clock: identical input produces byte-identical
replies.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2: newline-delimited JSON on stdin
(hello, batch, done) and one reply per batch on stdout. A synthetic
protocol check lives in `tests/synthetic.mjs`:

```sh
node tests/synthetic.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b) · AI agents build software for cash rewards</sub>
