const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const ffmpegPath = require("ffmpeg-static");

const USER_AGENT = "frankly-dembrane-bridge/1.0";
const DEFAULT_DEMBRANE_API_BASE_URL = "https://api.dembrane.com/api";
const DEFAULT_DEMBRANE_SOURCE = "FRANKLY_AGORA_BRIDGE";
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function getBearerToken(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (!authHeader) {
    return null;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  return match ? match[1].trim() : null;
}

function timingSafeMatch(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function requireSharedSecret() {
  const secret = process.env.BRIDGE_SHARED_SECRET;
  if (!secret) {
    throw new HttpError(
      500,
      "Missing BRIDGE_SHARED_SECRET environment variable",
      "missing_bridge_secret"
    );
  }

  return secret;
}

function requireDembraneBaseUrl() {
  return (
    process.env.DEMBRANE_API_BASE_URL || DEFAULT_DEMBRANE_API_BASE_URL
  ).replace(/\/+$/, "");
}

function requireJsonBody(req) {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    throw new HttpError(400, "Request body must be a JSON object", "invalid_body");
  }

  return req.body;
}

function requireString(body, key) {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, `Missing or invalid ${key}`, `invalid_${key}`);
  }

  return value.trim();
}

function sanitizeSegment(value) {
  return String(value)
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function buildConversationName(body) {
  const base =
    body.recordingSessionId ||
    body.artifactKey ||
    body.breakoutSessionId ||
    body.eventId ||
    new Date().toISOString();
  return `Frankly recording ${sanitizeSegment(base)}`;
}

function getTempFilePaths() {
  const jobId = crypto.randomUUID();
  const inputPath = path.join(os.tmpdir(), `${jobId}.mp4`);
  const outputPath = path.join(os.tmpdir(), `${jobId}.mp3`);
  return { inputPath, outputPath };
}

function assertHttpsUrl(rawUrl) {
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch (error) {
    throw new HttpError(400, "agoraFileUrl must be a valid URL", "invalid_agora_url");
  }

  if (parsedUrl.protocol !== "https:") {
    throw new HttpError(400, "agoraFileUrl must use HTTPS", "invalid_agora_url");
  }

  return parsedUrl;
}

async function downloadToFile(rawUrl, destinationPath) {
  const agoraUrl = assertHttpsUrl(rawUrl);
  const response = await fetch(agoraUrl, {
    headers: {
      "User-Agent": USER_AGENT,
    },
  });

  if (!response.ok) {
    throw new HttpError(
      502,
      `Failed to download Agora file: ${response.status} ${response.statusText}`,
      "agora_download_failed"
    );
  }

  if (!response.body) {
    throw new HttpError(502, "Agora response did not contain a body", "agora_download_failed");
  }

  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > MAX_DOWNLOAD_BYTES) {
    throw new HttpError(
      413,
      `Agora file is too large (${contentLength} bytes)`,
      "agora_file_too_large"
    );
  }

  let downloadedBytes = 0;
  const guard = new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length;
      if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
        callback(
          new HttpError(
            413,
            `Agora file exceeded ${MAX_DOWNLOAD_BYTES} bytes while downloading`,
            "agora_file_too_large"
          )
        );
        return;
      }

      callback(null, chunk);
    },
  });

  await pipeline(
    Readable.fromWeb(response.body),
    guard,
    fs.createWriteStream(destinationPath)
  );

  return {
    downloadedBytes,
    contentType: response.headers.get("content-type") || "application/octet-stream",
  };
}

async function extractMp3FromMp4(inputPath, outputPath) {
  if (!ffmpegPath) {
    throw new Error("ffmpeg-static did not provide a binary path");
  }

  await new Promise((resolve, reject) => {
    const command = spawn(
      ffmpegPath,
      [
        "-y",
        "-i",
        inputPath,
        "-vn",
        "-codec:a",
        "libmp3lame",
        "-q:a",
        "2",
        outputPath,
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
      }
    );

    let stderr = "";
    command.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    command.on("error", reject);
    command.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(
        new Error(
          `ffmpeg exited with code ${code}: ${stderr.trim() || "unknown error"}`
        )
      );
    });
  });

  const stats = await fsp.stat(outputPath);
  if (stats.size === 0) {
    throw new Error("ffmpeg produced an empty MP3 file");
  }

  return stats.size;
}

async function dembraneJson(pathname, body) {
  const baseUrl = requireDembraneBaseUrl();
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const responseText = await response.text();
    throw new HttpError(
      502,
      `Dembrane request failed: ${response.status} ${responseText}`,
      "dembrane_request_failed"
    );
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }

  return response.text();
}

async function uploadToPresignedPost(uploadSpec, filePath) {
  const fileBuffer = await fsp.readFile(filePath);
  const form = new FormData();

  for (const [key, value] of Object.entries(uploadSpec.fields || {})) {
    form.append(key, value);
  }

  form.append(
    "file",
    new Blob([fileBuffer], { type: "audio/mpeg" }),
    path.basename(filePath)
  );

  const response = await fetch(uploadSpec.upload_url, {
    method: "POST",
    body: form,
    headers: {
      "User-Agent": USER_AGENT,
    },
  });

  if (response.status === 204 || response.status === 201 || response.ok) {
    return;
  }

  const responseText = await response.text();
  throw new HttpError(
    502,
    `Presigned upload failed: ${response.status} ${responseText}`,
    "dembrane_upload_failed"
  );
}

async function runBridgeJob(body) {
  const { inputPath, outputPath } = getTempFilePaths();
  const source = process.env.DEMBRANE_SOURCE || DEFAULT_DEMBRANE_SOURCE;
  const fileTimestamp = new Date().toISOString();
  const conversationName = buildConversationName(body);
  const safeConversationName = sanitizeSegment(conversationName);

  try {
    const download = await downloadToFile(body.agoraFileUrl, inputPath);
    const mp3SizeBytes = await extractMp3FromMp4(inputPath, outputPath);
    const conversation = await dembraneJson(
      `/participant/projects/${body.dembraneProjectId}/conversations/initiate`,
      {
        name: conversationName,
        pin: "",
        source,
        tag_id_list: [],
        user_agent: USER_AGENT,
      }
    );

    const filename = `${safeConversationName || "frankly-recording"}-${Date.now()}.mp3`;
    const uploadSpec = await dembraneJson(
      `/participant/conversations/${conversation.id}/get-upload-url`,
      {
        content_type: "audio/mpeg",
        conversation_id: conversation.id,
        filename,
      }
    );

    await uploadToPresignedPost(uploadSpec, outputPath);

    const confirmedChunk = await dembraneJson(
      `/participant/conversations/${conversation.id}/confirm-upload`,
      {
        chunk_id: uploadSpec.chunk_id,
        file_url: uploadSpec.file_url,
        source,
        timestamp: fileTimestamp,
      }
    );

    await dembraneJson(`/participant/conversations/${conversation.id}/finish`);

    return {
      conversationId: conversation.id,
      chunkId: uploadSpec.chunk_id,
      sourceFileUrl: body.agoraFileUrl,
      uploadedFileUrl: uploadSpec.file_url,
      sourceContentType: download.contentType,
      downloadedBytes: download.downloadedBytes,
      mp3SizeBytes,
      dembraneProjectId: body.dembraneProjectId,
      chunkRecordId: confirmedChunk.id,
    };
  } finally {
    await Promise.allSettled([
      fsp.rm(inputPath, { force: true }),
      fsp.rm(outputPath, { force: true }),
    ]);
  }
}

async function handleBridgeRequest(req, res) {
  try {
    if (req.method !== "POST") {
      throw new HttpError(405, "Method Not Allowed", "method_not_allowed");
    }

    const expectedSecret = requireSharedSecret();
    const providedSecret = getBearerToken(req);
    if (!providedSecret || !timingSafeMatch(providedSecret, expectedSecret)) {
      throw new HttpError(401, "Unauthorized", "unauthorized");
    }

    const body = requireJsonBody(req);
    const agoraFileUrl = requireString(body, "agoraFileUrl");
    const dembraneProjectId = requireString(body, "dembraneProjectId");

    const result = await runBridgeJob({
      ...body,
      agoraFileUrl,
      dembraneProjectId,
    });

    res.status(200).json(result);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "bridge_failed";
    const message =
      error instanceof Error ? error.message : "Unexpected bridge failure";

    console.error("bridgeAgoraToDembrane failed", {
      code,
      status,
      message,
      stack: error instanceof Error ? error.stack : undefined,
    });

    res.status(status).json({
      error: message,
      code,
    });
  }
}

module.exports = {
  extractMp3FromMp4,
  handleBridgeRequest,
  runBridgeJob,
};
