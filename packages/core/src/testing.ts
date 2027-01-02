import type { EmailTransport, OutgoingEmail, TransportContext } from "./transport.js";

export interface FakeTransport extends EmailTransport {
  /** Every message accepted so far, oldest first. */
  sent: Array<{ message: OutgoingEmail; settings: TransportContext["settings"] }>;
  /** While true, `send` throws. */
  failing: boolean;
}

/** A transport for tests: it keeps messages in memory and sends nothing. */
export function createFakeTransport(overrides: Partial<EmailTransport> = {}): FakeTransport {
  const fake: FakeTransport = {
    id: "fake",
    name: "Fake (sends nothing)",
    newsletters: true,
    attachments: true,
    sent: [],
    failing: false,
    async send(message, { settings }) {
      if (fake.failing) throw new Error("fake transport failure");
      fake.sent.push({ message, settings });
      return { messageId: `fake-${fake.sent.length}` };
    },
    ...overrides,
  };
  return fake;
}
