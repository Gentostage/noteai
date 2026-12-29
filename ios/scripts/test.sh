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
source_fixture=${NOTEAI_IOS_FIXTURE:-}
only=${NOTEAI_IOS_ONLY:-}
theme=${NOTEAI_IOS_THEME:-}

case "$theme" in
  ''|light|dark) ;;
  *) fail 'NOTEAI_IOS_THEME должна быть light или dark.' ;;
esac
if [[ -n "$only" ]]; then
  [[ "$only" =~ ^test[A-Za-z0-9_]+$ ]] && grep -Eq "^[[:space:]]*func $only\\(" "$ios_dir/UITests/NoteAIUITests.swift" \
    || fail 'NOTEAI_IOS_ONLY должна содержать имя метода NoteAIUITests без скобок.'
  theme=${theme:-light}
fi

# В одиночном прогоне требуем только те снимки, которые делает выбранный тест.
case "$only" in
  '') expected_screens='setup login home chat offline' ;;
  testChatAndSessionSurviveRelaunch) expected_screens='setup login home chat' ;;
  testUnavailableServerAndAddressChange) expected_screens=offline ;;
  *) expected_screens='' ;;
esac

print_test_failures() {
  xcrun xcresulttool get test-results summary --path "$1" | python3 -c '
import json, sys
for error in json.load(sys.stdin).get("testFailures") or []:
    location = ":".join(str(error[k]) for k in ("fileName", "lineNumber") if error.get(k))
    test = error.get("testIdentifierString") or error.get("testName")
    print(": ".join(filter(None, (test, location, error.get("failureText")))), file=sys.stderr)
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
  [[ -n "$expected_screens" ]] || return 0
  mkdir -p "$attachments" "$screens"
  xcrun xcresulttool export attachments --path "$result" --output-path "$attachments" || return
  python3 - "$attachments" "$screens" "$status" "$expected_screens" <<'PY'
import json, shutil, sys
from pathlib import Path

directory, screens = map(Path, sys.argv[1:3])
manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
files = [a for test in manifest for a in (test.get("attachments") or [])]
missing = False
for name in sys.argv[4].split():
    image = next((a["exportedFileName"] for a in files
                  if (a.get("suggestedHumanReadableName") or "").startswith("noteai-" + name)
                  and (a.get("exportedFileName") or "").endswith(".png")), None)
    if image:
        shutil.copyfile(directory / image, screens / (name + ".png"))
    else:
        print(f"NoteAI iOS: в отчёте отсутствует снимок {name}.png.", file=sys.stderr)
        missing = True
if missing and sys.argv[3] == "0":
    sys.exit(1)
PY
}

run_theme() {
  local appearance=$1 screen
  shift
  local result="$build_dir/NoteAI-$run_id-$appearance.xcresult"
  local status=0

  if [[ -n "$only" ]]; then
    set -- "-only-testing:NoteAIUITests/NoteAIUITests/$only"
  fi
  for screen in $expected_screens; do
    rm -f -- "$build_dir/screens/$appearance/$screen.png" || return
  done
  printf 'NoteAI iOS: проверка, тема %s%s.\n' "$appearance" "${only:+, $only}"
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
  if (( copied_fixture )); then rm -f -- "$fixture"; fi
  if (( tests_started )) && xcrun simctl get_app_container "$device" "$runner" app >/dev/null 2>&1; then
    xcrun simctl uninstall "$device" "$runner" || printf 'NoteAI iOS: не удалось удалить тестовый runner.\n' >&2
  fi
  if [[ "$original_appearance" == light || "$original_appearance" == dark ]]; then
    xcrun simctl ui "$device" appearance "$original_appearance" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$scratch"
}

run_tests() {
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/noteai-ios.XXXXXXXX")
  run_id=$(basename -- "$scratch")
  tests_started=0
  copied_fixture=0
  original_appearance=
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  # Server.json нужен только в тестовом bundle. Исходный файл остаётся у владельца.
  if [[ -n "$source_fixture" && ! "$source_fixture" -ef "$fixture" ]]; then
    [[ ! -e "$fixture" && ! -L "$fixture" ]] || fail 'В UITests уже есть другой Server.json.'
    (umask 077; set -C; : > "$fixture") || fail 'Не удалось создать копию Server.json. Проверьте, не запущена ли другая проверка.'
    copied_fixture=1
    cat "$source_fixture" > "$fixture"
  fi
  [[ -s "$fixture" ]] || fail 'Нет параметров тестового сервера в Server.json.'
  (
    cd -- "$ios_dir"
    xcodegen generate
  ) || fail 'XcodeGen не создал проект NoteAI.'
  mkdir -p "$build_dir"
  xcrun simctl bootstatus "$device" -b || fail 'Выбранный симулятор iPhone не загрузился.'
  original_appearance=$(xcrun simctl ui "$device" appearance | tr '[:upper:]' '[:lower:]')

  local light_status=0 dark_status=0
  if [[ "$theme" != dark ]]; then
    run_theme light || light_status=$?
  fi
  if [[ "$theme" != light ]]; then
    run_theme dark \
      -only-testing:NoteAIUITests/NoteAIUITests/testChatAndSessionSurviveRelaunch \
      -only-testing:NoteAIUITests/NoteAIUITests/testUnavailableServerAndAddressChange || dark_status=$?
  fi
  if (( light_status != 0 || dark_status != 0 )); then
    fail "Проверка завершилась с ошибкой. Коды выхода: светлая тема $light_status, тёмная $dark_status. Отчёты: $build_dir/NoteAI-$run_id-*.xcresult."
  fi
  printf 'NoteAI iOS: проверки пройдены. Отчёты в %s.\n' "$build_dir"
}

if [[ "${1:-}" == --with-fixture ]]; then
  device=$2
  run_tests
  exit 0
fi

[[ $# == 0 ]] || fail 'Запускайте ios/scripts/test.sh без аргументов.'
if [[ -n "$source_fixture" ]]; then
  [[ -f "$source_fixture" && -r "$source_fixture" && -s "$source_fixture" ]] || fail 'NOTEAI_IOS_FIXTURE должна указывать на доступный Server.json.'
else
  [[ -n "${TEST_DATABASE_URL:-}" ]] || fail 'Задайте TEST_DATABASE_URL для тестового PostgreSQL.'
  command -v node >/dev/null || fail 'Для запуска тестового сервера нужна команда node.'
fi
for program in xcodegen xcodebuild xcrun python3; do
  command -v "$program" >/dev/null || fail "Команда $program недоступна."
done

sdk=$(xcrun --sdk iphonesimulator --show-sdk-version) || fail 'Не удалось определить версию SDK симулятора iPhone.'
[[ "$sdk" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || fail "Неизвестный формат версии SDK симулятора: $sdk."
device=$(xcrun simctl list devices available --json | python3 -c '
import json, re, sys
devices = json.load(sys.stdin)["devices"]
def version(value, sep):
    parts = [int(x) for x in value.split(sep)]
    return tuple(parts + [0] * (3 - len(parts)))
def iphone(device):
    kind = device.get("deviceTypeIdentifier")
    return kind.startswith("com.apple.CoreSimulator.SimDeviceType.iPhone-") if kind else device["name"].startswith("iPhone ")
sdk = version(sys.argv[1], ".")
runtimes = []
for key in devices:
    match = re.fullmatch(r"com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+-\d+(?:-\d+)?)", key)
    if not match:
        continue
    runtime = version(match[1], "-")
    if (17, 0, 0) <= runtime <= sdk:
        runtimes.append((runtime, key, match[1].replace("-", ".")))
for _, key, ios in sorted(runtimes, reverse=True):
    phones = [d for d in devices[key] if d.get("isAvailable") and iphone(d)]
    if phones:
        phone = next((d for d in phones if d.get("state") == "Booted"), phones[0])
        print("NoteAI iOS: выбран {}, iOS {} (SDK {}, {}).".format(
            phone["name"], ios, sys.argv[1], phone["udid"]), file=sys.stderr)
        print(phone["udid"])
        break
' "$sdk") || fail 'Не удалось прочитать список симуляторов Xcode.'
[[ -n "$device" ]] || fail "Нет доступного симулятора iPhone с iOS от 17.0 до версии SDK $sdk."

if [[ -n "$source_fixture" ]]; then
  run_tests
  exit 0
fi

cd -- "$repo_dir"
if [[ ! -s .output/server/index.mjs || ! -d .output/public ]]; then
  command -v npm >/dev/null || fail 'Для сборки NoteAI требуется npm.'
  printf 'NoteAI iOS: собирается сервер NoteAI с настройками из .env.example.\n'
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
    npm run build -- --dotenv .env.example || fail 'Не удалось собрать тестовый сервер NoteAI.'
fi

exec node --import tsx ios/scripts/server.ts "$fixture" bash "$ios_dir/scripts/test.sh" --with-fixture "$device"
