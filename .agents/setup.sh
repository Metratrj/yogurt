#!/usr/bin/env bash
set -euo pipefail

# Allow non-interactive shells (BASH_ENV=~/.bashrc) to pick up PATH exports
sed -i '/case \$- in/,/esac/d' ~/.bashrc 2>/dev/null || true

# 1. Ensure Node.js 24 (matches .nvmrc) and pnpm 10.7.0 (matches packageManager)
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v24.* ]]; then
  NVM_ROOT=""
  if [ -s "/opt/nvm/nvm.sh" ]; then
    NVM_ROOT="/opt/nvm"
  elif [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    NVM_ROOT="${NVM_DIR:-$HOME/.nvm}"
  fi
  if [ -n "$NVM_ROOT" ]; then
    export NVM_DIR="$NVM_ROOT"
    set +u
    # shellcheck disable=SC1091
    . "$NVM_DIR/nvm.sh"
    nvm install 24
    nvm alias default 24
    NODE24_DIR="$(dirname "$(dirname "$(nvm which 24)")")"
    set -u
    if [ "$NVM_DIR" = "/opt/nvm" ] && [ -w "/opt/nvm" ]; then
      ln -sfn "$NODE24_DIR" /opt/nvm/current
      export PATH="/opt/nvm/current/bin:$PATH"
      grep -qxF 'export PATH="/opt/nvm/current/bin:$PATH"' ~/.bashrc || echo 'export PATH="/opt/nvm/current/bin:$PATH"' >> ~/.bashrc
    else
      export PATH="$NODE24_DIR/bin:$PATH"
      grep -qxF "export PATH=\"$NODE24_DIR/bin:\$PATH\"" ~/.bashrc || echo "export PATH=\"$NODE24_DIR/bin:\$PATH\"" >> ~/.bashrc
    fi
  fi
elif [ -d "/opt/nvm/current/bin" ]; then
  grep -qxF 'export PATH="/opt/nvm/current/bin:$PATH"' ~/.bashrc || echo 'export PATH="/opt/nvm/current/bin:$PATH"' >> ~/.bashrc
fi

if ! command -v pnpm >/dev/null 2>&1 || [ "$(pnpm -v)" != "10.7.0" ]; then
  npm install -g pnpm@10.7.0
fi

# 2. Linux native build, audio, and Playwright/Electron runtime dependencies
if [ "$(uname -s)" = "Linux" ] && command -v apt-get >/dev/null 2>&1; then
  APT_PACKAGES=(
    libpulse-dev
    pkg-config
    pulseaudio
    libvulkan-dev
    glslc
    spirv-headers
    ffmpeg
    xvfb
    gstreamer1.0-plugins-good
    libasound2-data
    libasound2t64
    libevent-2.1-7t64
    libevent-core-2.1-7t64
    libgstreamer-plugins-good1.0-0
    libgstreamer1.0-0
    libicu74
    libxi6
    libxrender-dev
    libxrender1
  )
  MISSING_PKGS=()
  for pkg in "${APT_PACKAGES[@]}"; do
    if ! dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null | grep -q "install ok installed"; then
      MISSING_PKGS+=("$pkg")
    fi
  done
  if [ "${#MISSING_PKGS[@]}" -gt 0 ]; then
    SUDO=""
    if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
      SUDO="sudo"
    fi
    $SUDO apt-get update -qq
    $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${MISSING_PKGS[@]}"
  fi
fi

# 3. Pinned Rust toolchains used by app/native/*/rust-toolchain.toml
if command -v rustup >/dev/null 2>&1; then
  if ! rustup toolchain list | grep -q '^1\.90\.0'; then
    rustup toolchain install 1.90.0 --profile minimal -c clippy
  elif ! rustup component list --toolchain 1.90.0 --installed | grep -q '^clippy'; then
    rustup component add --toolchain 1.90.0 clippy
  fi
  if ! rustup toolchain list | grep -q '^1\.88\.0'; then
    rustup toolchain install 1.88.0 --profile minimal
  fi
fi

# 4. Workspace dependencies
pnpm install --frozen-lockfile

# 5. Build native helpers (skipping whisper-server) and Electron app bundle
YOGURT_NO_WHISPER=1 pnpm -C app build
