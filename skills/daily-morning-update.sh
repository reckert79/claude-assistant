#!/bin/bash
# Daily Morning Price Update for Ryan
# Runs flight price check (BOS->JAX) and monitor price check
# Sends summary via iMessage

SCRIPT_DIR="/Users/mini/claude-assistant"
SKILLS_DIR="$SCRIPT_DIR/skills"
DATA_DIR="$SCRIPT_DIR/data"
LOG_FILE="$DATA_DIR/daily-update.log"
SEND_MSG="$SCRIPT_DIR/sendMessage.sh"
RYAN_EMAIL="rneck79@gmail.com"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

log "=== Daily Morning Update Starting ==="

# --- FLIGHT PRICE CHECK (BOS -> JAX) ---
log "Running flight price check..."

FLIGHT_DATA="$DATA_DIR/flight-prices-jax.json"
PREV_CHEAPEST=""

# Get previous cheapest if data exists
if [ -f "$FLIGHT_DATA" ]; then
  PREV_CHEAPEST=$(python3 -c "
import json
with open('$FLIGHT_DATA') as f:
    data = json.load(f)
best = 99999
for r in data.get('results', []):
    for f in r.get('outbound', []):
        p = f.get('price', '').replace('\$', '').replace(',', '')
        if p and int(p) < best:
            best = int(p)
print(best if best < 99999 else '')
" 2>/dev/null)
fi

# Run the flight search
cd "$SKILLS_DIR"
python3 flight-price-tracker.py --origin BOS --destination JAX --start-date 2026-05-01 --end-date 2026-07-31 --threshold 300 >> "$LOG_FILE" 2>&1
FLIGHT_EXIT=$?

# Build flight summary
FLIGHT_MSG=""
if [ -f "$FLIGHT_DATA" ]; then
  FLIGHT_MSG=$(python3 -c "
import json
with open('$FLIGHT_DATA') as f:
    data = json.load(f)
results = data.get('results', [])
if not results:
    print('No flight data found')
else:
    # Find cheapest outbound + return combos
    combos = []
    for r in results:
        best_out = 99999
        best_ret = 99999
        out_airline = ''
        ret_airline = ''
        for f in r.get('outbound', []):
            p = int(f.get('price', '0').replace('\$', '').replace(',', ''))
            if p > 0 and p < best_out:
                best_out = p
                out_airline = f.get('airline', '')
        for f in r.get('return_flights', []):
            p = int(f.get('price', '0').replace('\$', '').replace(',', ''))
            if p > 0 and p < best_ret:
                best_ret = p
                ret_airline = f.get('airline', '')
        if best_out < 99999 and best_ret < 99999:
            combos.append({
                'total': best_out + best_ret,
                'out': best_out,
                'ret': best_ret,
                'depart': r['depart'],
                'return': r['return'],
                'nights': r.get('nights', '?'),
                'out_airline': out_airline,
                'ret_airline': ret_airline
            })
    combos.sort(key=lambda x: x['total'])
    if combos:
        best = combos[0]
        msg = f'Cheapest RT: \${best[\"total\"]} ({best[\"out_airline\"]} out \${best[\"out\"]}, {best[\"ret_airline\"]} back \${best[\"ret\"]})'
        msg += f' | {best[\"depart\"]} to {best[\"return\"]} ({best[\"nights\"]}N)'
        if len(combos) > 1:
            second = combos[1]
            msg += f' | 2nd best: \${second[\"total\"]} {second[\"depart\"]}-{second[\"return\"]}'
        print(msg)
    else:
        print('Could not calculate round-trip combos')
" 2>/dev/null)
fi

log "Flight check complete: $FLIGHT_MSG"

# --- MONITOR PRICE CHECK ---
log "Running monitor price check..."
cd "$SKILLS_DIR"
MONITOR_RESULT=$(node monitor-price-alert.cjs check 2>> "$LOG_FILE")
MONITOR_EXIT=$?

MONITOR_MSG=""
if [ $MONITOR_EXIT -eq 0 ]; then
  ALERT_COUNT=$(echo "$MONITOR_RESULT" | python3 -c "
import json, sys
try:
    data = json.load(sys.stdin)
    alerts = data.get('alerts', [])
    monitors = data.get('monitors', [])
    if alerts:
        msgs = []
        for a in alerts[:3]:
            msgs.append(a.get('message', ''))
        print(' | '.join(msgs))
    else:
        print(f'{len(monitors)} monitors checked, no deals meeting threshold')
except:
    print('Monitor check completed')
" 2>/dev/null)
  MONITOR_MSG="$ALERT_COUNT"
else
  MONITOR_MSG="Monitor check had an error"
fi

log "Monitor check complete: $MONITOR_MSG"

# --- BUILD AND SEND MORNING MESSAGE ---
TODAY=$(date '+%A %b %d')
GREETING="Good morning Ryan! Here is your daily price update for $TODAY."

FULL_MSG="$GREETING

FLIGHTS (BOS to JAX):
$FLIGHT_MSG

MONITORS (OLED 240Hz):
$MONITOR_MSG

- Pang"

# Clean message for iMessage (remove quotes/apostrophes that cause issues)
CLEAN_MSG=$(echo "$FULL_MSG" | sed "s/[\"']//g")

log "Sending morning update..."
"$SEND_MSG" "$RYAN_EMAIL" "$CLEAN_MSG"
SEND_EXIT=$?

if [ $SEND_EXIT -eq 0 ]; then
  log "Morning update sent successfully"
else
  log "ERROR: Failed to send morning update (exit code: $SEND_EXIT)"
fi

log "=== Daily Morning Update Complete ==="
