# SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
#
# SPDX-License-Identifier: MIT

set shell := ["bash", "-euo", "pipefail", "-c"]

default:
  @just --list

install:
  bun install

test:
  bun test

typecheck:
  bun run typecheck

validate-examples:
  bun run validate:examples

check-kotlin:
  bun run scripts/check-kotlin-compat.ts

check: typecheck test validate-examples check-kotlin counts reuse
  @echo "All Runrail checks passed."

counts:
  bun run scripts/counts.ts --check

reuse:
  uvx reuse lint

spec-serve port="7390":
  PORT={{port}} bun run site/serve.ts

spec-bundle:
  bun run scripts/bundle-spec.ts

review-bundle:
  bun run scripts/export-review-bundle.ts

benchmark *args:
  bun run scripts/benchmark-ai-authoring.ts {{args}}
