import { config, validateConfig } from './config.js';
import { buildServer } from './server.js';

const problems = validateConfig();
if (problems.length) {
  console.error('\nCannot start. Fix these in your .env file:\n');
  for (const p of problems) console.error('  - ' + p);
  console.error('\nSee .env.example for a template.\n');
  process.exit(1);
}

const { server, db } = buildServer();
server.listen(config.port, () => {
  console.log(`Hotspot billing running on port ${config.port}`);
  console.log(`  Admin:  ${config.baseUrl}/admin`);
  console.log(`  Portal: ${config.baseUrl}/portal`);
  console.log(`  M-Pesa mode: ${config.mpesa.mode}${config.mpesa.mode === 'mock' ? '  (fake payments, no real money)' : ''}`);
});

const stop = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
