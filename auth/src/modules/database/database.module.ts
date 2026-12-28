import { Module, Global, Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { config } from '../../config/config';

const DATABASE_TOKEN = 'DATABASE';

@Global()
@Module({
  providers: [
    {
      provide: DATABASE_TOKEN,
      useFactory: () => {
        const pool = new Pool({
          host: config.DB.HOST,
          port: config.DB.PORT,
          database: config.DB.NAME,
          user: config.DB.USER,
          password: config.DB.PASSWORD,
          ssl: config.DB.SSL ? { rejectUnauthorized: true } : false,
          max: 20,
          min: 2, // Keep opened connections ready; reconnecting costs several round trips.
          keepAlive: true,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
        });
        // Without a listener, a dropped idle connection would stop the whole process.
        pool.on('error', () => new Logger('Database').warn('An idle database connection was dropped'));
        return drizzle(pool, { schema, logger: config.IS_DEVELOPMENT });
      },
    },
  ],
  exports: [DATABASE_TOKEN],
})
export class DatabaseModule {}

export { DATABASE_TOKEN };
