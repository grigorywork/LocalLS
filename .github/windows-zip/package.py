import hashlib
from pathlib import Path
import shutil
import sys
import zipfile

installer, archive = map(Path, sys.argv[1:])
assert installer.name == "LocalLS-Windows-x64-adff5b4-Setup.exe"
expected = "119b9d030259bb73580ce29de2886d306d33b4080701e8085540dc366f9d16f7"
entry = zipfile.ZipInfo(installer.name, date_time=(2026, 12, 26, 22, 47, 38))
entry.create_system = 3
entry.external_attr = 0o100644 << 16

with zipfile.ZipFile(archive, "w") as output, installer.open("rb") as source:
    with output.open(entry, "w") as target:
        shutil.copyfileobj(source, target, 1024 * 1024)
with zipfile.ZipFile(archive) as output:
    assert output.namelist() == [installer.name]
    with output.open(installer.name) as stream:
        assert hashlib.file_digest(stream, "sha256").hexdigest() == expected
with archive.open("rb") as stream:
    print(hashlib.file_digest(stream, "sha256").hexdigest())
