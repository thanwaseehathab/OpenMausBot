import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ImageGate, imageGateSettings } from "./image-gate.ts";
import { extractReplayImages, extractTurnImages, redactWithheldImages, setImageWithholder } from "./turn-images.ts";

const MEASURE = "123e4567-e89b-42d3-a456-426614174000.jpg";
const OTHER = "123e4567-e89b-42d3-a456-426614174001.png";
const BOT = "qc-bot";

describe("the OCR-first image gate", () => {
  const temporary: string[] = [];
  afterEach(() => {
    setImageWithholder(() => undefined);
    for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setup(answer: () => Response | Error) {
    const dir = mkdtempSync(join(tmpdir(), "omb-image-gate-"));
    temporary.push(dir);
    for (const name of [MEASURE, OTHER]) writeFileSync(join(dir, name), Buffer.from(`image ${name}`));
    const fetchImpl = vi.fn(async () => {
      const reply = answer();
      if (reply instanceof Error) throw reply;
      return reply;
    }) as unknown as typeof fetch;
    const gate = new ImageGate({ url: "http://gateway.test", token: "secret", bots: new Set([BOT]) }, join(dir, "gate.json"), fetchImpl, dir);
    const tag = (name: string) => `<attached-image path="${join(dir, name).replaceAll("\\", "/")}" name="${name}" />`;
    return { dir, gate, tag, fetchImpl };
  }

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("keeps a photo from the model once the reader has read it, and says what was read", async () => {
    const { gate, tag, dir } = setup(() => json({ id: 42, record: { id: 42, row: { status: "approved" }, fields: { lot_no: "2609045", item: "2", side: "GO" } } }));
    const text = `look\n\n${tag(MEASURE)}\n`;
    await gate.settle(BOT, text);
    const turn = extractTurnImages(text, { attachmentsDir: dir });
    expect(turn.images).toEqual([]);
    expect(turn.text).toContain("Record #42");
    expect(turn.text).toContain("2609045 / 2 / GO");
    expect(turn.text).not.toContain(MEASURE);
  });

  it("shows a photo only when the reader refused it as not a measuring screen", async () => {
    const { gate, tag, dir } = setup(() => json({ invalid: true, reason: "not_screen" }));
    const text = tag(OTHER);
    await gate.settle(BOT, text);
    expect(extractTurnImages(text, { attachmentsDir: dir }).images).toHaveLength(1);
  });

  it.each(["unverified", "ocr_unavailable", "no_fields", "lora_only"])("withholds a measuring photo the reader refused as %s", async (reason) => {
    const { gate, tag, dir } = setup(() => json({ invalid: true, reason }));
    const text = tag(MEASURE);
    await gate.settle(BOT, text);
    const turn = extractTurnImages(text, { attachmentsDir: dir });
    expect(turn.images).toEqual([]);
    expect(turn.text).toContain(reason);
    expect(turn.text).toContain("retake");
  });

  it("withholds the photo when the reader cannot be reached, and asks again on the next turn", async () => {
    let up = false;
    const { gate, tag, dir, fetchImpl } = setup(() => (up ? json({ invalid: true, reason: "not_screen" }) : new Error("down")));
    const text = tag(OTHER);
    await gate.settle(BOT, text);
    expect(extractTurnImages(text, { attachmentsDir: dir }).images).toEqual([]);
    expect(extractTurnImages(text, { attachmentsDir: dir }).text).toContain("could not be reached");
    up = true;
    await gate.settle(BOT, text);
    expect(extractTurnImages(text, { attachmentsDir: dir }).images).toHaveLength(1);
    expect(vi.mocked(fetchImpl)).toHaveBeenCalledTimes(2);
  });

  it("does nothing for a bot that is not gated", async () => {
    const { gate, tag, dir, fetchImpl } = setup(() => json({}));
    const text = tag(MEASURE);
    await gate.settle("someone-else", text);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(extractTurnImages(text, { attachmentsDir: dir }).images).toHaveLength(1);
  });

  it("never replays a withheld photo or its path from an earlier message", async () => {
    const { gate, tag, dir } = setup(() => json({ id: 7, record: { id: 7, row: { status: "pending" }, fields: {} } }));
    const earlier = `first\n\n${tag(MEASURE)}\n`;
    await gate.settle(BOT, earlier);
    const replay = extractReplayImages([{ role: "user" as const, text: earlier }, { role: "assistant" as const, text: "ok" }], [], { attachmentsDir: dir });
    expect(replay.images).toEqual([]);
    expect(replay.transcript[0]!.text).toContain("Record #7");
    expect(replay.transcript[0]!.text).not.toContain(MEASURE);
    expect(redactWithheldImages(earlier)).not.toContain(MEASURE);
  });

  it("is configured only by the environment", () => {
    expect(imageGateSettings({})).toBeNull();
    expect(imageGateSettings({ OMB_IMAGE_GATE_URL: "http://g/", OMB_IMAGE_GATE_TOKEN: "t" })).toBeNull();
    const settings = imageGateSettings({ OMB_IMAGE_GATE_URL: "http://g/", OMB_IMAGE_GATE_TOKEN: "t", OMB_IMAGE_GATE_BOTS: "a, b" });
    expect(settings?.url).toBe("http://g");
    expect([...settings!.bots]).toEqual(["a", "b"]);
  });
});
