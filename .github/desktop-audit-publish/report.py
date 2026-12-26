import json
from pathlib import Path
import sys

capture, output = map(Path, sys.argv[1:3])
source = "0f2183078b93bd43e583ed361f961b78418de2ef"
revision = "adff5b4c9b396ddbcef3c915fe51d63f026e6b8a"
platforms = (
    ("Fedora 44 x86_64", "1.45.0-2", "fedora"),
    ("Debian 13 amd64", "1.45.0-1", "debian"),
    ("Linux x64, архив на Debian 13", "1.45.0", "portable"),
    ("Windows Server 2025 x64", "1.44.0", "windows-x64"),
)

def log(name):
    copies = list(capture.rglob(name + ".jsonl"))
    if len(copies) != 1:
        raise ValueError(f"{name}: expected one timing log, found {len(copies)}")
    rows = [json.loads(line) for line in copies[0].read_text(encoding="utf-8").splitlines()]
    if rows[0]["event"] != "start" or rows[0]["target_seconds"] != 7200:
        raise ValueError(f"{name}: unexpected start event")
    if rows[-1]["event"] != "passed" or rows[-1]["elapsed_seconds"] < 7200:
        raise ValueError(f"{name}: two-hour run did not pass")
    rounds = [row for row in rows if row["event"] == "round"]
    if [row["completed"] for row in rounds] != list(range(1, rows[-1]["completed"] + 1)):
        raise ValueError(f"{name}: inconsistent round journal")
    return rows[0], rows[-1]

def duration(seconds):
    m, s = divmod(int(seconds), 60)
    h, m = divmod(m, 60)
    return f"{h} ч {m:02} мин {s:02} с"

text = [
    "# LocalLS · аудит настольных сборок",
    "",
    f"Код приложения взят из `{source}`. Ревизия пакетов и зависимостей сборки — `{revision}`.",
    "",
    "| Окружение | Версия пакета | Длительность | Успешные циклы |",
    "|---|---|---:|---:|",
]

for platform, version, target in platforms:
    first, last = log(target)
    text.append(f"| {platform} | {version} | {duration(last['elapsed_seconds'])} | {last['completed']} |")

text.extend([
    "",
    "Fedora 44 и Debian 13 запускались в контейнерах GitHub Actions. Windows проверялась на Windows Server 2025. Для Linux использовались обычный пользователь, Xvfb и системное хранилище ключей. На Linux Electron запускался с включённой песочницей.",
    "",
    "В каждом цикле код передачи из установленного пакета отправлял и скачивал 10 файлов размером от 0 байт до 64 МиБ, сверял SHA-256, отменял активную отправку и повторял её после загрузки сохранённой очереди. Отдельно проверялись файлы размером 1 ГиБ. Регрессионные тесты охватили переподключение, подтверждение ключа хоста, восстановление незавершённых задач и SFTP без расширений LocalLS.",
    "",
    "Ревизия DEB выросла с `1.45.0` до `1.45.0-1`, RPM — с `1.45.0-1` до `1.45.0-2`. В изолированной установке `dpkg` обновил старый DEB и сохранил тестовый файл профиля. `cross-spawn` обновлён до `7.1.2` в зависимостях сборки обоих настольных клиентов.",
    "",
    "Штатный CI Fedora проверен с включённой песочницей Electron и полным набором GUI-тестов. [Проверка Fedora и Windows](https://github.com/grigorywork/LocalLS/actions/runs/52008935146).",
    "",
    "Проверка `npm audit --omit=dev` не обнаружила замечаний в npm-зависимостях приложения. Отчёт по инструментам сборки содержит восемь оставшихся замечаний, включая высокую серьёзность для `tar`.",
    "",
    "Архив Linux переиспользован побайтно из предрелиза `audit-0f21830`. Его SHA-256 проверена до запуска. Установщик Windows пересобран и установлен на Windows.",
    "",
    "[Журнал Linux](https://github.com/grigorywork/LocalLS/actions/runs/52005551074) · [Журнал Windows](https://github.com/grigorywork/LocalLS/actions/runs/52005551151)",
])

extra = output.parent / "interop-section.md"
if extra.is_file():
    text.extend(["", extra.read_text(encoding="utf-8").strip()])
output.write_text("\n".join(text) + "\n", encoding="utf-8")
