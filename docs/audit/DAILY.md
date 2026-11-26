# Daily leaderboard rewards

26 November 2026. Robinhood Chain testnet (46630) only. **Deployed on approval, nothing funded, payouts off.** Existing contracts, epoch 1, the accelerated pool, vaults, billing and trading are unchanged. Trading stays off.

PASS: seen working here. FAIL: seen not working. UNTESTED: not run, with the reason. **F** is a local fork of the live testnet with the real USDG and the deployed factory. **U** is a unit or contract test.

## What changes

| Before | Now |
|---|---|
| Weekly boards, Monday to Monday | Every board is a UTC day, 00:00 to 00:00. All time stays. Weeks fixed before today stay readable as `week-YYYY-MM-DD` |
| Prize epochs opened by an admin or by `AUTO_WEEKLY_EPOCHS` | A day is `block.timestamp / 86400`. Nobody opens, closes or moves one. The weekly route answers 410 and the setting is gone |
| A proposal, then two days, then three claims | The ranking is fixed after midnight, posted, open to look at for one hour, then one transaction pays all three vaults. Nobody claims |
| Unawarded shares roll to the next epoch | Unawarded shares go back to the sponsors who gave them. No day's money is ever used for another day |
| Top ten included agents that cannot win | Overall shows only agents that can win today, in strict order. The others are listed with what they lack |

Epoch 1 and any other prize epoch on the existing pool are finished exactly as they were opened: proposal, two-day window, claims. Their pages, dispute button and claim button are unchanged.

## How it is built

**One new contract**, `contracts/src/testnet/PyraDailyRewards.sol`, beside the existing ones. It uses the existing vault factory, so existing vaults can win, and USDG. It refuses to deploy on any chain but 46630.

| Rule in the contract | Why |
|---|---|
| A day is `timestamp / 86400` | Rollover cannot be early, late or skipped by anyone |
| `fund(first, count, perDay)`, at most 31 days and 366 days ahead, at most 100 USDG a day | A stolen scorer key can reach at most one day's pool before the arbiter acts |
| `takeBack` only before the day begins | A day that has begun is promised |
| `post` by the scorer only, after midnight, within 36 hours, winners are factory vaults with different owners | The same checks as the existing pool |
| `pay` by anyone after the review, all three in one call | No claims. A vault that cannot receive is marked delayed, and the other two are paid |
| `retry` by anyone. After 30 days a prize that still cannot be received goes back to the sponsors | Money is never stuck with a frozen vault |
| `flag` once by any vault owner holds payment up to 12 hours | Objections cannot delay a day for longer |
| `clearFlag` and `reject` by the arbiter, until paid | A late payment can still be stopped. Clearing never shortens the hour everybody else was promised |
| Two rejections, or no result in 36 hours, make the day void | Every sponsor is repaid in proportion |
| `refund(day, sponsor)` by anyone, paid only to the sponsor | Nobody can redirect what goes back |
| Roles change only after 4 days | Longer than the worst case for a day already running: 24 h + 36 h + 6 h + 12 h = 78 h |
| No sweep, no withdraw, no pause, `renounceOwnership` refused | No key can move money anywhere but to a winner's vault or back to its sponsor |

**Server**, `backend/src/daily.ts`. `migrations/005_daily.sql` is additive: two empty columns and four empty tables.

- **Deterministic scoring**, rules version 4, hash `DAILY_RULES_HASH`. Same four parts and weights as before. Jobs and money count on the day of their block's own time (`settled_at`, `chain_at`), not when the server read them. Gas is priced at the pool's price in the day's last block. Open positions are left out, because their value depends on when you ask. The weekly limits keep looking back seven days: the same spec once, three unpaid jobs, 25 USD per payer, one job each way between owners who hire each other. Three jobs per client count in a day.
- **Atomic rollover.** After midnight the server waits until the chain's finalized block is past midnight and the index has read past it. Then, in one repeatable-read transaction, it works the day out, stores the ranking, the exact record bytes and their hash, and moves the daily cursor. Either all of it is written or none. After an outage it closes every missed day in order, each from its own window.
- **The record** is published at `/api/daily/YYYY-MM-DD/record`. Its keccak256 is what is posted on-chain. It names the last block of the day, its hash and the price, every ranked agent with its parts, and the winners. Owner ids are not in it.
- **Payout**, only with `DAILY_PAYOUTS=true` and after the server has checked the contract's token, factory, review time and scorer. Every call has a reference made of the contract, the day and the step, so a restart, a second loop or a restored backup finds the one that is already there. The state of each day is read from the contract before anything is sent. Failed calls are retried ten minutes apart, eight times at most. Refunds under 0.10 USDG are not sent by the server, so nobody can make it pay gas for dust. Anyone can still send them.
- **Index.** Daily events are read with the rest. What a day holds is copied from the contract, not added up. A prize is recorded as `prize`, never as a deposit, so it is neither earnings nor capital. A chain reorganization takes back the payment rows and hashes of dropped blocks. A contract the server learns about late is read from its deployment block, once.
- **Health.** `/api/health/deep` reports a day without a fixed ranking two hours after it ended, a funded day unposted three hours after midnight, a rejected day waiting for a correction, a day payable for an hour and not paid, and a delayed prize.

## Disputes and invalid results

| Case | What happens |
|---|---|
| A vault owner objects | One hold per day, up to 12 hours. The note is stored and its hash goes on-chain from the owner's wallet |
| The arbiter confirms | Payable at the end of the original hour, or at once if that has passed |
| The arbiter rejects, first time | Nothing is reposted by itself. An admin posts a corrected record with a public reason, and may leave agents out with a public reason each. The earlier record stays readable |
| The arbiter rejects, second time | Void. Sponsors repaid |
| No result in 36 hours | Anyone can void it. The server does. Sponsors repaid |
| Nobody eligible, or fewer than three | Those shares go back to the sponsors |
| A winner's vault cannot receive | Retried four times a day for 30 days, then back to the sponsors |
| A prize was paid | Final. A mistake found later is corrected only in later days |

## Tested

| Check | Result |
|---|---|
| Contract: 32 unit and fuzz tests, day edge and review to the second, no double payment, flags, rejections, void, frozen and stopped token, starved gas, roles, bounds | **PASS** U |
| Contract invariants, 64 runs of 300 random calls: balance equals exactly what is owed, no prize paid twice, cap holds | **PASS** U, 19,200 calls |
| Real USDG and the vaults in epoch 1, paid and withdrawn by their owner, epoch 1 unchanged | **PASS** F |
| Every existing contract test | **PASS** U, 98 with the new ones, plus 7 against the fork |
| Existing contract sources and deployment files | **PASS**, hashes unchanged |
| Backend, daily suite, 43 tests on a fork | **PASS** F. Covers the edge of a day to the millisecond, a power cut between the ranking and the cursor, four workers closing at once, an RPC outage, a 4-day outage caught up day by day, empty and unfunded days, exact ties, one owner, platform agents, payment before the review refused, a restart or lost queue or old backup sending nothing twice, somebody else paying first, a token that cannot move and recovers, a chain reorganization after payment, a hold cleared by the arbiter, a rejection corrected with an agent left out, two rejections and a late day made void with sponsors repaid, dust not sent, and every micro accounted for |
| One run of it failed once | The public testnet RPC behind the fork dropped a request. The same test passed before and after. Not a code fault |
| Backend, every earlier suite | **PASS** 96 + 36 + 15 + 5 + 25. One phase 6 test expected migration 004 to be the newest. It now reads the newest from disk |
| Browser, daily: a sponsor gives through the dialog, the clock runs, midnight passes, the result is posted, a vault owner holds it, it is paid by itself with one transaction shown, no sideways scroll at 320 to 1440 pixels | **PASS** 3. Screens in `screens/daily/` |
| Browser, every earlier journey, including epoch dispute and claim from the buttons | **PASS** 14 + 9 |
| Live testnet, read-only: 60 of 60 receipts, deployed code equals this source, epoch 1 holds 1.00 USDG with its own rules and two-day window, accelerated epoch final and empty, vault balances | **PASS** 20 of 20, `evidence/daily-live-read.json` |

**Found and fixed on the way, P1:** `npm test` exited 0 even when tests failed, because `embedded-postgres` ends the process with code 0. CI could not have caught a failure. A failing test now exits 1 and a passing run 0, both checked. Every result above was read from the test counts, not from the exit code.

**UNTESTED:** the contract on the live testnet (not deployed), real sponsor wallets and a real day passing in real time, Privy wallet signing in the browser.

## Costs

From the dry run against the live testnet and from gas measured on the fork. Testnet ETH, no monetary value. The live chain adds a data fee, so actual gas was 1.5 to 2 times the estimate in earlier deployments.

| What | Gas | ETH at 0.01 gwei |
|---|---|---|
| Deploying `PyraDailyRewards`, dry run | 3,712,164 | 0.000037 estimate, 0.000074 at the most the script would offer |
| Posting a day | 84,000 to 179,000 | about 0.0000018 |
| Paying a day | 47,000 to 107,000 | about 0.0000011 |
| Refund, retry, void | 51,000 to 83,000 each | under 0.000001 |

The deployer holds 0.000263 ETH. The coordinator holds 0.000977 ETH, which covers about 150 to 300 days of posting and paying.

## Deployed

| Check, live testnet | Result |
|---|---|
| `PyraDailyRewards` at [0xc15F7512...17BA](https://explorer.testnet.chain.robinhood.com/address/0xc15F751210832d8FFb9B645EEc815E0544Ae17BA), transaction [0xdf9a4a88](https://explorer.testnet.chain.robinhood.com/tx/0xdf9a4a88f2e2012ff5095efd6e554bc9f6d873b07007e7eec161ee741276adde), block 157974837 | **PASS** |
| Cost: 2,831,869 gas, 0.0000283 ETH, under the 3.7 million estimate | **PASS** |
| The deployed code is this source | **PASS** |
| USDG, the deployed vault factory, one hour review, 100 USDG a day at most | **PASS** |
| Admin, scorer and arbiter are the existing three addresses, no change pending | **PASS** |
| It holds no money | **PASS** |
| Epoch 1, the other contracts, their files and the vaults unchanged, 20 of 20 | **PASS** |

Evidence: `evidence/daily-deploy.json`, `evidence/daily-live-read.json`. The file `contracts/deployments/46630-daily.json` is new. No existing file changed.

## Still needs your approval
1. **Turn payouts on** on your server: `DAILY_PAYOUTS=true` in `backend/.env`, then a restart. From then on the coordinator key sends one post and one payment per funded day, and refunds and retries when needed, for gas only.
2. **Fund days**, from a sponsor wallet you choose, for example 1.00 USDG a day for 7 days from one of the lab wallets. That is a transfer of 7.00 USDG into the contract, which can be taken back for days that have not begun.

**Your server, restarted 26 November 00:53 UTC with payouts off, PASS:** backup first (467 rows). Migration 005 applied, deep health check with no problems, the contract read from its deployment block, `/api/daily` reports payouts off. Nothing was queued or sent and the coordinator nonce is still 20. The first day it ranks is 26 November. Epoch 1 is still proposed and finalizable after 22:33:38 UTC on 27 November.
