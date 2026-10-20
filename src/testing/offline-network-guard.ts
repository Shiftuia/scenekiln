/**
 * Preloaded via `tsx --import` before every offline test file. Guards
 * against a real network call slipping through an untouched globalThis.fetch
 * (task requirement: the offline contour must be structurally incapable of
 * reaching a real provider, not just conventionally trusted to be mocked).
 * Loopback stays open since server.test.ts spins up real HTTP servers and
 * talks to them over 127.0.0.1/localhost — only that is a "real" call the
 * offline suite is supposed to make.
 *
 * A non-loopback host is also let through when the calling test has
 * installed an undici MockAgent as the global dispatcher: MockAgent
 * intercepts at the dispatcher level (below fetch), so the request never
 * reaches a real socket regardless of hostname — same "structurally
 * incapable of reaching a real provider" guarantee, just enforced one layer
 * down. Lets provider-retry tests (429/5xx/malformed-JSON) exercise the real
 * fetch call against openrouter.ai/api.groq.com paths instead of having to
 * fake the whole provider client.
 */
const realFetch = globalThis.fetch;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

async function isMockAgentDispatcherActive(): Promise<boolean> {
  const { getGlobalDispatcher, MockAgent } = await import("undici");
  return getGlobalDispatcher() instanceof MockAgent;
}

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = "";
  }
  if (!isLoopbackHost(hostname) && !(await isMockAgentDispatcherActive())) {
    throw new Error(
      `Blocked real network call to "${url}" during offline tests (npm test). ` +
        `Offline tests must mock globalThis.fetch / their provider client, or install an undici MockAgent, instead of hitting a real host. ` +
        `Real-provider tests belong in npm run test:live.`,
    );
  }
  return realFetch(input, init);
}) as typeof fetch;
