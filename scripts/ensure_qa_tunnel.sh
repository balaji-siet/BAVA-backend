#!/usr/bin/env bash
# ==============================================================================
# SMART MESS — SAFE IDEMPOTENT QA ADB REVERSE TUNNEL HELPER
# Target Device: 144023157H022373 (TECNO_LJ7)
# Backend Staging Endpoint: http://127.0.0.1:5000/api
# ==============================================================================

set -euo pipefail

TARGET_DEVICE="144023157H022373"
PORT="5000"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"

echo "============================================================"
echo "SMART MESS — QA REVERSE TUNNEL & BACKEND HEALTH CHECK"
echo "============================================================"

# 1. Verify Authorized Android Device
echo "1. Checking connected Android device..."
if ! command -v adb >/dev/null 2>&1; then
    echo "ERROR: 'adb' command not found in PATH." >&2
    exit 1
fi

DEVICE_STATE=$(adb devices | awk -v dev="$TARGET_DEVICE" '$1 == dev {print $2}')
if [ -z "$DEVICE_STATE" ]; then
    echo "ERROR: Target device '$TARGET_DEVICE' is NOT detected by ADB." >&2
    echo "Please ensure the phone is connected via USB with USB debugging enabled." >&2
    exit 1
elif [ "$DEVICE_STATE" != "device" ]; then
    echo "ERROR: Target device '$TARGET_DEVICE' is in state '$DEVICE_STATE' (not authorized / offline)." >&2
    echo "Please unlock the phone and accept the USB debugging prompt if prompted." >&2
    exit 1
fi
echo "   [OK] Authorized device '$TARGET_DEVICE' is connected and active."

# 2. Check Staging Backend Health
echo "2. Checking isolated staging backend health on port ${PORT}..."
HEALTH_STATUS=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 "$HEALTH_URL" || echo "000")
if [ "$HEALTH_STATUS" != "200" ]; then
    echo "ERROR: Local staging backend on $HEALTH_URL is unreachable (HTTP $HEALTH_STATUS)." >&2
    echo "Please ensure the staging backend process is running before configuring the QA device." >&2
    echo "NOTE: Production services will NOT be automatically connected." >&2
    exit 1
fi
echo "   [OK] Staging backend responded HTTP 200 OK."

# 3. Restore ADB Reverse Tunnel
echo "3. Restoring ADB reverse port forwarding (tcp:${PORT} -> tcp:${PORT})..."
adb -s "$TARGET_DEVICE" reverse "tcp:${PORT}" "tcp:${PORT}"

# 4. Verify Mapping
echo "4. Verifying reverse mapping list on device..."
MAPPING=$(adb -s "$TARGET_DEVICE" reverse --list | grep "tcp:${PORT}" || true)
if [ -z "$MAPPING" ]; then
    echo "ERROR: Failed to establish ADB reverse tunnel for port ${PORT}." >&2
    exit 1
fi
echo "   [OK] Active mapping: $MAPPING"

echo "============================================================"
echo "QA TUNNEL ESTABLISHED SUCCESSFULLY!"
echo "Target: ${TARGET_DEVICE} -> 127.0.0.1:${PORT}"
echo ""
echo "NOTICE: ADB reverse forwarding is an ephemeral USB tunnel."
echo "If the phone is unplugged, reconnected, or restarted,"
echo "run this script again to restore backend connectivity."
echo "============================================================"
