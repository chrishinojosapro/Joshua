#!/bin/bash
# Builds Joshua.apk without Gradle. Needs JDK 17, the Android SDK (platforms;android-29, build-tools;34.0.0),
# and Vosk for offline speech recognition: vosk-android-0.3.75.aar and jna-5.13.0.aar from Maven Central,
# unpacked into $VOSK/x-vosk-android-0.3.75 and $VOSK/x-jna-5.13.0. The model (vosk-model-small-en-us-0.15)
# is not in the APK: push it to /sdcard/Android/data/com.chris.joshua/files/vosk-model on the Portal.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_SDK:-$HOME/joshua-android-tools/sdk}"
export JAVA_HOME="${JAVA_HOME:-$HOME/joshua-android-tools/jdk-17.0.21.1+2/Contents/Home}"
BT="$SDK/build-tools/34.0.0"; JAR="$SDK/platforms/android-29/android.jar"
out="${1:-$HOME/joshua-android-tools/build}"; rm -rf "$out"; mkdir -p "$out/classes" "$out/dex"
VOSK="${VOSK_DIR:-$HOME/joshua-android-tools/vosk-dl}"
VJAR="$VOSK/x-vosk-android-0.3.75/classes.jar"; JJAR="$VOSK/x-jna-5.13.0/classes.jar"
"$BT/aapt2" link -o "$out/base.apk" --manifest "$here/AndroidManifest.xml" -I "$JAR"
srcs=(); while IFS= read -r f; do srcs+=("$f"); done < <(find "$here/src" -name '*.java')
"$JAVA_HOME/bin/javac" -source 8 -target 8 -bootclasspath "$JAR" -classpath "$VJAR:$JJAR" -Xlint:-options -d "$out/classes" "${srcs[@]}"
cls=(); while IFS= read -r f; do cls+=("$f"); done < <(find "$out/classes" -name '*.class')
"$BT/d8" --release --lib "$JAR" --min-api 29 --output "$out/dex" "${cls[@]}" "$VJAR" "$JJAR"
cp "$out/base.apk" "$out/unaligned.apk"; (cd "$out/dex" && zip -q -j "$out/unaligned.apk" classes*.dex)
# the Portal Go is 64-bit ARM: Vosk and JNA's native libraries for it
mkdir -p "$out/native/lib/arm64-v8a"
cp "$VOSK/x-vosk-android-0.3.75/jni/arm64-v8a/libvosk.so" "$VOSK/x-jna-5.13.0/jni/arm64-v8a/libjnidispatch.so" "$out/native/lib/arm64-v8a/"
(cd "$out/native" && zip -q -r "$out/unaligned.apk" lib)
"$BT/zipalign" -f 4 "$out/unaligned.apk" "$out/aligned.apk"
KS="${JOSHUA_KEYSTORE:-$HOME/joshua-android-tools/joshua-debug.keystore}"
[ -f "$KS" ] || "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$KS" -alias joshua -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android -dname "CN=Joshua" >/dev/null 2>&1
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --ks-key-alias joshua --out "$out/Joshua.apk" "$out/aligned.apk"
"$BT/apksigner" verify "$out/Joshua.apk" && echo "built $out/Joshua.apk"
