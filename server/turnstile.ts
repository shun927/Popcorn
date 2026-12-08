import { z } from 'zod';
import type { TurnstileConfig } from './config';

export const TURNSTILE_ACTION = 'create_room';

const siteverifySchema = z.object({
  success: z.boolean(),
  action: z.string().optional(),
  hostname: z.string().optional(),
});

export async function verifyTurnstile(
  config: TurnstileConfig,
  token: string | undefined,
  remoteIp?: string,
): Promise<boolean> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  const expectedHostnames = new Set(config.hostnames);
  if (expectedHostnames.size === 0) return false;

  const form = new URLSearchParams({
    secret: config.secret,
    response: token,
  });
  if (remoteIp) form.set('remoteip', remoteIp);

  let parsed: z.infer<typeof siteverifySchema>;
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: form,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const result = siteverifySchema.safeParse(await response.json());
    if (!result.success) return false;
    parsed = result.data;
  } catch {
    // Fail closed on network, timeout, or non-JSON responses.
    return false;
  }

  return (
    parsed.success === true &&
    parsed.action === TURNSTILE_ACTION &&
    typeof parsed.hostname === 'string' &&
    expectedHostnames.has(parsed.hostname.toLowerCase())
  );
}
