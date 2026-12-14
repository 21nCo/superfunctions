import { createSendFn, cloudflareEmailAdapter } from '../../src/edge';

interface Env {
  EMAIL: Parameters<typeof cloudflareEmailAdapter>[0]['binding'];
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const input = (await request.json()) as Record<string, any>;
    const sendfn = createSendFn({
      emailProvider: cloudflareEmailAdapter({ binding: env.EMAIL }),
      email: { from: 'Sender <no-reply@example.com>' },
    });
    try {
      const transaction = await sendfn.email(input as never);
      return Response.json({ ok: true, provider: transaction.provider, providerMessageId: transaction.providerMessageId });
    } catch (error) {
      return Response.json({ ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  },
};
