#!/usr/bin/env bash
# ===========================================================================
# LINK COMPANIES' DASHBOARDS IN ONE GO — from the line the CloudShell step prints.
#
# Run it on the analytics box (sgk-analytics-live), in the browser terminal:
#
#     sudo bash /opt/sgk-analytics-api/deploy/link-dashboards.sh SGK1.<code>
#
# The code says, for each company, which portal account is theirs and which
# client names in the delivery system are theirs (read off their own Power BI
# report). Nothing is typed by hand. It shows exactly what it will save and only
# writes once you say yes. Then it proves the lockdown — each company's own login
# sees its dashboard, a second company with the same name does not — and
# restarts the service once. A dated copy of the settings file is kept before
# anything changes. Companies that are not in the code are not touched.
# ===========================================================================
set -euo pipefail

APP=/opt/sgk-analytics-api
ENVF=/etc/sgk-analytics.env

[ "$(id -u)" = 0 ] || { echo "Run it with sudo:  sudo bash $APP/deploy/link-dashboards.sh SGK1.<code>"; exit 1; }
[ -f "$ENVF" ] || { echo "The settings file $ENVF is missing — nothing to add to."; exit 1; }
[ -f "$APP/deploy/link-dashboards.mjs" ] || { echo "The code is out of date — update it first (git fetch + reset), then run this again."; exit 1; }

cd "$APP"
exec node "$APP/deploy/link-dashboards.mjs" "$@"
