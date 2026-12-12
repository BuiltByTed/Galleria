/**
 * Video Processing Module
 * Handles video rotation, HLS encoding, and thumbnail generation
 */

import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isMediaSegment, isVideoName } from './job-media.js';
import { videoPosterFilename } from './media-disk-cleanup.js';
import { info, error, warn } from './logger.js';

// Treat uploads as individual local video files, never as playlists or URLs.
export const videoInputOptions = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi'
];

// ChildProcess timeout timers are not released on an ENOENT spawn failure in Node 20.
function limitRuntime(child: ChildProcess, milliseconds: number) {
  const timeout = setTimeout(() => child.kill('SIGKILL'), milliseconds).unref();
  child.once('close', () => clearTimeout(timeout));
}

/**
 * Hardware encoder types supported
 */
export enum HardwareEncoder {
  NONE = 'none',
  NVIDIA = 'h264_nvenc',
  INTEL_QSV = 'h264_qsv',
  AMD = 'h264_amf',
  VIDEOTOOLBOX = 'h264_videotoolbox',
  VAAPI = 'h264_vaapi'
}

// Cache for detected hardware encoder
let detectedEncoder: HardwareEncoder | null = null;

export interface VideoResolution {
  name: string;
  height: number;
  videoBitrate: string;
  audioBitrate: string;
}

export interface VideoProcessingProgress {
  stage: 'rotation' | '240p' | '360p' | '720p' | '1080p' | 'thumbnail' | 'modal-preview';
  progress: number;
  message: string;
}

export interface VideoMetadata {
  width: number;
  height: number;
  duration: number;
  rotation: number;
}

/**
 * Get video metadata using ffprobe
 */
export async function getVideoMetadata(videoPath: string): Promise<VideoMetadata> {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-select_streams', 'v:0',
      ...videoInputOptions,
      '-show_entries', 'stream=width,height,duration:stream_side_data=rotation:stream_tags=rotate:format=duration',
      '-of', 'json',
      videoPath
    ];

    const ffprobe = spawn('ffprobe', args);
    limitRuntime(ffprobe, 30000);
    let stdout = '';
    let stderr = '';

    ffprobe.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    ffprobe.stderr.on('data', (data) => {
      stderr = (stderr + data.toString()).slice(-8192);
    });

    // Reject on spawn failure (e.g. ffprobe missing / ENOENT) so callers do not hang
    ffprobe.on('error', (err) => {
      reject(new Error(`ffprobe spawn failed: ${err.message}`));
    });

    ffprobe.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe failed: ${stderr}`));
        return;
      }

      try {
        const data = JSON.parse(stdout);
        const stream = data.streams?.[0];
        if (!stream) {
          reject(new Error('ffprobe returned no video stream'));
          return;
        }
        if (!(stream.width > 0 && stream.height > 0)) {
          reject(new Error('Video has no usable dimensions'));
          return;
        }
        const matrix = stream.side_data_list?.find((entry: { rotation?: number }) => entry.rotation != null);
        resolve({
          width: stream.width,
          height: stream.height,
          duration: Number(stream.duration) || Number(data.format?.duration) || 0,
          rotation: Number(matrix?.rotation ?? stream.tags?.rotate) || 0
        });
      } catch (err) {
        reject(new Error(`Failed to parse ffprobe output: ${err}`));
      }
    });
  });
}

/**
 * Detect available hardware encoder on the system
 * Checks in priority order: NVIDIA > Intel QSV > AMD > VideoToolbox > VA-API
 */
export async function detectHardwareEncoder(): Promise<HardwareEncoder> {
  // Return cached result if already detected
  if (detectedEncoder !== null) {
    return detectedEncoder;
  }

  info('[VideoProcessor] Detecting available hardware encoders...');

  // List of encoders to check in priority order
  const encodersToCheck: HardwareEncoder[] = [
    HardwareEncoder.NVIDIA,
    HardwareEncoder.INTEL_QSV,
    HardwareEncoder.AMD,
    HardwareEncoder.VIDEOTOOLBOX,
    HardwareEncoder.VAAPI
  ];

  for (const encoder of encodersToCheck) {
    try {
      const isAvailable = await checkEncoderAvailable(encoder);
      if (isAvailable) {
        info(`[VideoProcessor] Hardware encoder detected: ${encoder}`);
        detectedEncoder = encoder;
        return encoder;
      }
    } catch (err) {
      // Continue checking other encoders
    }
  }

  info('[VideoProcessor] No hardware encoder available, using software encoding');
  detectedEncoder = HardwareEncoder.NONE;
  return HardwareEncoder.NONE;
}

/**
 * Check if a specific hardware encoder is available
 */
async function checkEncoderAvailable(encoder: HardwareEncoder): Promise<boolean> {
  return new Promise((resolve) => {
    // A compiled-in encoder does not imply a working driver or GPU.
    const ffmpeg = spawn('ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=320x240:d=0.1',
      '-frames:v', '1', '-c:v', encoder, '-f', 'null', '-'
    ], { stdio: 'ignore' });
    limitRuntime(ffmpeg, 8000);
    ffmpeg.once('error', () => resolve(false));
    ffmpeg.once('close', code => resolve(code === 0));
  });
}

/**
 * Reset the cached hardware encoder detection (useful for testing)
 */
export function resetHardwareEncoderCache(): void {
  detectedEncoder = null;
}

/**
 * Rotate video if needed (based on metadata)
 */
export async function rotateVideo(
  inputPath: string,
  outputPath: string,
  metadata: VideoMetadata,
  onProgress?: (progress: number) => void
): Promise<void> {
  // If no rotation needed, just copy the file
  if (!metadata.rotation || metadata.rotation === 0) {
    info('[VideoProcessor] No rotation needed, copying file');
    await fs.promises.copyFile(inputPath, outputPath);
    if (onProgress) onProgress(100);
    return;
  }

  return new Promise((resolve, reject) => {
    // FFmpeg applies the display matrix automatically while transcoding. A
    // second transpose would turn portrait phone footage sideways again.
    const args = [
      '-nostdin', ...videoInputOptions, '-i', inputPath,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-metadata:s:v:0', 'rotate=0',
      '-y', outputPath
    ];

    info(`[VideoProcessor] Rotating video ${metadata.rotation} degrees`);
    const ffmpeg = spawn('ffmpeg', args);
    let stderr = '';

    ffmpeg.stderr.on('data', (data) => {
      stderr = (stderr + data.toString()).slice(-8192);
      
      // Parse progress from ffmpeg output
      if (onProgress && metadata.duration > 0) {
        const timeMatch = data.toString().match(/time=(\d+):(\d+):(\d+\.\d+)/);
        if (timeMatch) {
          const hours = parseInt(timeMatch[1]);
          const minutes = parseInt(timeMatch[2]);
          const seconds = parseFloat(timeMatch[3]);
          const currentTime = hours * 3600 + minutes * 60 + seconds;
          const progress = Math.min(99, (currentTime / metadata.duration) * 100);
          onProgress(progress);
        }
      }
    });

    // Reject on spawn failure (e.g. ffmpeg missing / ENOENT) so callers do not hang
    ffmpeg.on('error', (err) => {
      reject(new Error(`ffmpeg spawn failed: ${err.message}`));
    });

    ffmpeg.on('close', (code) => {
      if (code !== 0) {
        error('[VideoProcessor] Rotation failed:', stderr);
        reject(new Error(`Video rotation failed: ${stderr}`));
      } else {
        if (onProgress) onProgress(100);
        resolve();
      }
    });
  });
}

/**
 * Generate HLS playlist for a specific resolution
 */
export async function generateHLS(
  inputPath: string,
  outputDir: string,
  resolution: VideoResolution,
  segmentDuration: number = 4,
  hardwareAcceleration: boolean = false,
  onProgress?: (progress: number) => void
): Promise<void> {
  // Create output directory
  await mkdir(outputDir, { recursive: true });

  const hwEncoder = hardwareAcceleration ? await detectHardwareEncoder() : HardwareEncoder.NONE;
  const playlistPath = path.join(outputDir, 'playlist.m3u8');
  await new Promise<void>((resolve, reject) => {
    const segmentPattern = path.join(outputDir, 'segment%03d.ts');

    // Calculate GOP size to match segment duration
    // Assuming 30fps (typical for most videos), GOP should be segmentDuration * 30
    // This ensures one keyframe per segment, preventing buffer holes
    const fps = 30;
    const gopSize = segmentDuration * fps;

    // Detect hardware encoder if hardware acceleration is enabled
    let encoder = 'libx264'; // Default software encoder
    let encoderArgs: string[] = [];
    
    if (hardwareAcceleration) {
      if (hwEncoder !== HardwareEncoder.NONE) {
        encoder = hwEncoder;
        info(`[VideoProcessor] Using hardware encoder: ${encoder}`);
        
        // Configure encoder-specific arguments
        switch (hwEncoder) {
          case HardwareEncoder.NVIDIA:
            // NVIDIA NVENC settings optimized for HLS streaming
            // Critical: Use CBR + no B-frames for smooth HLS playback
            encoderArgs = [
              '-preset', 'p4', // p1 (fastest) to p7 (slowest), p4 is balanced
              '-tune', 'hq', // High quality tuning
              '-profile:v', 'main', // Main profile (baseline/main for HLS compatibility)
              '-rc', 'cbr', // Constant bitrate for predictable streaming
              '-b:v', resolution.videoBitrate,
              '-maxrate', resolution.videoBitrate,
              '-bufsize', `${parseInt(resolution.videoBitrate) * 2}k`,
              '-spatial-aq', '1', // Spatial adaptive quantization
              '-temporal-aq', '1', // Temporal adaptive quantization
              '-forced-idr', '1', // Force IDR frames at every keyframe for HLS seeking
              '-bf', '0', // NO B-frames - prevents stuttering in HLS
              '-no-scenecut', '1', // Disable scenecut detection to prevent unexpected keyframes
            ];
            break;
            
          case HardwareEncoder.INTEL_QSV:
            // Intel Quick Sync Video settings
            encoderArgs = [
              '-preset', 'medium',
              '-global_quality', resolution.height >= 1080 ? '23' : resolution.height >= 720 ? '25' : '28',
              '-b:v', resolution.videoBitrate,
              '-maxrate', resolution.videoBitrate,
              '-bufsize', `${parseInt(resolution.videoBitrate) * 2}k`,
            ];
            break;
            
          case HardwareEncoder.AMD:
            // AMD AMF settings
            encoderArgs = [
              '-quality', 'balanced',
              '-rc', 'vbr_latency',
              '-qp_i', resolution.height >= 1080 ? '23' : resolution.height >= 720 ? '25' : '28',
              '-b:v', resolution.videoBitrate,
              '-maxrate', resolution.videoBitrate,
              '-bufsize', `${parseInt(resolution.videoBitrate) * 2}k`,
            ];
            break;
            
          case HardwareEncoder.VIDEOTOOLBOX:
            // Apple VideoToolbox settings
            encoderArgs = [
              '-b:v', resolution.videoBitrate,
              '-maxrate', resolution.videoBitrate,
              '-bufsize', `${parseInt(resolution.videoBitrate) * 2}k`,
            ];
            break;
            
          case HardwareEncoder.VAAPI:
            // VA-API settings (Linux)
            encoderArgs = [
              '-qp', resolution.height >= 1080 ? '23' : resolution.height >= 720 ? '25' : '28',
              '-b:v', resolution.videoBitrate,
              '-maxrate', resolution.videoBitrate,
              '-bufsize', `${parseInt(resolution.videoBitrate) * 2}k`,
            ];
            break;
        }
      } else {
        warn('[VideoProcessor] Hardware acceleration enabled but no hardware encoder detected, falling back to software encoding');
      }
    }
    
    // Use software encoder settings if not using hardware
    if (encoder === 'libx264') {
      encoderArgs = [
        '-preset', resolution.height >= 720 ? 'medium' : 'fast',
        '-crf', resolution.height >= 1080 ? '23' : resolution.height >= 720 ? '25' : '28',
        '-b:v', resolution.videoBitrate,
        '-maxrate', resolution.videoBitrate,
        '-bufsize', `${parseInt(resolution.videoBitrate) * 2}k`,
      ];
    }

    // Build ffmpeg arguments
    const args = ['-nostdin', ...videoInputOptions];
    
    // Add hardware acceleration input flags if using NVIDIA encoder
    if (hardwareAcceleration && encoder === HardwareEncoder.NVIDIA) {
      // Use CUDA for hardware decoding and keep frames in GPU memory
      args.push(
        '-hwaccel', 'cuda',
        '-hwaccel_output_format', 'cuda',
        '-extra_hw_frames', '2' // Pre-allocate GPU frames for smoother pipeline
      );
    }
    
    // Input and encoding arguments
    args.push(
      '-i', inputPath,
      '-c:v', encoder,
      ...encoderArgs
    );
    
    // For NVIDIA, use GPU-accelerated scaling filter
    if (hardwareAcceleration && encoder === HardwareEncoder.NVIDIA) {
      args.push('-vf', `scale_cuda=-2:${resolution.height}`);
    } else {
      args.push('-vf', `scale=-2:${resolution.height},format=yuv420p`);
    }
    
    // Add remaining arguments
    args.push(
      // Force keyframes at segment boundaries to prevent buffer holes
      '-g', gopSize.toString(), // GOP size = segment duration * fps
      '-keyint_min', gopSize.toString(), // Minimum keyframe interval
      '-sc_threshold', '0', // Disable scene change detection (prevents extra keyframes)
      '-force_key_frames', `expr:gte(t,n_forced*${segmentDuration})`, // Force keyframes every N seconds
      '-c:a', 'aac',
      '-b:a', resolution.audioBitrate,
      '-ac', '2',
      // Bitstream filter: Convert to Annex B format (required for HLS/MPEG-TS)
      '-bsf:v', 'h264_mp4toannexb',
      '-f', 'hls',
      '-hls_time', segmentDuration.toString(),
      '-hls_list_size', '0',
      '-hls_segment_filename', segmentPattern,
      '-hls_segment_type', 'mpegts', // Explicitly use MPEG-TS segments
      '-start_number', '0',
      '-hls_flags', 'independent_segments+temp_file',
      '-avoid_negative_ts', 'make_zero', // Ensure timestamps start at 0
      '-vsync', 'cfr', // Constant frame rate - prevents timing issues
      '-y',
      playlistPath
    );

    if (hardwareAcceleration && encoder === HardwareEncoder.NVIDIA) {
      info(`[VideoProcessor] Generating ${resolution.name} HLS playlist with CUDA hardware decode + ${encoder} encode`);
    } else {
      info(`[VideoProcessor] Generating ${resolution.name} HLS playlist with ${encoder}`);
    }
    
    // Log the exact ffmpeg command for debugging
    info(`[VideoProcessor] Running ffmpeg command: ffmpeg ${args.join(' ')}`);
    
    const ffmpeg = spawn('ffmpeg', args);
    let stderr = '';
    let duration = 0;

    ffmpeg.stderr.on('data', (data) => {
      const chunk = data.toString();
      stderr = (stderr + chunk).slice(-8192);
      
      // Extract duration from ffmpeg output (only check once)
      if (duration === 0) {
        const durationMatch = stderr.match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
        if (durationMatch) {
          const hours = parseInt(durationMatch[1]);
          const minutes = parseInt(durationMatch[2]);
          const seconds = parseFloat(durationMatch[3]);
          duration = hours * 3600 + minutes * 60 + seconds;
        }
      }
      
      // Parse progress from the LATEST chunk (not entire stderr buffer)
      // This ensures we report the most recent progress, not the first match
      if (onProgress && duration > 0) {
        const timeMatch = chunk.match(/time=(\d+):(\d+):(\d+\.\d+)/);
        if (timeMatch) {
          const hours = parseInt(timeMatch[1]);
          const minutes = parseInt(timeMatch[2]);
          const seconds = parseFloat(timeMatch[3]);
          const currentTime = hours * 3600 + minutes * 60 + seconds;
          const progress = Math.min(99, (currentTime / duration) * 100);
          onProgress(progress);
        }
      }
    });

    // Reject on spawn failure (e.g. ffmpeg missing / ENOENT) so callers do not hang
    ffmpeg.on('error', (err) => {
      reject(new Error(`ffmpeg spawn failed: ${err.message}`));
    });

    ffmpeg.on('close', (code) => {
      if (code !== 0 && encoder !== 'libx264') {
        // Hardware decoding may not support this particular input codec.
        warn(`[VideoProcessor] ${encoder} failed, retrying with software encoding`);
        resolve(generateHLS(inputPath, outputDir, resolution, segmentDuration, false, value => {
          if (value < 100) onProgress?.(value);
        }));
      } else if (code !== 0) {
        error(`[VideoProcessor] HLS generation failed for ${resolution.name}:`, stderr);
        reject(new Error(`HLS generation failed: ${stderr}`));
      } else {
        resolve();
      }
    });
  });

  // FFmpeg can round the target duration of a subsecond clip down to zero.
  // HLS clients require a positive target duration to load the playlist.
  const playlist = await fs.promises.readFile(playlistPath, 'utf8');
  if (!playlist.includes('#EXTINF:')) throw new Error('No video segments generated');
  if (playlist.includes('#EXT-X-TARGETDURATION:0')) {
    const tmp = path.join(outputDir, '.' + randomUUID());
    try {
      await writeFile(tmp, playlist.replace('#EXT-X-TARGETDURATION:0', '#EXT-X-TARGETDURATION:1'), { flag: 'wx' });
      await fs.promises.rename(tmp, playlistPath);
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
  }
  onProgress?.(100);
  info(`[VideoProcessor] ${resolution.name} HLS playlist generated successfully`);
}

/**
 * Extract a thumbnail from the video
 */
export async function extractThumbnail(
  videoPath: string,
  outputPath: string,
  size: number,
  onProgress?: (progress: number) => void,
  atSeconds = 0
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-nostdin', '-abort_on', 'empty_output', ...videoInputOptions,
      '-i', videoPath,
      '-ss', atSeconds.toString(),
      '-vframes', '1',
      '-vf', `scale=${size}:-2`,
      '-y',
      outputPath
    ];

    info(`[VideoProcessor] Extracting ${size}px thumbnail`);
    const ffmpeg = spawn('ffmpeg', args);
    limitRuntime(ffmpeg, 120000);
    let stderr = '';

    ffmpeg.stderr.on('data', (data) => {
      stderr = (stderr + data.toString()).slice(-8192);
      if (onProgress) onProgress(50); // Simple progress indication
    });

    // Reject on spawn failure (e.g. ffmpeg missing / ENOENT) so callers do not hang
    ffmpeg.on('error', (err) => {
      reject(new Error(`ffmpeg spawn failed: ${err.message}`));
    });

    ffmpeg.on('close', (code) => {
      if (code !== 0) {
        error('[VideoProcessor] Thumbnail extraction failed:', stderr);
        reject(new Error(`Thumbnail extraction failed: ${stderr}`));
      } else {
        if (onProgress) onProgress(100);
        info(`[VideoProcessor] ${size}px thumbnail extracted successfully`);
        resolve();
      }
    });
  });
}

// A stale link in a derivatives directory must not redirect an encoder's writes.
// Trust DATA_DIR itself, which may be a mounted or symlinked storage volume.
function checkOutput(root: string, ...parts: string[]): string {
  let output = root;
  for (const [index, part] of parts.entries()) {
    output = path.join(output, part);
    const existing = fs.lstatSync(output, { throwIfNoEntry: false });
    if (!existing) continue;
    if (index === parts.length - 1 ? !existing.isFile() : !existing.isDirectory()) {
      throw new Error('Invalid video output path');
    }
  }
  return output;
}

/**
 * Process a video: rotate, generate HLS playlists, and extract thumbnails
 */
export async function processVideo(
  inputPath: string,
  album: string,
  filename: string,
  dataDir: string,
  onProgress?: (update: VideoProcessingProgress) => void
): Promise<void> {
  if (!isMediaSegment(album) || !isVideoName(filename)) throw new Error('Invalid video name');
  const poster = videoPosterFilename(filename);
  const rotatedPath = checkOutput(dataDir, 'video', album, filename, 'original.mp4');
  const masterPlaylistPath = checkOutput(dataDir, 'video', album, filename, 'master.m3u8');
  const thumbnailPath = checkOutput(dataDir, 'optimized', 'thumbnail', album, poster);
  const modalPath = checkOutput(dataDir, 'optimized', 'modal', album, poster);
  await mkdir(path.dirname(rotatedPath), { recursive: true });
  await mkdir(path.dirname(thumbnailPath), { recursive: true });
  await mkdir(path.dirname(modalPath), { recursive: true });

  try {
    // Step 1: Get video metadata
    info('[VideoProcessor] Getting video metadata');
    const metadata = await getVideoMetadata(inputPath);
    
    // Step 2: Rotate video if needed
    if (onProgress) {
      onProgress({
        stage: 'rotation',
        progress: 0,
        message: 'Checking rotation...'
      });
    }
    
    await rotateVideo(inputPath, rotatedPath, metadata, (progress) => {
      if (onProgress) {
        onProgress({
          stage: 'rotation',
          progress,
          message: 'Rotating video...'
        });
      }
    });

    const display = metadata.rotation ? await getVideoMetadata(rotatedPath) : metadata;
    // Seeking one second into shorter clips silently creates no image.
    const thumbnailTime = display.duration > 1.1 ? 1 : 0;

    // Step 3: Generate HLS playlists for different resolutions
    // Load resolution settings, segment duration, and hardware acceleration from config
    const configPath = path.join(dataDir, 'config.json');
    let resolutionConfig: any = null;
    let segmentDuration = 4; // Default
    let hardwareAcceleration = false; // Default
    
    try {
      const configData = await fs.promises.readFile(configPath, 'utf-8');
      const config = JSON.parse(configData);
      resolutionConfig = config.environment?.optimization?.video?.resolutions;
      segmentDuration = config.environment?.optimization?.video?.segmentDuration || 4;
      hardwareAcceleration = config.environment?.optimization?.video?.hardwareAcceleration || false;
    } catch (err) {
      warn('[VideoProcessor] Could not load video config from config.json, trying defaults');
    }

    // If config.json doesn't have video settings, try config.defaults.json
    if (!resolutionConfig) {
      try {
        const defaultsPath = new URL('../../../config/config.defaults.json', import.meta.url);
        const defaultsData = await fs.promises.readFile(defaultsPath, 'utf-8');
        const defaults = JSON.parse(defaultsData);
        resolutionConfig = defaults.environment?.optimization?.video?.resolutions;
        segmentDuration = defaults.environment?.optimization?.video?.segmentDuration || 4;
        hardwareAcceleration = defaults.environment?.optimization?.video?.hardwareAcceleration || false;
        info('[VideoProcessor] Using default video config from config.defaults.json');
      } catch (err) {
        error('[VideoProcessor] Failed to load video config from defaults:', err);
        throw new Error('Video configuration not found in config.json or config.defaults.json');
      }
    }

    if (!resolutionConfig) {
      throw new Error('No video resolutions configured');
    }
    
    info(`[VideoProcessor] Hardware acceleration: ${hardwareAcceleration ? 'enabled' : 'disabled'}`);

    if (!Number.isInteger(segmentDuration) || segmentDuration < 1 || segmentDuration > 10) {
      throw new Error('Invalid segment duration');
    }
    const enabled: VideoResolution[] = [];
    for (const [name, config] of Object.entries(resolutionConfig)) {
      const resConfig = config as any;
      if (resConfig.enabled === true) {
        if (!['240p', '360p', '720p', '1080p'].includes(name) || name !== `${resConfig.height}p`
            || !/^[1-9]\d{0,5}k$/i.test(resConfig.videoBitrate)
            || !/^[1-9]\d{0,2}k$/i.test(resConfig.audioBitrate)) {
          throw new Error('Invalid video resolution or bitrate');
        }
        enabled.push({
          name,
          height: resConfig.height,
          videoBitrate: resConfig.videoBitrate,
          audioBitrate: resConfig.audioBitrate
        });
      }
    }

    enabled.sort((a, b) => a.height - b.height);
    if (!enabled.length) throw new Error('No video resolutions enabled in configuration');
    const resolutions = enabled.filter(resolution => resolution.height <= display.height);
    // Produce one playable variant even for clips smaller than the lowest configured tier.
    if (!resolutions.length) resolutions.push(enabled[0]);

    for (const resolution of resolutions) {
      const resolutionDir = path.dirname(checkOutput(dataDir, 'video', album, filename, resolution.name, 'playlist.m3u8'));
      const stage = resolution.name as '240p' | '360p' | '720p' | '1080p';
      
      if (onProgress) {
        onProgress({
          stage,
          progress: 0,
          message: `Encoding ${resolution.name}...`
        });
      }

      await generateHLS(rotatedPath, resolutionDir, resolution, segmentDuration, hardwareAcceleration, (progress) => {
        if (onProgress) {
          onProgress({
            stage,
            progress,
            message: `Encoding ${resolution.name}...`
          });
        }
      });
    }

    // Step 3.5: Generate master playlist for adaptive streaming
    info('[VideoProcessor] Generating master HLS playlist');
    let masterContent = '#EXTM3U\n#EXT-X-VERSION:3\n\n';
    
    for (const resolution of resolutions) {
      // Calculate total bandwidth (video + audio bitrate in bps)
      const videoBitrateKbps = parseInt(resolution.videoBitrate);
      const audioBitrateKbps = parseInt(resolution.audioBitrate);
      const totalBandwidth = (videoBitrateKbps + audioBitrateKbps) * 1000;
      
      // Match ffmpeg's scale=-2, which rounds the requested width to an even pixel.
      const width = 2 * Math.round(resolution.height * display.width / display.height / 2);
      
      masterContent += `#EXT-X-STREAM-INF:BANDWIDTH=${totalBandwidth},RESOLUTION=${width}x${resolution.height}\n`;
      masterContent += `${resolution.name}/playlist.m3u8\n\n`;
    }
    
    await writeFile(masterPlaylistPath, masterContent, 'utf-8');
    info(`[VideoProcessor] Master playlist created with ${resolutions.length} quality levels`);

    // Step 4: Extract thumbnails
    if (onProgress) {
      onProgress({
        stage: 'thumbnail',
        progress: 0,
        message: 'Extracting thumbnail...'
      });
    }

    await extractThumbnail(rotatedPath, thumbnailPath, 512, (progress) => {
      if (onProgress) {
        onProgress({
          stage: 'thumbnail',
          progress,
          message: 'Extracting thumbnail...'
        });
      }
    }, thumbnailTime);

    // Step 5: Extract modal-sized preview
    if (onProgress) {
      onProgress({
        stage: 'modal-preview',
        progress: 0,
        message: 'Extracting preview image...'
      });
    }

    await extractThumbnail(rotatedPath, modalPath, 2048, (progress) => {
      if (onProgress) {
        onProgress({
          stage: 'modal-preview',
          progress,
          message: 'Extracting preview image...'
        });
      }
    }, thumbnailTime);

    // Keep rotated file for thumbnail extraction
    // Don't delete rotatedPath - it's needed for thumbnail updates via the admin panel
    info(`[VideoProcessor] Keeping original.mp4 for thumbnail extraction`);

    info(`[VideoProcessor] Video processing complete: ${album}/${filename}`);
  } catch (err) {
    error('[VideoProcessor] Video processing failed:', err);
    throw err;
  }
}

/**
 * Check if ffmpeg is available
 */
export async function checkFFmpeg(): Promise<boolean> {
  return new Promise((resolve) => {
    const ffmpeg = spawn('ffmpeg', ['-version']);
    
    ffmpeg.on('close', (code) => {
      resolve(code === 0);
    });
    
    ffmpeg.on('error', () => {
      resolve(false);
    });
  });
}
