#!/usr/bin/env bash
set -euo pipefail

# Run from the repository root. Publish the output at the root of an HTTPS origin.
output=${1:-target/iroh-launcher}
source_dir=crates/topcoat-runtime/iroh-browser/launcher
cargo build -p topcoat-runtime-iroh-browser --target wasm32-unknown-unknown --release --locked
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/__topcoat"
wasm-bindgen --target web --out-dir "$stage/__topcoat" target/wasm32-unknown-unknown/release/topcoat_runtime_iroh_browser.wasm
for file in "$source_dir"/*.js; do
    case "$file" in
        */topcoat-sw.js) cp "$file" "$stage/" ;;
        *.test.js) ;;
        *) cp "$file" "$stage/__topcoat/" ;;
    esac
done
cp "$source_dir/index.html" "$stage/__topcoat/"
cp "$source_dir/index.html" "$stage/index.html"
cp "$source_dir/index.html" "$stage/404.html"
if [[ -f "$output/__topcoat/config.json" ]]; then
    cp "$output/__topcoat/config.json" "$stage/__topcoat/"
else
    cp "$source_dir/config.json" "$stage/__topcoat/"
fi

python3 - "$stage" <<'PY'
import base64
import hashlib
import json
from pathlib import Path
import sys
from urllib.parse import quote

root = Path(sys.argv[1])
client = root / "__topcoat"
digest = hashlib.sha256(hashlib.sha256((root / "topcoat-sw.js").read_bytes()).digest())
files = {}
for file in sorted(client.rglob("*")):
    if file.is_file() and not file.name.endswith(".d.ts"):
        url = "/" + quote(file.relative_to(root).as_posix())
        content = hashlib.sha256(file.read_bytes()).digest()
        digest.update(url.encode() + b"\0" + content)
        files[url] = "" if url == "/__topcoat/config.json" else "sha256-" + base64.b64encode(content).decode()
(client / "precache.js").write_text(
    f'export const version = "{digest.hexdigest()}";\n'
    f"export const files = {json.dumps(files)};\n"
)
PY
touch "$stage/.nojekyll"
mkdir -p "$output"
cp -R "$stage/." "$output/"
