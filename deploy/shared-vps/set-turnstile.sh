#!/usr/bin/env bash
# Sets TURNSTILE_SITE_KEY and TURNSTILE_SECRET in /etc/pyra/pyra.env without showing them.
# Run as root in an interactive ssh session: ssh -t root@host /root/set-turnstile.sh
# Keys are read with hidden input, never echoed, never passed as command arguments, never logged.
# Every other line of pyra.env (GUEST_SALT included) is kept as it is. It does not restart anything.
set -euo pipefail
umask 077
F=/etc/pyra/pyra.env
[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 1; }
[ -t 0 ] || { echo "Run in an interactive session (ssh -t)."; exit 1; }
[ -f "$F" ] || { echo "$F not found."; exit 1; }

ok() { [[ "$1" =~ ^[A-Za-z0-9_.-]{10,200}$ ]]; }
read -rsp "Turnstile SITE KEY (input hidden): " SITE; echo
ok "$SITE" || { echo "That does not look like a site key (letters, digits, - _ . only). Nothing changed."; exit 1; }
read -rsp "Turnstile SECRET KEY (input hidden): " SECRET; echo
ok "$SECRET" || { echo "That does not look like a secret key. Nothing changed."; exit 1; }
[ "$SITE" != "$SECRET" ] || { echo "The two keys are the same. Nothing changed."; exit 1; }

# Ask Cloudflare whether the secret is real, with a dummy token. The secret goes in the request body from stdin.
codes=$(printf 'secret=%s&response=pyra-key-check' "$SECRET" | curl -s -m 15 --data @- https://challenges.cloudflare.com/turnstile/v0/siteverify | grep -o '"error-codes":\[[^]]*\]' || true)
case "$codes" in
  *invalid-input-secret*) echo "Cloudflare does not recognise that secret key. Nothing changed."; exit 1 ;;
  *invalid-input-response*) echo "Cloudflare accepted the secret key." ;;
  *) echo "Could not confirm the secret with Cloudflare (${codes:-no answer}). Nothing changed."; exit 1 ;;
esac

before=$(grep -c . "$F" || true)
salt_before=$(grep -c '^GUEST_SALT=' "$F" || true)
cp -p "$F" "$F.before-turnstile"
T=$(mktemp /etc/pyra/.pyra.env.XXXXXX)
grep -v -E '^(TURNSTILE_SITE_KEY|TURNSTILE_SECRET)=' "$F" > "$T" || true
printf 'TURNSTILE_SITE_KEY=%s\nTURNSTILE_SECRET=%s\n' "$SITE" "$SECRET" >> "$T"
chown root:root "$T"; chmod 600 "$T"; mv "$T" "$F"
unset SITE SECRET

echo "Saved. Lines before $before, after $(grep -c . "$F"). GUEST_SALT kept: $([ "$(grep -c '^GUEST_SALT=' "$F")" = "$salt_before" ] && echo yes || echo NO)."
echo "Backup of the previous file: $F.before-turnstile"
echo "Done. Tell Claude the keys are in; it restarts pyra-api and checks the result."
