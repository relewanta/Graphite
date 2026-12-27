import { createApp } from './app.module.js';
import { readDatabaseUrl } from './env.js';

let databaseUrl: string;
try {
  databaseUrl = readDatabaseUrl(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid API environment.');
  process.exit(1);
}

try {
  const app = await createApp(databaseUrl);
  app.enableShutdownHooks();
  await app.listen(3000, '0.0.0.0');
} catch {
  console.error('Unable to start the API.');
  process.exit(1);
}
