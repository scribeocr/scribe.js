#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
STAGING="$SCRIPT_DIR/staging"

LANG_CACHE_DIR="$SCRIPT_DIR/cache"

(cd "$ROOT" && npm run build:electron)

# The shell files keep the same place they hold in the repo, three levels below the bundle root, because main.js derives that root from its own location and serves everything under it over app://.
rm -rf "$STAGING"
mkdir -p "$STAGING/scribe-ui/basic-viewer/electron" "$STAGING/scribe-ui/basic-viewer/icons" "$STAGING/lang"
cp -r "$ROOT/dist/." "$STAGING/"
cp "$SCRIPT_DIR/main.js" "$SCRIPT_DIR/preload.js" "$STAGING/scribe-ui/basic-viewer/electron/"
# No bundled HTML references the window icons main.js points at, so Vite never emits them.
cp "$ROOT/scribe-ui/basic-viewer/icons/icon-512.png" "$ROOT/scribe-ui/basic-viewer/icons/icon-512-linux.png" "$STAGING/scribe-ui/basic-viewer/icons/"

sha256_matches() {
  node -e "const c=require('crypto'),f=require('fs');process.exit(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex')===process.argv[2]?0:1)" "$1" "$2"
}
# OCR data for every language of the Recognize Text menu, so each one works offline in the packaged app.
# These are the files the OCR worker would otherwise fetch from the CDN at first use, each pinned to a package version and checksummed.
# Fast and Accurate both read these 4.0.0 files, which hold the Legacy components Accurate needs.
mkdir -p "$LANG_CACHE_DIR"
while read -r lang sha; do
  lang_url="https://cdn.jsdelivr.net/npm/@tesseract.js-data/$lang@1.0.0/4.0.0/$lang.traineddata.gz"
  lang_cache="$LANG_CACHE_DIR/$lang.traineddata.gz"
  if ! { [ -f "$lang_cache" ] && sha256_matches "$lang_cache" "$sha"; }; then
    if ! curl -fsSL -o "$lang_cache" "$lang_url" || ! sha256_matches "$lang_cache" "$sha"; then
      # English alone has a second source, the test-lang-data submodule.
      if [ "$lang" != eng ]; then
        echo "Download of $lang_url failed or did not match its checksum."
        exit 1
      fi
      echo "Download of $lang_url failed or did not match its checksum; using the test-lang-data copy."
      cp "$ROOT/tests/test-lang-data/eng.traineddata.gz" "$lang_cache"
      sha256_matches "$lang_cache" "$sha" || { echo "tests/test-lang-data/eng.traineddata.gz does not match the expected checksum either (is the submodule checked out?)."; exit 1; }
    fi
  fi
  cp "$lang_cache" "$STAGING/lang/$lang.traineddata.gz"
done <<'LANGS'
eng ed350f3752f81ee8f38769edc14d92d997dababe23b565c59879372cc46a2468
deu f5618a8b8d07f6c7a633ce243bf075bb90f4145bb15c9264734c7cc63aa33205
fra 1c0916fac2dbd6f121ca8a57a92f08e4a119227602c7c984da986222eab6cd3b
spa 6cd52c545bceeacb2e43fad64fc0703a711c482ba20d1ca4b6915c09de9973e6
ita 21c1bfde62571d76b923e270bb2cde583ccc18fa8bfd83454c021b28d8b5cb5a
LANGS
# A menu language with no file here would fail in the packaged app the moment it is picked.
node -e "const f=require('fs'),m=/const RECOGNIZE_LANGS = (\[\[.*?\]\]);/.exec(f.readFileSync(process.argv[1],'utf8'));if(!m){console.error('RECOGNIZE_LANGS was not found in '+process.argv[1]);process.exit(1)}const missing=[...m[1].matchAll(/\['(\w+)',/g)].map((x)=>x[1]).filter((code)=>!f.existsSync(process.argv[2]+'/'+code+'.traineddata.gz'));if(missing.length){console.error('The Recognize Text menu offers a language with no data pinned in build.sh: '+missing.join(', '));process.exit(1)}" "$ROOT/scribe-ui/basic-viewer/pdf-viewer.js" "$STAGING/lang"

# Git Bash rewrites path-shaped arguments to native binaries into Windows form, but leaves string contents alone.
# Interpolating "$SCRIPT_DIR" into the script string would reach Node as /c/... and fail to resolve, so the path travels as an argument.
VERSION="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).version" "$SCRIPT_DIR/package.json")"
cat > "$STAGING/package.json" <<JSON
{
  "name": "viewer-21",
  "productName": "21 Viewer",
  "description": "Document viewer for PDFs and scanned documents",
  "author": "21",
  "version": "$VERSION",
  "type": "commonjs",
  "main": "scribe-ui/basic-viewer/electron/main.js"
}
JSON

cd "$SCRIPT_DIR"
npx electron-builder "$@"

echo ""
echo "Build complete. Artifacts under: scribe-ui/basic-viewer/electron/dist/"
