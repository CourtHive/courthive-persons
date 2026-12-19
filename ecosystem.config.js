// PM2 ecosystem for courthive-persons. Sibling pattern to courthive-ams's
// ecosystem.config.js — persons owns its own config rather than being added
// to AMS's or CFS's.
//
// From a checkout: `pm2 start ecosystem.config.js`. A release-directory deploy
// runs the same command from the release dir (cwd resolves the script relative
// to where you ran `pm2 start`).
//
// persons reads its .env via @nestjs/config's ConfigModule.forRoot() (and
// `dotenv/config` in src/config/env.ts as a belt-and-braces fallback for
// the typed env loader), so no `node_args: '--env-file=.env'` is needed.

module.exports = {
  apps: [
    {
      name: 'courthive-persons',
      script: 'build/main.js',
      watch: false,
      kill_timeout: 5000,
      env: {
        NODE_ENV: process.env.NODE_ENV || 'production',
      },
    },
  ],
};
