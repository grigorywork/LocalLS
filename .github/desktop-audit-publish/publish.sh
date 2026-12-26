#!/usr/bin/env bash
set -Eeuo pipefail

repo=grigorywork/LocalLS
tag=desktop-audit-adff5b4
revision=adff5b4c9b396ddbcef3c915fe51d63f026e6b8a
old_tag=audit-0f21830
linux_run=52005551074
windows_run=52005551151
pack="$RUNNER_TEMP/localls-release"
captured="$RUNNER_TEMP/localls-captured"
mkdir -p "$pack" "$captured"

for run in "$linux_run" "$windows_run"; do
  gh run view "$run" -R "$repo" --json status,conclusion --jq '.status + "/" + .conclusion' | grep -Fx completed/success
done
for variant in fedora debian portable; do
  gh run download "$linux_run" -R "$repo" --name "desktop-audit-$variant" --dir "$captured/$variant"
done
gh run download "$windows_run" -R "$repo" --name desktop-audit-windows-rebuild --dir "$captured/windows"

for filename in LocalLS-Fedora-x64-adff5b4.rpm LocalLS-Debian13-amd64-adff5b4.deb LocalLS-Windows-x64-adff5b4-Setup.exe; do
  mapfile -t matches < <(find "$captured" -type f -name "$filename")
  test "${#matches[@]}" -eq 1
  cp -- "${matches[0]}" "$pack/$filename"
done

gh release download "$old_tag" -R "$repo" --pattern LocalLS-Linux-x64-0f21830.tar.gz --dir "$pack"
(
  cd "$pack"
  echo 'fa95c3b6af67ea269ab8244bc1fd30b3deb7fda59f27d525fdfab54054e74446  LocalLS-Linux-x64-0f21830.tar.gz' | sha256sum --check
)
cp .github/desktop-audit-publish/interop-section.md "$pack/"
python3 .github/desktop-audit-publish/report.py "$captured" "$pack/LocalLS-desktop-audit-adff5b4.md"
cp .github/desktop-audit-publish/LocalLS-desktop-audit-adff5b4.patch "$pack/"
rm -- "$pack/interop-section.md"
(
  cd "$pack"
  sha256sum LocalLS-* > SHA256SUMS-desktop-adff5b4.txt
  sha256sum --check SHA256SUMS-desktop-adff5b4.txt
)

gh release create "$tag" -R "$repo" --target "$revision" --draft --prerelease \
  --title 'LocalLS Desktop Audit adff5b4' --notes-file "$pack/LocalLS-desktop-audit-adff5b4.md"
gh release upload "$tag" -R "$repo" "$pack"/*
gh api "repos/$repo/releases" --paginate --jq ".[] | select(.tag_name==\"$tag\")" \
  > "$RUNNER_TEMP/localls-uploaded-assets.json"
python3 - "$pack" "$RUNNER_TEMP/localls-uploaded-assets.json" <<'PY'
import hashlib
import json
from pathlib import Path
import sys
folder, manifest = map(Path, sys.argv[1:])
response = json.loads(manifest.read_text())
assert response["draft"]
ref = {a["name"]: a for a in response["assets"]}
assert set(ref) == {p.name for p in folder.iterdir()}
for file in sorted(folder.iterdir()):
    with file.open("rb") as stream:
        sha = hashlib.file_digest(stream, "sha256").hexdigest()
    a = ref[file.name]
    assert a["size"] == file.stat().st_size, file
    assert a["digest"] == "sha256:" + sha, file
    print(sha, file.name, a["size"], flush=True)
PY
gh release edit "$tag" -R "$repo" --draft=false --prerelease
gh release view "$tag" -R "$repo" --json url,isDraft,isPrerelease --jq '.'
