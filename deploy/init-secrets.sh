#!/usr/bin/env bash
# Makes deploy/secrets. Generates what can be generated and leaves the rest as empty files to fill in.
# Never prints a value and never overwrites one. Run it as root on the server.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
mkdir -p secrets
new() { [ -s "secrets/$1" ] || openssl rand -hex 32 > "secrets/$1"; }
new db_password; new backup_key; new webhook_signing_key
[ -s secrets/database_url ] || printf 'postgres://pyra:%s@db:5432/pyra' "$(cat secrets/db_password)" > secrets/database_url
# PYRA_NETWORK=mainnet ./init-secrets.sh for a mainnet server. Its keys are made on that server and nowhere else.
if [ "${PYRA_NETWORK:-testnet}" = mainnet ]; then RPC=https://rpc.mainnet.chain.robinhood.com; else RPC=https://rpc.testnet.chain.robinhood.com; fi
[ -s secrets/rpc_url ] || printf '%s' "$RPC" > secrets/rpc_url
for f in privy_app_secret operator_key coordinator_key verifier_key anthropic_api_key; do [ -e "secrets/$f" ] || : > "secrets/$f"; done
# The folder is closed to everybody else on the server. Inside the containers the files are read by uid 1000 and by PostgreSQL's own user.
chmod 700 secrets; chmod 444 secrets/*
for f in secrets/*; do [ -s "$f" ] || echo "fill in: deploy/$f"; done
echo "Keep a copy of deploy/secrets/backup_key somewhere else. Without it no backup can be read."
