#!/usr/bin/env bash
set -Eeuo pipefail

variant=$1
phase=$2
out=/work/desktop-audit-output
portable="$out/LocalLS-Linux-x64-0f21830.tar.gz"
if [[ $phase == soak ]]; then
  cd /work/linux
  runuser -u localls-ui -- python3 ../.github/desktop-audit/soak.py \
    linux "$variant" /opt/localls/resources/app.asar "$out/$variant-soak"
  runuser -u localls-ui -- env DEBUG=pw:browser LOCALLS_RUN_OUTPUT="$out/$variant-gui-final" \
    bash tools/run-ui-fedora.sh ui-smoke queue-preview-ui
  exit
fi
test "$phase" = prepare
work=$(mktemp -d)
kernel=$(uname -m)
test "$kernel" = x86_64
cat /etc/os-release
mkdir -p "$work/runtime" /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix

if [[ $variant == fedora ]]; then
  dnf -y install nodejs npm python3 rpm-build openssl gtk3 nss alsa-lib libXScrnSaver libXtst libsecret at-spi2-atk mesa-libgbm xorg-x11-server-Xvfb dbus-daemon dbus-tools gnome-keyring openssh-clients desktop-file-utils openbox tar xz unzip liberation-sans-fonts findutils file procps-ng shadow-utils ffmpeg-free
else
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates nodejs npm python3 dpkg-dev libgtk-3-0t64 libnss3 libasound2t64 libxss1 libxtst6 libsecret-1-0 libgbm1 libatspi2.0-0t64 xvfb xauth dbus-x11 gnome-keyring openbox openssl desktop-file-utils xdg-utils fonts-liberation procps xz-utils libglib2.0-bin util-linux ffmpeg
fi

useradd --create-home --shell /bin/bash localls-ui
tar --no-same-owner -xzf "$portable" -C "$work/runtime"
bundle="$work/runtime/linux-unpacked"
chmod 0755 "$work" "$work/runtime" "$bundle"
cd /work/linux
python3 ../tools/check_versions.py
npm ci --ignore-scripts
node -e "require('node:assert/strict').equal(require('./node_modules/cross-spawn/package.json').version, '7.1.2')"
ffmpeg -version | sed -n '1p'

case "$variant" in
  fedora)
    rpm_top="$work/rpmbuild"
    mkdir -p "$rpm_top"/{BUILD,BUILDROOT,RPMS,SOURCES,SPECS,SRPMS}
    mkdir "$work/payload"
    mv "$bundle" "$work/payload/app"
    cp tools/localls.desktop assets/icon.png "$work/payload/"
    tar -C "$work/payload" -czf "$rpm_top/SOURCES/localls-payload.tar.gz" .
    rpmbuild -bb --define "_topdir $rpm_top" tools/localls.spec
    rpm="$out/LocalLS-Fedora-x64-adff5b4.rpm"
    cp "$rpm_top"/RPMS/x86_64/localls-*.rpm "$rpm"
    rpm -K "$rpm"
    test "$(rpm -qp --qf '%{VERSION}-%{RELEASE}' "$rpm")" = 1.45.0-2
    sha256sum "$rpm"
    dnf -y install "$rpm"
    node tools/verify-package.cjs "$rpm"
    installed=/opt/localls
    ;;
  debian)
    mv "$bundle" node_modules/electron/dist
    mv node_modules/electron/dist/localls node_modules/electron/dist/electron
    node tools/build-deb.cjs node_modules/electron/dist/resources/app.asar "$work/deb"
    deb="$out/LocalLS-Debian13-amd64-adff5b4.deb"
    cp "$work"/deb/LocalLS-*.deb "$deb"
    dpkg --compare-versions "$(dpkg-deb -f "$deb" Version)" gt 1.45.0
    sha256sum "$deb"
    DEBIAN_FRONTEND=noninteractive apt-get install -y "$deb"
    node tools/verify-deb.cjs "$deb"
    installed=/opt/localls
    ;;
  portable)
    # Use the portable layout directly. The harness resolves it at the
    # conventional path so the Electron check can assert its exact ASAR.
    mv "$bundle" /opt/localls
    chown -R localls-ui:localls-ui /opt/localls
    installed=/opt/localls
    ;;
  *) exit 2 ;;
esac
test -x "$installed/localls"

npm test | tee "$out/$variant-unit-tests.txt"
install -d -o localls-ui -g localls-ui "$out/$variant-gui" "$out/$variant-gui-final" "$out/$variant-soak"
runuser -u localls-ui -- env DEBUG=pw:browser LOCALLS_RUN_OUTPUT="$out/$variant-gui" \
  bash tools/run-ui-fedora.sh native-vault ui-smoke connection-state-smoke queue-preview-ui
timeout 500s runuser -u localls-ui -- env LOCALLS_AUDIT_LARGE_MIB=1024 \
  node ../.github/desktop-audit/transfer.cjs linux "$installed/resources/app.asar" 0 \
  | tee "$out/$variant-large.txt"
