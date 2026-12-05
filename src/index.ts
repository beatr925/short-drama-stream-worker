export interface Env {
  UPSTREAM_BASE?: string; // Defaults to https://dramabox.sansekai.my.id
}

type EpisodeItem = {
  number: number;
  title: string;
  url?: string;
  format?: "hls" | "mp4";
};

function corsHeaders(extra?: Record<string, string>): Headers {
  return new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Cache-Control": "public, max-age=300",
    ...extra,
  });
}

function getUpstreamBase(env: Env): string {
  return (env.UPSTREAM_BASE || "https://dramabox.sansekai.my.id").replace(/\/+$/, "");
}

async function fetchJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function extractVideoUrl(obj: Record<string, unknown>): string | undefined {
  // Check top-level fields first
  for (const key of ["streamUrl", "m3u8", "playUrl", "videoUrl", "videoPath", "url"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().startsWith("http")) {
      return val.trim();
    }
  }

  // DramaBox chapter payloads often nest CDN video paths inside cdnList -> videoPathList
  const cdnList = obj.cdnList;
  if (Array.isArray(cdnList)) {
    for (const cdn of cdnList) {
      if (!cdn || typeof cdn !== "object") continue;
      const videoPathList = (cdn as Record<string, unknown>).videoPathList;
      if (Array.isArray(videoPathList)) {
        for (const v of videoPathList) {
          if (!v || typeof v !== "object") continue;
          const path = (v as Record<string, unknown>).videoPath;
          if (typeof path === "string" && path.startsWith("http")) {
            return path.trim();
          }
        }
      }
    }
  }

  return undefined;
}

function normalizeEpisodes(payload: unknown): EpisodeItem[] {
  const raw = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? ((payload as Record<string, unknown>).episodes ??
        (payload as Record<string, unknown>).chapterList ??
        (payload as Record<string, unknown>).list ??
        (payload as Record<string, unknown>).data)
      : null;

  if (!Array.isArray(raw)) return [];

  return raw
    .map((entry, idx) => {
      if (!entry || typeof entry !== "object") return null;
      const obj = entry as Record<string, unknown>;
      const numRaw = Number(
        obj.number ?? obj.episode ?? obj.episodeNumber ?? (typeof obj.chapterIndex === "number" ? obj.chapterIndex + 1 : idx + 1),
      );
      const url = extractVideoUrl(obj);
      return {
        number: Number.isFinite(numRaw) && numRaw > 0 ? numRaw : idx + 1,
        title: String(obj.chapterName ?? obj.title ?? obj.name ?? `Episode ${idx + 1}`),
        url,
        format: url ? (url.includes(".m3u8") ? "hls" : "mp4") : undefined,
      } satisfies EpisodeItem;
    })
    .filter((item): item is EpisodeItem => item !== null);
}

async function resolveRealBookId(
  bookId: string,
  title: string,
  base: string,
): Promise<string | null> {
  // Real DramaBox bookIds are typically 10+ digits (e.g. 41000118399)
  if (/^\d{9,}$/.test(bookId)) {
    return bookId;
  }

  if (!title) return null;

  const searchUrl = `${base}/api/dramabox/search?q=${encodeURIComponent(title)}`;
  const searchJson = await fetchJson(searchUrl);
  const results = Array.isArray(searchJson)
    ? searchJson
    : searchJson && typeof searchJson === "object"
      ? ((searchJson as Record<string, unknown>).data ??
        (searchJson as Record<string, unknown>).list ??
        (searchJson as Record<string, unknown>).results)
      : null;

  if (!Array.isArray(results) || results.length === 0) return null;

  const first = results[0] as Record<string, unknown>;
  const foundId = first.bookId ?? first.id ?? first.book_id;
  return foundId ? String(foundId) : null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const base = getUpstreamBase(env);

    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, upstream: base }), {
        status: 200,
        headers: corsHeaders({ "Content-Type": "application/json" }),
      });
    }

    if (url.pathname === "/api/episodes" || url.pathname === "/api/play") {
      const rawBookId = url.searchParams.get("bookId")?.trim() ?? "";
      const title = url.searchParams.get("title")?.trim() ?? "";
      const realBookId = await resolveRealBookId(rawBookId, title, base);

      if (!realBookId) {
        return new Response(
          JSON.stringify({
            ok: false,
            bookId: rawBookId,
            title,
            error: "Could not resolve upstream bookId. Pass a 11-digit bookId or a matching ?title=...",
            episodes: [],
          }),
          { status: 200, headers: corsHeaders({ "Content-Type": "application/json" }) },
        );
      }

      const epJson = await fetchJson(
        `${base}/api/dramabox/allepisode?bookId=${encodeURIComponent(realBookId)}`,
      );
      const episodes = normalizeEpisodes(epJson);

      if (url.pathname === "/api/play") {
        const epNum = Number(url.searchParams.get("ep") ?? "1");
        const match = episodes.find((e) => e.number === epNum);
        if (!match?.url) {
          return new Response(
            JSON.stringify({ ok: false, bookId: realBookId, episode: epNum, error: "Stream not found" }),
            { status: 404, headers: corsHeaders({ "Content-Type": "application/json" }) },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            bookId: realBookId,
            episode: epNum,
            streamUrl: match.url,
            format: match.format ?? "mp4",
          }),
          { status: 200, headers: corsHeaders({ "Content-Type": "application/json" }) },
        );
      }

      return new Response(
        JSON.stringify({ ok: true, bookId: realBookId, episodes }),
        { status: 200, headers: corsHeaders({ "Content-Type": "application/json" }) },
      );
    }

    return new Response(JSON.stringify({ ok: false, error: "Not found" }), {
      status: 404,
      headers: corsHeaders({ "Content-Type": "application/json" }),
    });
  },
};
