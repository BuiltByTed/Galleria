// PM2 reads this as ecosystem.config.cjs. Supply absolute paths for services
// running in different working directories, including a relative DATA_DIR.
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const { apps } = require('./ecosystem.docker.cjs');
const dataDir = path.resolve(__dirname, process.env.DATA_DIR || 'data');

module.exports = {
  apps: apps.map(app => ({
    ...app,
    env: {
      ...app.env,
      NODE_ENV: process.env.NODE_ENV || 'production',
      HOST: process.env.HOST || '0.0.0.0',
      DATA_DIR: dataDir,
      // A blank public API URL uses the current browser origin.
      API_URL: process.env.API_URL || '',
      DOMAIN: process.env.DOMAIN || '',
      FRONTEND_DOMAIN: process.env.FRONTEND_DOMAIN || '',
      BACKEND_DOMAIN: process.env.BACKEND_DOMAIN || '',
      ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || '',
    },
    error_file: path.join(dataDir, 'logs', app.name + '-error.log'),
    out_file: path.join(dataDir, 'logs', app.name + '-out.log'),
    wait_ready: true,
    listen_timeout: 10000,
  })),
};
