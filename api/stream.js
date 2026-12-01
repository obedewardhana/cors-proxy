export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, Origin, Accept, Content-Type");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const targetUrl = req.query.url;
  if (!targetUrl || typeof targetUrl !== "string") {
    return res.status(400).json({ error: "Missing 'url' query parameter" });
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      return res.status(400).json({ error: "Only HTTP and HTTPS URLs are allowed" });
    }
  } catch {
    return res.status(400).json({ error: "Invalid target URL" });
  }

  try {
    const forwardHeaders = {};
    if (req.headers.range) {
      forwardHeaders["Range"] = req.headers.range;
    }
    if (req.headers["user-agent"]) {
      forwardHeaders["User-Agent"] = req.headers["user-agent"];
    }

    const upstream = await fetch(parsedUrl.toString(), {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers: forwardHeaders,
      redirect: "follow",
    });

    const contentType = upstream.headers.get("content-type") || "";
    const isM3u8 =
      parsedUrl.pathname.toLowerCase().endsWith(".m3u8") ||
      contentType.toLowerCase().includes("mpegurl");

    // Jika file playlist HLS (.m3u8), rewrite setiap URI segmen / sub-playlist agar lewat proxy ini
    if (isM3u8 && req.method !== "HEAD") {
      const playlistText = await upstream.text();
      const proto = req.headers["x-forwarded-proto"] || "https";
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      const proxyBase = `${proto}://${host}/api/stream?url=`;

      const rewritten = playlistText
        .split(/\r?\n/)
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;

          // Rewrite URI di dalam tag seperti #EXT-X-KEY:...,URI="..." atau #EXT-X-MAP:URI="..."
          if (trimmed.startsWith("#")) {
            return line.replace(/URI="([^"]+)"/g, (_, uri) => {
              const absoluteUri = new URL(uri, parsedUrl.toString()).toString();
              return `URI="${proxyBase}${encodeURIComponent(absoluteUri)}"`;
            });
          }

          // Baris biasa (path relatif atau absolut ke .m3u8 / .ts / .m4s)
          const absoluteSegmentUrl = new URL(trimmed, parsedUrl.toString()).toString();
          return `${proxyBase}${encodeURIComponent(absoluteSegmentUrl)}`;
        })
        .join("\n");

      res.status(upstream.status);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      return res.send(rewritten);
    }

    res.status(upstream.status);
    const passThroughHeaders = [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "cache-control",
    ];

    for (const headerName of passThroughHeaders) {
      const value = upstream.headers.get(headerName);
      if (value) {
        res.setHeader(headerName, value);
      }
    }

    if (req.method === "HEAD" || !upstream.body) {
      return res.end();
    }

    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    res.status(502).json({ error: "Upstream fetch failed", details: err.message });
  }
}