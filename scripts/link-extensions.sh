#!/bin/bash

# Exit on error
set -e

# Get the directory where the script is located
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
UI_ROOT="$( dirname "$SCRIPT_DIR" )"

# Load .env.local if present (for NEXIQ_REPO override)
if [ -f "$UI_ROOT/.env.local" ]; then
    set -a
    source "$UI_ROOT/.env.local"
    set +a
fi

# Default: the sibling checkout
NEXIQ_REPO="${NEXIQ_REPO:-$UI_ROOT/../nexiq}"

cd "$UI_ROOT"

if [ ! -d "$NEXIQ_REPO" ]; then
    echo "Warning: nexiq repo not found at $NEXIQ_REPO"
    echo "Skipping local package linking. Using published versions instead."
    exit 0
fi

echo "=== Building local nexiq packages (via Turbo) ==="
cd "$NEXIQ_REPO"
pnpm turbo build \
    --filter=@nexiq/shared... \
    --filter=@nexiq/extension-sdk... \
    --filter=@nexiq/component-extension... \
    --filter=@nexiq/file-extension...

echo "=== Linking packages to UI ==="
cd "$UI_ROOT"
pnpm link "$NEXIQ_REPO/packages/shared"
pnpm link "$NEXIQ_REPO/packages/extension-sdk"
pnpm link "$NEXIQ_REPO/packages/component-extension"
pnpm link "$NEXIQ_REPO/packages/file-extension"

echo ""
echo "=== Linking Complete! ==="
echo "Local extensions have been linked to node_modules."
