# Linux and macOS setup

## Development on a new machine

From a checkout, run:

```sh
bash scripts/setup-desktop.sh --install
```

The script installs Debian/Ubuntu or Fedora build libraries, the Node version in
`.nvmrc`, pnpm 10.27.0, Rust and locked frontend dependencies. On macOS it uses
Apple Command Line Tools; if absent, finish Apple's installer and rerun the script.
CMake and Clang are also required on the build machine for the bundled Whisper engine.
On macOS, install CMake separately if it is missing (for example `brew install cmake`).

Open a new terminal, then:

```sh
nvm use
pnpm doctor:desktop
pnpm tauri dev
```

The Tauri launcher selects a free port starting at 1420 and gives the same port
to Vite and the WebView. Other running projects are not stopped. `pnpm dev` still
uses the fixed frontend-only port; use `pnpm tauri dev` for the complete app.

To create a local Debian package, run `pnpm tauri build --bundles deb` after the
setup step. The launcher detects the native host and target architecture and
prepares the matching Claude package when it is available. Development never
declares the optional directory as a static Tauri resource. A package build adds
the resource through Tauri's runtime configuration only after its manifest and
required files exist. If the optional package is not installed, Luczor still
starts and Claude remains visibly unavailable with a concrete readiness reason.

`pnpm tauri dev` also verifies all direct dependencies from `package.json` before
starting Vite. If a checkout has stale or incomplete `node_modules` data after an
update, the launcher runs `pnpm install --frozen-lockfile` once and verifies the
result. This keeps imports such as `@vue-flow/core` consistent on Windows, Linux
and macOS without changing the locked dependency versions.

## Installing the app without development tools

Node, pnpm, Rust, CMake and Clang are build tools and are not required by end users.
Whisper is linked into the app and the installer includes a multilingual speech model
(about 60 MB). Speech input works locally without Python, a system Whisper installation,
CUDA or a voice-server account. Microphone access still requires OS permission.

`pnpm tauri dev/build/bundle` prepares and verifies the pinned model automatically on
the build machine. Before invoking Cargo directly, run `node scripts/prepare-voice-runtime.mjs`
from the app directory. Release builds reject a missing or corrupt model and a disabled
`whisper_rs` feature. A previous standalone Whisper installation is not needed.

On Debian/Ubuntu, install the `.deb` through the package manager, which resolves
WebKitGTK, GTK, PipeWire, GBM, X11/Wayland and libxdo runtime dependencies:

```sh
sudo apt install ./Luczor_VERSION_amd64.deb
```

Use the actual downloaded filename. The Debian package declares the required GStreamer
base/good/bad plugins as mandatory dependencies, so installation through apt or
a graphical package manager installs them automatically, including when recommended
packages are disabled. Internet access or an existing local package cache is needed
for missing dependencies. A raw `dpkg -i` does not download dependencies; use apt
as shown above. Existing binaries are not updated by source changes.

### Updating an existing installation

Installations with a release build update themselves after an administrator
published a new version; see `docs/desktop-updates.md`. The manual way below
always works as well.

Install the newer `.deb` over the existing one with the same command, or open it
with the graphical package installer:

```sh
sudo apt install ./Luczor_NEWVERSION_amd64.deb
```

No prior uninstall and no `--reinstall` is needed, provided the package version is
higher than the installed one. The package manager keeps an installed build of an
equal version, so every delivered build must be bumped (`pnpm bump <version>`) and
the delivered commit tagged `v<version>`. `node scripts/check-release-version.cjs`
and the package workflow reject a package version that is not above the highest
`v*` tag. Chats, settings, models and the keyring are not touched by an update.

Luczor may keep running during the update, also hidden in the tray. The running
window then shows **Neue Luczor-Version installiert** within about ten seconds.
**Jetzt neu starten** quits through the same path as the tray menu **Beenden**
(running jobs are stopped and saved) and starts the installed version. **Später**
keeps the previous version running until the next quit. Nothing is terminated by
the package itself.

### Uninstalling on Debian/Ubuntu

Close Luczor through the tray menu **Beenden** first. Window-X only hides the app;
removing a package does not close an already running process.

New DEBs include **Luczor deinstallieren** in the applications menu (English:
**Uninstall Luczor**) and as a right-click action on the Luczor launcher. It shows
a confirmation dialog and then the system's graphical administrator prompt
(polkit, `pkexec`); no terminal is involved. This needs `zenity` or `kdialog` and
`pkexec`, which the package recommends and Ubuntu desktops ship. Without them the
entry opens a terminal instead, displays the exact package and asks for `sudo`
authorization and the APT confirmation. A cancelled
confirmation, authorization failure or package-manager lock does not report a
successful uninstall. No package locks are forcibly removed. AppStream metadata
also identifies the app to compatible software managers; available GUI actions
depend on the Ubuntu software manager and its DEB support.

Existing installations can be removed without updating first:

```sh
sudo apt remove luczor
```

The production **package name is `luczor`**, even though its executable is named
`tauri-app`. The separately installed test application uses a different package:

```sh
sudo apt remove luczor-local-test
```

Choose the intended variant. Neither uninstall launcher removes the other one.
To inspect both installed identities first:

```sh
dpkg-query -W -f='${Package}\t${Status}\n' luczor luczor-local-test
```

One missing variant can make that query return a nonzero exit code; it does not
mean that the other displayed installed package is missing.

The source-checkout helper provides the same removal flow for old DEBs:

```sh
bash scripts/uninstall-linux.sh --check
bash scripts/uninstall-linux.sh --package luczor
# For the separate test build:
bash scripts/uninstall-linux.sh --package luczor-local-test
```

`--check` is read-only. Installed helpers live at
`/usr/share/de.luczor.desktop/uninstall.sh` and
`/usr/share/de.luczor.desktop.local-test/uninstall.sh`; they are invoked with
`/bin/bash`, so executable-bit differences from Windows checkouts cannot break
the launcher. The helper removes through APT, never by deleting system files
itself. It does not purge data or run `autoremove`.

Chats, memories, settings, keyring entries, downloaded models and external
project/model directories remain intact. After a confirmed removal the helper
deletes the current user's autostart entry in `~/.config/autostart` if it starts
exactly the removed program; entries of other users or other programs are left
alone. A Luczor window that is still open shows **Luczor wurde deinstalliert**
and keeps running until it is closed through the tray menu.

An AppImage or a `pnpm tauri dev` checkout has no DEB installation to remove.
The helper reports that the selected package is absent and leaves those files
alone. Stop the development process or portable app and manage its exact file
through the file manager. Do not uninstall shared Node/Rust/system dependencies
just to remove a development checkout.

The package workflow now tests artifact identity, installation over an older
package, a repeated installation of the same version and removal, including
preservation of synthetic user data. Its checker defaults to read-only artifact
inspection; installation and removal require an explicit disposable Linux CI mode. This is not a command to run against a personal
installation.

References: [Ubuntu package management](https://documentation.ubuntu.com/server/how-to/software/package-management/)
and [Tauri Debian file packaging](https://v2.tauri.app/distribute/debian/).

For portable Linux packages, build on the
oldest supported distribution (the workflow uses Ubuntu 24.04; 22.04 lacks the
PipeWire 1.x headers the screen-capture bindings need). A package built
locally on Ubuntu 26.04 is only a local test artifact, not proof of compatibility
with older distributions. Fedora development is supported by the setup script;
RPM/AppImage distribution is not included in this workflow.

On macOS 13.3 or later, open the DMG and move Luczor to Applications. The workflow
builds an Apple Silicon app (a universal build is not possible because the app
bundles the build host's Node runtime). macOS supplies the WebView;
microphone, screen recording and accessibility permissions must be granted by
the user in macOS when using those features. These permissions cannot be bundled.

The manual GitHub Actions workflow **Linux and macOS test packages** builds native
packages and uploads artifacts. It does not publish a release. macOS production
distribution still requires Apple signing and notarization, using the existing
release-readiness process. Test builds do not bypass Gatekeeper.

## Models and speech

### Existing Linux installs: WebKit multimedia warnings

`fakevideosink not found` and `WebVTT encoder` refer to missing GStreamer
plugins, not CUDA or model memory. Repair only the multimedia packages with:

```sh
bash scripts/setup-desktop.sh --install-media
pnpm tauri dev
```

This does not reinstall Node/Rust or download models. Ubuntu/Debian use
`gstreamer1.0-tools` plus `gstreamer1.0-plugins-base`, `-good`, and `-bad`;
Fedora uses `gstreamer1` plus `gstreamer1-plugins-base`, `-good`, and `-bad-free`.
The repair checks both elements with `gst-inspect-1.0`. The desktop doctor also
checks them; development startup prints an actionable warning without blocking
ordinary chat. New Debian packages require the plugin packages explicitly.

The appindicator deprecation message is separate and does not establish an app
crash. `Finished dev profile` followed by `Running target/debug/tauri-app`
means the build succeeded. Earlier failed invocations in a pasted terminal history
must not be confused with the final invocation.

### Small NVIDIA laptops: diagnose the actual model route

4 GiB of physical VRAM alone does not establish model readiness. In Luczor's
Systemstatus / LocalModel, check the selected model ID, published catalog
availability, installed model and Linux runtime, readiness reason, and GPU offload.
The Qwen3-4B Q4_K_M admin laptop preset is initially a disabled draft; it requires
matching runtime/template/evaluation evidence and catalog publication. Merely
adding the draft does not install or activate the model on any device.

For a hardware snapshot on the affected NVIDIA laptop (read-only):

```sh
nvidia-smi --query-gpu=name,driver_version,memory.total,memory.free --format=csv
free -h
```

If NVIDIA's tool cannot connect to the driver, investigate the driver first.
Successful `nvidia-smi` still does not prove the selected llama-server has a CUDA
backend. Use the app's measured readiness/offload status for that conclusion.
Automatic resource mode may distribute layers between GPU and CPU/RAM, subject
to signed model limits; CPU-resident layers also compute on CPU. SSD paging is
not additional fast VRAM. Do not lower memory safeguards to bypass a missing
runtime, unpublished model, or failed readiness probe.

Plugin references:
https://gstreamer.freedesktop.org/documentation/debugutilsbad/fakevideosink.html
and https://gstreamer.freedesktop.org/documentation/subenc/webvttenc.html.

Model policy and public trust are supplied by the backend. A production deployment
of the signing-key endpoint must exist. Model weights, a platform-matching
`llama-server` runtime and speech assets are separate signed resources; this setup
does not invent artifact hashes or distribute Windows binaries on Linux/macOS.
Their platform builds and signed catalog entries must be provided before these
optional local features are available. PHP/Composer are needed only for developing
the separate backend, not for using the desktop app.

The managed Claude worker is selected per platform and architecture. Windows uses
`claude.exe`/`node.exe`; Linux and macOS use their native `claude`/`node` assets.
Static Tauri configurations never require this optional directory. The project
launcher adds it only to a package build whose generated runtime matches the host
and target. Cross-target builds omit the bundle because the host Node executable
must have the same platform as the packaged worker. This is independent of the
ordinary Luczor chat and of the local `llama-server` model path.

References: https://v2.tauri.app/start/prerequisites/ and
https://v2.tauri.app/distribute/debian/ and
https://v2.tauri.app/distribute/macos-application-bundle/.
