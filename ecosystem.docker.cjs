// PM2 runs both services directly so shutdown and readiness reach Node.
const path = require('node:path');
const dataDir = process.env.DATA_DIR || '/app/data';
module.exports = {
  apps: ['backend', 'frontend'].map(name => ({
    name,
    cwd: path.join(__dirname, name),
    script: process.execPath,
    interpreter: 'none',
    args: name === 'backend' ? ['--import', 'tsx', 'src/server.ts'] : ['server.js'],
    exec_mode: 'fork',
    instances: 1,
    env: {
      NODE_ENV: 'production',
      PORT: name === 'backend' ? 3001 : 3000,
      HOST: '0.0.0.0',
      DATA_DIR: dataDir,
    },
    error_file: path.join(dataDir, 'logs', name + '-error.log'),
    out_file: path.join(dataDir, 'logs', name + '-out.log'),
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true,
    autorestart: true,
    kill_timeout: 5000,
    max_memory_restart: '1G',
  })),
};
