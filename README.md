# Galleria

Galleria is a self-hosted photo and video portfolio. Organize albums, publish a gallery, share private media and manage users from a browser.

Galleria 1.3 runs one Rust server for the gallery, API, media processing and background jobs. It serves a React and TypeScript client and stores accounts and gallery metadata in SQLite. The production container includes FFmpeg and runs without Node.js or PM2.

[Live demo](https://tedcharles.net) · [Docker Hub](https://hub.docker.com/r/tedcharles/galleria) · [Source](https://github.com/BuiltByTed/Galleria) · [Issues](https://github.com/BuiltByTed/Galleria/issues)

**Upgrading an existing gallery?** Read [Upgrading and protecting your data](#upgrading-and-protecting-your-data) before starting the new version.

## Quick start with Docker

On the Docker host, run the following commands to make the gallery available on loopback only.

```bash
mkdir -p "$HOME/galleria-data"
docker run -d \
  --name galleria \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v "$HOME/galleria-data:/data" \
  -e DATA_DIR=/data \
  -e GALLERIA_SUPERVISED=1 \
  tedcharles/galleria:v1.3.0
```

1. Open [the gallery](http://localhost:3000) on the host. For a remote server, use an SSH tunnel, for example `ssh -L 3000:127.0.0.1:3000 user@server`. Keep setup private until you create the first administrator.
2. Choose a site name, an administrator name, a username and a password. You can also choose Google sign-in. Local username accounts support MFA and passkeys. Email-based password recovery requires an account with an email address and a configured SMTP server.
3. Open [the admin panel](http://localhost:3000/admin), create an album and upload photos or videos. Allow processing to finish, review the results and publish the album when ready.
4. Check the running version with `curl -fsS http://127.0.0.1:3000/api/health`. The JSON includes `status`, `runtime`, `version` and the build `revision`.

The `tedcharles/galleria:latest` tag tracks production builds. Version tags such as `v1.3.0` pin a release. The `dev` tag tracks development builds.

### Build with Docker Compose

```bash
git clone https://github.com/BuiltByTed/Galleria.git
cd Galleria
mkdir -p "$HOME/galleria-data"
DATA_DIR="$HOME/galleria-data" docker compose up -d --build
```

The checked-in Compose file publishes port 3000 on all host interfaces. Restrict it to a trusted network during setup or change the mapping to `127.0.0.1:3000:3000` for a proxy running on the host. To persist the host storage path between Compose commands, set `DATA_DIR` to the absolute host directory in the project's `.env`. Compose mounts that directory at `/data` inside the container.

## Upgrading and protecting your data

1. Stop the server and save a complete copy of the data directory, including the original media, database, configuration and any SQLite sidecar files. Keep it outside the live volume. Save the previous image tag or executable, environment and volume mappings as well.
2. Keep the existing data mount. The Docker image defaults to `/app/data` for older Unraid templates. Installations using `DATA_DIR=/data` should continue to mount `/data`. A setup prompt on a configured installation is a reason to stop and verify the mount and configuration.
3. Start the new server with the same data directory. It migrates the SQLite schema on startup. **Sign in again** after switching from the Node server. The Rust server uses a new session format. Check the gallery, album visibility, sign-in, downloads, and any Google or SMTP integrations you use.
4. Review private video links created on older versions. Some old records grant access to the whole album because they have no video identifier. Revoke those links and create new video-only links where needed.

To roll back, stop the new server and preserve any changes made since the upgrade. Restore the matching pre-upgrade data, configuration and software together before restarting. Keep only one server writing to a gallery at a time.

### Database snapshots

```bash
# Running container
docker exec galleria galleria backup

# Native build, from the project root
./backend/target/release/galleria backup
```

The `backup` command (also available as `backup-database`) prints a new directory under `DATA_DIR/backups`. It takes a consistent SQLite snapshot, checks its integrity and copies `config.json` when present. An optional output directory selects a different parent for the snapshot. A container needs a persistent mount for that location. Keep copies off the host and manage retention yourself. Snapshots contain credentials and exclude photos and videos.

## Public access and configuration

Point your HTTPS reverse proxy at port 3000 over HTTP. This one port serves the browser application, API, images and video. Nginx Proxy Manager needs one proxy host and an SSL certificate. For nginx running on the Docker host, these directives belong in your existing TLS server block.

```nginx
server_name photos.example.com;
client_max_body_size 0;
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

The example lets Galleria handle upload limits. Set a lower proxy limit if appropriate. For a gallery first set up on localhost, set `DOMAIN=https://photos.example.com` to the real public origin and recreate the container. When the proxy runs in another container, connect both services to a private Docker network and use the gallery service name for the upstream.

Use **Admin → Settings** for branding, accounts, quality, notifications and integrations. Set deployment variables in the container environment or copy `.env.example` to `.env` in the native installation. For native runs, exported variables take precedence over `backend/.env`, which takes precedence over the root `.env`. Keep secrets out of source control.

| Variable | Purpose |
| --- | --- |
| `DOMAIN` | Public origin, such as `https://photos.example.com`. Setup otherwise records the browser origin. Set this when changing the public hostname. |
| `FRONTEND_DOMAIN` | Explicit frontend origin. Takes precedence over `DOMAIN`. |
| `API_URL` or `BACKEND_DOMAIN` | Public API origin for split-domain deployments. `API_URL` takes precedence. |
| `GALLERIA_ROOT` | Native installation root. Defaults to the working directory. Relative data paths resolve from here. |
| `DATA_DIR` | Persistent storage. Defaults to `./data` for native installations and `/app/data` in the image. Compose uses `/data` inside the container. |
| `BIND_HOST` | Listener address. Defaults to loopback for native installations and `0.0.0.0` inside Docker. |
| `PORT` and `BACKEND_PORT` | Override the default gallery port 3000 and compatibility port 3001. Publish the latter only if needed by an existing proxy. |
| `ALLOWED_ORIGINS` | Comma-separated trusted browser origins. Use full origins, including scheme and any nonstandard port. |
| `TRUSTED_PROXIES` | Addresses or subnets allowed to supply forwarded headers. Defaults to loopback, link-local and private networks. Narrow this to the actual proxy addresses, or use `none` for direct connections. |
| `GALLERIA_SUPERVISED` | Set to `1` only when a supervisor or container restart policy will restart the server after an administrator requests a restart. |
| `GALLERIA_INSTALL_ANALYTICS` | Off by default. Set to `true` to send installation and setup events with timestamps to galleria.website. Gallery analytics are configured separately. |

### Google OAuth and split domains

Create OAuth credentials in [Google Cloud Console](https://console.cloud.google.com) and configure **Settings → Google OAuth**. Register the redirect URI for the public origin serving your API.

- Single domain — `https://photos.example.com/api/auth/google/callback`
- Local installation — `http://localhost:3000/api/auth/google/callback`
- Separate API origin — `https://api.example.com/api/auth/google/callback`

To consolidate a split-domain installation, remove `BACKEND_DOMAIN` and `API_URL`, set `DOMAIN` to the public gallery origin, and remove or update any `FRONTEND_DOMAIN` override. Route requests to port 3000 and update the OAuth redirect URI. Review saved browser origins and sign-in options whenever the hostname changes.

### Security and privacy

- Give users the least access they need through the viewer, manager and administrator roles.
- Managers and administrators can view location metadata. Original downloads can include embedded metadata.
- Enabling AI title generation sends image thumbnails to OpenAI and may incur charges. Configure the API key under **Settings → OpenAI**.
- Use TLS for authenticated SMTP and test delivery after upgrading.
- Review access to old logs and analytics records. Rotate any exposed VAPID private key in push settings and resubscribe devices. Revoke private links or invitations exposed in old logs.

## Video encoding

Install FFmpeg and FFprobe on native hosts. On Linux x86-64, if either is unavailable, `restart.sh` installs checksum-verified [FFmpeg Builds](https://github.com/FFmpeg-Builds/FFmpeg-Builds) binaries for Galleria under `.releases/`. This fallback requires curl, tar, xz and sha256sum. It leaves system paths unchanged. Both tools are included in the image. Enable **Settings → Video Quality → Hardware Transcoding** to use compatible hardware. Available encoders depend on the FFmpeg build, drivers and devices. The server checks NVIDIA NVENC, Intel Quick Sync, AMD AMF, Apple VideoToolbox and VA-API.

For NVIDIA in Docker, install the host driver and [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html). Uncomment `runtime: nvidia` in `docker-compose.yml`. The Compose file already sets `NVIDIA_VISIBLE_DEVICES=all` and `NVIDIA_DRIVER_CAPABILITIES=compute,video,utility`. Recreate the container after enabling GPU access.

## Native builds and development

Install Git, a C toolchain, Rust through rustup, Node.js 22.13 or later with npm, and FFmpeg with FFprobe on your path. The repository pins Rust 1.98.0 in `rust-toolchain.toml`. Node.js builds the browser client and runs development tools.

```bash
git clone https://github.com/BuiltByTed/Galleria.git
cd Galleria
npm ci --include=dev
npm run build
npm run build:server
./backend/target/release/galleria serve
```

Open [the gallery](http://localhost:3000) and complete setup. Start the native server from the project root or set `GALLERIA_ROOT` to that directory. To run a debug build with the compiled client, use `cargo run --locked --manifest-path backend/Cargo.toml -- serve`.

For frontend development, run `npm run dev` from the root and open the Vite URL, normally `http://localhost:5173`. Vite forwards API requests to the Rust listener on port 3001. Use a separate `DATA_DIR` for development so local setup and media jobs cannot affect the live gallery.

### Checks

```bash
npm test
npm run lint
npm run validate-translations
```

`npm test` runs frontend and Rust tests, builds both components and exercises the release server with disposable storage. To check a local image, build it first and pass its tag to the deployment tests.

```bash
docker build -t galleria:local .
GALLERIA_TEST_IMAGE=galleria:local npm run test:deployment
```

### Deploying a native build with PM2

Linux hosts using `restart.sh` also need Bash, Python 3 with SQLite, `flock` and PM2. Install PM2 once with `npm install -g pm2`. Run the script from a separate source checkout when upgrading an existing Node deployment. Point `GALLERIA_INSTALL_DIR` at the existing installation that owns the configuration and data.

```bash
GALLERIA_INSTALL_DIR=/absolute/path/to/installation ./restart.sh
```

The GitHub workflow compiles the executable on a hosted Linux runner and verifies its SHA-256 on the target host. A manual run builds from source using the local Rust and C toolchains. The script prepares a new release in `.releases/` before stopping the previous Galleria processes. It verifies a private database and configuration snapshot for an existing gallery, starts one native process under PM2 and checks the running version, revision and browser bundle on both ports. If startup verification fails, it attempts to restore the saved database, configuration and previous processes. The PM2 process list is saved after verification. Run `pm2 startup` and follow the printed instructions to configure startup on boot.

The repository's [production workflow](https://github.com/BuiltByTed/Galleria/blob/master/.github/workflows/prod-update.yml) and [development workflow](https://github.com/BuiltByTed/Galleria/blob/master/.github/workflows/devel-update.yml) target self-hosted runners. Review the runner labels, installation path and deployment environment before using them on another host.

### Common tasks

| Task | Command |
| --- | --- |
| Show container logs | `docker logs --tail 100 galleria` |
| Restart the container | `docker restart galleria` |
| Find the active PM2 process | `pm2 list` |
| Show logs for that process | `pm2 logs <id>` |
| Restart that process | `pm2 restart <id>` |
| Show native CLI commands | `./backend/target/release/galleria --help` |
| Test video encoders in Docker | `docker exec galleria galleria test-gpu` |
| Optimize an album offline | `./backend/target/release/galleria optimize-all-images --album "Summer"` |
| Print the resolved native data directory | `./backend/target/release/galleria data-dir` |

Run maintenance commands against the intended `DATA_DIR`. Stop writes and take a full backup before repairs. `normalize-all-filenames`, `collapse-spaces-in-db`, `sync-db-to-disk` and `fix-duplicate-images` preview changes unless you pass `--apply`. Bulk album deletion requires `--confirm-delete-all-albums`.

## Project layout

| Location | Contents |
| --- | --- |
| `backend/src/main.rs` | Server startup and maintenance commands |
| `backend/src/lib.rs` | HTTP routing and middleware |
| `backend/src/schema/` | SQLite schema and migrations |
| `frontend/src/` | React application |
| `frontend/dist/` | Compiled browser assets served by Rust |
| `DATA_DIR/config.json` | Private configuration managed through the admin panel |
| `DATA_DIR/gallery.db` | SQLite database |
| `DATA_DIR/photos/` | Original photos and videos |
| `DATA_DIR/optimized/`, `DATA_DIR/video/` | Generated images and streaming media |
| `scripts/` | Translation, test and deployment tools |

## Languages

Galleria ships with 37 languages. Choose the gallery language in **Settings → General**. The browser loads the selected catalog on demand. The Rust binary embeds email and push notification translations. See [Maintaining translations](https://github.com/BuiltByTed/Galleria/blob/master/TRANSLATION_WORKFLOW.md) to contribute.

Supported languages include Basque, Bulgarian, Burmese, Catalan, Chinese (Simplified), Croatian, Czech, Danish, Dutch, English, Filipino, Finnish, French, German, Greek, Hungarian, Indonesian, Italian, Japanese, Korean, Latin, Lithuanian, Malay, Norwegian, Polish, Portuguese, Romanian, Russian, Serbian, Slovak, Slovenian, Spanish, Swedish, Thai, Turkish, Ukrainian and Vietnamese.

Built by [Ted Charles](https://tedcharles.net) · [Contact](mailto:me@tedcharles.net)
