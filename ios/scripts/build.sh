#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'NoteAI iOS: %s\n' "$*" >&2
  exit 1
}

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
for tool in xcodegen xcodebuild plutil ditto; do
  command -v "$tool" >/dev/null || fail "Нужна команда $tool. Запустите сборку на Mac с Xcode и XcodeGen."
done

mkdir -p build
work=$(mktemp -d "$PWD/build/release.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
xcodegen generate || fail 'XcodeGen не создал проект из ios/project.yml.'
printf 'NoteAI iOS: собирается Release для iPhone без подписи.\n'
xcodebuild -quiet build -project NoteAI.xcodeproj -scheme NoteAI \
  -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' \
  -derivedDataPath "$work/DerivedData" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO \
  || fail 'Не удалось собрать Release. Ошибка Xcode выше.'

app="$work/Payload/NoteAI.app"
mkdir "$work/Payload"
ditto "$work/DerivedData/Build/Products/Release-iphoneos/NoteAI.app" "$app" \
  || fail 'В Release-iphoneos нет NoteAI.app.'
plist="$app/Info.plist"
plutil -lint "$plist" || fail 'Некорректный Info.plist в NoteAI.app.'
[[ $(plutil -extract CFBundleIdentifier raw -o - "$plist") == app.noteai.trial ]] \
  || fail 'Неверный Bundle ID.'
[[ -x "$app/NoteAI" && -s "$app/Settings.bundle/Root.plist" ]] \
  || fail 'В приложении нет исполняемого файла или настроек сервера.'
[[ -s "$app/Assets.car" && $(plutil -extract CFBundleIcons.CFBundlePrimaryIcon.CFBundleIconName raw -o - "$plist") == AppIcon ]] \
  || fail 'В приложении отсутствует AppIcon.'
[[ -d "$app/Metadata.appintents" && -n $(find "$app/Metadata.appintents" -type f -size +0c -print) ]] \
  || fail 'Xcode не создал Metadata.appintents. Проверьте извлечение команд Siri.'
ditto -c -k --norsrc --keepParent "$work/Payload" "$work/NoteAI.ipa" \
  || fail 'Не удалось упаковать Payload/NoteAI.app.'
mv -f "$work/NoteAI.ipa" build/NoteAI.ipa
printf 'NoteAI iOS: готов ios/build/NoteAI.ipa без подписи.\n'
