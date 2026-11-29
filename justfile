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

check: typecheck test validate-examples check-kotlin
  @echo "All Reflow checks passed."

spec-serve port="7390":
  PORT={{port}} bun run site/serve.ts

spec-bundle:
  bun run scripts/bundle-spec.ts

spec-pdf:
  google-chrome --headless=new --disable-gpu --no-sandbox --no-pdf-header-footer \
    --print-to-pdf="site/reflow-mechanics.pdf" \
    "file://$(pwd)/site/reflow-mechanics-pdf.html"
  @ls -lh site/reflow-mechanics.pdf
