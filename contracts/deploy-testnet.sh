#!/usr/bin/env bash
# Dry run by default: simulates against the live testnet and sends nothing.
#   bash contracts/deploy-testnet.sh               simulate
#   bash contracts/deploy-testnet.sh --broadcast   deploy, testnet only
# Reads contracts/.env: DEPLOYER_PRIVATE_KEY, PYRA_ADMIN, PYRA_COORDINATOR, PYRA_VERIFIER, PYRA_ARBITER.
set -euo pipefail
cd "$(dirname "$0")"
PATH="$PATH:$HOME/.foundry/bin"
RPC="${RPC_URL:-https://rpc.testnet.chain.robinhood.com}"
[ "$(cast chain-id --rpc-url "$RPC")" = "46630" ] || { echo "refusing: not Robinhood Chain testnet"; exit 1; }
START_BLOCK="$(cast block-number --rpc-url "$RPC")"
export START_BLOCK
case "${1:-}" in
  "") forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" ;;
  --broadcast) forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" --broadcast --slow ;;
  *) echo "usage: deploy-testnet.sh [--broadcast]"; exit 1 ;;
esac
