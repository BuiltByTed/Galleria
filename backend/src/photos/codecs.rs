//! Bounded image decoding, orientation correction and metadata-free derivatives.
use super::*;
use image::{
    ImageDecoder, ImageReader, Limits,
    codecs::{
        jpeg::JpegEncoder,
        png::{CompressionType, PngEncoder},
    },
    imageops::FilterType,
};
use std::{
    borrow::Cow,
    fs::File,
    io::{BufRead, BufReader, BufWriter, Cursor, Seek, Write},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const MAX_PIXELS: u64 = 64_000_000;
const MAX_DIMENSION: u32 = 32_768;
const MAX_DECODE_BYTES: u64 = 384 * 1024 * 1024;

fn invalid() -> ApiError {
    ApiError::bad("Unsupported, oversized or damaged image")
}

fn read_image<R: BufRead + Seek>(mut reader: ImageReader<R>) -> ApiResult<DynamicImage> {
    let mut limits = Limits::default();
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (width, height) = decoder.dimensions();
    let pixels = u64::from(width) * u64::from(height);
    if pixels == 0
        || width.max(height) > MAX_DIMENSION
        || pixels > MAX_PIXELS
        || decoder.total_bytes() > MAX_DECODE_BYTES
    {
        return Err(invalid());
    }
    let orientation = decoder.orientation().map_err(|_| invalid())?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| invalid())?;
    image.apply_orientation(orientation);
    Ok(image)
}

/// For memory-backed uploads. Decode by magic bytes, never by a supplied MIME type.
pub fn decode(bytes: &[u8]) -> ApiResult<DynamicImage> {
    let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    if reader.format() == Some(ImageFormat::Avif) {
        let mut input = NamedTempFile::new()?;
        input.write_all(bytes)?;
        return decode_avif(input.path());
    }
    read_image(reader)
}

pub fn decode_file(path: &Path) -> ApiResult<DynamicImage> {
    // Reject a symlink or a FIFO before attempting a potentially blocking open.
    if !path.symlink_metadata()?.is_file() {
        return Err(invalid());
    }
    let file = File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err(invalid());
    }
    let reader = ImageReader::new(BufReader::new(file)).with_guessed_format()?;
    if reader.format() == Some(ImageFormat::Avif) {
        return decode_avif(path);
    }
    read_image(reader)
}

// Legacy AVIF files are handled by the same FFmpeg installation as videos.
// Only accept a local file and one video frame. Never autodetect a playlist.
fn ffmpeg() -> Command {
    let mut command = Command::new("ffmpeg");
    command
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            "file",
            "-threads",
            "1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

fn run_codec(command: &mut Command) -> std::io::Result<bool> {
    let mut child = command.spawn()?;
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status.success());
        }
        if started.elapsed() >= Duration::from_secs(90) {
            let _ = child.kill();
            child.wait()?;
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn decode_avif(path: &Path) -> ApiResult<DynamicImage> {
    let png = NamedTempFile::new()?;
    let success = run_codec(
        ffmpeg()
            .args(["-f", "mov", "-max_pixels", "64000000", "-i"])
            .arg(path)
            .args([
                "-map",
                "0:v:0",
                "-frames:v",
                "1",
                "-map_metadata",
                "-1",
                "-c:v",
                "png",
                "-threads",
                "1",
                "-f",
                "image2",
                "-update",
                "1",
            ])
            .arg(png.path()),
    )?;
    if !success {
        return Err(invalid());
    }
    read_image(ImageReader::with_format(
        BufReader::new(png.reopen()?),
        ImageFormat::Png,
    ))
}

fn resize(image: &DynamicImage, max: u32) -> Cow<'_, DynamicImage> {
    if image.width().max(image.height()) <= max {
        Cow::Borrowed(image)
    } else {
        Cow::Owned(image.resize(max, max, FilterType::Lanczos3))
    }
}

fn write_jpeg<W: Write>(image: &DynamicImage, writer: W, quality: u8) -> ApiResult<()> {
    let mut encoder = JpegEncoder::new_with_quality(writer, quality.clamp(1, 100));
    match image.as_rgb8() {
        Some(rgb) => encoder.encode_image(rgb),
        None => encoder.encode_image(&image.to_rgb8()),
    }
    .map_err(|_| ApiError::internal("Unable to encode JPEG"))
}

/// Bound the longest edge, preserving aspect ratio and avoiding upscaling.
pub fn jpeg(image: &DynamicImage, max: u32, quality: u8) -> ApiResult<Vec<u8>> {
    if max == 0 {
        return Err(ApiError::bad("Invalid JPEG size"));
    }
    let mut bytes = vec![];
    write_jpeg(&resize(image, max), &mut bytes, quality)?;
    Ok(bytes)
}

pub(super) fn encode(
    image: &DynamicImage,
    size: Variant,
    format: ImageFormat,
    output: &mut NamedTempFile,
) -> ApiResult<()> {
    let scaled = resize(image, size.max);
    if format == ImageFormat::Avif || (format == ImageFormat::WebP && size.quality < 100) {
        let mut input = NamedTempFile::new()?;
        scaled
            .write_to(input.as_file_mut(), ImageFormat::Png)
            .map_err(|_| invalid())?;
        let mut command = ffmpeg();
        command
            .args(["-f", "png_pipe", "-i"])
            .arg(input.path())
            .args(["-frames:v", "1", "-threads", "1"]);
        if format == ImageFormat::Avif {
            let crf = (u32::from(100 - size.quality) * 63 / 100).to_string();
            command.args([
                "-c:v",
                "libaom-av1",
                "-still-picture",
                "1",
                "-cpu-used",
                "6",
                "-crf",
                &crf,
                "-f",
                "avif",
            ]);
        } else {
            command.args([
                "-c:v",
                "libwebp",
                "-quality",
                &size.quality.to_string(),
                "-f",
                "webp",
            ]);
        }
        if run_codec(command.arg(output.path())).unwrap_or(false)
            && output.as_file().metadata()?.len() > 0
        {
            return Ok(());
        }
        if format == ImageFormat::Avif {
            return Err(ApiError::internal("Unable to encode AVIF"));
        }
        // Minimal FFmpeg builds may lack libwebp. Use the native lossless
        // encoder instead of dropping the photo or keeping a partial file.
        output.as_file().set_len(0)?;
    }
    let mut writer = BufWriter::new(output.as_file_mut());
    if format == ImageFormat::Jpeg {
        write_jpeg(&scaled, &mut writer, size.quality)?;
    } else if format == ImageFormat::Png {
        // PNG stays lossless. Smaller requested outputs use stronger compression.
        let effort = 9 - (size.quality - 1) * 2 / 25;
        let encoder = PngEncoder::new_with_quality(
            &mut writer,
            CompressionType::Level(effort),
            Default::default(),
        );
        scaled
            .write_with_encoder(encoder)
            .map_err(|_| ApiError::internal("Unable to encode PNG"))?;
    } else {
        // Native GIF and WebP encoders retain transparency. A fresh
        // encoder also avoids copying source EXIF, comments and GPS tags.
        scaled
            .write_to(&mut writer, format)
            .map_err(|_| ApiError::internal("Unable to encode image"))?;
    }
    writer.flush()?;
    Ok(())
}
