import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Invoke, TRUNCATED_MARK, withRichText } from "../src/owner-rich.ts";
import { loadConfig } from "../src/utils/config.ts";
import { packageDistDir } from "../src/utils/paths.ts";
import { FakeTelegram } from "./fake-telegram.ts";

const dist = packageDistDir(loadConfig());
assert.ok(dist);

/** A fake whose client has the patch the preload puts on the library's class. */
function patched(): {
  fake: FakeTelegram;
  texts: (limit?: number) => Promise<unknown[]>;
} {
  const fake = new FakeTelegram(dist as string);
  const client = fake.client as unknown as {
    invoke: Invoke;
    getMessages(peer: string, options: object): Promise<{ message: string }[]>;
  };
  client.invoke = withRichText(client.invoke);
  return {
    fake,
    texts: async (limit = 10) =>
      Array.from(await client.getMessages("@example", { limit }), (m) => m.message),
  };
}

const paragraph = (fake: FakeTelegram, text: string) =>
  fake.make("PageBlockParagraph", { text: fake.plain(text) });

describe("rich messages", () => {
  test("get their text, plain messages keep theirs", async () => {
    const { fake, texts } = patched();
    fake.say(1);
    fake.sayRich(2, [paragraph(fake, "snake_case | a*b [x]"), paragraph(fake, "second")]);
    assert.deepEqual(await texts(), ["snake_case | a*b [x]\n\nsecond", "text 1"]);
    assert.ok(!fake.requests.some(({ name }) => name === "messages.GetRichMessage"));
  });

  test("a cut one is asked for whole", async () => {
    const { fake, texts } = patched();
    fake.sayRich(1, [paragraph(fake, "a")], [paragraph(fake, "a"), paragraph(fake, "b")]);
    assert.deepEqual(await texts(), ["a\n\nb"]);
  });

  test("a refusal keeps the part, marked, and is not repeated on the page", async () => {
    const { fake, texts } = patched();
    for (const id of [1, 2]) {
      fake.sayRich(id, [paragraph(fake, `part ${id}`)], []);
    }
    fake.forgetWhole();
    assert.deepEqual(await texts(), [
      `part 2\n${TRUNCATED_MARK}`,
      `part 1\n${TRUNCATED_MARK}`,
    ]);
    const asked = fake.requests.filter(({ name }) => name === "messages.GetRichMessage");
    assert.equal(asked.length, 1);
  });
});
