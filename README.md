<div align="center">

# Hytale Server Manager

[![Download Latest Release](https://raw.githubusercontent.com/Stormster/hytale-server-manager/badges/download.svg)](https://github.com/Stormster/hytale-server-manager/releases/latest)
[![Installs](https://raw.githubusercontent.com/Stormster/hytale-server-manager/badges/installs.svg)](https://github.com/Stormster/hytale-server-manager/releases)

**Run and manage Hytale dedicated servers from your desktop.**<br>
Multiple instances, a live console, backups, mods, and port forwarding in one window.

</div>

<img src="assets/dashboard-screenshot.png?v=4" alt="Dashboard showing five servers: two running with CPU, RAM and player charts, one starting, one stopped with an update available, and one crashed and waiting to restart">

## Features

**Monitoring**

- **Dashboard** – Every server at a glance: status, uptime, CPU, RAM and player count with live charts, the last backup and the next scheduled one. Start, stop, restart, back up, and drag to reorder.
- **Console** – Live server output with a filter (text or regex, and INFO / WARN / ERROR levels), a command picker with sub-commands, favorites and command history, and the CPU, RAM and player charts beside the log.
- **Crash handling** – A crashed server is restarted automatically with growing delays (10 s up to 5 min, five attempts), and you can cancel a pending restart or turn it off per server. Desktop notifications tell you about crashes and restarts.

**Backups and updates**

- **Backups** – Full instance backups and Hytale's own world snapshots, with rename, delete and restore. Restores are staged first so a failed copy does not take out a working server.
- **Scheduled backups** – Run every N hours or daily at a set time, with retention that keeps the newest N backups and anything younger than D days. Retention only removes automatic backups; manual and before-update backups are never deleted for you.
- **Updates** – Check for server updates, update every instance at once, warn players and shut down gracefully first, and switch between the release and pre-release channels. A backup can be taken before each update.

**Running it day to day**

- **Tray and startup** – Closing the window can hide it to the tray. The manager can start with Windows (or at login on Linux), minimized, and each server can be set to start when the manager opens.
- **Graceful stop** – Stopping gives the server a save window (90 s by default) before it is killed.
- **Multiple instances** – Create, add or import as many servers as you like and switch between them.
- **Mods** – Drag in `.jar` files, enable or disable mods, check for Nitrado plugin updates, and install the Nitrado mods that other features depend on.
- **Configuration** – Edit `config.json`, `whitelist.json`, `bans.json` and world configs through form editors or raw JSON, with a warning before you leave unsaved changes.
- **Port forwarding** – Per-port firewall status (one-click rules on Windows, which need admin; ufw, firewalld or iptables/nft commands shown on Linux), UPnP discovery, local and public IP with a hide toggle for streaming, and copy-to-clipboard connection info.

**Safety**

- **Self-updates** – The app offers new versions itself (**Updates → Update now**). Update packages are signed and verified before they are installed, and running servers are stopped safely first.
- **Warnings** – A notice when servers the manager remembers are missing from disk, and a warning when the servers folder sits inside a cloud-synced folder such as OneDrive, which can corrupt live worlds.
- Servers left running by a crash of the manager are found and shut down cleanly the next time you open it, and config and settings files are written so that a crash mid-save cannot corrupt them.

<details>
<summary>More screenshots</summary>

<img src="assets/console-screenshot.png?v=4" alt="Console with a filtered log, command favorites and history, and CPU, RAM and player charts">

<img src="assets/backups-screenshot.png?v=4" alt="Backups list and the backup schedule panel with retention settings">

</details>

## Hytale Manager Pro

Pro adds scheduled server updates, a JSON checker and custom console commands. [Get or recover a license](https://hytalemanager.com/license), paste your key into the **Pro** tab, select **Save**, then **Download & install addon** and **Restart**.

The base manager remains free. An installation uses a random ID shared by the manager and the addon. After initial online verification, the addon can keep working offline for up to 30 days since the last successful check.

## Requirements

- **Windows** or **Linux** (Ubuntu 22.04+, Debian, Fedora, Arch, and similar)
- **Java 25+**, [Temurin](https://adoptium.net/temurin/releases) recommended
- A **Hytale account**, used to authenticate and download server files

## Getting started

1. Download the installer from the [latest release](https://github.com/Stormster/hytale-server-manager/releases/latest):
   - **Windows:** the `..._x64-setup.exe`.
   - **Linux:** the `.AppImage` or the `.deb`. See [Linux](#linux).
2. Launch the app and pick a folder to keep your servers in (the suggested default is `Hytale Servers` in your home folder).
3. Sign in with your Hytale account when prompted. This is what lets the app download server files.
4. Create your first instance and hit start.

## Linux

- **AppImage** works on any distro: `chmod +x` the file and run it.
- **.deb** is for Debian, Ubuntu and derivatives: `sudo apt install ./<file>.deb`.
- Needs **Java 25+** installed on the system, same as on Windows.
- **Tray:** needs `libayatana-appindicator3` (or `libappindicator3`) and a desktop with a StatusNotifier tray host, such as KDE or a GNOME with the AppIndicator extension. The `.deb` depends on `libayatana-appindicator3-1`, so it is installed with the package; you still need the tray host. Without a working tray the app still runs; the close button then quits it instead of hiding it.
- **Firewall:** the app never changes firewall rules on Linux. Port Forwarding shows the commands to run for `ufw` (for example `sudo ufw allow 5520/udp`), `firewalld` or iptables/nft.
- **Data:** settings are in `~/.config/HytaleServerManager`; addons and the downloader are in `~/.local/share/HytaleServerManager` (`XDG_CONFIG_HOME` and `XDG_DATA_HOME` are honored). Data already in `~/HytaleServerManager` from older versions stays there.

## Where your data lives

- **Settings:** `%APPDATA%\HytaleServerManager` on Windows, the folders above on Linux.
- **Servers:** the folder you picked on first launch. New setups suggest `%USERPROFILE%\Hytale Servers` (`~/Hytale Servers` on Linux). Existing setups keep their folder.
- Updating or uninstalling the manager never touches your servers folder.

## Updating

The app keeps itself up to date: when a new version is out it offers to install it (**Updates → Update now**), stops your running servers safely first, and restarts on the new version. On a `.deb` install your system asks for your password to install the update.

Coming from 3.x? Download 4.0 from the [latest release](https://github.com/Stormster/hytale-server-manager/releases/latest) by hand once; after that, updates are in-app. If you installed the old `.msi`, run the new `.exe`: it removes the MSI version (it may ask first) and keeps your settings and servers.

## Support

Found a bug or want to ask for something? Open a [GitHub issue](https://github.com/Stormster/hytale-server-manager/issues).

If you want to help with development, see [CONTRIBUTING.md](CONTRIBUTING.md) and [DEVELOPMENT.md](DEVELOPMENT.md).
