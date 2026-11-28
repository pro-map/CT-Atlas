// Keep each complete publication file (/events.json, /events-lite.json and
// /events-map.json) at its URL when it exceeds the static-asset cap.
// Chunks contain the original compacted bytes, including all collector metadata.
// Byte streams (not JSON parsing or concatenated strings) keep Worker memory bounded.
const FORMAT = "ct-atlas-byte-shards-v1";
// Same names as tools/compact_mirror_json.py: '<stem>-shards.json' lists the
// chunks '_events/<stem>-<sha16>-<index>.bin' (events.json: events-shards.json).
// tools/deploy_mirror.sh routes exactly these paths through the Worker.
const DATASETS = new Set(["events.json", "events-lite.json", "events-map.json"]);

function validateManifest(manifest, filename) {
  const stem = filename.slice(0, -".json".length);
  if (manifest?.format !== FORMAT || manifest.filename !== filename ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      !Number.isSafeInteger(manifest.size_bytes) || manifest.size_bytes <= 0 ||
      !Array.isArray(manifest.parts) || !manifest.parts.length) {
    throw new Error("Invalid mirror manifest");
  }
  let total = 0;
  for (const [index, part] of manifest.parts.entries()) {
    const path = `_events/${stem}-${manifest.sha256.slice(0, 16)}-${String(index).padStart(5, "0")}.bin`;
    if (part.path !== path || !Number.isSafeInteger(part.size_bytes) ||
        part.size_bytes <= 0 || part.size_bytes > 25 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(part.sha256)) {
      throw new Error("Invalid mirror chunk");
    }
    total += part.size_bytes;
  }
  if (total !== manifest.size_bytes) throw new Error("Invalid mirror length");
}

async function fetchPart(env, part) {
  // Do not forward Range/If-None-Match from the outer JSON request to an individual
  // chunk, where either header could silently shorten the reconstructed response.
  const response = await env.ASSETS.fetch(new Request(`https://assets.local/${part.path}`));
  // A chunk of another length is refused before any of its bytes are sent. Without a
  // Content-Length to compare, the FixedLengthStream still refuses a wrong total.
  const length = response.headers.get("Content-Length");
  if (response.status !== 200 || !response.body || (length !== null &&
      !response.headers.has("Content-Encoding") && Number(length) !== part.size_bytes)) {
    if (response.body) await response.body.cancel().catch(() => {});
    throw new Error("Mirror dataset chunk is unavailable");
  }
  return response.body;
}

// Each chunk's body is piped into the one response body: the runtime moves the bytes
// itself, and no JavaScript runs per read. The pull() pump this replaces ran for every
// read, and on 27 Nov 2026 7 of 15 downloads of events.json from it ended early, each
// with HTTP 200 and a clean end. The FixedLengthStream sends the Content-Length that a
// hand-set header did not, and errors on a byte too many or too few.
// tools/check_mirror_encodings.py downloads the result, compressed and not, after each deploy.
async function pipeParts(env, parts, first, writable) {
  try {
    for (const [index, part] of parts.entries()) {
      const body = index ? await fetchPart(env, part) : first;
      await body.pipeTo(writable, { preventClose: true });
    }
    await writable.close();
  } catch (error) {
    // A failed chunk aborts the body; never return a syntactically valid partial
    // dataset with a successful status or substitute an older deployment.
    await writable.abort(error).catch(() => {});
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const filename = url.pathname.slice(1);
    if (!DATASETS.has(filename)) return env.ASSETS.fetch(request);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    // Small deployments keep using the ordinary JSON asset.
    const direct = await env.ASSETS.fetch(request);
    if (direct.status !== 404) return direct;
    if (direct.body) await direct.body.cancel();
    try {
      const stem = filename.slice(0, -".json".length);
      const response = await env.ASSETS.fetch(`https://assets.local/${stem}-shards.json`);
      if (response.status !== 200) throw new Error("Mirror manifest is unavailable");
      const manifest = await response.json();
      validateManifest(manifest, filename);
      const etag = `"sha256-${manifest.sha256}"`;
      const headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=0, must-revalidate",
        "ETag": etag,
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*"
      };
      // Cloudflare weakens the ETag when it compresses the body, so browsers send it back as W/"...".
      if (request.headers.get("If-None-Match")?.replace(/^W\//, "") === etag) {
        return new Response(null, { status: 304, headers });
      }
      // The runtime keeps this header on a HEAD; on a GET the FixedLengthStream sets it.
      headers["Content-Length"] = String(manifest.size_bytes);
      if (request.method === "HEAD") return new Response(null, { headers });
      // A missing first chunk still answers 503, before any status is sent.
      const first = await fetchPart(env, manifest.parts[0]);
      const { readable, writable } = new FixedLengthStream(manifest.size_bytes);
      // The piping outlives this handler: waitUntil keeps the Worker running until it ends.
      ctx.waitUntil(pipeParts(env, manifest.parts, first, writable));
      return new Response(readable, { headers });
    } catch (_) {
      return new Response("Full dataset temporarily unavailable", {
        status: 503, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" }
      });
    }
  }
};
