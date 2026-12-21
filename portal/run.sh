#!/data/data/com.termux/files/usr/bin/sh
# Keeps Joshua's brain running: restarts it 5 seconds after any crash.
cd ~/joshua
while true; do node server.mjs; echo "brain stopped, restarting"; sleep 5; done
