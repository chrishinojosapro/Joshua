#!/data/data/com.termux/files/usr/bin/sh
# The Portal app runs this every minute: if Android closed Termux (and Joshua with it), start everything again.
if pgrep -f "pocketbase serve" >/dev/null && pgrep -f "cloudflared tunnel" >/dev/null && pgrep -f "joshua/run.sh" >/dev/null; then exit 0; fi
echo "$(date -u +%FT%TZ) restarting Joshua (something was closed)" >> /sdcard/Download/joshua-ensure.log
exec sh ~/pb/start.sh
