import { Shipbook } from '../src/index';
import type { BaseAppender, BaseLog, ConfigResponse, Message } from '../src/index';
import { authManager } from '../src/auth/auth-manager';
import { storage } from '../src/adapters/storage';

class AnalyticsAppender implements BaseAppender {
  static created: AnalyticsAppender[] = [];
  messages: string[] = [];

  constructor(public name: string, public config?: ConfigResponse) {
    AnalyticsAppender.created.push(this);
  }

  update() {}
  push(log: BaseLog) {
    if (log.type === 'message') this.messages.push((log as Message).message);
  }
  flush() {}
  destructor() {}
}

describe('registerAppender', () => {
  const start = async (config: ConfigResponse) => {
    jest.spyOn(authManager, 'login').mockResolvedValue({ token: 'token', config });
    await Shipbook.start('app-appender', 'key');
  };

  beforeEach(() => {
    AnalyticsAppender.created = [];
    Shipbook.registerAppender('AnalyticsAppender', AnalyticsAppender);
  });

  afterEach(async () => {
    await Shipbook.shutdown();
    jest.restoreAllMocks();
    await storage.removeItem('config_app-appender');
  });

  it("creates the appender the app's configuration names and gives it its logger's severities", async () => {
    await start({
      appenders: [{ type: 'AnalyticsAppender', name: 'analytics', config: { dataset: 'errors' } }],
      loggers: [{ name: '', severity: 'Error', appenderRef: 'analytics' }]
    });

    const log = Shipbook.getLogger('Checkout');
    log.e('payment failed');
    log.i('cart opened');
    await new Promise(resolve => setImmediate(resolve));

    expect(AnalyticsAppender.created).toHaveLength(1);
    const [appender] = AnalyticsAppender.created;
    expect(appender.name).toBe('analytics');
    expect(appender.config).toEqual({ dataset: 'errors' });
    expect(appender.messages).toEqual(['payment failed']);
  });

  it('creates nothing when the configuration does not name it', async () => {
    await start({ appenders: [], loggers: [] });

    expect(AnalyticsAppender.created).toEqual([]);
  });
});
