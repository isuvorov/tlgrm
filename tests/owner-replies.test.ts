import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  directReplies,
  type RepliesService,
  withReplyFallback,
} from "../src/owner-replies.ts";

const service = (history: object[]): RepliesService & { asked: unknown[] } => {
  const asked: unknown[] = [];
  return {
    asked,
    connected: true,
    client: {
      getMessages: async (peer, options) => {
        asked.push({ peer, ...options });
        return history as never;
      },
    },
    resolvePeerToRead: async (chatId) => `peer:${chatId}`,
    resolveSenderName: async (id) => `user ${id}`,
    extractReactions: () => undefined,
  };
};

const describeMedia = () => undefined;

describe("replies to a reply", () => {
  test("keeps only direct replies newer than the message, oldest first", () => {
    const got = directReplies(
      [
        { id: 140, replyTo: { replyToMsgId: 136 } },
        { id: 138 },
        { id: 137, replyTo: { replyToMsgId: 136 } },
        { id: 139, replyTo: { replyToMsgId: 135 } },
      ],
      136,
    );
    assert.deepEqual(
      got.map((m) => m.id),
      [137, 140],
    );
  });

  test("a thread root goes through the package untouched", async () => {
    const own = [{ id: 135, text: "поло" }];
    const getReplies = withReplyFallback(async () => own as never, describeMedia);
    const svc = service([]);
    assert.equal(await getReplies.call(svc, "-100", 134), own);
    assert.equal(svc.asked.length, 0);
  });

  for (const code of ["MSG_ID_INVALID", "PEER_ID_INVALID"]) {
    test(`${code} falls back to the history after the message`, async () => {
      const getReplies = withReplyFallback(async () => {
        throw new Error(`400: ${code} (caused by messages.GetReplies)`);
      }, describeMedia);
      const svc = service([
        {
          id: 138,
          message: "ок",
          senderId: 7,
          date: 0,
          replyTo: { replyToMsgId: 136 },
        },
        { id: 137, message: "мимо", senderId: 8, date: 0 },
      ]);
      const got = await getReplies.call(svc, "-100", 136, 20);
      assert.deepEqual(svc.asked, [
        { peer: "peer:-100", minId: 136, limit: 200, reverse: true },
      ]);
      assert.deepEqual(
        got.map((m) => [m.id, m.text, m.sender]),
        [[138, "ок", "user 7"]],
      );
    });
  }

  test("an empty thread is checked against the history, its next page is not", async () => {
    const getReplies = withReplyFallback(
      async () => [],
      () => ({ type: "photo" }),
    );
    const svc = service([{ id: 138, replyTo: { replyToMsgId: 136 } }]);
    const got = await getReplies.call(svc, "-100", 136);
    assert.deepEqual(
      got.map((m) => [m.id, m.media]),
      [[138, { type: "photo" }]],
    );
    assert.deepEqual(await getReplies.call(svc, "-100", 136, 20, 138), []);
    assert.equal(svc.asked.length, 1);
  });

  test("other errors are not swallowed", async () => {
    const getReplies = withReplyFallback(async () => {
      throw new Error("420: FLOOD_WAIT_30");
    }, describeMedia);
    await assert.rejects(getReplies.call(service([]), "-100", 136), /FLOOD_WAIT/);
  });

  test("respects the limit", async () => {
    const getReplies = withReplyFallback(async () => {
      throw new Error("400: MSG_ID_INVALID");
    }, describeMedia);
    const history = [137, 138, 139].map((id) => ({ id, replyTo: { replyToMsgId: 136 } }));
    const got = await getReplies.call(service(history), "-100", 136, 2);
    assert.deepEqual(
      got.map((m) => m.id),
      [137, 138],
    );
  });
});
