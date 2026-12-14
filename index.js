#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import fs from "fs";
import path from "path";
import http from "http";
import open from "open";
import os from "os";
import { fileURLToPath } from "url";


const OAUTH_PORT = parseInt(process.env.GMAIL_MCP_OAUTH_PORT || "3000", 10);
const REDIRECT_URI = `http://localhost:${OAUTH_PORT}/oauth2callback`;

const CONFIG_DIR =
    process.env.GMAIL_MCP_CONFIG_DIR || path.join(os.homedir(), ".gmail-mcp");
const OAUTH_KEYS_PATH =
    process.env.GMAIL_OAUTH_KEYS_PATH ||
    path.join(CONFIG_DIR, "gcp-oauth.keys.json");
const CREDENTIALS_PATH =
    process.env.GMAIL_CREDENTIALS_PATH ||
    path.join(CONFIG_DIR, "credentials.json");

const SCOPES = [
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/gmail.settings.basic",
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/tasks",
];

let oauth2Client;
let authInFlight = null;
let oauthClientType = null;
let lastAuthPort = OAUTH_PORT;


function loadOAuthClient() {
    if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
    }
    if (!fs.existsSync(OAUTH_KEYS_PATH)) {
        console.error(
            `Error: OAuth keys file not found at ${OAUTH_KEYS_PATH}.`
        );
        console.error(
            "Download a Desktop OAuth client JSON from Google Cloud Console and place it there. See README.md."
        );
        process.exit(1);
    }
    const keysContent = JSON.parse(fs.readFileSync(OAUTH_KEYS_PATH, "utf8"));
    const keys = keysContent.installed || keysContent.web;
    if (!keys) {
        console.error(
            'Error: OAuth keys file must contain "installed" or "web" credentials.'
        );
        process.exit(1);
    }
    // `installed` (Desktop) clients accept any loopback port; `web` clients
    // require the redirect URI to exactly match a registered value.
    oauthClientType = keysContent.installed
        ? "installed"
        : keysContent.web
            ? "web"
            : null;
    oauth2Client = new OAuth2Client(
        keys.client_id,
        keys.client_secret,
        REDIRECT_URI
    );

    oauth2Client.on("tokens", (tokens) => {
        let merged = tokens;
        if (fs.existsSync(CREDENTIALS_PATH)) {
            const existing = JSON.parse(
                fs.readFileSync(CREDENTIALS_PATH, "utf8")
            );
            merged = { ...existing, ...tokens };
        }
        fs.writeFileSync(
            CREDENTIALS_PATH,
            JSON.stringify(merged, null, 2)
        );
    });

    if (fs.existsSync(CREDENTIALS_PATH)) {
        const credentials = JSON.parse(
            fs.readFileSync(CREDENTIALS_PATH, "utf8")
        );
        oauth2Client.setCredentials(credentials);
    }
}

function augmentAuthError(err, port) {
    const hint =
        oauthClientType === "web"
            ? `(failed to bind callback port ${port}; register ${port} as a redirect URI in Google Cloud Console, or set GMAIL_MCP_OAUTH_PORT to a registered and free port)`
            : `(failed to bind callback port ${port}; set GMAIL_MCP_OAUTH_PORT to a free port to override)`;
    const msg = err?.message || String(err);
    return new Error(`OAuth callback bind failed: ${msg} ${hint}`);
}

async function authenticate({ timeoutMs } = {}) {
    const startPort = OAUTH_PORT;
    // `web` clients reject unregistered ports, so do not walk the port range
    // for them — the configured OAUTH_PORT must match a registered URI.
    const maxPortAttempts = oauthClientType === "web" ? 1 : 100;
    // Clamp at 65536 (not 65535) so the exclusive loop below can attempt port 65535.
    const portCap = Math.min(65536, startPort + maxPortAttempts);
    let server;
    let boundPort;

    for (let port = startPort; port < portCap; port++) {
        const candidate = http.createServer();
        try {
            await new Promise((resolve, reject) => {
                const onError = (err) => {
                    candidate.removeListener("listening", onListening);
                    if (err.code === "EADDRINUSE") reject({ retry: true });
                    else reject(err);
                };
                const onListening = () => {
                    candidate.removeListener("error", onError);
                    resolve();
                };
                candidate.once("error", onError);
                candidate.once("listening", onListening);
                candidate.listen(port);
            });
            server = candidate;
            boundPort = port;
            break;
        } catch (err) {
            try {
                candidate.close();
            } catch {}
            if (err && err.retry) continue;
            throw augmentAuthError(err, port);
        }
    }

    if (!server) {
        const what =
            oauthClientType === "web"
                ? `port ${startPort} is unavailable; ensure it is free and registered as a redirect URI in Google Cloud Console.`
                : `ports ${startPort}-${portCap - 1} are all in use.`;
        throw new Error(
            `Failed to bind callback listener (${what}) Set GMAIL_MCP_OAUTH_PORT to a free port and restart the MCP host.`
        );
    }

    lastAuthPort = boundPort;

    return new Promise((resolve, reject) => {
        const redirectUri = `http://localhost:${boundPort}/oauth2callback`;
        let timer;
        let browserOpened = false;
        const cleanup = () => {
            if (timer) clearTimeout(timer);
            try {
                server.close();
            } catch {}
        };
        const fail = (message) => {
            cleanup();
            reject(new Error(message));
        };

        server.on("error", (err) => {
            fail(`OAuth callback server error: ${err?.message || err}`);
        });
        server.on("request", async (req, res) => {
            if (!req.url?.startsWith("/oauth2callback")) return;
            const url = new URL(req.url, redirectUri);
            const code = url.searchParams.get("code");
            if (!code) {
                res.writeHead(400);
                res.end("No code received");
                fail("No code received");
                return;
            }
            try {
                const { tokens } = await oauth2Client.getToken({
                    code,
                    redirect_uri: redirectUri,
                });
                oauth2Client.setCredentials(tokens);
                fs.writeFileSync(
                    CREDENTIALS_PATH,
                    JSON.stringify(tokens, null, 2)
                );
                res.writeHead(200);
                res.end("Authenticated. You can close this window.");
                cleanup();
                resolve();
            } catch (e) {
                res.writeHead(500);
                res.end("Authentication failed");
                fail(`Authentication failed: ${e.message}`);
            }
        });

        const authUrl = oauth2Client.generateAuthUrl({
            access_type: "offline",
            prompt: "consent",
            scope: SCOPES,
            redirect_uri: redirectUri,
        });
        console.error(
            `Visit this URL to authenticate (callback on http://localhost:${boundPort}):`
        );
        console.error(authUrl);
        open(authUrl)
            .then(() => {
                browserOpened = true;
            })
            .catch(() => {});
        if (timeoutMs) {
            timer = setTimeout(() => {
                fail(
                    `Auth timed out after ${timeoutMs}ms (browser flow not completed; browser opened: ${browserOpened}; callback port: ${boundPort}; set GMAIL_MCP_OAUTH_PORT to a free port to override). URL: ${authUrl}`
                );
            }, timeoutMs);
        }
    });
}

async function singleFlightAuthenticate(opts, authFn = authenticate) {
    if (authInFlight) return authInFlight;
    authInFlight = authFn(opts).finally(() => {
        authInFlight = null;
    });
    return authInFlight;
}

function decodeJwtPayload(token) {
    if (!token || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length < 2) return null;
    try {
        return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
        return null;
    }
}

function computeAuthStatus(client) {
    const creds = client?.credentials;
    const authenticated = Boolean(creds && creds.access_token);
    const access = decodeJwtPayload(creds?.access_token);
    const idToken = decodeJwtPayload(creds?.id_token);
    const email = idToken?.email || access?.email || null;
    const exp = access?.exp || idToken?.exp || null;
    const expiresAt = exp ? new Date(exp * 1000).toISOString() : null;
    const expired = authenticated
        ? expiresAt == null
            ? false
            : Date.now() >= Date.parse(expiresAt)
        : true;
    return {
        authenticated,
        email,
        expiresAt,
        expired,
        scopes: SCOPES,
        credentialsPath: CREDENTIALS_PATH,
        oauthPort: lastAuthPort,
    };
}

function getAuthStatus() {
    return computeAuthStatus(oauth2Client);
}


function isAuthError(e) {
    const msg = (e.message || "").toLowerCase();
    const code = e.code || e.status;
    return (
        msg.includes("invalid_grant") ||
        msg.includes("token has been expired") ||
        msg.includes("invalid credentials") ||
        code === 401
    );
}

function sanitizeHeader(v) {
    return String(v).replace(/[\r\n]+/g, " ");
}

function encodeHeader(text) {
    if (/[^\x00-\x7F]/.test(text)) {
        return `=?UTF-8?B?${Buffer.from(text).toString("base64")}?=`;
    }
    return text;
}

function formatBase64Attachment(content) {
    const normalized = content.replace(/\s/g, "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(normalized)) {
        throw new Error("Attachment content must be valid base64.");
    }
    return normalized.match(/.{1,76}/g)?.join("\r\n") || "";
}

function sanitizeFilename(filename) {
    return sanitizeHeader(filename).replace(/["\\]/g, "_");
}

function buildRawMessage({
    to,
    cc,
    bcc,
    subject,
    body,
    htmlBody,
    inReplyTo,
    attachments = [],
}) {
    const safeTo = (to || []).map(sanitizeHeader);
    const safeCc = (cc || []).map(sanitizeHeader);
    const safeBcc = (bcc || []).map(sanitizeHeader);
    const safeReplyTo = inReplyTo ? sanitizeHeader(inReplyTo) : null;
    const safeSubject = encodeHeader(sanitizeHeader(subject || ""));
    const alternativeBoundary = `----=_NextPart_${Math.random().toString(36).slice(2)}`;
    const mixedBoundary = `----=_NextPart_${Math.random().toString(36).slice(2)}`;

    const headers = [
        "From: me",
        `To: ${safeTo.join(", ")}`,
        ...(safeCc.length ? [`Cc: ${safeCc.join(", ")}`] : []),
        ...(safeBcc.length ? [`Bcc: ${safeBcc.join(", ")}`] : []),
        `Subject: ${safeSubject}`,
        ...(safeReplyTo
            ? [`In-Reply-To: ${safeReplyTo}`, `References: ${safeReplyTo}`]
            : []),
        "MIME-Version: 1.0",
    ];

    let bodyLines;
    if (htmlBody && body) {
        bodyLines = [
            `Content-Type: multipart/alternative; boundary="${alternativeBoundary}"`,
            "",
            `--${alternativeBoundary}`,
            "Content-Type: text/plain; charset=UTF-8",
            "Content-Transfer-Encoding: 7bit",
            "",
            body,
            "",
            `--${alternativeBoundary}`,
            "Content-Type: text/html; charset=UTF-8",
            "Content-Transfer-Encoding: 7bit",
            "",
            htmlBody,
            "",
            `--${alternativeBoundary}--`,
        ];
    } else if (htmlBody) {
        bodyLines = [
            "Content-Type: text/html; charset=UTF-8",
            "Content-Transfer-Encoding: 7bit",
            "",
            htmlBody,
        ];
    } else {
        bodyLines = [
            "Content-Type: text/plain; charset=UTF-8",
            "Content-Transfer-Encoding: 7bit",
            "",
            body || "",
        ];
    }

    const lines = attachments.length
        ? [
            ...headers,
            `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
            "",
            `--${mixedBoundary}`,
            ...bodyLines,
            "",
            ...attachments.flatMap(({ filename, content, mimeType = "application/octet-stream" }) => {
                const safeFilename = sanitizeFilename(filename);
                return [
                    `--${mixedBoundary}`,
                    `Content-Type: ${mimeType}; name="${safeFilename}"`,
                    "Content-Transfer-Encoding: base64",
                    `Content-Disposition: attachment; filename="${safeFilename}"`,
                    "",
                    formatBase64Attachment(content),
                    "",
                ];
            }),
            `--${mixedBoundary}--`,
        ]
        : [...headers, ...bodyLines];

    return Buffer.from(lines.join("\r\n"))
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

function extractContent(part) {
    let text = "";
    let html = "";
    if (part.body?.data) {
        const decoded = Buffer.from(part.body.data, "base64").toString("utf8");
        if (part.mimeType === "text/plain") text = decoded;
        else if (part.mimeType === "text/html") html = decoded;
    }
    if (part.parts) {
        for (const p of part.parts) {
            const sub = extractContent(p);
            text += sub.text;
            html += sub.html;
        }
    }
    return { text, html };
}

function getHeader(headers, name) {
    return (
        headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())
            ?.value || ""
    );
}

function htmlToText(html) {
    return html
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<\s*br\s*\/?\s*>/gi, "\n")
        .replace(/<\/(p|div|tr|h[1-6]|li|ul|ol|table)>/gi, "\n")
        .replace(/<\/(td|th)>/gi, "\t")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&#(\d+);/g, (_, c) => String.fromCharCode(parseInt(c, 10)))
        .replace(/&#x([0-9a-f]+);/gi, (_, c) =>
            String.fromCharCode(parseInt(c, 16))
        )
        .replace(/[ \t]+/g, " ")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function normalizeDue(s) {
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : s;
}

const HexThreadId = /^[0-9a-f]{16,}$/i;
const WebThreadToken = /^[A-Za-z0-9_-]{16,}$/;

const WebIdHelp =
    "Gmail web ids (FMfcgz…) are opaque per-account tokens and cannot be converted to Gmail API ids: " +
    "use search_threads with a subject/sender query (or an rfc822msgid: query), or resolve_thread with a hint.";

// Pulls the thread reference out of a mail.google.com permalink fragment, e.g.
// https://mail.google.com/mail/u/0/#inbox/FMfcgz… -> "FMfcgz…". Returns null
// for anything that is not such a link.
function permalinkThreadToken(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    const isGmailLink =
        url.hostname === "mail.google.com" ||
        (url.hostname === "www.google.com" && url.pathname.startsWith("/mail"));
    if (!isGmailLink) return null;
    const segments = url.hash.split("/").filter(Boolean);
    if (segments.length < 2) {
        throw new Error(
            "Gmail link contains no thread reference (expected …/<folder>/<thread-id> after the #)."
        );
    }
    return decodeURIComponentSafe(segments[segments.length - 1]);
}

function decodeURIComponentSafe(raw) {
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

// Returns the candidate thread token and whether it came from a permalink.
function threadTokenFrom(value) {
    const token = permalinkThreadToken(value);
    return token === null
        ? { token: value, fromPermalink: false }
        : { token, fromPermalink: true };
}

// Normalizes any value taken as a thread id: hex API ids (possibly inside a
// Gmail permalink) pass through; opaque web ids fail with actionable guidance
// instead of the API's "Invalid id value"; anything else is left untouched.
function resolveThreadRef(value) {
    const { token, fromPermalink } = threadTokenFrom(value);
    if (HexThreadId.test(token)) return token;
    // At this point a 16+ char base64url token is necessarily not a hex id.
    const opaque = WebThreadToken.test(token);
    if (fromPermalink || opaque) {
        throw new Error(`"${token}" is not a Gmail API thread id (16 hex digits). ${WebIdHelp}`);
    }
    return value;
}

function quoteGmailPhrase(s) {
    return `"${s.replace(/["\n\r]/g, " ").trim()}"`;
}


const SearchThreadsSchema = z.object({
    query: z
        .string()
        .describe(
            "Gmail search query (e.g. 'from:foo@bar.com newer_than:7d is:unread')"
        ),
    maxResults: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .default(25)
        .describe("Max threads to return per page"),
    pageToken: z
        .string()
        .optional()
        .describe("Pagination token from a previous response"),
});

const GetThreadSchema = z.object({
    threadId: z
        .string()
        .describe(
            "Gmail API thread id (16 hex digits), or a mail.google.com permalink whose fragment holds one. FMfcgz… web ids are rejected — use search_threads or resolve_thread."
        ),
    format: z
        .enum(["full", "metadata", "minimal"])
        .optional()
        .default("full"),
});

const ThreadIdSchema = z.object({
    threadId: z
        .string()
        .describe(
            "Gmail API thread id (16 hex digits), or a mail.google.com permalink whose fragment holds one. FMfcgz… web ids are rejected — use search_threads or resolve_thread."
        ),
});

const ResolveThreadSchema = z.object({
    url: z
        .string()
        .describe(
            "Gmail web link (…#inbox/FMfcgz…) or bare web id to resolve. A hex API id, in or out of a link, is returned as-is."
        ),
    subject: z.string().optional().describe("Subject text the thread should contain"),
    from: z.string().optional().describe("Sender email address to search for"),
    after: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Only threads with messages on or after this date (YYYY-MM-DD)"),
    before: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Only threads with messages on or before this date (YYYY-MM-DD)"),
});

const LabelThreadSchema = z.object({
    threadId: z
        .string()
        .describe(
            "Gmail API thread id (16 hex digits), or a mail.google.com permalink whose fragment holds one. FMfcgz… web ids are rejected — use search_threads or resolve_thread."
        ),
    addLabelIds: z.array(z.string()).optional(),
    removeLabelIds: z.array(z.string()).optional(),
});

const ListLabelsSchema = z.object({});

const ReauthSchema = z.object({});

const AuthStatusSchema = z.object({});

const DraftSchema = z.object({
    to: z.array(z.string()).min(1),
    subject: z.string(),
    body: z.string(),
    htmlBody: z.string().optional(),
    cc: z.array(z.string()).optional(),
    bcc: z.array(z.string()).optional(),
    threadId: z
        .string()
        .optional()
        .describe(
            "Thread to reply into (Gmail API id or permalink whose fragment holds one)."
        ),
    inReplyTo: z.string().optional(),
    attachments: z.array(z.object({
        filename: z.string().min(1),
        content: z.string().describe("Base64-encoded attachment content"),
        mimeType: z.string().regex(/^[!#$&^_.+\-A-Za-z0-9]+\/[!#$&^_.+\-A-Za-z0-9]+$/).optional().default("application/octet-stream"),
    })).optional().describe("Files to attach to the email"),
});


const DriveSearchSchema = z.object({
    query: z.string().describe("Drive query string (e.g. 'name contains \"budget\"')"),
    maxResults: z.number().int().min(1).max(1000).optional().default(25),
    pageToken: z.string().optional(),
});

const DriveGetFileSchema = z.object({
    fileId: z.string(),
});

const DriveDownloadSchema = z.object({
    fileId: z.string(),
    mimeType: z.string().optional().describe(
        "Export MIME type for Google Workspace files (e.g. 'text/plain' for Docs, 'text/csv' for Sheets). Omit to download the native file as text."
    ),
});

const CalListEventsSchema = z.object({
    calendarId: z.string().optional().default("primary"),
    startTime: z.string().optional().describe("ISO 8601 lower bound"),
    endTime: z.string().optional().describe("ISO 8601 upper bound"),
    maxResults: z.number().int().min(1).max(2500).optional().default(25),
    orderBy: z.enum(["startTime", "updated"]).optional(),
    pageToken: z.string().optional(),
    timeZone: z.string().optional(),
});

const CalCreateEventSchema = z.object({
    calendarId: z.string().optional().default("primary"),
    summary: z.string(),
    start: z.string().describe("ISO date YYYY-MM-DD (all-day) or datetime YYYY-MM-DDThh:mm:ss"),
    end: z.string().describe("ISO date or datetime"),
    description: z.string().optional(),
    timeZone: z.string().optional().describe("IANA timezone e.g. 'Asia/Ho_Chi_Minh'"),
    location: z.string().optional().describe("Event location, address, or Google Maps URL"),
    recurrence: z.array(z.string()).optional().describe(
        "RFC 5545 recurrence lines, e.g. ['RRULE:FREQ=WEEKLY;BYDAY=FR']; supports EXDATE and RDATE. Required recurring events must include timeZone."
    ),
});

const CalUpdateEventSchema = z.object({
    calendarId: z.string().optional().default("primary"),
    eventId: z.string(),
    summary: z.string().optional(),
    start: z.string().optional(),
    end: z.string().optional(),
    description: z.string().optional(),
    timeZone: z.string().optional(),
    location: z.string().optional().describe("Event location, address, or Google Maps URL"),
    recurrence: z.array(z.string()).optional().describe(
        "RFC 5545 recurrence lines, e.g. ['RRULE:FREQ=WEEKLY;BYDAY=FR']; supports EXDATE and RDATE. Empty the array to remove recurrence."
    ),
});

const CalDeleteEventSchema = z.object({
    calendarId: z.string().optional().default("primary"),
    eventId: z.string(),
});

const CalListCalendarsSchema = z.object({});

const TaskListListsSchema = z.object({});

const TaskListSchema = z.object({
    tasklist: z.string().optional().default("@default").describe("Task list id (default: '@default')"),
    status: z.enum(["needsAction", "completed"]).optional().describe("Filter by status"),
    dueMax: z.string().optional().describe("Upper bound on due date: YYYY-MM-DD (normalized to UTC midnight) or full RFC 3339 timestamp"),
    dueMin: z.string().optional().describe("Lower bound on due date: YYYY-MM-DD (normalized to UTC midnight) or full RFC 3339 timestamp"),
    maxResults: z.number().int().min(1).max(100).optional().default(20),
    pageToken: z.string().optional(),
});

const TaskCreateSchema = z.object({
    tasklist: z.string().optional().default("@default"),
    title: z.string(),
    notes: z.string().optional(),
    due: z.string().optional().describe("Due date YYYY-MM-DD (normalized to UTC midnight T00:00:00.000Z) or full RFC 3339 timestamp"),
});

const TaskUpdateSchema = z.object({
    tasklist: z.string().optional().default("@default"),
    task: z.string().describe("Task id"),
    title: z.string().optional(),
    notes: z.string().optional(),
    due: z.string().optional().describe("Due date YYYY-MM-DD (normalized to UTC midnight T00:00:00.000Z) or full RFC 3339 timestamp"),
    status: z.enum(["needsAction", "completed"]).optional().describe("Set to 'completed' to mark done"),
});

const TaskDeleteSchema = z.object({
    tasklist: z.string().optional().default("@default"),
    task: z.string().describe("Task id"),
});

const TaskMoveSchema = z.object({
    tasklist: z.string().optional().default("@default"),
    task: z.string().describe("Task id"),
    parent: z.string().optional().describe("New parent task id, or empty to make a top-level task"),
    previous: z.string().optional().describe("Task id to position after"),
});

const TaskClearSchema = z.object({
    tasklist: z.string().optional().default("@default"),
});

const TOOLS = [
    {
        name: "search_threads",
        description:
            "Search Gmail threads using Gmail query syntax. Returns paginated list with subject/from/date/snippet.",
        inputSchema: zodToJsonSchema(SearchThreadsSchema),
    },
    {
        name: "get_thread",
        description:
            "Fetch a thread by ID with all messages and full bodies. Accepts a mail.google.com permalink whose fragment holds the API id.",
        inputSchema: zodToJsonSchema(GetThreadSchema),
    },
    {
        name: "resolve_thread",
        description:
            "Resolve a Gmail web link or FMfcgz… web id to a Gmail API thread id using hints (subject, from, after/before). Returns hex ids unchanged; refuses to guess when more than one thread matches.",
        inputSchema: zodToJsonSchema(ResolveThreadSchema),
    },
    {
        name: "mark_read",
        description: "Remove the UNREAD label from a thread.",
        inputSchema: zodToJsonSchema(ThreadIdSchema),
    },
    {
        name: "mark_unread",
        description: "Add the UNREAD label to a thread.",
        inputSchema: zodToJsonSchema(ThreadIdSchema),
    },
    {
        name: "archive_thread",
        description: "Remove a thread from the inbox (removes INBOX label).",
        inputSchema: zodToJsonSchema(ThreadIdSchema),
    },
    {
        name: "trash_thread",
        description:
            "Move a thread to Trash (recoverable for 30 days). This is the only delete operation supported — there is no permanent delete.",
        inputSchema: zodToJsonSchema(ThreadIdSchema),
    },
    {
        name: "label_thread",
        description: "Add or remove labels on a thread.",
        inputSchema: zodToJsonSchema(LabelThreadSchema),
    },
    {
        name: "list_labels",
        description: "List all Gmail labels (system + user).",
        inputSchema: zodToJsonSchema(ListLabelsSchema),
    },
    {
        name: "create_draft",
        description: "Create a draft email or reply, with optional file attachments.",
        inputSchema: zodToJsonSchema(DraftSchema),
    },
    {
        name: "send_email",
        description: "Send an email immediately, with optional file attachments.",
        inputSchema: zodToJsonSchema(DraftSchema),
    },
    {
        name: "reauth",
        description:
            "Re-run the Google OAuth flow to refresh credentials. Opens a browser to sign in; on success updates the in-memory OAuth client so subsequent calls work without restarting the MCP host. Use when tools fail with 'invalid_grant' (refresh tokens expire after 7 days for unverified Testing-mode OAuth apps).",
        inputSchema: zodToJsonSchema(ReauthSchema),
    },
    {
        name: "auth_status",
        description:
            "Report OAuth auth health: whether credentials are present and their expiry (best-effort, derived from the JWT exp claim), the authenticated email, configured scopes, credentials path, and callback port. Call before batching auth-requiring tools (e.g. Gmail + Calendar + Tasks) to preflight and avoid triggering a redundant re-auth. Note: expiry is only available when the stored access token is a decodable JWT.",
        inputSchema: zodToJsonSchema(AuthStatusSchema),
    },
    {
        name: "drive_search",
        description: "Search Google Drive files using Drive query syntax. Returns id, name, mimeType, modifiedTime, webViewLink. Trashed files are excluded.",
        inputSchema: zodToJsonSchema(DriveSearchSchema),
    },
    {
        name: "drive_get_file",
        description: "Get metadata for a Drive file by ID (id, name, mimeType, modifiedTime, size, webViewLink, parents).",
        inputSchema: zodToJsonSchema(DriveGetFileSchema),
    },
    {
        name: "drive_download",
        description: "Download or export a Drive file as text. For Google Workspace files (Docs/Sheets/Slides) pass mimeType (e.g. 'text/plain', 'text/csv'). Omit mimeType for plain binary/text files.",
        inputSchema: zodToJsonSchema(DriveDownloadSchema),
    },
    {
        name: "cal_list_events",
        description: "List Google Calendar events in a time range.",
        inputSchema: zodToJsonSchema(CalListEventsSchema),
    },
    {
        name: "cal_create_event",
        description: "Create a Google Calendar event. Pass YYYY-MM-DD for all-day events or YYYY-MM-DDThh:mm:ss for timed events. Recurrence accepts RFC 5545 lines and requires timeZone.",
        inputSchema: zodToJsonSchema(CalCreateEventSchema),
    },
    {
        name: "cal_update_event",
        description: "Update an existing Google Calendar event. Recurrence accepts RFC 5545 lines; recurring events require a timeZone.",
        inputSchema: zodToJsonSchema(CalUpdateEventSchema),
    },
    {
        name: "cal_delete_event",
        description: "Delete a Google Calendar event.",
        inputSchema: zodToJsonSchema(CalDeleteEventSchema),
    },
    {
        name: "cal_list_calendars",
        description: "List all Google Calendars accessible to the user (id, summary, accessRole, timeZone).",
        inputSchema: zodToJsonSchema(CalListCalendarsSchema),
    },
    {
        name: "task_list_lists",
        description: "List all Google Tasks task lists (id, title).",
        inputSchema: zodToJsonSchema(TaskListListsSchema),
    },
    {
        name: "task_list",
        description: "List tasks in a task list ('@default' by default), with optional status/due filters and pagination.",
        inputSchema: zodToJsonSchema(TaskListSchema),
    },
    {
        name: "task_create",
        description: "Create a Google Task (title, notes, due date, optional list id).",
        inputSchema: zodToJsonSchema(TaskCreateSchema),
    },
    {
        name: "task_update",
        description: "Update title/notes/due/status of a task. Set status='completed' to mark done.",
        inputSchema: zodToJsonSchema(TaskUpdateSchema),
    },
    {
        name: "task_delete",
        description: "Delete a Google Task.",
        inputSchema: zodToJsonSchema(TaskDeleteSchema),
    },
    {
        name: "task_move",
        description: "Reorder or move a task (parent/previous).",
        inputSchema: zodToJsonSchema(TaskMoveSchema),
    },
    {
        name: "task_clear",
        description: "Clear all completed tasks in a task list.",
        inputSchema: zodToJsonSchema(TaskClearSchema),
    },
];


function createExecuteToolCall({ gmail, drive, calendar, tasks, authenticate, getAuthStatus = () => computeAuthStatus(oauth2Client), credentialsPath }) {
    return async (name, args) => {
        switch (name) {
            case "search_threads": {
                    const a = SearchThreadsSchema.parse(args);
                    const resp = await gmail.users.threads.list({
                        userId: "me",
                        q: a.query,
                        maxResults: a.maxResults,
                        pageToken: a.pageToken,
                    });
                    const threads = resp.data.threads || [];
                    const enriched = await Promise.all(
                        threads.map(async (t) => {
                            const detail = await gmail.users.threads.get({
                                userId: "me",
                                id: t.id,
                                format: "metadata",
                                metadataHeaders: ["Subject", "From", "Date"],
                            });
                            const msgs = detail.data.messages || [];
                            const last = msgs[msgs.length - 1];
                            const headers = last?.payload?.headers || [];
                            return {
                                id: t.id,
                                messageCount: msgs.length,
                                unread: msgs.some((m) =>
                                    m.labelIds?.includes("UNREAD")
                                ),
                                subject: getHeader(headers, "Subject"),
                                from: getHeader(headers, "From"),
                                date: getHeader(headers, "Date"),
                                snippet: detail.data.snippet || "",
                            };
                        })
                    );
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify(
                                    {
                                        threads: enriched,
                                        nextPageToken:
                                            resp.data.nextPageToken || null,
                                        resultSizeEstimate:
                                            resp.data.resultSizeEstimate,
                                    },
                                    null,
                                    2
                                ),
                            },
                        ],
                    };
                }
                case "get_thread": {
                    const a = GetThreadSchema.parse(args);
                    const resp = await gmail.users.threads.get({
                        userId: "me",
                        id: resolveThreadRef(a.threadId),
                        format: a.format,
                    });
                    const messages = (resp.data.messages || []).map((m) => {
                        const headers = m.payload?.headers || [];
                        const { text, html } = extractContent(m.payload || {});
                        return {
                            id: m.id,
                            labelIds: m.labelIds,
                            from: getHeader(headers, "From"),
                            to: getHeader(headers, "To"),
                            subject: getHeader(headers, "Subject"),
                            date: getHeader(headers, "Date"),
                            body: text || (html ? htmlToText(html) : ""),
                            snippet: m.snippet,
                        };
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify(
                                    { id: resp.data.id, messages },
                                    null,
                                    2
                                ),
                            },
                        ],
                    };
                }
                case "resolve_thread": {
                    const a = ResolveThreadSchema.parse(args);
                    const { token } = threadTokenFrom(a.url);
                    if (HexThreadId.test(token)) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: JSON.stringify({ threadId: token }, null, 2),
                                },
                            ],
                        };
                    }
                    const hints = [];
                    if (a.subject) hints.push(`subject:${quoteGmailPhrase(a.subject)}`);
                    if (a.from) hints.push(`from:${quoteGmailPhrase(a.from)}`);
                    if (a.after) hints.push(`after:${a.after}`);
                    if (a.before) hints.push(`before:${a.before}`);
                    if (hints.length === 0) {
                        throw new Error(
                            "Gmail web ids are opaque, so at least one hint (subject, from, after, before) is required to find the thread."
                        );
                    }
                    const query = hints.join(" ");
                    const resp = await gmail.users.threads.list({
                        userId: "me",
                        q: query,
                        maxResults: 2,
                    });
                    const found = resp.data.threads || [];
                    if (found.length === 0) {
                        throw new Error(
                            `No threads match "${query}". Broaden the hint (drop dates, fewer subject words).`
                        );
                    }
                    if (found.length > 1) {
                        const candidates = await Promise.all(
                            found.map(async (t) => {
                                const detail = await gmail.users.threads.get({
                                    userId: "me",
                                    id: t.id,
                                    format: "metadata",
                                    metadataHeaders: ["Subject", "From", "Date"],
                                });
                                const msgs = detail.data.messages || [];
                                const headers =
                                    msgs[msgs.length - 1]?.payload?.headers || [];
                                return {
                                    id: t.id,
                                    subject: getHeader(headers, "Subject"),
                                    from: getHeader(headers, "From"),
                                    date: getHeader(headers, "Date"),
                                };
                            })
                        );
                        throw new Error(
                            `More than one thread matches "${query}" — refusing to guess. Narrow the hint. Matching threads so far: ${JSON.stringify(candidates)}`
                        );
                    }
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify(
                                    { threadId: found[0].id, query },
                                    null,
                                    2
                                ),
                            },
                        ],
                    };
                }
                case "mark_read": {
                    const a = ThreadIdSchema.parse(args);
                    await gmail.users.threads.modify({
                        userId: "me",
                        id: resolveThreadRef(a.threadId),
                        requestBody: { removeLabelIds: ["UNREAD"] },
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Thread ${a.threadId} marked as read.`,
                            },
                        ],
                    };
                }
                case "mark_unread": {
                    const a = ThreadIdSchema.parse(args);
                    await gmail.users.threads.modify({
                        userId: "me",
                        id: resolveThreadRef(a.threadId),
                        requestBody: { addLabelIds: ["UNREAD"] },
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Thread ${a.threadId} marked as unread.`,
                            },
                        ],
                    };
                }
                case "archive_thread": {
                    const a = ThreadIdSchema.parse(args);
                    await gmail.users.threads.modify({
                        userId: "me",
                        id: resolveThreadRef(a.threadId),
                        requestBody: { removeLabelIds: ["INBOX"] },
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Thread ${a.threadId} archived.`,
                            },
                        ],
                    };
                }
                case "trash_thread": {
                    const a = ThreadIdSchema.parse(args);
                    await gmail.users.threads.trash({
                        userId: "me",
                        id: resolveThreadRef(a.threadId),
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Thread ${a.threadId} moved to Trash.`,
                            },
                        ],
                    };
                }
                case "label_thread": {
                    const a = LabelThreadSchema.parse(args);
                    await gmail.users.threads.modify({
                        userId: "me",
                        id: resolveThreadRef(a.threadId),
                        requestBody: {
                            addLabelIds: a.addLabelIds,
                            removeLabelIds: a.removeLabelIds,
                        },
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Labels updated on thread ${a.threadId}.`,
                            },
                        ],
                    };
                }
                case "list_labels": {
                    const resp = await gmail.users.labels.list({
                        userId: "me",
                    });
                    const labels = (resp.data.labels || []).map((l) => ({
                        id: l.id,
                        name: l.name,
                        type: l.type,
                    }));
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify(labels, null, 2),
                            },
                        ],
                    };
                }
                case "create_draft": {
                    const a = DraftSchema.parse(args);
                    const raw = buildRawMessage(a);
                    const resp = await gmail.users.drafts.create({
                        userId: "me",
                        requestBody: {
                            message: {
                                raw,
                                ...(a.threadId && { threadId: resolveThreadRef(a.threadId) }),
                            },
                        },
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Draft created: ${resp.data.id}`,
                            },
                        ],
                    };
                }
                case "send_email": {
                    const a = DraftSchema.parse(args);
                    const raw = buildRawMessage(a);
                    const resp = await gmail.users.messages.send({
                        userId: "me",
                        requestBody: {
                            raw,
                            ...(a.threadId && { threadId: resolveThreadRef(a.threadId) }),
                        },
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Email sent: ${resp.data.id}`,
                            },
                        ],
                    };
                }
                case "reauth": {
                    ReauthSchema.parse(args);
                    await authenticate({ timeoutMs: 5 * 60 * 1000 });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Re-auth completed. New credentials written to ${credentialsPath}. The in-memory OAuth client has been refreshed.`,
                            },
                        ],
                    };
                }
                case "auth_status": {
                    AuthStatusSchema.parse(args);
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify(getAuthStatus(), null, 2),
                            },
                        ],
                    };
                }
            case "drive_search": {
                const a = DriveSearchSchema.parse(args);
                const resp = await drive.files.list({
                    q: a.query,
                    pageSize: a.maxResults,
                    pageToken: a.pageToken,
                    fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink,trashed)",
                });
                const files = (resp.data.files || []).filter(f => !f.trashed);
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ files, nextPageToken: resp.data.nextPageToken || null }, null, 2),
                    }],
                };
            }
            case "drive_get_file": {
                const a = DriveGetFileSchema.parse(args);
                const resp = await drive.files.get({
                    fileId: a.fileId,
                    fields: "id,name,mimeType,modifiedTime,size,webViewLink,parents,trashed,description",
                });
                return {
                    content: [{ type: "text", text: JSON.stringify(resp.data, null, 2) }],
                };
            }
            case "drive_download": {
                const a = DriveDownloadSchema.parse(args);
                let content;
                if (a.mimeType) {
                    const resp = await drive.files.export(
                        { fileId: a.fileId, mimeType: a.mimeType },
                        { responseType: "text" }
                    );
                    content = String(resp.data);
                } else {
                    const resp = await drive.files.get(
                        { fileId: a.fileId, alt: "media" },
                        { responseType: "text" }
                    );
                    content = String(resp.data);
                }
                const MAX = 100_000;
                const truncated = content.length > MAX;
                return {
                    content: [{
                        type: "text",
                        text: truncated
                            ? content.slice(0, MAX) + `\n\n[truncated — ${content.length - MAX} chars omitted]`
                            : content,
                    }],
                };
            }
            case "cal_list_events": {
                const a = CalListEventsSchema.parse(args);
                const resp = await calendar.events.list({
                    calendarId: a.calendarId,
                    timeMin: a.startTime,
                    timeMax: a.endTime,
                    maxResults: a.maxResults,
                    orderBy: a.orderBy,
                    pageToken: a.pageToken,
                    timeZone: a.timeZone,
                    singleEvents: true,
                });
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            events: resp.data.items || [],
                            nextPageToken: resp.data.nextPageToken || null,
                        }, null, 2),
                    }],
                };
            }
            case "cal_create_event": {
                const a = CalCreateEventSchema.parse(args);
                if (a.recurrence?.length && !a.timeZone) {
                    throw new Error("Recurring events require a timeZone (for example, 'Asia/Ho_Chi_Minh').");
                }
                const toField = (s) => s.includes("T")
                    ? { dateTime: s, timeZone: a.timeZone }
                    : { date: s, ...(a.timeZone && { timeZone: a.timeZone }) };
                const resp = await calendar.events.insert({
                    calendarId: a.calendarId,
                    requestBody: {
                        summary: a.summary,
                        description: a.description,
                        location: a.location,
                        start: toField(a.start),
                        end: toField(a.end),
                        ...(a.recurrence !== undefined && { recurrence: a.recurrence }),
                    },
                });
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ id: resp.data.id, htmlLink: resp.data.htmlLink }, null, 2),
                    }],
                };
            }
            case "cal_update_event": {
                const a = CalUpdateEventSchema.parse(args);
                const cur = await calendar.events.get({ calendarId: a.calendarId, eventId: a.eventId });
                const ev = cur.data;
                const recurrenceTimeZone = a.timeZone || ev.start?.timeZone;
                if (a.recurrence?.length && !recurrenceTimeZone) {
                    throw new Error("Recurring events require a timeZone (pass timeZone or update an event whose start has one).");
                }
                const timeZone = a.recurrence?.length ? recurrenceTimeZone : a.timeZone;
                const toField = (s) => s.includes("T")
                    ? { dateTime: s, timeZone }
                    : { date: s, ...(timeZone && { timeZone }) };
                if (a.summary !== undefined) ev.summary = a.summary;
                if (a.description !== undefined) ev.description = a.description;
                if (a.location !== undefined) ev.location = a.location;
                if (a.start !== undefined) ev.start = toField(a.start);
                if (a.end !== undefined) ev.end = toField(a.end);
                if (a.recurrence !== undefined) ev.recurrence = a.recurrence;
                if (a.recurrence?.length) {
                    ev.start = { ...ev.start, timeZone: recurrenceTimeZone };
                    ev.end = { ...ev.end, timeZone: recurrenceTimeZone };
                }
                const resp = await calendar.events.update({
                    calendarId: a.calendarId,
                    eventId: a.eventId,
                    requestBody: ev,
                });
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ id: resp.data.id, updated: resp.data.updated }, null, 2),
                    }],
                };
            }
            case "cal_delete_event": {
                const a = CalDeleteEventSchema.parse(args);
                await calendar.events.delete({ calendarId: a.calendarId, eventId: a.eventId });
                return {
                    content: [{
                        type: "text",
                        text: `Event ${a.eventId} deleted from calendar ${a.calendarId}.`,
                    }],
                };
            }
            case "cal_list_calendars": {
                CalListCalendarsSchema.parse(args);
                const resp = await calendar.calendarList.list();
                const cals = (resp.data.items || []).map(c => ({
                    id: c.id,
                    summary: c.summary,
                    description: c.description,
                    primary: c.primary || false,
                    accessRole: c.accessRole,
                    timeZone: c.timeZone,
                }));
                return {
                    content: [{ type: "text", text: JSON.stringify(cals, null, 2) }],
                };
            }
            case "task_list_lists": {
                TaskListListsSchema.parse(args);
                const resp = await tasks.tasklists.list({});
                const lists = (resp.data.items || []).map(l => ({
                    id: l.id,
                    title: l.title,
                }));
                return {
                    content: [{ type: "text", text: JSON.stringify(lists, null, 2) }],
                };
            }
            case "task_list": {
                const a = TaskListSchema.parse(args);
                const resp = await tasks.tasks.list({
                    tasklist: a.tasklist,
                    showCompleted: a.status ? a.status === "completed" : true,
                    showHidden: a.status ? a.status === "completed" : false,
                    dueMax: a.dueMax ? normalizeDue(a.dueMax) : undefined,
                    dueMin: a.dueMin ? normalizeDue(a.dueMin) : undefined,
                    maxResults: a.maxResults,
                    pageToken: a.pageToken,
                });
                const items = (resp.data.items || []).filter(t =>
                    !a.status || t.status === a.status
                );
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({
                            tasks: items,
                            nextPageToken: resp.data.nextPageToken || null,
                        }, null, 2),
                    }],
                };
            }
            case "task_create": {
                const a = TaskCreateSchema.parse(args);
                const resp = await tasks.tasks.insert({
                    tasklist: a.tasklist,
                    requestBody: {
                        title: a.title,
                        notes: a.notes,
                        ...(a.due && { due: normalizeDue(a.due) }),
                    },
                });
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ id: resp.data.id, title: resp.data.title, due: resp.data.due }, null, 2),
                    }],
                };
            }
            case "task_update": {
                const a = TaskUpdateSchema.parse(args);
                const cur = await tasks.tasks.get({ tasklist: a.tasklist, task: a.task });
                const t = cur.data;
                if (a.title !== undefined) t.title = a.title;
                if (a.notes !== undefined) t.notes = a.notes;
                if (a.due !== undefined) t.due = normalizeDue(a.due);
                if (a.status !== undefined) t.status = a.status;
                const resp = await tasks.tasks.update({
                    tasklist: a.tasklist,
                    task: a.task,
                    requestBody: t,
                });
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ id: resp.data.id, title: resp.data.title, status: resp.data.status, due: resp.data.due }, null, 2),
                    }],
                };
            }
            case "task_delete": {
                const a = TaskDeleteSchema.parse(args);
                await tasks.tasks.delete({ tasklist: a.tasklist, task: a.task });
                return {
                    content: [{
                        type: "text",
                        text: `Task ${a.task} deleted from list ${a.tasklist}.`,
                    }],
                };
            }
            case "task_move": {
                const a = TaskMoveSchema.parse(args);
                const resp = await tasks.tasks.move({
                    tasklist: a.tasklist,
                    task: a.task,
                    parent: a.parent || undefined,
                    previous: a.previous || undefined,
                });
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ id: resp.data.id, title: resp.data.title, position: resp.data.position }, null, 2),
                    }],
                };
            }
            case "task_clear": {
                const a = TaskClearSchema.parse(args);
                await tasks.tasks.clear({ tasklist: a.tasklist });
                return {
                    content: [{
                        type: "text",
                        text: `Completed tasks cleared from list ${a.tasklist}.`,
                    }],
                };
            }
            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    };
}

async function main() {
    loadOAuthClient();

    if (process.argv[2] === "auth") {
        await authenticate();
        console.error("Authentication completed.");
        process.exit(0);
    }

    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    const drive = google.drive({ version: "v3", auth: oauth2Client });
    const calendar = google.calendar({ version: "v3", auth: oauth2Client });
    const tasks = google.tasks({ version: "v1", auth: oauth2Client });

    const server = new Server(
        { name: "yt-gmail-mcp", version: "0.2.0" },
        {
            capabilities: { tools: {} },
            instructions:
                "MCP server for Gmail, Google Drive, Google Calendar, and Google Tasks. Read/write email with search_threads, get_thread, resolve_thread, create_draft, send_email; manage Drive files with drive_search/drive_get_file/drive_download; manage events with cal_*; manage to-dos with task_*.",
        }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS,
    }));

    const executeToolCall = createExecuteToolCall({
        gmail,
        drive,
        calendar,
        tasks,
        authenticate: singleFlightAuthenticate,
        getAuthStatus,
        credentialsPath: CREDENTIALS_PATH,
    });

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
        const { name, arguments: args } = req.params;
        try {
            return await executeToolCall(name, args);
        } catch (e) {
            if (name !== "reauth" && name !== "auth_status" && isAuthError(e)) {
                try {
                    await singleFlightAuthenticate({ timeoutMs: 5 * 60 * 1000 });
                    return await executeToolCall(name, args);
                } catch (retryErr) {
                    return {
                        content: [{ type: "text", text: `Error after re-auth: ${retryErr.message}` }],
                        isError: true,
                    };
                }
            }
            return {
                content: [{ type: "text", text: `Error: ${e.message}` }],
                isError: true,
            };
        }
    });

    const transport = new StdioServerTransport();
    await server.connect(transport);
}

const isMain =
    process.argv[1] &&
    fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    main().catch((e) => {
        console.error("Fatal:", e);
        process.exit(1);
    });
}

export {
    buildRawMessage,
    extractContent,
    getHeader,
    htmlToText,
    sanitizeHeader,
    encodeHeader,
    normalizeDue,
    threadTokenFrom,
    resolveThreadRef,
    isAuthError,
    authenticate,
    singleFlightAuthenticate,
    decodeJwtPayload,
    computeAuthStatus,
    getAuthStatus,
    createExecuteToolCall,
    SearchThreadsSchema,
    GetThreadSchema,
    ThreadIdSchema,
    ResolveThreadSchema,
    LabelThreadSchema,
    ListLabelsSchema,
    ReauthSchema,
    AuthStatusSchema,
    DraftSchema,
    DriveSearchSchema,
    DriveGetFileSchema,
    DriveDownloadSchema,
    CalListEventsSchema,
    CalCreateEventSchema,
    CalUpdateEventSchema,
    CalDeleteEventSchema,
    CalListCalendarsSchema,
    TaskListListsSchema,
    TaskListSchema,
    TaskCreateSchema,
    TaskUpdateSchema,
    TaskDeleteSchema,
    TaskMoveSchema,
    TaskClearSchema,
};
