#!/usr/bin/env bash
set -euo pipefail
exec @piExecutable@ "$@" --extension @mockProvider@
