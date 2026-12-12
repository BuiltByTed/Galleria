use anyhow::{Context, Result, bail, ensure};
use galleria::{
    App, ai, maintenance, photos, schema, security, setup, static_json, telemetry, trackers, video,
};
use std::{env, net::SocketAddr, path::PathBuf, time::Duration};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const USAGE: &str = r#"galleria [serve]
  data-dir                           Print the resolved data directory
  backup [output-directory]          Copy and verify SQLite and configuration
  migrate                            Apply compatible schema and config changes
  reset-colors                       Explicitly restore default colors
  generate-favicons | generate-static-json
  optimize-all-images [--album NAME] [--force] [--concurrency N]
  optimize-new-image ALBUM FILE
  generate-ai-titles [--force]
  reprocess-all-videos | generate-master-playlists [--force] | test-gpu
  check-version-update | check-disk-space | check-album-milestones
  check-album-images ALBUM | compare-db-and-json ALBUM
  sync-db-to-disk | normalize-all-filenames | collapse-spaces-in-db |
  fix-duplicate-images                Preview a repair, pass --apply to write
  delete-all-albums --confirm-delete-all-albums
Set GALLERIA_ROOT to the installation path and DATA_DIR to the gallery storage path."#;

fn paths() -> Result<(PathBuf, PathBuf)> {
    let root = env::var_os("GALLERIA_ROOT")
        .map(PathBuf::from)
        .unwrap_or(env::current_dir()?)
        .canonicalize()?;
    for file in ["backend/.env", ".env"] {
        let path = root.join(file);
        if path.try_exists()? {
            // Before starting Tokio worker threads. Never overwrite caller-provided settings.
            if dotenvy::from_path(&path).is_err() {
                bail!("Could not load {file}")
            };
        }
    }
    let data = root.join(
        env::var_os("DATA_DIR")
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "data".into()),
    );
    Ok((root, data))
}

fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    let command = args.next().unwrap_or_else(|| "serve".to_string());
    let args: Vec<_> = args.collect();
    match command.as_str() {
        "-V" | "--version" => {
            println!("galleria {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        "-h" | "--help" | "help" => {
            println!("{USAGE}");
            return Ok(());
        }
        _ => {}
    }
    let (root, data) = paths()?;
    match command.as_str() {
        "data-dir" => {
            println!("{}", data.display());
            return Ok(());
        }
        "backup" | "backup-database" => {
            let dir = maintenance::backup_for_command(&data, &args)?;
            println!("{}", dir.canonicalize()?.display());
            return Ok(());
        }
        "reset-colors" if args.is_empty() => {
            schema::reset_colors(&data)?;
            return Ok(());
        }
        _ => {}
    }
    if !matches!(
        command.as_str(),
        "serve" | "migrate" | "generate-favicons" | "test-gpu"
    ) {
        ensure!(
            data.join("gallery.db").is_file(),
            "No gallery.db in configured data directory"
        );
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let app = App::new(root, data)?;
            let current = app.clone();
            use tracing_subscriber::{
                filter::dynamic_filter_fn, layer::SubscriberExt, util::SubscriberInitExt,
            };
            let level = env::var("LOG_LEVEL").ok();
            let filter = dynamic_filter_fn(move |meta, _| {
                let max = level
                    .as_deref()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or_else(|| current.log_level());
                *meta.level() <= max
                    && (meta.target().starts_with("galleria")
                        || meta.level() <= &tracing::Level::WARN)
            });
            tracing_subscriber::registry()
                .with(filter)
                .with(
                    tracing_subscriber::fmt::layer()
                        .with_writer(security::log_writer)
                        .with_target(false)
                        .with_ansi(false),
                )
                .init();
            run(app, &command, &args).await
        })
}

async fn run(app: App, cmd: &str, args: &[String]) -> Result<()> {
    let force = args == ["--force"];
    match cmd {
        "serve" if args.is_empty() => serve(app).await?,
        "migrate" if args.is_empty() => {}
        "generate-favicons" if args.is_empty() => setup::generate_favicons(&app).await?,
        "generate-static-json" if args.is_empty() => static_json::generate(&app).await?,
        "optimize-all-images" => optimize(&app, args).await?,
        "optimize-new-image" if args.len() == 2 => {
            photos::optimize_one(&app, &args[0], &args[1], |percent| println!("{percent}%")).await?
        }
        "generate-ai-titles" if force || args.is_empty() => ai::generate_all(&app, force).await?,
        "reprocess-all-videos" if args.is_empty() => {
            video::reprocess_all(&app, |line| println!("{line}")).await?
        }
        "generate-master-playlists" if force || args.is_empty() => {
            video::playlists(&app, force, |line| println!("{line}")).await?
        }
        "test-gpu" if args.is_empty() => video::test_gpu(&app, |line| println!("{line}")).await?,
        "check-version-update" if args.is_empty() => trackers::check_version(&app).await?,
        "check-disk-space" if args.is_empty() => trackers::check_disk_space(&app).await?,
        "check-album-milestones" if args.is_empty() => trackers::check_milestones(&app).await?,
        _ => maintenance::run(&app, cmd, args).await?,
    }
    Ok(())
}

async fn optimize(app: &App, args: &[String]) -> Result<()> {
    let (mut album, mut force, mut concurrency) = (None, false, None);
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--force" => force = true,
            "--album" => album = Some(iter.next().context("Missing album")?.as_str()),
            "--concurrency" => {
                concurrency = Some(iter.next().context("Missing concurrency")?.parse()?)
            }
            _ => bail!("Unexpected argument {arg}"),
        }
    }
    let count = photos::optimize_all(app, album, force, concurrency, |done, total, msg| {
        println!("{done}/{total} {msg}")
    })
    .await?;
    println!("Processed {count} images");
    Ok(())
}

fn port(name: &str, config: &serde_json::Value, default: u16) -> Result<u16> {
    let value = match env::var(name) {
        Ok(s) if !s.is_empty() => s.parse().with_context(|| format!("Invalid {name}"))?,
        _ => config
            .as_u64()
            .map(u16::try_from)
            .transpose()?
            .unwrap_or(default),
    };
    ensure!(value > 0, "Invalid {name}");
    Ok(value)
}

async fn serve(app: App) -> Result<()> {
    let config = &app.config()["environment"];
    let host = env::var("BIND_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let public = port("PORT", &config["frontend"]["port"], 3000)?;
    let backend = port("BACKEND_PORT", &config["backend"]["port"], 3001)?;
    let mut listeners = vec![
        TcpListener::bind((host.as_str(), public))
            .await
            .context("Cannot bind gallery port")?,
    ];
    if backend != public {
        listeners.push(
            TcpListener::bind((host.as_str(), backend))
                .await
                .context("Cannot bind API port")?,
        );
    }
    let router = galleria::router(app.clone());
    let shutdown = app.shutdown.clone();
    tokio::spawn(wait_for_signal(shutdown.clone()));
    tokio::spawn(app.clone().watch_config());
    if env::var("GALLERIA_DISABLE_BACKGROUND").as_deref() != Ok("1") {
        trackers::start(app.clone());
        tokio::spawn(bootstrap(app.clone()));
    }
    let mut tasks = tokio::task::JoinSet::new();
    for listener in listeners {
        eprintln!(
            "Galleria {} listening on {}",
            env!("CARGO_PKG_VERSION"),
            listener.local_addr()?
        );
        let service = router
            .clone()
            .into_make_service_with_connect_info::<SocketAddr>();
        let stop = shutdown.clone();
        tasks.spawn(async move {
            axum::serve(listener, service)
                .with_graceful_shutdown(stop.cancelled_owned())
                .await
        });
    }
    tokio::select! {
      _=shutdown.cancelled()=>{},
      Some(result)=tasks.join_next()=>{shutdown.cancel();result??;},
    }
    // Long-lived event streams must not hold a supervised restart indefinitely.
    if let Ok(result) = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(result) = tasks.join_next().await {
            result??;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    {
        result?;
    }
    Ok(())
}
async fn bootstrap(app: App) {
    while !app.configured() {
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    telemetry::start(app.clone());
    if setup::generate_favicons(&app).await.is_err() {
        tracing::warn!("Could not generate gallery icons")
    }
    if static_json::generate(&app).await.is_err() {
        tracing::warn!("Could not refresh gallery JSON")
    }
}
async fn wait_for_signal(stop: CancellationToken) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
            stop.cancel();
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
    stop.cancel();
}
