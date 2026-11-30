import { readFile } from "fs/promises";
import { STATUS_CODES } from "http";

interface Header {
    name: string;
    value: string;
}

interface HarContent {
    text?: string;
    encoding?: string;
    size?: number;
    _file?: string;
}

interface HarEntry {
    request: { url: string; method: string; headers?: Header[]; postData?: HarContent; bodySize?: number };
    response: { status: number; statusText?: string; headers?: Header[]; content?: HarContent; bodySize?: number };
}

interface RecordedResponse {
    responseCode: number;
    responsePhrase: string;
    responseHeaders: Header[];
    body: string;
}

interface RecordedRequest {
    headers: Header[];
    body: Buffer;
    response: RecordedResponse;
}

const EMPTY_BODY = Buffer.alloc(0);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function readEmbeddedBody(content: HarContent | undefined, size = 0): Buffer | undefined {
    if (typeof content?.text === "string" && (!content.encoding || content.encoding === "base64")) {
        return Buffer.from(content.text, content.encoding === "base64" ? "base64" : "utf8");
    }
    if (!content?._file && !content?.encoding && (content?.size ?? size) <= 0) {
        return EMPTY_BODY;
    }
    return undefined;
}

function readHeaders(headers: Header[] | undefined, entryLabel: string): Header[] {
    if (headers === undefined) {
        return [];
    }
    if (
        !Array.isArray(headers) ||
        headers.some(header => typeof header?.name !== "string" || typeof header.value !== "string")
    ) {
        throw new Error(`Invalid headers in ${entryLabel}`);
    }
    return headers;
}

export async function loadHAR(harPath: string): Promise<Map<string, RecordedRequest[]>> {
    const source = await readFile(harPath, "utf8");
    let archive: { log?: { entries?: HarEntry[] } } | null;
    try {
        archive = JSON.parse(source.replace(/^\uFEFF/, ""));
    } catch {
        throw new Error(`Invalid JSON in HAR file "${harPath}"`);
    }
    if (!Array.isArray(archive?.log?.entries)) {
        throw new Error(`Invalid HAR file "${harPath}": expected an array at log.entries`);
    }

    const entries = new Map<string, RecordedRequest[]>();
    for (const [index, entry] of archive.log.entries.entries()) {
        const entryLabel = `log.entries[${index}] in "${harPath}"`;
        const request = entry?.request;
        const response = entry?.response;
        if (
            typeof request?.url !== "string" ||
            typeof request.method !== "string" ||
            !Number.isInteger(response?.status)
        ) {
            throw new Error(`Invalid request or response in ${entryLabel}`);
        }

        const { status, statusText } = response;
        if (status < 200 || status > 599) {
            continue;
        }
        const headers = readHeaders(response.headers, entryLabel).filter(header => !header.name.startsWith(":"));
        const requestBody = readEmbeddedBody(request.postData, request.bodySize);
        const canOmitResponseBody =
            request.method === "HEAD" ||
            status === 204 ||
            status === 205 ||
            status === 304 ||
            (REDIRECT_STATUSES.has(status) && headers.some(header => header.name.toLowerCase() === "location"));
        const responseBody =
            readEmbeddedBody(response.content, response.bodySize) ?? (canOmitResponseBody ? EMPTY_BODY : undefined);
        if (!requestBody || !responseBody) {
            continue;
        }

        const key = `${request.method} ${request.url}`;
        const candidates = entries.get(key) ?? [];
        candidates.push({
            headers: readHeaders(request.headers, entryLabel),
            body: requestBody,
            response: {
                responseCode: status,
                responsePhrase: statusText || STATUS_CODES[status] || "Unknown Status",
                responseHeaders: headers,
                body: responseBody.toString("base64"),
            },
        });
        entries.set(key, candidates);
    }

    return entries;
}

export function findResponse(
    entries: RecordedRequest[],
    requestHeaders: Record<string, string>,
    requestBody: Buffer,
): RecordedResponse | undefined {
    const headers = new Map(Object.entries(requestHeaders).map(([name, value]) => [name.toLowerCase(), value]));
    let bestMatch: RecordedRequest | undefined;
    let bestScore = -1;

    for (const entry of entries) {
        if (!entry.body.equals(requestBody)) {
            continue;
        }
        const score = entry.headers.filter(({ name, value }) => headers.get(name.toLowerCase()) === value).length;
        if (score > bestScore) {
            bestMatch = entry;
            bestScore = score;
        }
    }

    return bestMatch?.response;
}
