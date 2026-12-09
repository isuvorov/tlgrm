export interface MediaType {
  mimeType: string;
  ext: string;
}

const text = (head: Buffer, start: number, end: number) =>
  head.subarray(start, end).toString("latin1");

const SIGNATURES: Array<[(head: Buffer) => boolean, MediaType]> = [
  [(h) => text(h, 0, 3) === "\xff\xd8\xff", { mimeType: "image/jpeg", ext: ".jpg" }],
  [(h) => text(h, 0, 4) === "\x89PNG", { mimeType: "image/png", ext: ".png" }],
  [(h) => text(h, 0, 4) === "GIF8", { mimeType: "image/gif", ext: ".gif" }],
  [
    (h) => text(h, 0, 4) === "RIFF" && text(h, 8, 12) === "WEBP",
    { mimeType: "image/webp", ext: ".webp" },
  ],
  [(h) => text(h, 0, 4) === "%PDF", { mimeType: "application/pdf", ext: ".pdf" }],
  [(h) => text(h, 0, 4) === "OggS", { mimeType: "audio/ogg", ext: ".ogg" }],
  [(h) => text(h, 0, 3) === "ID3", { mimeType: "audio/mpeg", ext: ".mp3" }],
  [(h) => text(h, 4, 11) === "ftypM4A", { mimeType: "audio/mp4", ext: ".m4a" }],
  [(h) => text(h, 4, 10) === "ftypqt", { mimeType: "video/quicktime", ext: ".mov" }],
  [(h) => text(h, 4, 8) === "ftyp", { mimeType: "video/mp4", ext: ".mp4" }],
  [(h) => text(h, 0, 4) === "\x1a\x45\xdf\xa3", { mimeType: "video/webm", ext: ".webm" }],
];

export function sniffMedia(head: Buffer): MediaType {
  return (
    SIGNATURES.find(([matches]) => matches(head))?.[1] ?? {
      mimeType: "application/octet-stream",
      ext: ".bin",
    }
  );
}
