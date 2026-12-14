import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFacebookEmbedUrlWithMute,
  buildTimedCuesFromText,
  extractFacebookMetadataFromHtml,
  getActiveCueAtTime,
  isAllowedFacebookCdnUrl,
  parseFacebookUrl,
  parseTimedTextCues,
  parseVideoUrl,
} from "./videoPlatforms.ts";

test("parseFacebookUrl supports watch, videos, reel, fb.watch, and share URLs", () => {
  const watch = parseFacebookUrl("https://www.facebook.com/watch/?v=1234567890123");
  assert.equal(watch?.platform, "facebook");
  assert.equal(watch?.videoId, "1234567890123");
  assert.ok(watch?.embedUrl.includes("facebook.com/plugins/video.php"));

  const pageVideo = parseFacebookUrl("https://www.facebook.com/Google/videos/987654321/");
  assert.equal(pageVideo?.platform, "facebook");
  assert.equal(pageVideo?.videoId, "987654321");

  const reel = parseFacebookUrl("https://m.facebook.com/reel/555666777888/");
  assert.equal(reel?.platform, "facebook");
  assert.equal(reel?.videoId, "555666777888");

  const short = parseFacebookUrl("https://fb.watch/abcDEF123/");
  assert.equal(short?.platform, "facebook");
  assert.equal(short?.videoId, "abcDEF123");

  assert.equal(parseFacebookUrl("https://example.com/video/123"), null);
});

test("parseVideoUrl routes YouTube and Facebook URLs accurately", () => {
  const yt = parseVideoUrl("https://youtu.be/dQw4w9WgXcQ");
  assert.equal(yt?.platform, "youtube");
  assert.ok(yt?.embedUrl.includes("enablejsapi=1"));

  const fb = parseVideoUrl("https://www.facebook.com/watch?v=1234567890");
  assert.equal(fb?.platform, "facebook");
});

test("buildFacebookEmbedUrlWithMute mutes Facebook embed when dubbed language is active", () => {
  const fb = parseFacebookUrl("https://www.facebook.com/watch/?v=1234567890123");
  assert.ok(fb);
  const mutedUrl = new URL(buildFacebookEmbedUrlWithMute(fb.embedUrl, true));
  assert.equal(mutedUrl.searchParams.get("mute"), "1");

  const unmutedUrl = new URL(buildFacebookEmbedUrlWithMute(fb.embedUrl, false));
  assert.equal(unmutedUrl.searchParams.get("mute"), "0");
});

test("extractFacebookMetadataFromHtml extracts title, thumbnail, and validated fbcdn stream", () => {
  const html = `
    <html>
      <head>
        <meta property="og:title" content="Conférence Tech 2026 | Facebook" />
        <meta property="og:image" content="https://scontent.xx.fbcdn.net/thumb.jpg" />
      </head>
      <body>
        <script>
          {"playable_url_quality_hd":"https:\\/\\/video.xx.fbcdn.net\\/v\\/t42.1790-2\\/clip.mp4?efg=abc\\u0026oh=123"}
        </script>
      </body>
    </html>
  `;
  const meta = extractFacebookMetadataFromHtml(html);
  assert.equal(meta.title, "Conférence Tech 2026");
  assert.equal(meta.thumbnailUrl, "https://scontent.xx.fbcdn.net/thumb.jpg");
  assert.equal(
    meta.streamUrl,
    "https://video.xx.fbcdn.net/v/t42.1790-2/clip.mp4?efg=abc&oh=123"
  );
  assert.equal(isAllowedFacebookCdnUrl("https://evil.example.com/a.mp4"), false);

  const loginWall = extractFacebookMetadataFromHtml(
    `<title>Connectez-vous ou inscrivez-vous pour voir le contenu</title>`
  );
  assert.equal(loginWall.title, "Vidéo Facebook");
});

test("parseTimedTextCues and buildTimedCuesFromText align subtitle cues to playback time", () => {
  const cues = parseTimedTextCues(
    `<transcript><text start="1.5" dur="2.5">Bonjour &amp; bienvenue.</text><text start="4.0" dur="3.0">Deuxième phrase.</text></transcript>`
  );
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "Bonjour & bienvenue.");
  assert.equal(getActiveCueAtTime(cues, 2.0)?.text, "Bonjour & bienvenue.");
  assert.equal(getActiveCueAtTime(cues, 5.2)?.text, "Deuxième phrase.");

  const generated = buildTimedCuesFromText("Première phrase. Deuxième phrase.", 10);
  assert.equal(generated.length, 2);
  assert.equal(generated[0].startSec, 0);
  assert.ok(generated[1].endSec >= 9.9);
});
