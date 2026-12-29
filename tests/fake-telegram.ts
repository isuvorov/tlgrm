import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { HistoryService } from "../src/owner-export.ts";

type Tl = Record<string, unknown>;
type Make = new (args: Tl) => Tl;

interface Request {
  className: string;
  offsetId: number;
  addOffset: number;
  limit: number;
  id?: number;
  username?: string;
  peer?: { channelId?: unknown; userId?: unknown };
}

interface Teleproto {
  Api: Record<string, Make> & {
    messages: Record<string, Make>;
    contacts: Record<string, Make>;
  };
  TelegramClient: new (session: unknown, id: number, hash: string, options: Tl) => Tl;
  errors: Record<string, new (args: Tl) => Error>;
  helpers: { returnBigInt(value: number | string): unknown };
  sessions: { StringSession: new (value: string) => unknown };
}

interface LibraryClient {
  session: { processEntities(result: unknown): Promise<void> };
  _entityCache: { add(result: unknown): void };
}

const CHANNEL_ID = 5000;
export const GROUP_CHAT_ID = `-100${CHANNEL_ID}`;
export const DIRECT_CHAT_ID = "77";
const START = 1_700_000_000;

export class FakeTelegram {
  readonly client: Tl;
  readonly requests: { name: string; at: number }[] = [];
  failures: (Error | undefined)[] = [];
  history: Tl[] = [];
  latency = 0;
  private readonly wholeRich = new Map<number, Tl>();
  private readonly gram: Teleproto;

  constructor(packageDist: string) {
    const require = createRequire(realpathSync(join(packageDist, "cli.js")));
    this.gram = {
      ...require("teleproto"),
      sessions: require("teleproto/sessions"),
    } as Teleproto;
    const { TelegramClient, sessions } = this.gram;
    this.client = new TelegramClient(new sessions.StringSession(""), 1, "x", {});
    // The wire is replaced below `TelegramClient.invoke`, so what the preload
    // puts on that method runs here as it does in the owner.
    const wire = require("teleproto/client/rpc/invoke") as {
      invoke(client: unknown, request: Request, ...rest: unknown[]): unknown;
    };
    const others = wire.invoke;
    wire.invoke = async (client, request, ...rest) => {
      if (client !== this.client) return others(client, request, ...rest);
      const result = await this.invoke(request);
      // As the library does with every answer: later calls look peers up there.
      const { session, _entityCache } = this.client as unknown as LibraryClient;
      await session.processEntities(result);
      _entityCache.add(result);
      return result;
    };
  }

  get service(): HistoryService {
    return {
      client: this.client as unknown as NonNullable<HistoryService["client"]>,
      ensureConnected: async () => true,
      resolvePeerToRead: async (chatId) => chatId,
    };
  }

  make(name: string, args: Tl = {}): Tl {
    const type = this.gram.Api[name];
    if (!type) throw new Error(`no ${name} in the API`);
    return new type(args);
  }

  id(value: number): unknown {
    return this.gram.helpers.returnBigInt(value);
  }

  user(id: number): Tl {
    return this.make("PeerUser", { userId: this.id(id) });
  }

  group(): Tl {
    return this.make("PeerChannel", { channelId: this.id(CHANNEL_ID) });
  }

  say(id: number, args: Tl = {}, type = "Message"): void {
    const common = { id, peerId: this.group(), date: START + id, message: `text ${id}` };
    this.history.push(this.make(type, { ...common, fromId: this.user(1), ...args }));
  }

  /** A rich message: no text of its own; `whole` is what Telegram sends when asked. */
  sayRich(id: number, blocks: Tl[], whole?: Tl[]): void {
    const rich = (content: Tl[], part: boolean) =>
      this.make("RichMessage", { blocks: content, part, photos: [], documents: [] });
    this.say(id, { message: "", richMessage: rich(blocks, whole !== undefined) });
    if (whole) this.wholeRich.set(id, rich(whole, false));
  }

  forgetWhole(): void {
    this.wholeRich.clear();
  }

  plain(text: string): Tl {
    return this.make("TextPlain", { text });
  }

  fill(count: number): void {
    for (let i = 0; i < count; i++) this.say(this.history.length + 1);
  }

  flood(seconds: number): Error {
    const FloodWaitError = this.gram.errors.FloodWaitError;
    if (!FloodWaitError) throw new Error("no FloodWaitError");
    return new FloodWaitError({ request: undefined, capture: seconds });
  }

  private people(): Tl[] {
    return [
      this.make("User", {
        id: this.id(1),
        firstName: "Ada",
        lastName: "Example",
        username: "ada_example",
        phone: "10000000000",
      }),
      this.make("User", { id: this.id(2), firstName: 'No "Nick", Jr' }),
      this.make("User", { id: this.id(3), deleted: true }),
      this.make("User", { id: this.id(9), firstName: "Me", self: true }),
      this.make("User", { id: this.id(77), firstName: "Friend" }),
    ].map((user) => Object.assign(user, { accessHash: this.id(1) }));
  }

  private chats(): Tl[] {
    const channel = (id: number, title: string, username?: string) =>
      this.make("Channel", {
        id: this.id(id),
        title,
        username,
        accessHash: this.id(1),
        photo: this.make("ChatPhotoEmpty"),
        date: START,
      });
    return [
      channel(CHANNEL_ID, "Example Group"),
      channel(6000, "Example News", "example_news"),
    ];
  }

  private async invoke(request: Request): Promise<unknown> {
    this.requests.push({ name: request.className, at: Date.now() });
    if (request.className === "contacts.ResolveUsername") return this.resolve(request);
    if (request.className === "users.GetUsers") {
      return this.people().filter((user) => user.self);
    }
    if (request.className === "messages.GetRichMessage") return this.whole(request);
    if (request.className !== "messages.GetHistory") {
      throw new Error(`unexpected request ${request.className}`);
    }
    if (this.latency) await new Promise((done) => setTimeout(done, this.latency));
    const failure = this.failures.shift();
    if (failure) throw failure;
    const newestFirst = [...this.history].sort((a, b) => Number(b.id) - Number(a.id));
    const offsetId = request.offsetId || Number.POSITIVE_INFINITY;
    const index = newestFirst.findIndex((item) => Number(item.id) < offsetId);
    const start = (index === -1 ? newestFirst.length : index) + request.addOffset;
    const messages = newestFirst.slice(Math.max(0, start), start + request.limit);
    const Messages = this.gram.Api.messages.ChannelMessages as Make;
    return new Messages({
      pts: 1,
      count: this.history.length,
      messages,
      topics: [],
      users: this.people(),
      chats: this.chats(),
    });
  }

  private whole(request: Request): unknown {
    const richMessage = this.wholeRich.get(request.id ?? 0);
    if (!richMessage) throw new Error("400: MESSAGE_ID_INVALID");
    const Messages = this.gram.Api.messages.Messages as Make;
    const message = this.make("Message", {
      ...{ id: request.id, peerId: this.group(), date: START, message: "" },
      richMessage,
    });
    return new Messages({
      messages: [message],
      topics: [],
      users: this.people(),
      chats: this.chats(),
    });
  }

  private resolve(request: Request): unknown {
    const error = { example_private: "CHANNEL_PRIVATE", nobody: "USERNAME_NOT_OCCUPIED" }[
      request.username ?? ""
    ];
    if (error) throw Object.assign(new Error(`400: ${error}`), { errorMessage: error });
    const direct = request.username === "friend";
    const Peer = this.gram.Api.contacts.ResolvedPeer as Make;
    return new Peer({
      peer: direct ? this.user(77) : this.group(),
      users: this.people(),
      chats: this.chats(),
    });
  }
}
