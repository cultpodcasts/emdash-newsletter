import type { EmailProvider, OutgoingEmail, ProviderContext } from "./provider.js";

export interface FakeProvider extends EmailProvider {
  /** Every message accepted so far, oldest first. */
  sent: Array<{ message: OutgoingEmail; settings: ProviderContext["settings"] }>;
  /** While true, `send` throws. */
  failing: boolean;
}

/** A provider for tests: it keeps messages in memory and sends nothing. */
export function createFakeProvider(overrides: Partial<EmailProvider> = {}): FakeProvider {
  const fake: FakeProvider = {
    id: "fake",
    name: "Fake (sends nothing)",
    sent: [],
    failing: false,
    async send(message, { settings }) {
      if (fake.failing) throw new Error("fake provider failure");
      fake.sent.push({ message, settings });
      return { messageId: `fake-${fake.sent.length}` };
    },
    ...overrides,
  };
  return fake;
}
