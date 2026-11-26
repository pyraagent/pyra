# Running PYRA on one Windows PC

`ops/supervisor.mjs` keeps one API and one worker running. It has no dependencies, opens no window, changes nothing in Windows, and never touches PostgreSQL, the web server or anything it did not start. Start the database first (`npm run dev:db`).

In `backend`:

| Command | Does |
|---|---|
| `npm run up` | Starts the supervisor, the API and the worker. Does nothing if they already run |
| `npm run status` | What is running, since when, how often it restarted and why it last ended |
| `npm run bounce` | Restarts both cleanly, for a new version or a changed `.env`. `npm run bounce -- worker` for one |
| `npm run down` | Stops both cleanly, then the supervisor |
| `npm run logs -- worker 80` | Last lines of `api`, `worker` or `supervisor` |
| `npm run test:ops` | The supervisor's own tests |

## How it behaves

| When | Then |
|---|---|
| The API or worker ends | Started again after 1 second, doubling to 30 while it keeps failing. A minute of running counts as recovered |
| One is alive but stuck | Ended and started again after a minute of silence |
| The worker's heartbeat stops, or the API stops answering, though the process looks fine | Restarted after four failed checks, 30 seconds apart. Not judged in its first two minutes |
| PostgreSQL goes away | The API stays up and answers with errors. The worker stops, because its lock is gone, and is tried again until the database is back |
| A second worker is started by hand | It waits and does nothing. The database lock lets one work at a time |
| A second supervisor is started | It leaves at once |
| Something else uses the API's port | Nothing is started, and it says so |
| The supervisor is killed | Windows ends the API and worker with it. Run `npm run up`. Runs in progress resume from their lease |
| Stopping | Requests and runs get a few seconds to finish. After 15 seconds a process that will not stop is ended |

Settings come from `backend/.env` only. Whatever the terminal has set, including trading, billing and database addresses, is left out.

Logs are in `logs/`, git-ignored, dated, 10 MB each with four older files. The control channel is a local named pipe that answers status, stop and restart and nothing else.

## Limits

- Nothing starts PYRA after a reboot or sign-out, and nothing restarts a killed supervisor. That needs a Windows scheduled task, which changes the system and is not installed.
- A program that closes everything it started can take the supervisor with it. Starting it from your own terminal avoids that.
- One PC is one point of failure. This is for testnet, not for hosting.

## Backups on this PC

`npm --prefix backend run backup` writes one now, to `backend/backups`. With `BACKUP_DIR` set in `backend/.env` the worker does it once a day. `BACKUP_KEY`, 64 hex characters, encrypts them. Without it a copy is as readable as the database. `npm --prefix backend run restore <file>` fills an empty database and compares every table. A copy on the same disk does not survive the disk.
