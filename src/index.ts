export interface Env {
  UPSTREAM_ENDPOINTS?: string; // Optional comma-separated JSON API URLs
}

type EpisodeItem = {
  number: number;
  title: string;
  url?: string;
  format?: "hls" | "mp4";
};

const DEFAULT_ENDPOINTS = [
  "https://dramabox.sansekai.my.id/api/dramabox/allepisode?bookId={bookId}",
  "https://www.dramaboxdb.com/api/episodes/{bookId}",
];

function corsHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Cache-Control": "public, max-age=300",
    ...extra,
  });
  return headers;
}

function extractStreamUrl(obj: Record<string, unknown>): string | undefined {
  const candidates = [
    obj.streamUrl,
    obj.m3u8,
    obj.playUrl,
    obj.videoUrl,
    obj.videoPath,
    obj.downloadUrl,
    obj.url,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().startsWith("http")) {
      return val.trim();
    }
  }
  return undefined;
}

function normalizeEpisodes(payload: unknown): EpisodeItem[] {
  const raw = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? ((payload as Record<string, unknown>).episodes ??
        (payload as Record<string, unknown>).episodeList ??
        (payload as Record<string, unknown>).list ??
        (payload as Record<string, unknown>).data)
      : null;

  if (!Array.isArray(raw)) return [];

  return raw
    .map((entry, i) => {
      if (!entry || typeof entry !== "object") return null;
      const obj = entry as Record<string, unknown>;
      const numRaw = Number(
        obj.number ?? obj.episode ?? obj.episodeNumber ?? obj.chapterIndex ?? i + 1,
      );
      const url = extractStreamUrl(obj);
      return {
        number: Number.isFinite(numRaw) && numRaw > 0 ? numRaw : i + 1,
        title: String(obj.title ?? obj.name ?? `Episode ${i + 1}`),
        url,
        format: url ? (url.includes(".m3u8") ? "hls" : "mp4") : undefined,
      } satisfies EpisodeItem;
    })
    .filter((item): item is EpisodeItem => item !== null);
}

async function fetchUpstreamEpisodes(
  bookId: string,
  env: Env,
): Promise<EpisodeItem[]> {
  const custom = env.UPSTREAM_ENDPOINTS
    ? env.UPSTREAM_ENDPOINTS.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const templates = [...custom, ...DEFAULT_ENDPOINTS];

  for (const tpl of templates) {
    const targetUrl = tpl.includes("{bookId}")
      ? tpl.replaceAll("{bookId}", encodeURIComponent(bookId))
      : `${tpl.replace(/\/+$/, "")}/${encodeURIComponent(bookId)}`;

    try {
      const res = await fetch(targetUrl, {
        headers: {
          Accept: "application/json, text/plain, */*",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
      });
      if (!res.ok) continue;
      const json = await res.json();
      const episodes = normalizeEpisodes(json);
      if (episodes.length > 0) return episodes;
    } catch {
      // Try next upstream endpoint
    }
  }

  return [];
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: corsHeaders({ "Content-Type": "application/json" }),
      });
    }

    if (url.pathname === "/api/episodes") {
      const bookId = url.searchParams.get("bookId")?.trim() ?? "";
      if (!bookId) {
        return new Response(
          JSON.stringify({ ok: false, error: "Missing bookId" }),
          { status: 400, headers: corsHeaders({ "Content-Type": "application/json" }) },
        );
      }

      const episodes = await fetchUpstreamEpisodes(bookId, env);
      return new Response(JSON.stringify({ ok: true, bookId, episodes }), {
        status: 200,
        headers: corsHeaders({ "Content-Type": "application/json" }),
      });
    }

    if (url.pathname === "/api/play") {
      const bookId = url.searchParams.get("bookId")?.trim() ?? "";
      const ep = Number(url.searchParams.get("ep") ?? "1");
      if (!bookId || !Number.isInteger(ep) || ep < 1) {
        return new Response(
          JSON.stringify({ ok: false, error: "Invalid bookId or ep" }),
          { status: 400, headers: corsHeaders({ "Content-Type": "application/json" }) },
        );
      }

      const episodes = await fetchUpstreamEpisodes(bookId, env);
      const found = episodes.find((item) => item.number === ep);
      if (!found?.url) {
        return new Response(
          JSON.stringify({ ok: false, error: "Stream not found" }),
          { status: 404, headers: corsHeaders({ "Content-Type": "application/json" }) },
        );
      }

      return new Response(
        JSON.stringify({
          ok: true,
          bookId,
          episode: ep,
          streamUrl: found.url,
          format: found.format ?? (found.url.includes(".m3u8") ? "hls" : "mp4"),
        }),
        { status: 200, headers: corsHeaders({ "Content-Type": "application/json" }) },
      );
    }

    return new Response(JSON.stringify({ ok: false, error: "Not found" }), {
      status: 404,
      headers: corsHeaders({ "Content-Type": "application/json" }),
    });
  },
};
