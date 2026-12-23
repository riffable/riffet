#!/usr/bin/env bash
# Build a standalone, permission-free test target with the installed Android SDK.
set -euo pipefail
src=$(cd "$(dirname "$0")" && pwd)
tools="$ANDROID_HOME/build-tools/37.0.0"
sdk="$ANDROID_HOME/platforms/android-37.0/android.jar"
out=$(realpath -m "${1:?expected APK output path}")
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
cd "$work"
mkdir -p res/values classes
cat >AndroidManifest.xml <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="org.riffet.offline">
  <uses-sdk android:minSdkVersion="26" android:targetSdkVersion="35"/>
  <application android:allowBackup="false" android:label="Order Desk" android:theme="@android:style/Theme.Material.Light.NoActionBar">
    <activity android:name=".Desk" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
XML
{
  echo '<resources>'
  for id in heading card first second records memo edit home amount keep count;do
    echo "<item type=\"id\" name=\"$id\"/>"
  done
  echo '</resources>'
} >res/values/ids.xml
"$tools/aapt2" compile --dir res -o res.zip
"$tools/aapt2" link -I "$sdk" --manifest AndroidManifest.xml --java . -o app.apk res.zip
javac --release 8 -cp "$sdk" -d classes org/riffet/offline/R.java "$src/Desk.java"
"$tools/d8" --min-api 26 --lib "$sdk" classes/org/riffet/offline/*.class
jar uf app.apk classes.dex
"$tools/zipalign" 4 app.apk aligned.apk
keytool -genkeypair -alias test -keystore lab.p12 -storepass android -keyalg RSA -dname CN=Test -validity 2
"$tools/apksigner" sign --ks lab.p12 --ks-pass pass:android --out "$out" aligned.apk
