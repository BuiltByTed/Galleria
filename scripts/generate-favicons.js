import sharp from 'sharp';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const defaultIconsDir = path.join(projectRoot, 'config', 'icons');
const publicDir = path.join(projectRoot, 'frontend', 'public');
const photosDir = path.resolve(projectRoot, process.env.DATA_DIR || 'data', 'photos');
const customAvatarPath = path.join(photosDir, 'avatar.png');

console.log('🎨 Setting up icons and favicons...');

try {
  // Check if custom avatar exists (user uploaded custom favicon)
  let sourceImagePath;
  let isCustomAvatar = false;

  if (fs.lstatSync(photosDir, { throwIfNoEntry: false })?.isDirectory() &&
      fs.lstatSync(customAvatarPath, { throwIfNoEntry: false })?.isFile()) {
    console.log('✓ Found custom avatar.png, will use it for icons and favicons');
    sourceImagePath = customAvatarPath;
    isCustomAvatar = true;
  } else {
    console.log('📦 No custom avatar found, using default icon-512.png');
    sourceImagePath = path.join(defaultIconsDir, 'icon-512.png');
    
    if (!fs.existsSync(sourceImagePath)) {
      console.error('❌ Default icon-512.png not found in config/icons/!');
      process.exit(1);
    }
  }

  // Always regenerate icons and favicons from the source (either custom avatar or default)
  // This ensures icons stay in sync after deployment
  console.log(`🔄 Generating icons and favicons from ${isCustomAvatar ? 'custom avatar' : 'default icon'}...`);

  const render = size => sharp(sourceImagePath, { limitInputPixels: 64_000_000 })
    .rotate().resize(size, size, { fit: 'cover' }).png().toBuffer();
  const [large, icon, small] = await Promise.all([render(512), render(192), render(32)]);
  fs.mkdirSync(publicDir, { recursive: true });
  for (const name of ['icon-192.png', 'apple-touch-icon.png']) {
    fs.writeFileSync(path.join(publicDir, name), icon);
  }
  for (const name of ['icon-512.png', 'favicon.png']) {
    fs.writeFileSync(path.join(publicDir, name), large);
  }

  // A single 32-bit PNG entry in an ICO container, matching upload handling.
  const directory = Buffer.from([
    0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0,
  ]);
  directory.writeUInt32LE(small.length, 14);
  fs.writeFileSync(path.join(publicDir, 'favicon.ico'), Buffer.concat([directory, small]));

  console.log(`✨ Icon setup and favicon generation complete! ${isCustomAvatar ? '(using custom avatar)' : '(using defaults)'}`);
} catch (error) {
  console.error('Error setting up icons/favicons:', error);
  process.exit(1);
}

