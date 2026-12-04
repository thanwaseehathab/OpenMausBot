import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname } from "node:path";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import { attachedImagePaths, readableAttachedImage, setImageWithholder } from "./turn-images.ts";

/**
 * An image attached to a gated bot reaches the model only after the OCR reader has refused it as "not a measuring screen".
 * Every other image (a read measurement, a refused one, one the reader could not be asked about) is withheld: the model gets a
 * line of text about the outcome in its place and never the pixels or the file's path.
 */
export interface ImageGateSettings {
  /** Base URL of the gateway that answers `POST /qc/images`. */
  url: string;
  token: string;
  bots: ReadonlySet<string>;
}

interface Verdict {
  show: boolean;
  note: string;
}

const REQUEST_MS = 190_000;
const PENDING = "[A photo was attached but the OCR reader has not answered for it yet, so it is withheld. Do not try to read it yourself.]";

export function imageGateSettings(env: NodeJS.ProcessEnv): ImageGateSettings | null {
  const url = env.OMB_IMAGE_GATE_URL?.trim().replace(/\/+$/, "");
  const token = env.OMB_IMAGE_GATE_TOKEN?.trim();
  const bots = new Set((env.OMB_IMAGE_GATE_BOTS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
  return url && token && bots.size ? { url, token, bots } : null;
}

const MIME_EXT: Record<string, string> = { ".jpg": "jpg", ".png": "png", ".webp": "webp", ".gif": "gif" };

function noteFor(body: Record<string, unknown>): Verdict {
  if (body.invalid === true) {
    const reason = String(body.reason ?? "unreadable");
    if (reason === "not_screen") return { show: true, note: "" };
    return {
      show: false,
      note: `[A measuring-screen photo was attached. The OCR reader (PaddleOCR-VL) refused it (${reason}); nothing was saved. You did not see the photo and must not try to read it: ask the person to retake it showing the whole Micro Display and Notepad.]`,
    };
  }
  const record = body.record as { id?: unknown; row?: { status?: unknown }; fields?: Record<string, unknown> } | undefined;
  const id = typeof record?.id === "number" ? record.id : typeof body.id === "number" ? body.id : null;
  const fields = record?.fields ?? {};
  const label = ["lot_no", "item", "position", "side"].map((key) => fields[key]).filter((value) => value !== undefined && value !== null && value !== "").join(" / ");
  const status = String(record?.row?.status ?? "");
  return {
    show: false,
    note: `[A measuring-screen photo was attached and read by the OCR reader (PaddleOCR-VL). ${body.duplicate ? "It had been read before. " : ""}${id !== null ? `Record #${id}` : "Record"}${label ? ` (${label})` : ""}${status ? `, status ${status}` : ""}. You did not see the photo and must not try to read it: use qc_get_record for the result.]`,
  };
}

export class ImageGate {
  private readonly verdicts = new Map<string, Verdict>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, string>();

  private readonly settings: ImageGateSettings;
  private readonly file: string;
  private readonly fetchImpl: typeof fetch;
  private readonly attachmentsDir: string;

  constructor(settings: ImageGateSettings, file: string, fetchImpl: typeof fetch = fetch, attachmentsDir = ATTACHMENTS_DIR) {
    this.attachmentsDir = attachmentsDir;
    this.settings = settings;
    this.file = file;
    this.fetchImpl = fetchImpl;
    if (existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, Verdict>;
        for (const [name, verdict] of Object.entries(saved)) {
          if (typeof verdict?.show === "boolean" && typeof verdict.note === "string") this.verdicts.set(name, verdict);
        }
      } catch {
        // an unreadable file starts empty: every image of a gated bot is then asked about again
      }
    }
    setImageWithholder((path) => this.withheld(path));
  }

  gated(botId: string): boolean {
    return this.settings.bots.has(botId);
  }

  /** The text that replaces the image, or undefined when the image may be shown. A gated bot's image with no answer is withheld. */
  withheld(path: string): string | undefined {
    const verdict = this.verdicts.get(basename(path));
    if (verdict) return verdict.show ? undefined : verdict.note;
    return this.failures.get(basename(path)) ?? (this.pendingNames.has(basename(path)) ? PENDING : undefined);
  }

  private readonly pendingNames = new Set<string>();

  /** Asks the OCR reader about every attached image in `text` of a gated bot, before the turn builds its prompt. */
  async settle(botId: string, text: string): Promise<void> {
    if (!this.gated(botId) || !text.includes("<attached-image")) return;
    const names = attachedImagePaths(text).map((path) => ({ path, name: basename(path) })).filter(({ name }) => !this.verdicts.has(name));
    for (const { name } of names) this.pendingNames.add(name);
    await Promise.all(names.map(({ path, name }) => this.ask(path, name)));
  }

  private ask(path: string, name: string): Promise<void> {
    const running = this.pending.get(name);
    if (running) return running;
    const task = this.askOnce(path, name).finally(() => this.pending.delete(name));
    this.pending.set(name, task);
    return task;
  }

  private async askOnce(path: string, name: string): Promise<void> {
    const image = readableAttachedImage(path, this.attachmentsDir);
    if (!image) {
      this.pendingNames.delete(name);
      return;
    }
    try {
      const bytes = readFileSync(image);
      const query = new URLSearchParams({ source: "openbot", ext: MIME_EXT[extname(name)] ?? "jpg", file_unique_id: createHash("sha256").update(bytes).digest("hex").slice(0, 40) });
      const response = await this.fetchImpl(`${this.settings.url}/qc/images?${query}`, {
        method: "POST",
        headers: { "x-api-key": this.settings.token, "content-type": "application/octet-stream" },
        body: bytes,
        signal: AbortSignal.timeout(REQUEST_MS),
      });
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok || !body) throw new Error(`gateway answered ${response.status}`);
      this.verdicts.set(name, noteFor(body));
      this.failures.delete(name);
      this.save();
    } catch {
      this.failures.set(name, "[A photo was attached but the OCR reader (PaddleOCR-VL) could not be reached, so the photo is withheld. You did not see it and must not try to read it: tell the person to send it again later.]");
    } finally {
      this.pendingNames.delete(name);
    }
  }

  private save(): void {
    try {
      writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.verdicts)), { mode: 0o600 });
    } catch {
      // the answers stay in memory; a restart asks again
    }
  }
}
