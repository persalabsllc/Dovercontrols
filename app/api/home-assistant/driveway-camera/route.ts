import { homeAssistantBaseUrl } from "@/lib/homeAssistantMcpBridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const camera = "camera.g6_bullet_high_resolution_channel";
const maxFrameBytes = 2 * 1024 * 1024;
const privateHeaders = {
  "Cache-Control": "private, no-store, no-transform",
  "Vercel-CDN-Cache-Control": "no-store",
  "X-Accel-Buffering": "no",
  "X-Content-Type-Options": "nosniff",
};

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers: privateHeaders });
}

function streamContentType(upstream: string) {
  if (!/^multipart\/x-mixed-replace\s*;/i.test(upstream)) return undefined;
  // Rebuild the header so only a valid MIME boundary passes through.
  const match = /;\s*boundary\s*=\s*(?:"([A-Za-z0-9'()+_,.\/:=? -]{1,70})"|([A-Za-z0-9'()+_,.\/:=?-]{1,70}))\s*(?:;|$)/i.exec(upstream);
  const boundary = match?.[1] ?? match?.[2];
  if (boundary && !boundary.endsWith(" ")) return `multipart/x-mixed-replace; boundary="${boundary}"`;
}

export async function GET(request: Request) {
  const token = /^Bearer ([A-Za-z0-9._~+\/-]{16,512}={0,2})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return failure(401, "A current Driveway Camera bearer token is required.");
  const params = new URL(request.url).searchParams;
  const view = params.get("view") ?? "live";
  if ([...params.keys()].some(key => key !== "view") || params.getAll("view").length > 1 || (view !== "live" && view !== "frame")) {
    return failure(400, "Choose either the live view or a single frame.");
  }

  let origin: URL;
  try {
    origin = new URL(homeAssistantBaseUrl());
    if (origin.protocol !== "https:" || origin.username || origin.password) {
      return failure(503, "The secure Home Assistant connection is unavailable.");
    }
  } catch {
    return failure(503, "The secure Home Assistant connection is unavailable.");
  }
  const live = view === "live";
  const path = live ? "camera_proxy_stream" : "camera_proxy";
  const source = new URL(`/api/${path}/${camera}`, origin.origin);
  source.searchParams.set("token", token);
  if (live) {
    source.searchParams.set("interval", "1");
  } else {
    source.searchParams.set("width", "960");
    source.searchParams.set("height", "540");
  }

  const upstream = new AbortController();
  const deadline = AbortSignal.timeout(live ? 27_000 : 15_000);
  const signal = AbortSignal.any([request.signal, deadline, upstream.signal]);
  let streaming = false;
  try {
    const response = await fetch(source, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
      headers: { Accept: live ? "multipart/x-mixed-replace" : "image/jpeg, image/png", "Cache-Control": "no-store" },
    });
    if (response.status === 401 || response.status === 403) return failure(401, "The Driveway Camera token was rejected or has expired.");
    if (response.status === 404) return failure(404, "The Driveway Camera was not found.");
    if (!response.ok || !response.body) return failure(502, "Home Assistant could not supply the requested camera view.");
    const type = response.headers.get("content-type") ?? "";
    const reader = response.body.getReader();
    if (live) {
      const contentType = streamContentType(type);
      if (!contentType) return failure(502, "Home Assistant did not return a multipart camera stream.");
      const body = new ReadableStream<Uint8Array>({
        async pull(output) {
          try {
            const { done, value } = await reader.read();
            if (done) output.close();
            else output.enqueue(value);
          } catch {
            if (signal.aborted) output.close();
            else output.error(new Error("The camera stream was interrupted."));
          }
        },
        async cancel() {
          upstream.abort();
          await reader.cancel().catch(() => undefined);
        },
      });
      streaming = true;
      return new Response(body, { headers: { ...privateHeaders, "Content-Type": contentType } });
    }

    const mime = type.split(";")[0].trim().toLowerCase();
    if (mime !== "image/jpeg" && mime !== "image/png") return failure(502, "Home Assistant did not return a supported camera image.");
    if (Number(response.headers.get("content-length")) > maxFrameBytes) return failure(502, "The camera image exceeded its size limit.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxFrameBytes) return failure(502, "The camera image exceeded its size limit.");
      chunks.push(value);
    }
    const image = Buffer.concat(chunks, size);
    const valid = mime === "image/jpeg"
      ? size > 5 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff && image.readUInt16BE(size - 2) === 0xffd9
      : size > 20 && image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) && image.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"));
    if (!valid) return failure(502, "Home Assistant returned an incomplete or invalid camera image.");
    return new Response(image, { headers: { ...privateHeaders, "Content-Type": mime } });
  } catch {
    return deadline.aborted ? failure(504, "Home Assistant timed out.") : failure(502, "The Driveway Camera connection was interrupted.");
  } finally {
    if (!streaming) upstream.abort();
  }
}
