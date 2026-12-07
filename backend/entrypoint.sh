#!/bin/sh
set -e

# Let Xvfb choose an available display and report its number once it is ready.
display_file=$(mktemp)
trap 'rm -f "$display_file"' EXIT
echo "Starting Xvfb..."
Xvfb -displayfd 3 -screen 0 1920x1080x24 -ac +extension GLX +render -noreset 3>"$display_file" &
xvfb_pid=$!
for second in 1 2 3 4 5 6 7 8 9 10; do
    if [ -s "$display_file" ] || ! kill -0 "$xvfb_pid" 2>/dev/null; then
        break
    fi
    sleep 1
done
if ! read -r display_number < "$display_file" || ! kill -0 "$xvfb_pid" 2>/dev/null; then
    echo "Xvfb failed to start a virtual display." >&2
    exit 1
fi
export DISPLAY=":$display_number"
rm -f "$display_file"
trap - EXIT
echo "Xvfb is ready on $DISPLAY."

echo "Running migrations..."
alembic upgrade head
echo "Starting API..."
exec "$@"
