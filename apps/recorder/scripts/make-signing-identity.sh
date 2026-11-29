#!/usr/bin/env bash
# Creates a self-signed code-signing identity in the login keychain, once,
# so bundle.sh can sign every build the same way and macOS keeps the
# microphone and system-audio grants across rebuilds (TCC keys a grant on
# the app's designated requirement, which an ad hoc signature changes every
# build). The identity is local to this Mac and trusted by nothing else.
set -euo pipefail
name="${RECORDER_SIGN_IDENTITY:-Breakdown Recorder Local}"
if security find-identity -p codesigning | grep -q "\"$name\""; then
  echo "\"$name\" already exists"
  exit 0
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$tmp/key.pem" -out "$tmp/cert.pem" -config "$tmp/cert.cnf" 2>/dev/null
openssl pkcs12 -export -legacy -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -out "$tmp/id.p12" -passout pass:breakdown 2>/dev/null \
  || openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -out "$tmp/id.p12" -passout pass:breakdown
security import "$tmp/id.p12" -k "$HOME/Library/Keychains/login.keychain-db" -P breakdown -T /usr/bin/codesign
# Not marked trusted: codesign signs with an untrusted identity, and TCC
# keys grants on the certificate itself, so no password prompt is needed.
echo "created \"$name\""
