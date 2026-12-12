//! Small, bounded FFmpeg subprocesses. An aborted job must not leave encoders running.
use super::{Metadata, Tier};
use crate::{ApiError, ApiResult, App};
use serde_json::Value;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::Command,
    sync::OnceCell,
    time::timeout,
};

const FORMATS: [&str; 6] = [
    "-max_pixels",
    "67108864",
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi",
];
const CPU: &str = "libx264";
const VAAPI: &str = "h264_vaapi";
const ENCODERS: [&str; 5] = [
    "h264_nvenc",
    "h264_qsv",
    "h264_amf",
    "h264_videotoolbox",
    VAAPI,
];

fn command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    cmd
}

fn ffmpeg() -> Command {
    let mut cmd = command("ffmpeg");
    cmd.args(["-nostdin", "-v", "error", "-filter_threads", "2", "-y"]);
    cmd
}

fn timed_out(_: tokio::time::error::Elapsed) -> ApiError {
    ApiError::internal("Video processing timed out")
}

// Do not use Command::output on user-supplied media. Bound both stdout size and runtime.
async fn capture(mut cmd: Command, seconds: u64, limit: u64) -> ApiResult<Vec<u8>> {
    timeout(Duration::from_secs(seconds), async {
        let mut child = cmd
            .spawn()
            .map_err(|_| ApiError::internal("Unable to start media tool"))?;
        let mut stdout = child.stdout.take().expect("piped stdout").take(limit + 1);
        let mut output = Vec::new();
        stdout.read_to_end(&mut output).await?;
        if output.len() as u64 > limit || !child.wait().await?.success() {
            return Err(ApiError::bad("Unable to read video"));
        }
        Ok(output)
    })
    .await
    .map_err(timed_out)?
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|v| v.is_finite())
}

fn metadata(data: &Value) -> ApiResult<Metadata> {
    let stream = &data["streams"][0];
    let dimension = |key: &str| {
        stream[key]
            .as_u64()
            .filter(|&n| (1..=16384).contains(&n))
            .map(|n| n as u32)
            .ok_or_else(|| ApiError::bad("Invalid video stream or dimensions"))
    };
    let width = dimension("width")?;
    let height = dimension("height")?;
    if width * height > 67_108_864 {
        return Err(ApiError::bad("Video dimensions are too large"));
    }
    let duration = number(&stream["duration"])
        .filter(|d| *d > 0.0)
        .or_else(|| number(&data["format"]["duration"]))
        .unwrap_or_default()
        .max(0.0);
    let rotation = stream["side_data_list"]
        .as_array()
        .and_then(|list| list.iter().find_map(|item| number(&item["rotation"])))
        .or_else(|| number(&stream["tags"]["rotate"]))
        .unwrap_or_default() as i32;
    Ok(Metadata {
        width,
        height,
        duration,
        rotation,
    })
}

pub async fn probe(path: &Path) -> ApiResult<Metadata> {
    inspect(path, false).await
}

pub(super) async fn inspect(path: &Path, transport_stream: bool) -> ApiResult<Metadata> {
    let mut cmd = command("ffprobe");
    cmd.args(["-v", "error", "-select_streams", "V:0"]);
    if transport_stream {
        // Probe a single segment. A playlist can reference unrelated files and URLs.
        cmd.args(["-protocol_whitelist", "file", "-f", "mpegts"]);
    } else {
        cmd.args(FORMATS);
    }
    cmd.args([
        "-show_entries",
        "stream=width,height,duration:stream_side_data=rotation:stream_tags=rotate:format=duration",
        "-of",
        "json",
    ])
    .arg(std::path::absolute(path)?);
    let data = capture(cmd, if transport_stream { 5 } else { 30 }, 65536).await?;
    metadata(&serde_json::from_slice(&data)?)
}

pub async fn frame(path: &Path, seconds: f64, width: u32) -> ApiResult<Vec<u8>> {
    if !seconds.is_finite() || seconds < 0.0 || width > 16384 {
        return Err(ApiError::bad("Invalid thumbnail position or width"));
    }
    let mut cmd = ffmpeg();
    cmd.args(["-abort_on", "empty_output", "-ss", &format!("{seconds:.6}")])
        .args(FORMATS)
        .args(["-threads", "4", "-i"])
        .arg(std::path::absolute(path)?)
        .args(["-map", "0:V:0", "-frames:v", "1"]);
    if width > 0 {
        cmd.args([
            "-vf",
            &format!(
                "scale={width}:16384:force_original_aspect_ratio=decrease:force_divisible_by=2"
            ),
        ]);
    }
    cmd.args([
        "-threads",
        "2",
        "-f",
        "image2pipe",
        "-c:v",
        "mjpeg",
        "-q:v",
        "3",
        "pipe:1",
    ]);
    let jpeg = capture(cmd, 120, 32 * 1024 * 1024).await?;
    if !jpeg.starts_with(&[0xff, 0xd8]) || !jpeg.ends_with(&[0xff, 0xd9]) {
        return Err(ApiError::bad("No frame at that time"));
    }
    Ok(jpeg)
}

fn input(cmd: &mut Command, source: &Path) -> ApiResult<()> {
    cmd.args([
        "-progress",
        "pipe:1",
        "-nostats",
        "-abort_on",
        "empty_output",
    ])
    .args(FORMATS)
    .args(["-threads", "4", "-i"])
    .arg(std::path::absolute(source)?)
    .args(["-map", "0:V:0", "-map", "0:a:0?", "-threads", "4"]);
    Ok(())
}

async fn encode(mut cmd: Command, duration: f64, report: impl Fn(u8)) -> ApiResult<()> {
    timeout(Duration::from_secs(24 * 3600), async {
        let mut child = cmd
            .spawn()
            .map_err(|_| ApiError::internal("Unable to start FFmpeg"))?;
        let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
        let mut last = 0;
        while let Some(line) = lines.next_line().await? {
            if duration > 0.0
                && let Some(us) = line
                    .strip_prefix("out_time_us=")
                    .and_then(|s| s.parse::<u64>().ok())
            {
                let percent = (us as f64 / (duration * 10_000.0)).min(99.0) as u8;
                if percent > last {
                    report(percent);
                    last = percent;
                }
            }
        }
        if !child.wait().await?.success() {
            return Err(ApiError::internal("Video encoding failed"));
        }
        Ok(())
    })
    .await
    .map_err(timed_out)?
}

pub(super) async fn orient(
    source: &Path,
    dest: &Path,
    info: Metadata,
    report: impl Fn(u8),
) -> ApiResult<Metadata> {
    if info.rotation % 360 == 0 {
        tokio::fs::copy(source, dest).await?;
        return Ok(info);
    }
    // FFmpeg autorotates using the display matrix before the filter chain.
    let mut cmd = ffmpeg();
    input(&mut cmd, source)?;
    cmd.args([
        "-c:v",
        "libx264",
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-metadata:s:v:0",
        "rotate=0",
    ])
    .arg(dest);
    encode(cmd, info.duration, report).await?;
    probe(dest).await
}

fn device(cmd: &mut Command, encoder: &str) {
    if encoder == VAAPI {
        cmd.args(["-vaapi_device", "/dev/dri/renderD128"]);
    }
}

async fn preferred_encoder() -> &'static str {
    static PREFERRED: OnceCell<&'static str> = OnceCell::const_new();
    PREFERRED
        .get_or_init(|| async {
            // A compiled-in codec is not sufficient. Verify that the device and driver work.
            for encoder in ENCODERS {
                let mut cmd = ffmpeg();
                device(&mut cmd, encoder);
                cmd.args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=s=320x240:d=0.1",
                    "-frames:v",
                    "1",
                ]);
                if encoder == VAAPI {
                    cmd.args(["-vf", "format=nv12,hwupload"]);
                }
                cmd.args(["-c:v", encoder, "-f", "null", "-"]);
                if capture(cmd, 8, 1024).await.is_ok() {
                    return encoder;
                }
            }
            CPU
        })
        .await
}

fn hls_command(
    source: &Path,
    dir: &Path,
    tier: &Tier,
    segment: u64,
    encoder: &str,
) -> ApiResult<Command> {
    let mut cmd = ffmpeg();
    // Segment patterns must never include '%' from a user-supplied path.
    cmd.current_dir(dir);
    device(&mut cmd, encoder);
    if encoder == "h264_nvenc" {
        cmd.args([
            "-hwaccel",
            "cuda",
            "-hwaccel_output_format",
            "cuda",
            "-extra_hw_frames",
            "2",
        ]);
    }
    input(&mut cmd, source)?;
    let height = tier.height;
    let filter = match encoder {
        VAAPI => format!("scale=-2:{height},format=nv12,hwupload"),
        "h264_nvenc" => format!("scale_cuda=-2:{height}"),
        "h264_qsv" => format!("scale=-2:{height},format=nv12"),
        _ => format!("scale=-2:{height},format=yuv420p"),
    };
    cmd.args(["-vf", &filter, "-c:v", encoder]);
    let quality = match height {
        1080 => "23",
        720 => "25",
        _ => "28",
    };
    match encoder {
        CPU => {
            cmd.args([
                "-preset",
                if height >= 720 { "medium" } else { "fast" },
                "-crf",
                quality,
            ]);
        }
        "h264_nvenc" => {
            cmd.args([
                "-preset",
                "p4",
                "-tune",
                "hq",
                "-profile:v",
                "main",
                "-rc",
                "cbr",
                "-spatial-aq",
                "1",
                "-temporal-aq",
                "1",
                "-forced-idr",
                "1",
                "-bf",
                "0",
                "-no-scenecut",
                "1",
            ]);
        }
        "h264_qsv" => {
            cmd.args(["-preset", "medium", "-global_quality", quality]);
        }
        "h264_amf" => {
            cmd.args([
                "-quality",
                "balanced",
                "-rc",
                "vbr_latency",
                "-qp_i",
                quality,
            ]);
        }
        VAAPI => {
            cmd.args(["-qp", quality]);
        }
        _ => {}
    }
    let bitrate = format!("{}k", tier.video);
    let gop = (30 * segment).to_string();
    cmd.args([
        "-b:v",
        &bitrate,
        "-maxrate",
        &bitrate,
        "-bufsize",
        &format!("{}k", tier.video * 2),
        "-g",
        &gop,
        "-keyint_min",
        &gop,
        "-sc_threshold",
        "0",
        "-force_key_frames",
        &format!("expr:gte(t,n_forced*{segment})"),
        "-c:a",
        "aac",
        "-b:a",
        &format!("{}k", tier.audio),
        "-ac",
        "2",
        "-bsf:v",
        "h264_mp4toannexb",
        "-fps_mode",
        "cfr",
        "-f",
        "hls",
        "-hls_time",
        &segment.to_string(),
        "-hls_list_size",
        "0",
        "-hls_segment_filename",
        "segment%03d.ts",
        "-hls_segment_type",
        "mpegts",
        "-start_number",
        "0",
        "-hls_flags",
        "independent_segments+temp_file",
        "-avoid_negative_ts",
        "make_zero",
        "playlist.m3u8",
    ]);
    Ok(cmd)
}

pub(super) async fn hls(
    source: &Path,
    dir: &Path,
    tier: &Tier,
    settings: &super::Settings,
    duration: f64,
    report: impl Fn(u8),
) -> ApiResult<()> {
    let encoder = if settings.hardware {
        preferred_encoder().await
    } else {
        CPU
    };
    tokio::fs::create_dir(dir).await?;
    let cmd = hls_command(source, dir, tier, settings.segment, encoder)?;
    if let Err(err) = encode(cmd, duration, &report).await {
        if encoder == CPU {
            return Err(err);
        }
        tracing::warn!(
            encoder,
            "Hardware video encoding failed, falling back to libx264"
        );
        tokio::fs::remove_dir_all(dir).await?;
        tokio::fs::create_dir(dir).await?;
        encode(
            hls_command(source, dir, tier, settings.segment, CPU)?,
            duration,
            &report,
        )
        .await?;
    }
    let path = dir.join("playlist.m3u8");
    let playlist = tokio::fs::read_to_string(&path).await?;
    if !playlist.contains("#EXTINF:") {
        return Err(ApiError::internal("No video segments generated"));
    }
    // Subsecond clips may round down to zero, which HLS players reject.
    if playlist.contains("#EXT-X-TARGETDURATION:0") {
        tokio::fs::write(
            path,
            playlist.replace("#EXT-X-TARGETDURATION:0", "#EXT-X-TARGETDURATION:1"),
        )
        .await?;
    }
    Ok(())
}

pub async fn test_gpu(app: &App, log: impl Fn(&str) + Send + Sync) -> ApiResult<()> {
    log("NVIDIA Hardware Acceleration Diagnostics");
    let enabled = app
        .config()
        .pointer("/environment/optimization/video/hardwareAcceleration")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    log(if enabled {
        "Hardware acceleration enabled"
    } else {
        "Hardware acceleration disabled in configuration"
    });
    let mut smi = command("nvidia-smi");
    smi.args([
        "--query-gpu=name,driver_version,memory.total",
        "--format=csv,noheader",
    ]);
    match capture(smi, 8, 16 * 1024).await {
        Ok(bytes) => {
            for line in String::from_utf8_lossy(&bytes).lines() {
                log(line)
            }
        }
        Err(_) => log("Unable to query nvidia-smi. Testing FFmpeg directly."),
    }
    let temp = tempfile::tempdir()?;
    let file = temp.path().join("test.mp4");
    let mut cmd = ffmpeg();
    cmd.args([
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=1:size=320x240:rate=30",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "h264_nvenc",
        "-t",
        "1",
    ])
    .arg(&file);
    if capture(cmd, 30, 1024).await.is_err() || !file.metadata().is_ok_and(|m| m.len() > 0) {
        let msg = "NVENC encoding failed. Check the NVIDIA driver, GPU access and FFmpeg h264_nvenc support.";
        log(msg);
        return Err(ApiError::internal(msg));
    }
    log("NVENC test encoding succeeded");
    Ok(())
}
