import 'reflect-metadata';
import { WithdrawalChecksSchedule } from '../../../api/ads-api/src/modules/scheduling/withdrawal-checks.schedule';

class TestSchedule extends WithdrawalChecksSchedule {
  created = 0; fail = false; calls: string[] = []; closed = 0; block: Promise<void> | null = null;
  protected async create() {
    this.created++; if (this.fail) throw new Error('private detail');
    const job = (name: string) => async () => { this.calls.push(name); if (this.block) await this.block; };
    return { evidence: job('evidence'), alerts: job('alerts'), notices: job('notices'), close: async () => { this.closed++; } };
  }
}
describe('PLAN-0188 withdrawal checks on the NestJS schedule', () => {
  const name = 'FINANCIAL_AUTHORITY_DATABASE_URL', before = process.env[name];
  let schedule: TestSchedule, errors: string[];
  beforeEach(() => { process.env[name] = 'postgres://checks@db/a'; schedule = new TestSchedule(); errors = []; (schedule as any).logger = { error: (text: string) => errors.push(text) }; });
  afterEach(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });

  it('registers all three jobs as NestJS cron jobs', () => {
    const times = ['evidence', 'alerts', 'notices'].map(job => Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', (WithdrawalChecksSchedule.prototype as any)[job])?.cronTime);
    expect(times).toEqual(['*/10 * * * * *', '*/5 * * * * *', '*/15 * * * * *']);
  });
  it('does nothing without its own database login', async () => {
    delete process.env[name]; await schedule.evidence(); await schedule.alerts(); expect(schedule.created).toBe(0);
  });
  it('shares one set of connections and never overlaps a job with itself', async () => {
    let release!: () => void; schedule.block = new Promise(done => { release = done; });
    const first = schedule.evidence(); await schedule.evidence(); const other = schedule.alerts(); await new Promise(setImmediate);
    expect(schedule.calls).toEqual(['evidence', 'alerts']); expect(schedule.created).toBe(1);
    release(); await Promise.all([first, other]); await schedule.evidence(); expect(schedule.calls).toHaveLength(3);
  });
  it('survives a failed start, says nothing private, and tries again', async () => {
    schedule.fail = true; await schedule.evidence(); expect(errors).toHaveLength(1); expect(errors[0]).not.toContain('private');
    schedule.fail = false; await schedule.evidence(); expect(schedule.calls).toEqual(['evidence']);
  });
  it('closes its connections and stops with the service', async () => {
    await schedule.notices(); await schedule.onModuleDestroy(); await schedule.notices();
    expect(schedule.closed).toBe(1); expect(schedule.calls).toEqual(['notices']);
  });
});
