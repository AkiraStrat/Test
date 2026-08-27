/**
 * PM2 process definition.
 *
 *   pm2 start ecosystem.config.cjs --env production
 *   pm2 save && pm2 startup     # survive an EC2 reboot
 *   pm2 logs atlas
 *
 * One instance only: the worker assumes it is the sole consumer of the task
 * queue, and Telegram long-polling rejects concurrent getUpdates calls.
 */
module.exports = {
  apps: [
    {
      name: "atlas",
      script: "dist/index.js",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 20,
      min_uptime: "30s",
      restart_delay: 5000,
      // Playwright plus a long transcript is comfortably under 1GB; restarting
      // above that is cheaper than swapping on a small instance.
      max_memory_restart: "1G",
      kill_timeout: 15000,
      wait_ready: false,
      time: true,
      merge_logs: true,
      out_file: "logs/atlas.out.log",
      error_file: "logs/atlas.err.log",
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
