import { Test } from '@nestjs/testing';
import { AppModule } from '../../../api/billing-api/src/app.module';
import { DATABASE_TOKEN } from '../../../api/billing-api/src/modules/database/database.module';

// A service that asks for something its module does not have stops the whole API from starting. Type checks cannot see that.
test('every part of the Billing API can be built', async () => {
  const previous = process.env.JWT_ACCESS_SECRET;
  process.env.JWT_ACCESS_SECRET = 'test-only-billing-startup-signing-key';
  try {
    // Builds every controller and service. Nothing is started, so no worker runs and nothing is called.
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(DATABASE_TOKEN).useValue({}).compile();
    expect(module.get(DATABASE_TOKEN)).toEqual({});
  } finally { if (previous === undefined) delete process.env.JWT_ACCESS_SECRET; else process.env.JWT_ACCESS_SECRET = previous; }
});
