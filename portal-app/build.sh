#!/bin/bash
# Builds Joshua.apk without Gradle. Needs JDK 17 and the Android SDK (platforms;android-29, build-tools;34.0.0).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_SDK:-$HOME/joshua-android-tools/sdk}"
export JAVA_HOME="${JAVA_HOME:-$HOME/joshua-android-tools/jdk-17.0.21.1+2/Contents/Home}"
BT="$SDK/build-tools/34.0.0"; JAR="$SDK/platforms/android-29/android.jar"
out="${1:-$HOME/joshua-android-tools/build}"; rm -rf "$out"; mkdir -p "$out/classes" "$out/dex"
"$BT/aapt2" link -o "$out/base.apk" --manifest "$here/AndroidManifest.xml" -I "$JAR"
srcs=(); while IFS= read -r f; do srcs+=("$f"); done < <(find "$here/src" -name '*.java')
"$JAVA_HOME/bin/javac" -source 8 -target 8 -bootclasspath "$JAR" -Xlint:-options -d "$out/classes" "${srcs[@]}"
cls=(); while IFS= read -r f; do cls+=("$f"); done < <(find "$out/classes" -name '*.class')
"$BT/d8" --release --lib "$JAR" --min-api 24 --output "$out/dex" "${cls[@]}"
cp "$out/base.apk" "$out/unaligned.apk"; (cd "$out/dex" && zip -q -j "$out/unaligned.apk" classes.dex)
"$BT/zipalign" -f 4 "$out/unaligned.apk" "$out/aligned.apk"
KS="${JOSHUA_KEYSTORE:-$HOME/joshua-android-tools/joshua-debug.keystore}"
[ -f "$KS" ] || "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$KS" -alias joshua -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android -dname "CN=Joshua" >/dev/null 2>&1
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --ks-key-alias joshua --out "$out/Joshua.apk" "$out/aligned.apk"
"$BT/apksigner" verify "$out/Joshua.apk" && echo "built $out/Joshua.apk"
