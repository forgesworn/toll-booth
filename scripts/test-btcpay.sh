#!/usr/bin/env bash
# BTCPay backend against a real BTCPay Server on regtest, once with a store on
# LND and once with a store on Core Lightning. Needs Docker and Node.
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE="docker compose -f docker-compose.btcpay.yml"
# Cleanup deletes volumes, so never act on a project this run did not create
export COMPOSE_PROJECT_NAME="toll-booth-btcpay-$$-$RANDOM$RANDOM"

cleanup() {
  $COMPOSE --progress quiet down -v --remove-orphans ||
    echo "Could not remove the Docker project $COMPOSE_PROJECT_NAME" >&2
}
trap cleanup EXIT INT TERM

fail() {
  echo "BTCPay regtest FAILED. Container logs:" >&2
  $COMPOSE logs --tail 15 >&2
  exit 1
}
$COMPOSE up -d --quiet-pull || fail
node scripts/btcpay-regtest-setup.mjs || fail
