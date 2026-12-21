#!/data/data/com.termux/files/usr/bin/sh
# Starts PocketBase, Joshua's brain, the updater and the public tunnel. Termux:Boot runs this at boot.
termux-wake-lock
pkill -f "pocketbase serve"; pkill -f cloudflared; pkill -f "joshua/run.sh"; pkill -f "^node server.mjs$"; pkill -f "portal/updater.mjs"
sleep 1
cd ~/pb && nohup ./pocketbase serve --http=0.0.0.0:8090 > /sdcard/Download/pb-server.log 2>&1 &
sleep 3
nohup sh ~/joshua/run.sh > /sdcard/Download/joshua-server.log 2>&1 &
nohup cloudflared tunnel --no-autoupdate --url http://localhost:8080 > /sdcard/Download/pb-tunnel.log 2>&1 &
sleep 2
nohup sh -c 'while true; do node ~/joshua/repo/portal/updater.mjs; sleep 10; done' > /sdcard/Download/joshua-updater.log 2>&1 &
