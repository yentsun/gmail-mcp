import { test } from "node:test";
import assert from "node:assert/strict";
import { createExecuteToolCall, resolveThreadRef, threadTokenFrom } from "../index.js";

function deps(overrides = {}) {
    const d = {
        authenticate: async () => {},
        credentialsPath: "/tmp/credentials.json",
        gmail: {
            users: {
                threads: {
                    list: async () => ({ data: { threads: [] } }),
                    get: async () => ({ data: {} }),
                    modify: async () => ({ data: {} }),
                    trash: async () => ({ data: {} }),
                },
                labels: { list: async () => ({ data: { labels: [] } }) },
                drafts: { create: async () => ({ data: { id: "d1" } }) },
                messages: { send: async () => ({ data: { id: "m1" } }) },
            },
        },
        drive: {
            files: {
                list: async () => ({ data: { files: [] } }),
                get: async () => ({ data: {} }),
                export: async () => ({ data: "" }),
            },
        },
        calendar: {
            events: {
                list: async () => ({ data: { items: [] } }),
                insert: async () => ({ data: {} }),
                get: async () => ({ data: {} }),
                update: async () => ({ data: {} }),
                delete: async () => ({ data: {} }),
            },
            calendarList: { list: async () => ({ data: { items: [] } }) },
        },
        tasks: {
            tasklists: { list: async () => ({ data: { items: [] } }) },
            tasks: {
                list: async () => ({ data: { items: [] } }),
                insert: async () => ({ data: {} }),
                get: async () => ({ data: {} }),
                update: async () => ({ data: {} }),
                delete: async () => ({ data: {} }),
                move: async () => ({ data: {} }),
                clear: async () => ({ data: {} }),
            },
        },
    };
    Object.assign(d, overrides);
    return d;
}

function text(result) {
    return result.content[0].text;
}

test("search_threads enriches threads with headers and unread flag", async () => {
    const d = deps({
        gmail: {
            users: {
                threads: {
                    list: async () => ({
                        data: {
                            threads: [{ id: "t1" }],
                            nextPageToken: null,
                            resultSizeEstimate: 1,
                        },
                    }),
                    get: async () => ({
                        data: {
                            messages: [
                                {
                                    id: "m1",
                                    labelIds: ["UNREAD"],
                                    payload: {
                                        headers: [
                                            { name: "Subject", value: "Hello" },
                                            { name: "From", value: "a@b.com" },
                                            { name: "Date", value: "today" },
                                        ],
                                    },
                                },
                            ],
                            snippet: "snip",
                        },
                    }),
                    modify: async () => ({}),
                    trash: async () => ({}),
                },
                labels: { list: async () => ({}) },
                drafts: { create: async () => ({}) },
                messages: { send: async () => ({}) },
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("search_threads", { query: "is:unread" });
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.threads.length, 1);
    assert.equal(parsed.threads[0].subject, "Hello");
    assert.equal(parsed.threads[0].from, "a@b.com");
    assert.equal(parsed.threads[0].unread, true);
    assert.equal(parsed.threads[0].snippet, "snip");
});

test("task_create normalizes YYYY-MM-DD due date", async () => {
    let captured;
    const d = deps({
        tasks: {
            tasklists: { list: async () => ({}) },
            tasks: {
                list: async () => ({}),
                insert: async (opts) => {
                    captured = opts;
                    return {
                        data: {
                            id: "t1",
                            title: opts.requestBody.title,
                            due: opts.requestBody.due,
                        },
                    };
                },
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
                move: async () => ({}),
                clear: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("task_create", { title: "Do thing", due: "2026-08-18" });
    assert.equal(captured.requestBody.due, "2026-08-18T00:00:00.000Z");
    assert.equal(captured.tasklist, "@default");
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.id, "t1");
});

test("task_create passes through full RFC 3339 due", async () => {
    let captured;
    const d = deps({
        tasks: {
            tasklists: { list: async () => ({}) },
            tasks: {
                list: async () => ({}),
                insert: async (opts) => {
                    captured = opts;
                    return { data: { id: "t", title: "x", due: opts.requestBody.due } };
                },
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
                move: async () => ({}),
                clear: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("task_create", { title: "x", due: "2026-08-18T14:30:00.000Z" });
    assert.equal(captured.requestBody.due, "2026-08-18T14:30:00.000Z");
});

test("task_update patches only provided fields", async () => {
    const d = deps({
        tasks: {
            tasklists: { list: async () => ({}) },
            tasks: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({ data: { id: "t1", title: "old", status: "needsAction" } }),
                update: async (opts) => ({ data: opts.requestBody }),
                delete: async () => ({}),
                move: async () => ({}),
                clear: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("task_update", { task: "t1", status: "completed" });
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.status, "completed");
    assert.equal(parsed.title, "old");
});

test("cal_create_event uses date for all-day and dateTime for timed", async () => {
    const captured = [];
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async (opts) => {
                    captured.push(opts.requestBody);
                    return { data: { id: "e1", htmlLink: "http://x" } };
                },
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
            },
            calendarList: { list: async () => ({}) },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("cal_create_event", {
        summary: "All day",
        start: "2026-08-18",
        end: "2026-08-19",
        location: "Main office",
    });
    await exec("cal_create_event", {
        summary: "Timed",
        start: "2026-08-18T09:00:00",
        end: "2026-08-18T10:00:00",
    });
    assert.deepEqual(captured[0].start, { date: "2026-08-18" });
    assert.equal(captured[0].location, "Main office");
    assert.deepEqual(captured[1].start, {
        dateTime: "2026-08-18T09:00:00",
        timeZone: undefined,
    });
});

test("cal_create_event forwards recurrence rules and requires a time zone", async () => {
    let requestBody;
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async (opts) => {
                    requestBody = opts.requestBody;
                    return { data: { id: "e1", htmlLink: "http://x" } };
                },
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
            },
            calendarList: { list: async () => ({}) },
        },
    });
    const exec = createExecuteToolCall(d);
    const recurrence = ["RRULE:FREQ=WEEKLY;BYDAY=FR", "EXDATE:20261225T090000"];
    await exec("cal_create_event", {
        summary: "Weekly standup",
        start: "2026-08-21T09:00:00",
        end: "2026-08-21T09:30:00",
        timeZone: "Asia/Ho_Chi_Minh",
        recurrence,
    });
    assert.deepEqual(requestBody.recurrence, recurrence);
    assert.equal(requestBody.start.timeZone, "Asia/Ho_Chi_Minh");
    await assert.rejects(
        () => exec("cal_create_event", {
            summary: "Missing timezone",
            start: "2026-08-21T09:00:00",
            end: "2026-08-21T09:30:00",
            recurrence,
        }),
        /Recurring events require a timeZone/
    );
});

test("drive_search filters out trashed files", async () => {
    const d = deps({
        drive: {
            files: {
                list: async () => ({
                    data: {
                        files: [
                            { id: "a", trashed: false },
                            { id: "b", trashed: true },
                        ],
                    },
                }),
                get: async () => ({}),
                export: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("drive_search", { query: "" });
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0].id, "a");
});

test("drive_download truncates content over 100k chars", async () => {
    const big = "x".repeat(100_010);
    const d = deps({
        drive: {
            files: {
                list: async () => ({}),
                get: async () => ({ data: big }),
                export: async () => ({ data: "" }),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("drive_download", { fileId: "f1" });
    assert.match(text(result), /\[truncated — 10 chars omitted\]/);
});

test("drive_download exports when mimeType provided", async () => {
    let exportCalled = false;
    const d = deps({
        drive: {
            files: {
                list: async () => ({}),
                get: async () => ({ data: "native" }),
                export: async () => {
                    exportCalled = true;
                    return { data: "exported" };
                },
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("drive_download", { fileId: "f1", mimeType: "text/plain" });
    assert.equal(exportCalled, true);
    assert.equal(text(result), "exported");
});

test("task_list filters by status", async () => {
    const d = deps({
        tasks: {
            tasklists: { list: async () => ({}) },
            tasks: {
                list: async () => ({
                    data: {
                        items: [
                            { id: "a", status: "needsAction" },
                            { id: "b", status: "completed" },
                        ],
                    },
                }),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
                move: async () => ({}),
                clear: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("task_list", { status: "completed" });
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.tasks.length, 1);
    assert.equal(parsed.tasks[0].id, "b");
});

test("unknown tool throws", async () => {
    const exec = createExecuteToolCall(deps());
    await assert.rejects(() => exec("nope", {}), /Unknown tool: nope/);
});

test("task_move forwards parent and previous", async () => {
    let captured;
    const d = deps({
        tasks: {
            tasklists: { list: async () => ({}) },
            tasks: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
                move: async (opts) => {
                    captured = opts;
                    return { data: { id: "t1", position: "3" } };
                },
                clear: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("task_move", { task: "t1", parent: "p1", previous: "p2" });
    assert.equal(captured.parent, "p1");
    assert.equal(captured.previous, "p2");
});

function gmailMock(overrides = {}) {
    const captured = { modify: [], trash: [], drafts: [], send: [] };
    const mock = {
        users: {
            threads: {
                list: async () => ({ data: { threads: [] } }),
                get: async () => ({ data: {} }),
                modify: async (opts) => {
                    captured.modify.push(opts);
                    return { data: {} };
                },
                trash: async (opts) => {
                    captured.trash.push(opts);
                    return { data: {} };
                },
            },
            labels: { list: async () => ({ data: { labels: [] } }) },
            drafts: {
                create: async (opts) => {
                    captured.drafts.push(opts);
                    return { data: { id: "d1" } };
                },
            },
            messages: {
                send: async (opts) => {
                    captured.send.push(opts);
                    return { data: { id: "m1" } };
                },
            },
        },
    };
    Object.assign(mock.users, overrides.users || {});
    return { mock, captured };
}

test("mark_read / mark_unread / archive_thread modify labels", async () => {
    const { mock, captured } = gmailMock();
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await exec("mark_read", { threadId: "t" });
    await exec("mark_unread", { threadId: "t" });
    await exec("archive_thread", { threadId: "t" });
    assert.deepEqual(captured.modify[0].requestBody, { removeLabelIds: ["UNREAD"] });
    assert.deepEqual(captured.modify[1].requestBody, { addLabelIds: ["UNREAD"] });
    assert.deepEqual(captured.modify[2].requestBody, { removeLabelIds: ["INBOX"] });
});

test("trash_thread calls trash", async () => {
    const { mock, captured } = gmailMock();
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await exec("trash_thread", { threadId: "t" });
    assert.equal(captured.trash[0].id, "t");
});

test("label_thread forwards add/remove label ids", async () => {
    const { mock, captured } = gmailMock();
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await exec("label_thread", { threadId: "t", addLabelIds: ["L1"], removeLabelIds: ["L2"] });
    assert.deepEqual(captured.modify[0].requestBody, {
        addLabelIds: ["L1"],
        removeLabelIds: ["L2"],
    });
});

test("list_labels maps id/name/type", async () => {
    const { mock } = gmailMock({
        users: {
            labels: {
                list: async () => ({
                    data: { labels: [{ id: "L1", name: "Label", type: "user" }] },
                }),
            },
        },
    });
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    const result = await exec("list_labels", {});
    assert.deepEqual(JSON.parse(text(result)), [{ id: "L1", name: "Label", type: "user" }]);
});

test("get_thread extracts content and headers", async () => {
    const body = Buffer.from("hello body").toString("base64");
    const { mock } = gmailMock({
        users: {
            threads: {
                get: async () => ({
                    data: {
                        id: "t1",
                        messages: [
                            {
                                id: "m1",
                                labelIds: ["INBOX"],
                                snippet: "s",
                                payload: {
                                    headers: [
                                        { name: "From", value: "f@x.com" },
                                        { name: "Subject", value: "Subj" },
                                    ],
                                    body: { data: body },
                                    mimeType: "text/plain",
                                },
                            },
                        ],
                    },
                }),
            },
        },
    });
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    const result = await exec("get_thread", { threadId: "t1" });
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.messages[0].body, "hello body");
    assert.equal(parsed.messages[0].from, "f@x.com");
});

test("send_email builds a raw message", async () => {
    const { mock, captured } = gmailMock();
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await exec("send_email", {
        to: ["a@b.com"],
        subject: "Hi",
        body: "body",
        attachments: [{ filename: "note.txt", content: "bm90ZQ==", mimeType: "text/plain" }],
    });
    assert.ok(captured.send[0].requestBody.raw);
    const decoded = Buffer.from(captured.send[0].requestBody.raw, "base64").toString("utf8");
    assert.match(decoded, /Subject: Hi/);
    assert.match(decoded, /filename="note\.txt"/);
});

test("create_draft calls drafts.create", async () => {
    const { mock, captured } = gmailMock();
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await exec("create_draft", {
        to: ["a@b.com"],
        subject: "Hi",
        body: "body",
        attachments: [{ filename: "note.txt", content: "bm90ZQ==" }],
    });
    assert.ok(captured.drafts[0].requestBody.message.raw);
    const decoded = Buffer.from(captured.drafts[0].requestBody.message.raw, "base64").toString("utf8");
    assert.match(decoded, /filename="note\.txt"/);
    assert.match(decoded, /Content-Type: application\/octet-stream; name="note\.txt"/);
});

test("drive_get_file returns file metadata", async () => {
    const d = deps({
        drive: {
            files: {
                list: async () => ({}),
                get: async () => ({ data: { id: "f1", name: "x" } }),
                export: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("drive_get_file", { fileId: "f1" });
    assert.equal(JSON.parse(text(result)).id, "f1");
});

test("cal_list_events returns items and token", async () => {
    const d = deps({
        calendar: {
            events: {
                list: async () => ({
                    data: { items: [{ id: "e1" }], nextPageToken: "tok" },
                }),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
            },
            calendarList: { list: async () => ({}) },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("cal_list_events", { startTime: "x", endTime: "y" });
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.events.length, 1);
    assert.equal(parsed.nextPageToken, "tok");
});

test("cal_update_event merges fields onto existing event", async () => {
    let updated;
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({
                    data: { id: "e1", summary: "old", start: { date: "2026-08-18" } },
                }),
                update: async (opts) => {
                    updated = opts.requestBody;
                    return { data: { id: "e1", updated: "now" } };
                },
                delete: async () => ({}),
            },
            calendarList: { list: async () => ({}) },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("cal_update_event", { eventId: "e1", summary: "new", location: "" });
    assert.equal(updated.summary, "new");
    assert.equal(updated.location, "");
    assert.deepEqual(updated.start, { date: "2026-08-18" });
    const parsed = JSON.parse(text(result));
    assert.equal(parsed.id, "e1");
});

test("cal_update_event converts timed start to dateTime field", async () => {
    let updated;
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({ data: { id: "e1", summary: "old" } }),
                update: async (opts) => {
                    updated = opts.requestBody;
                    return { data: { id: "e1" } };
                },
                delete: async () => ({}),
            },
            calendarList: { list: async () => ({}) },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("cal_update_event", {
        eventId: "e1",
        start: "2026-08-18T09:00:00",
        timeZone: "Asia/Ho_Chi_Minh",
    });
    assert.deepEqual(updated.start, {
        dateTime: "2026-08-18T09:00:00",
        timeZone: "Asia/Ho_Chi_Minh",
    });
});

test("cal_update_event forwards recurrence and applies its time zone", async () => {
    let updated;
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({
                    data: {
                        id: "e1",
                        start: { date: "2026-08-21" },
                        end: { date: "2026-08-22" },
                    },
                }),
                update: async (opts) => {
                    updated = opts.requestBody;
                    return { data: { id: "e1" } };
                },
                delete: async () => ({}),
            },
            calendarList: { list: async () => ({}) },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("cal_update_event", {
        eventId: "e1",
        timeZone: "Asia/Ho_Chi_Minh",
        recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=1"],
    });
    assert.deepEqual(updated.recurrence, ["RRULE:FREQ=MONTHLY;BYMONTHDAY=1"]);
    assert.equal(updated.start.timeZone, "Asia/Ho_Chi_Minh");
    assert.equal(updated.end.timeZone, "Asia/Ho_Chi_Minh");
});

test("cal_update_event retains an existing time zone for recurrence", async () => {
    let updated;
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({
                    data: {
                        id: "e1",
                        start: { dateTime: "2026-08-21T09:00:00", timeZone: "Asia/Ho_Chi_Minh" },
                        end: { dateTime: "2026-08-21T09:30:00", timeZone: "Asia/Ho_Chi_Minh" },
                    },
                }),
                update: async (opts) => {
                    updated = opts.requestBody;
                    return { data: { id: "e1" } };
                },
                delete: async () => ({}),
            },
            calendarList: { list: async () => ({}) },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("cal_update_event", {
        eventId: "e1",
        start: "2026-08-28T09:00:00",
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=FR"],
    });
    assert.deepEqual(updated.start, {
        dateTime: "2026-08-28T09:00:00",
        timeZone: "Asia/Ho_Chi_Minh",
    });
});

test("cal_delete_event and task_delete call delete", async () => {
    let calDeleted = null;
    let taskDeleted = null;
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async (opts) => {
                    calDeleted = opts;
                    return { data: {} };
                },
            },
            calendarList: { list: async () => ({}) },
        },
        tasks: {
            tasklists: { list: async () => ({}) },
            tasks: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async (opts) => {
                    taskDeleted = opts;
                    return { data: {} };
                },
                move: async () => ({}),
                clear: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("cal_delete_event", { eventId: "e1" });
    await exec("task_delete", { task: "t1" });
    assert.equal(calDeleted.eventId, "e1");
    assert.equal(taskDeleted.task, "t1");
});

test("cal_list_calendars maps fields", async () => {
    const d = deps({
        calendar: {
            events: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
            },
            calendarList: {
                list: async () => ({
                    data: {
                        items: [{ id: "c1", summary: "Cal", primary: true }],
                    },
                }),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("cal_list_calendars", {});
    const parsed = JSON.parse(text(result));
    assert.equal(parsed[0].id, "c1");
    assert.equal(parsed[0].primary, true);
});

test("task_list_lists maps id/title", async () => {
    const d = deps({
        tasks: {
            tasklists: {
                list: async () => ({
                    data: { items: [{ id: "l1", title: "My List" }] },
                }),
            },
            tasks: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
                move: async () => ({}),
                clear: async () => ({}),
            },
        },
    });
    const exec = createExecuteToolCall(d);
    const result = await exec("task_list_lists", {});
    assert.deepEqual(JSON.parse(text(result)), [{ id: "l1", title: "My List" }]);
});

test("task_clear calls clear", async () => {
    let cleared = null;
    const d = deps({
        tasks: {
            tasklists: { list: async () => ({}) },
            tasks: {
                list: async () => ({}),
                insert: async () => ({}),
                get: async () => ({}),
                update: async () => ({}),
                delete: async () => ({}),
                move: async () => ({}),
                clear: async (opts) => {
                    cleared = opts;
                    return { data: {} };
                },
            },
        },
    });
    const exec = createExecuteToolCall(d);
    await exec("task_clear", { tasklist: "@default" });
    assert.equal(cleared.tasklist, "@default");
});

test("reauth invokes authenticate with timeout", async () => {
    let called = null;
    const d = deps({
        authenticate: async (opts) => {
            called = opts;
        },
        credentialsPath: "/tmp/creds.json",
    });
    const exec = createExecuteToolCall(d);
    await exec("reauth", {});
    assert.equal(called.timeoutMs, 5 * 60 * 1000);
});

const SYNC_LINK = "https://mail.google.com/mail/u/0/#inbox/FMfcgzQjhSxjSfZxxnHTflHMNFKXWztC";
const HEX_LINK = "https://mail.google.com/mail/u/0/#inbox/1a2719cf865a2e57";

test("resolveThreadRef passes hex ids, hex permalinks, and unrelated values", () => {
    assert.equal(resolveThreadRef("1a2719cf865a2e57"), "1a2719cf865a2e57");
    assert.equal(resolveThreadRef(HEX_LINK), "1a2719cf865a2e57");
    assert.equal(resolveThreadRef("https://mail.google.com/mail/u/1/#all/1a2719cf865a2e57"), "1a2719cf865a2e57");
    assert.equal(resolveThreadRef("https://www.google.com/mail/u/0/#inbox/1a2719cf865a2e57"), "1a2719cf865a2e57");
    assert.equal(resolveThreadRef("t"), "t");
    assert.equal(resolveThreadRef("12345"), "12345");
});

test("resolveThreadRef rejects FMfcgz web ids in links and bare", () => {
    assert.throws(() => resolveThreadRef(SYNC_LINK), (e) =>
        /not a Gmail API thread id/.test(e.message) &&
        /search_threads/.test(e.message) &&
        /resolve_thread/.test(e.message)
    );
    assert.throws(() => resolveThreadRef("FMfcgzQjhSxjSfZxxnHTflHMNFKXWztC"), /not a Gmail API thread id/);
});

test("resolveThreadRef rejects Gmail links without a thread reference", () => {
    assert.throws(() => resolveThreadRef("https://mail.google.com/mail/u/0/#inbox"), /no thread reference/);
});

test("threadTokenFrom ignores non-Gmail URLs", () => {
    assert.deepEqual(threadTokenFrom("https://example.com/#x/1a2719cf865a2e57"), {
        token: "https://example.com/#x/1a2719cf865a2e57",
        fromPermalink: false,
    });
});

test("get_thread resolves a Gmail permalink before calling the API", async () => {
    const { mock, captured } = gmailMock();
    captured.get = [];
    mock.users.threads.get = async (opts) => {
        captured.get.push(opts);
        return { data: { id: "1a2719cf865a2e57", messages: [] } };
    };
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await exec("get_thread", { threadId: HEX_LINK });
    assert.equal(captured.get[0].id, "1a2719cf865a2e57");
});

test("mark_read fails actionably on an FMfcgz permalink", async () => {
    const { mock } = gmailMock();
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await assert.rejects(() => exec("mark_read", { threadId: SYNC_LINK }), /search_threads|resolve_thread/);
});

test("mark_read echoes the resolved hex id for a permalink", async () => {
    const { mock, captured } = gmailMock();
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    const result = await exec("mark_read", { threadId: HEX_LINK });
    assert.equal(captured.modify[0].id, "1a2719cf865a2e57");
    assert.equal(text(result), "Thread 1a2719cf865a2e57 marked as read.");
});

test("resolve_thread returns hex ids without searching", async () => {
    const { mock } = gmailMock({
        users: {
            threads: {
                list: async () => {
                    throw new Error("list must not be called");
                },
                get: async () => ({ data: {} }),
            },
        },
    });
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    const result = await exec("resolve_thread", { url: HEX_LINK });
    assert.deepEqual(JSON.parse(text(result)), { threadId: "1a2719cf865a2e57" });
});

test("resolve_thread finds the unique thread from hints", async () => {
    let capturedQuery = null;
    const { mock } = gmailMock({
        users: {
            threads: {
                list: async (opts) => {
                    capturedQuery = opts.q;
                    return { data: { threads: [{ id: "1a2719cf865a2e57" }] } };
                },
                get: async () => ({ data: {} }),
            },
        },
    });
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    const result = await exec("resolve_thread", {
        url: SYNC_LINK,
        subject: "Invoice march",
        from: "acme@x.com",
        after: "2026-03-01",
        before: "2026-03-31",
    });
    assert.equal(
        capturedQuery,
        'subject:"Invoice march" from:"acme@x.com" after:2026-03-01 before:2026-03-31'
    );
    assert.deepEqual(JSON.parse(text(result)), {
        threadId: "1a2719cf865a2e57",
        query: capturedQuery,
    });
});

test("resolve_thread refuses to guess among multiple matches", async () => {
    const headers = (subject) => ({
        data: { messages: [{ payload: { headers: [{ name: "Subject", value: subject }] } }] },
    });
    let n = 0;
    const { mock } = gmailMock({
        users: {
            threads: {
                list: async () => ({ data: { threads: [{ id: "t1" }, { id: "t2" }] } }),
                get: async () => headers(`Invoice march ${++n}`),
            },
        },
    });
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await assert.rejects(
        () => exec("resolve_thread", { url: SYNC_LINK, subject: "Invoice march" }),
        (e) => /refusing to guess/.test(e.message) && /Invoice march 2/.test(e.message)
    );
});

test("resolve_thread reports no match and missing hints", async () => {
    const { mock } = gmailMock({
        users: {
            threads: {
                list: async () => ({ data: { threads: [] } }),
                get: async () => ({ data: {} }),
            },
        },
    });
    const exec = createExecuteToolCall(deps({ gmail: mock }));
    await assert.rejects(() => exec("resolve_thread", { url: SYNC_LINK, subject: "Nope" }), /No threads match/);
    await assert.rejects(() => exec("resolve_thread", { url: SYNC_LINK }), /at least one hint/);
    await assert.rejects(
        () => exec("resolve_thread", { url: SYNC_LINK, subject: "   ", from: " " }),
        /at least one hint/
    );
});

