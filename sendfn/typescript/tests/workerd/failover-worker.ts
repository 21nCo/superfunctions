import { cloudflareEmailAdapter, createSendFn, resendAdapter } from '../../src/edge';
import type { EmailProviderError } from '../../src/errors';

export default {
  async fetch(request: Request): Promise<Response> {
    const { endpoint, failoverOnUncertain } = (await request.json()) as { endpoint: string; failoverOnUncertain: boolean };
    const sendfn = createSendFn({
      emailProviders: [
        resendAdapter({ apiKey: 'test-api-key', endpoint }),
        cloudflareEmailAdapter({ binding: { send: async () => ({ messageId: 'backup-message' }) } }),
      ],
      failoverOnUncertain,
      email: { from: 'Sender <no-reply@example.com>' },
    });
    try {
      const { attempts } = await sendfn.email({ userId: 'test-user', to: 'ada@example.com', subject: 'Hi', text: 'Hi' });
      return Response.json({ ok: true, attempts });
    } catch (error) {
      return Response.json({ ok: false, attempts: (error as EmailProviderError).attempts });
    }
  },
};
