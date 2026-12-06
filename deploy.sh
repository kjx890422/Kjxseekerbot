#!/bin/bash
# Deploy the translator Worker and point the Telegram webhook at it.
# TELEGRAM_BOT_TOKEN must already be in the environment; never written to disk.
#
# Do not run a local Telegram getUpdates poller against the same bot.
# A poller that calls deleteWebhook will take this Worker offline.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

if [ -z "${TELEGRAM_BOT_TOKEN:-}" ]; then
  echo "TELEGRAM_BOT_TOKEN is not set" >&2
  exit 1
fi

if [ -z "${WEBHOOK_SECRET:-}" ]; then
  WEBHOOK_SECRET="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  export WEBHOOK_SECRET
  echo "Generated a WEBHOOK_SECRET (value not printed)."
  echo "Export the same WEBHOOK_SECRET on later deploys so the webhook secret stays in sync."
fi

# Secrets via stdin so they do not appear in process argv or shell history.
printf '%s' "$TELEGRAM_BOT_TOKEN" | npx wrangler secret put TELEGRAM_BOT_TOKEN
printf '%s' "$WEBHOOK_SECRET" | npx wrangler secret put WEBHOOK_SECRET

DEPLOY_OUT="$(npx wrangler deploy 2>&1)"
echo "$DEPLOY_OUT"

# Parse workers.dev URL from deploy output without assuming a fixed subdomain.
WORKER_URL="$(printf '%s\n' "$DEPLOY_OUT" | python3 -c '
import sys,re
text=sys.stdin.read()
urls=re.findall(r"https://[a-zA-Z0-9._-]+\.workers\.dev", text)
print(urls[-1] if urls else "")
')"
if [ -z "$WORKER_URL" ]; then
  echo "Could not find workers.dev URL in deploy output" >&2
  exit 1
fi
WEBHOOK_URL="${WORKER_URL}/webhook"
echo "Worker URL: $WORKER_URL"

# Register webhook. Token only in the URL for the API call; not printed.
python3 - "$WEBHOOK_URL" "$WEBHOOK_SECRET" << 'PY'
import json, os, sys, urllib.request, ssl
token = os.environ["TELEGRAM_BOT_TOKEN"]
webhook_url, secret = sys.argv[1], sys.argv[2]
payload = json.dumps({
    "url": webhook_url,
    "secret_token": secret,
    "allowed_updates": ["message", "edited_message"],
    "drop_pending_updates": False,
    "max_connections": 10,
}).encode()
req = urllib.request.Request(
    "https://api.telegram.org/bot" + token + "/setWebhook",
    data=payload,
    headers={"Content-Type": "application/json"},
    method="POST",
)
ctx = ssl.create_default_context()
with urllib.request.urlopen(req, timeout=20, context=ctx) as resp:
    data = json.loads(resp.read().decode())
if not data.get("ok"):
    print("setWebhook failed:", data.get("description"), file=sys.stderr)
    sys.exit(1)
print("setWebhook ok, url configured (secret not printed)")

req2 = urllib.request.Request("https://api.telegram.org/bot" + token + "/getWebhookInfo")
with urllib.request.urlopen(req2, timeout=20, context=ctx) as resp:
    info = json.loads(resp.read().decode()).get("result") or {}
# Print status only, never the full URL if it somehow contained a token (it should not).
print("pending_update_count:", info.get("pending_update_count"))
print("has_custom_certificate:", info.get("has_custom_certificate"))
print("url_set:", bool(info.get("url")))
print("url_host:", (info.get("url") or "").split("/")[2] if info.get("url") else "")
print("last_error_message:", info.get("last_error_message"))
PY
