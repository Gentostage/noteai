#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'NoteAI iOS: %s\n' "$*" >&2
  exit 1
}

ios_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
repo_dir=$(cd -- "$ios_dir/.." && pwd -P)
fixture="$ios_dir/UITests/Server.json"
build_dir="$ios_dir/build"

print_test_failures() {
  xcrun xcresulttool get test-results summary --path "$1" | node --input-type=module -e '
    import { readFileSync } from "node:fs"
    const { testFailures = [] } = JSON.parse(readFileSync(0, "utf8"))
    for (const failure of testFailures) {
      const location = [failure.fileName, failure.lineNumber].filter(Boolean).join(":")
      const test = failure.testIdentifierString || failure.testName
      console.error([test, location, failure.failureText].filter(Boolean).join(": "))
    }
  '
}

export_screens() {
  local result=$1 appearance=$2 status=$3
  local attachments="$scratch/attachments-$appearance"
  local screens="$build_dir/screens/$appearance"

  if [[ ! -d "$result" ]]; then
    printf 'NoteAI iOS: Xcode не создал отчёт для темы %s.\n' "$appearance" >&2
    return 1
  fi

  mkdir -p "$attachments" "$screens"
  xcrun xcresulttool export attachments --path "$result" --output-path "$attachments" || return
  node --input-type=module - "$attachments" "$screens" "$status" <<'NODE'
import { copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const [attachmentsDir, screensDir, testStatus] = process.argv.slice(2)
const manifest = JSON.parse(readFileSync(join(attachmentsDir, 'manifest.json'), 'utf8'))
const attachments = manifest.flatMap(test => test.attachments ?? [])

for (const name of ['setup', 'login', 'home', 'chat', 'offline']) {
  const screenshot = attachments.find(attachment =>
    attachment.suggestedHumanReadableName?.startsWith('noteai-' + name)
    && attachment.exportedFileName?.endsWith('.png'))
  if (screenshot) {
    copyFileSync(join(attachmentsDir, screenshot.exportedFileName), join(screensDir, name + '.png'))
  } else {
    console.error(`NoteAI iOS: в отчёте отсутствует снимок ${name}.png.`)
    if (testStatus === '0') process.exitCode = 1
  }
}
NODE
}

run_theme() {
  local appearance=$1
  shift
  local result="$build_dir/NoteAI-$run_id-$appearance.xcresult"
  local status=0

  printf 'NoteAI iOS: проверка, тема %s.\n' "$appearance"
  xcrun simctl ui "$device" appearance "$appearance" || return
  tests_started=1
  TEST_RUNNER_NOTEAI_UI_APPEARANCE="$appearance" xcodebuild -quiet test \
    -project "$ios_dir/NoteAI.xcodeproj" -scheme NoteAI -configuration Debug \
    -destination "platform=iOS Simulator,id=$device" \
    -parallel-testing-enabled NO -derivedDataPath "$scratch/DerivedData" \
    -resultBundlePath "$result" "$@" || status=$?

  if (( status != 0 )) && [[ -d "$result" ]]; then
    print_test_failures "$result" || printf 'NoteAI iOS: не удалось прочитать ошибки тестов из xcresult.\n' >&2
  fi
  if ! export_screens "$result" "$appearance" "$status" && [[ "$status" == 0 ]]; then
    status=1
  fi
  return "$status"
}

cleanup() {
  local runner=app.noteai.trial.uitests.xctrunner
  if (( tests_started )) && xcrun simctl get_app_container "$device" "$runner" app >/dev/null 2>&1; then
    xcrun simctl uninstall "$device" "$runner" || printf 'NoteAI iOS: не удалось удалить тестовый runner.\n' >&2
  fi
  if [[ "$original_appearance" == light || "$original_appearance" == dark ]]; then
    xcrun simctl ui "$device" appearance "$original_appearance" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$scratch"
}

if [[ "${1:-}" == --with-fixture ]]; then
  [[ -s "$fixture" ]] || fail 'Тестовый сервер не создал Server.json.'
  device=$2
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/noteai-ios.XXXXXXXX")
  run_id=$(basename -- "$scratch")
  tests_started=0
  original_appearance=
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  (
    cd -- "$ios_dir"
    xcodegen generate
  ) || fail 'XcodeGen не создал проект NoteAI.'
  for appearance in light dark; do
    for screen in setup login home chat offline; do
      rm -f -- "$build_dir/screens/$appearance/$screen.png"
    done
  done
  xcrun simctl bootstatus "$device" -b || fail 'Выбранный симулятор iPhone не загрузился.'
  original_appearance=$(xcrun simctl ui "$device" appearance | tr '[:upper:]' '[:lower:]')

  light_status=0
  dark_status=0
  run_theme light || light_status=$?
  run_theme dark \
    -only-testing:NoteAIUITests/NoteAIUITests/testChatAndSessionSurviveRelaunch \
    -only-testing:NoteAIUITests/NoteAIUITests/testUnavailableServerAndAddressChange || dark_status=$?

  if (( light_status != 0 || dark_status != 0 )); then
    fail "Проверка завершилась с ошибкой. Коды выхода: светлая тема $light_status, тёмная $dark_status. Отчёты: $build_dir/NoteAI-$run_id-*.xcresult."
  fi
  printf 'NoteAI iOS: проверки пройдены, снимки в %s/screens.\n' "$build_dir"
  exit 0
fi

[[ $# == 0 ]] || fail 'Запускайте ios/scripts/test.sh без аргументов.'
[[ -n "${TEST_DATABASE_URL:-}" ]] || fail 'Задайте TEST_DATABASE_URL для тестового PostgreSQL.'
for program in xcodegen xcodebuild xcrun node; do
  command -v "$program" >/dev/null || fail "Команда $program недоступна."
done

sdk=$(xcrun --sdk iphonesimulator --show-sdk-version) || fail 'Не удалось определить версию SDK симулятора iPhone.'
[[ "$sdk" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || fail "Неизвестный формат версии SDK симулятора: $sdk."
device=$(xcrun simctl list devices available --json | node --input-type=module -e '
  import { readFileSync } from "node:fs"
  const sdk = process.argv[1].split(".").map(Number)
  const { devices } = JSON.parse(readFileSync(0, "utf8"))
  const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] ?? 0) - (b[2] ?? 0)
  const runtimes = Object.keys(devices)
    .filter(key => /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-26-\d+(-\d+)?$/.test(key))
    .map(key => ({ key, version: key.split("-").slice(1).map(Number) }))
    .filter(({ version }) => compare(version, sdk) <= 0)
    .sort((a, b) => compare(b.version, a.version))
  for (const { key, version } of runtimes) {
    const phones = devices[key].filter(device => device.isAvailable &&
      (device.deviceTypeIdentifier?.startsWith("com.apple.CoreSimulator.SimDeviceType.iPhone-") ?? device.name.startsWith("iPhone ")))
    const phone = phones.find(device => device.state === "Booted") ?? phones[0]
    if (!phone) continue
    console.error(`NoteAI iOS: выбран ${phone.name}, iOS ${version.join(".")} (SDK ${sdk.join(".")}, ${phone.udid}).`)
    process.stdout.write(phone.udid)
    break
  }
' "$sdk") || fail 'Не удалось прочитать список симуляторов Xcode.'
[[ -n "$device" ]] || fail "Нет доступного симулятора iPhone с iOS 26.x не новее SDK $sdk."

cd -- "$repo_dir"
if [[ ! -s .output/server/index.mjs || ! -d .output/public ]]; then
  command -v npm >/dev/null || fail 'Для сборки NoteAI требуется npm.'
  printf 'NoteAI iOS: собирается сервер NoteAI с настройками из .env.example.\n'
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
    npm run build -- --dotenv .env.example || fail 'Не удалось собрать тестовый сервер NoteAI.'
fi

exec node --import tsx ios/scripts/server.ts "$fixture" bash "$ios_dir/scripts/test.sh" --with-fixture "$device"
