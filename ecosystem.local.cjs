// This file is copied to <install>/.releases/<id>/ecosystem.config.cjs.
// Unique names let PM2 retain the stopped previous process until both ports
// serve the new revision. PM2 receives a restricted environment from deploy-native.
const path = require('node:path');
const root = process.env.GALLERIA_INSTALL_DIR;
const data = process.env.DATA_DIR;
if (!path.isAbsolute(root) || !path.isAbsolute(data)) {
  throw new Error('Run restart.sh to resolve the installation and data directories.');
}
module.exports = {
  apps: [{
    name: 'galleria-' + path.basename(__dirname),
    cwd: root,
    script: path.join(__dirname, 'galleria'),
    interpreter: 'none',
    exec_mode: 'fork',
    instances: 1,
    autorestart: true,
    kill_timeout: 15000,
    restart_delay: 1500,
    env: {
      PATH: process.env.PATH,
      GALLERIA_ROOT: __dirname,
      DATA_DIR: data,
      BIND_HOST: process.env.BIND_HOST || '127.0.0.1',
      PORT: '3000',
      BACKEND_PORT: '3001',
    },
    error_file: path.join(data, 'logs', 'galleria-error.log'),
    out_file: path.join(data, 'logs', 'galleria-out.log'),
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true,
  }],
};
