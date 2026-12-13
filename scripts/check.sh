#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

npm --prefix bridge run typecheck
npm --prefix bridge test
npm --prefix worker run typecheck
npm --prefix worker test
npm --prefix worker/queue-test run typecheck
npm --prefix worker/queue-test test
