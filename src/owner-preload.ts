/**
 * Preloaded into every owner we spawn (`node --import <this> <package cli> serve`).
 *
 * The supervised package labels media in `extractMediaInfo()`, and it calls a
 * video note — a round video message — plain `video`: the `roundMessage` flag on
 * `DocumentAttributeVideo` is read nowhere. Every message listing goes through
 * that one method, so patching it here gives `[video_note]` in
 * `telegram-read-messages`, search results and the rest without forking the
 * package.
 *
 * Runs in the owner, not in this tool: that is the only process holding the
 * GramJS objects. Same deliberate coupling to a private surface as
 * `telegram-tools.ts` — if the method is renamed, the patch logs and does
 * nothing, and the owner keeps working with the old label.
 */
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Label the package's media info gets for a round video message. */
export const VIDEO_NOTE_TYPE = "video_note";

interface MediaInfo {
  type: string;
  [key: string]: unknown;
}

interface TlObject {
  className?: string;
  roundMessage?: boolean;
}

interface MediaLike {
  document?: { attributes?: TlObject[] };
}

/** True for a message media whose video attribute carries `roundMessage`. */
export function isVideoNote(media: unknown): boolean {
  const attributes = (media as MediaLike | undefined)?.document?.attributes;
  if (!Array.isArray(attributes)) return false;
  return attributes.some(
    (attr) => attr?.className === "DocumentAttributeVideo" && attr.roundMessage === true,
  );
}

type Extract = (this: unknown, media: unknown) => MediaInfo | undefined;

/** Wrap `extractMediaInfo` so a round video comes back as `video_note`. */
export function withVideoNotes(original: Extract): Extract {
  return function (this: unknown, media: unknown) {
    const info = original.call(this, media);
    if (info?.type === "video" && isVideoNote(media)) {
      return { ...info, type: VIDEO_NOTE_TYPE };
    }
    return info;
  };
}

async function patchOwner(): Promise<void> {
  // argv[1] is the package CLI the owner was started with; its dist/ holds the
  // class the CLI is about to import — the same file URL, so the same module.
  const cli = process.argv[1];
  if (!cli) return;
  const file = join(dirname(realpathSync(cli)), "telegram-client.js");
  const { TelegramService } = (await import(pathToFileURL(file).href)) as {
    TelegramService?: { prototype: { extractMediaInfo?: Extract } };
  };
  const proto = TelegramService?.prototype;
  if (typeof proto?.extractMediaInfo !== "function") {
    console.error(
      "[tlgrm] extractMediaInfo not found — video notes stay labelled `video`",
    );
    return;
  }
  proto.extractMediaInfo = withVideoNotes(proto.extractMediaInfo);
}

// Only when preloaded into an owner; importing this module (tests) patches nothing.
if (process.env.TLGRM_OWNER_PRELOAD === "1") {
  await patchOwner().catch((error: unknown) => {
    console.error(
      `[tlgrm] owner preload failed — video notes stay labelled \`video\`: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
}
