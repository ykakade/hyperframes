// Real-Chromium pins for sound_without_action: a sound effect warns only when the picture stays the same around it.
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { findSystemBrowser } from "../browser/manager.js";
import { createPageDriver } from "./checkBrowser.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid } from "./checkPipeline.js";
import type { CraftFinding } from "./checkTypes.js";
import { serveStaticProjectHtml } from "./staticProjectServer.js";

function resolveExecutable(): string | undefined {
  for (const name of ["HYPERFRAMES_BROWSER_PATH", "PUPPETEER_EXECUTABLE_PATH"]) {
    const candidate = process.env[name];
    if (candidate && existsSync(candidate)) return candidate;
  }
  return findSystemBrowser()?.executablePath;
}

const executablePath = resolveExecutable();
const RUNS =
  !!executablePath &&
  !!findFfBinary("ffmpeg") &&
  !!findFfBinary("ffprobe") &&
  (process.platform !== "win32" || process.env.HYPERFRAMES_BROWSER_TESTS === "1");
const BROWSER_LAUNCH_TIMEOUT_MS = 120_000;
const POP = join(import.meta.dirname, "../../../../skills/media-use/audio/assets/sfx/pop.mp3");

const TITLE = "position: absolute; left: 80px; top: 140px; margin: 0; color: #fff; font-size: 48px";
const GRAIN = `<div id="grain" data-layout-ignore style="position: absolute; inset: 0; opacity: 0.4"></div>`;
const MOVE_GRAIN = `document.getElementById("grain").style.background = "hsl(" + t * 200 + " 80% 50%)";`;

interface FilmOptions {
  audio?: string;
  rootAttributes?: string;
}

// A 6 s film with a pop at 3 s. Its title moves at 1 s and 5 s, so the film as a whole is never still.
function film(body: string, draw = "", { audio = "", rootAttributes = "" }: FilmOptions = {}) {
  return `<!doctype html><html><head><style>
    html, body { margin: 0; width: 640px; height: 360px; overflow: hidden; background: #0a0a0a; }
  </style></head><body>
    <div id="root" data-composition-id="main" data-duration="6" data-width="640" data-height="360" ${rootAttributes}>
      <h1 id="title" style="${TITLE}">Title</h1>
      ${body}
      <audio id="cue" src="pop.mp3" data-start="3" ${audio}></audio>
    </div>
    <script>
      const show = (id, on) => { document.getElementById(id).style.display = on ? "" : "none"; };
      const draw = (t) => {
        document.getElementById("title").style.left = (t < 1 ? 80 : t < 5 ? 160 : 240) + "px";
        ${draw}
      };
      window.__clipManifest = { clips: [{
        kind: "audio", domId: "cue", assetUrl: new URL("pop.mp3", location.href).href,
        start: 3, duration: 0.72, playbackStart: 0, playbackRate: 1,
      }] };
      window.__hf = { duration: 6, seek: draw };
      draw(0);
    </script>
  </body></html>`;
}

const BADGE = `<b id="badge" style="${TITLE}; top: 240px">New</b>`;
const CAPTION = `<div data-track-kind="captions"><p id="word" style="${TITLE}; top: 280px"></p></div>`;
const SPEAK = `document.getElementById("word").textContent = t < 3 ? "see the" : "map";`;

describe.skipIf(!RUNS).concurrent("sound_without_action in Chromium", () => {
  let browser: Browser;
  const dir = mkdtempSync(join(tmpdir(), "hf-sound-action-"));

  beforeAll(async () => {
    copyFileSync(POP, join(dir, "pop.mp3"));
    const puppeteer = await import("puppeteer-core");
    browser = await puppeteer.default.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
  }, BROWSER_LAUNCH_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function check(html: string): Promise<{ sounds: CraftFinding[]; left: number }> {
    const server = await serveStaticProjectHtml(dir, html);
    const page = await browser.newPage({ type: "window" });
    try {
      await page.setViewport({ width: 640, height: 360 });
      await page.goto(server.url, { waitUntil: "load" });
      const result = await runAuditGrid(
        createPageDriver(page, undefined, undefined, dir),
        { ...DEFAULT_CHECK_OPTIONS, contrast: false },
        { kind: "none" },
      );
      return {
        sounds: result.craft.findings.filter(({ code }) => code === "sound_without_action"),
        left: await page.evaluate(
          () => document.querySelectorAll("#__hyperframes-overlays-hidden").length,
        ),
      };
    } finally {
      await page.close();
      await server.close();
    }
  }

  it.each([
    ["nothing changes with it", film("")],
    ["only grain moves with it", film(GRAIN, MOVE_GRAIN)],
    ["only the caption changes with it", film(CAPTION, SPEAK)],
  ])("warns on a pop when %s, and leaves the page as it was", async (_name, html) => {
    const { sounds, left } = await check(html);
    expect(sounds).toMatchObject([{ selector: "#cue", time: 3, severity: "warning" }]);
    expect(sounds[0]?.message).toContain("pop.mp3 plays at 3.00 s");
    expect(left).toBe(0);
  });

  it.each([
    ["a badge that cuts in on the pop", film(BADGE, `show("badge", t >= 3);`)],
    [
      "a badge that cuts in under moving grain",
      film(BADGE + GRAIN, `show("badge", t >= 3); ${MOVE_GRAIN}`),
    ],
    [
      "a canvas drawn on the pop",
      film(
        `<canvas id="c" width="200" height="80" style="position: absolute; left: 80px; top: 240px"></canvas>`,
        `const c = document.getElementById("c").getContext("2d"); c.clearRect(0, 0, 200, 80);
         if (t >= 3) { c.fillStyle = "#4ade80"; c.fillRect(0, 0, 200, 80); }`,
      ),
    ],
    ["a pop marked data-layout-ignore", film("", "", { audio: "data-layout-ignore" })],
    ["a muted pop", film("", "", { audio: "muted" })],
    ["a looped pop", film("", "", { audio: "loop" })],
    ["a film meant to be still", film("", "", { rootAttributes: "data-no-timeline" })],
  ])("does not warn on %s", async (_name, html) => {
    expect((await check(html)).sounds).toEqual([]);
  });
});
