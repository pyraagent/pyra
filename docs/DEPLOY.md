# Deploying PYRA to testnet

## 1. Contracts

Six testnet-only keys: operator, coordinator and verifier in `backend/.env`, deployer, admin and arbiter in `contracts/.env` with the four `PYRA_` role addresses. Both files are git-ignored. The server never loads the second one. Fund deployer, operator, coordinator and verifier with testnet ETH. Admin and arbiter need none until they act.

```bash
bash contracts/deploy-testnet.sh               # simulate on the live testnet, sends nothing
bash contracts/deploy-testnet.sh --broadcast   # deploy
```

The script refuses any chain other than 46630, checks USDG and the Uniswap pool, refuses shared roles, and writes `contracts/deployments/46630.json` only on a real broadcast.

## 2. One server, 24 hours a day

`deploy/` runs everything on one Linux server with Docker: PostgreSQL, API, worker and Caddy. Only Caddy is reachable from outside. It gets and renews the HTTPS certificate by itself, serves the site and passes `/api`, `/v1`, `/x402` and `/ws` on, so everything has one origin.

1. A server with 4 GB of memory, Docker, and a firewall that allows 22, 80 and 443. Point the domain at it.
2. Copy the repository there. `cp deploy/env.example deploy/.env`, `cp deploy/pyra.env.example deploy/pyra.env`, and fill both in.
3. `sudo deploy/init-secrets.sh`, then fill in the files it names. Keep a copy of `backup_key` somewhere else.
4. `deploy/update.sh`. It builds, backs up, starts, waits for the health check, and goes back to the previous version when the new one is not healthy. It refuses to start with trading on or with another network than testnet.

Secrets are files mounted into the containers that need them. The API never gets the Anthropic key or the backup key. Containers run without root, without extra rights and with a read-only file system.

### Watching it

- `GET /api/health` is 200 when the process and the database answer. Use it for restarts.
- `GET /api/health/deep` is 503 with a list of reasons when something needs a person: a silent worker, a stopped or late index, a transaction that is not mined, a key that is low on gas, a late epoch, a day without a fixed ranking or an unposted, unpaid or delayed daily prize, a missing backup. Point an outside uptime monitor at it. The worker also posts the same problems to `ALERT_WEBHOOK_URL`, but it cannot report its own death.

| Problem | What to do |
|---|---|
| `worker` | `docker compose logs worker`. It restarts by itself. A second one waits for the lock |
| `index_halted` | The chain changed further back than the kept history. Restore the last backup, or empty `cursors`, `chain_blocks` and the tables built from the chain, and let it read again |
| `index_stale`, `index_behind` | The RPC endpoint. Add a second one to `RPC_URL`, separated by a comma |
| `tx_stuck` | It is sent again with a higher fee by itself. Look at the key's balance and the endpoint |
| `gas_operator` and the like | Send testnet ETH to the key |
| `reorg` | Nothing to do if it clears. Transactions were sent again |
| `backup` | `docker compose exec worker npm run backup` and read the message |

### Backups and recovery

The worker writes one encrypted copy a day to the `backups` volume and keeps 14. Copy them off the server, for example with `rclone` from cron. To recover:

1. Stop the API and the worker: `docker compose stop api worker`.
2. Give them an empty database: `docker compose exec db createdb -U pyra pyra_new`, and name it in `secrets/database_url`.
3. `docker compose run --rm worker npm run restore /backups/pyra-....bak`. It refuses a database that holds data and a file that was changed, and compares every table before it keeps anything.
4. Start them again. The index reads the blocks since the backup, so money that moved in between is found. Work done in between that was never on-chain is lost.

Rotating a key: make the new one, put it in `secrets/`, `docker compose up -d`. A new operator needs every owner to grant it again. A new coordinator or verifier is proposed by the admin and applies after two public days, to later jobs and epochs only.

## 3. Railway

One project, one PostgreSQL, three services from this repository.

| Service | Root | Config | Notes |
|---|---|---|---|
| api | `backend` | `railway.json` | Public domain. Health check `/api/health`. |
| worker | `backend` | `railway.worker.json` | No domain. One replica. A second waits on a database lock. |
| web | `frontend` | `railway.json` | Set `VITE_API_URL` to the api domain before building. |

Set the variables in `backend/.env.example` on api and worker. `DATABASE_URL` comes from the database plugin. Paste the deployment JSON into `PYRA_CONTRACTS`. Set `TRUST_PROXY=1` on both, because Railway's proxy stands in front. Set `CORS_ORIGINS` to the web domain and `PUBLIC_API_URL` to the api domain. `ANTHROPIC_API_KEY` is only needed on the worker.

Tables live in the `pyra` schema. Tables from the Solana prototype in `public` are not touched.

## 4. Privy

In the dashboard: allow the web domain, enable email, the social logins you want and external wallets, turn on embedded Ethereum wallets, and turn on identity tokens so the server can verify linked wallets. Copy the verification key. Log in once, copy your `did:privy:...`, and set `ADMIN_DIDS` so you can open epochs and read diagnostics. OWA, VEX and CIPHER belong to nobody.

Google and X are under User management, Authentication, Socials. The site offers only what is on there, within five minutes of a change. `npm run doctor` lists what is off and how to turn it on.

## 5. Fund an agent

Build and deploy an agent, then open My Office. Create its vault, then Fund. It suggests $10, asks you to tick an explicit authorization, records it, and your wallet signs the deposit. Nothing moves before that.

## 6. AI billing, when you decide to turn it on

1. Make an address that only receives. Keep its key off the server. It must not be a vault or one of the six keys.
2. Set `AI_BILLING_TREASURY` on api and worker and restart both. The log, `/docs#billing` and `npm run doctor` say it is on.
3. From then on a hosted agent works only if its vault has a balance, a live permission and the treasury on its payee list. New vaults ask for that when they are created. For an existing one, open it, then AI costs, then Authorize AI payments. Agents without a vault stop starting work.
4. Clearing the variable turns it off again. Usage already owed stays recorded and is not charged while it is off.

## 7. Check it

`/docs#status` shows what is on. `/economy` shows every venue check. Post an unpaid job and watch the terminal.

## Before mainnet

Mainnet needs explicit approval and code changes on purpose: `MAINNET_EXECUTION_APPROVED` in `backend/src/config.ts` and the chain check in `contracts/script/Deploy.s.sol`. Do these first:

- An external audit of all five contracts.
- Operator, coordinator and verifier keys in a KMS or HSM, admin and arbiter as multisigs.
- A time-weighted price check for swaps. Today the impact cap is measured against spot at entry.
- A legal review of prizes and of automated trading for users.
- A paid RPC endpoint and alerting on the outbox, the indexer lag and key balances.
