/* Mindtrotter pure-logic tests. Run: node tests/run-tests.js */
"use strict";
const assert = require("assert");
const U = require("../app.js");
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("ok - " + name); }
  catch (e) { console.error("FAIL - " + name + "\n  " + e.message); process.exitCode = 1; }
}

test("frontmatter: scalars, inline + block lists, quoted", () => {
  const { data, body } = U.parseFrontmatter(
    '---\ntitle: "My Note"\ntags: [work, "deep work"]\ncollections:\n  - Personal\n  - Ideas\npinned: true\ncreated: 2024-03-01T10:00:00Z\n---\n\nHello body.');
  assert.strictEqual(data.title, "My Note");
  assert.deepStrictEqual(data.tags, ["work", "deep work"]);
  assert.deepStrictEqual(data.collections, ["Personal", "Ideas"]);
  assert.strictEqual(data.pinned, true);
  assert.ok(body.includes("Hello body."));
});

test("frontmatter absent -> whole text is body", () => {
  const { data, body } = U.parseFrontmatter("# Title\n\nText");
  assert.deepStrictEqual(data, {});
  assert.ok(body.startsWith("# Title"));
});

test("Mem note: folder collection, hashtag fallback, filename title", () => {
  const note = U.noteFromMarkdownFile("notes/Work/quarterly-plan.md",
    "Plan the quarter. #planning #work/q1\n\n- Ship it", "2026-12-01T00:00:00.000Z", "mem");
  assert.strictEqual(note.title, "quarterly plan");
  assert.deepStrictEqual(note.collections, ["Work"]);
  assert.ok(note.tags.includes("planning") && note.tags.includes("work/q1"));
  assert.strictEqual(note.source, "mem");
  assert.strictEqual(note.createdAt, "2026-12-01T00:00:00.000Z");
});

test("Mem note: frontmatter wins, multi-collection preserved", () => {
  const note = U.noteFromMarkdownFile("notes/abc.md",
    "---\ntitle: Real Title\ntags: [a]\ncollections: [One, Two]\ncreated: 2023-01-02T03:04:05Z\n---\nBody",
    undefined, "mem");
  assert.strictEqual(note.title, "Real Title");
  assert.deepStrictEqual(note.collections, ["One", "Two"]);
  assert.strictEqual(note.collection, "One");
  assert.strictEqual(note.createdAt, "2023-01-02T03:04:05.000Z");
});

test("Mem collections index: links + wikilinks map to collection", () => {
  const idx = U.parseCollectionIndex("collections/Book Ideas.md",
    "# Book Ideas\n\n- [Chapter one](../notes/chapter-one.md)\n- [[second-note]]\n- third-note.md\n");
  assert.strictEqual(idx.name, "Book Ideas");
  assert.ok(idx.keys.includes("chapter-one"));
  assert.ok(idx.keys.includes("second-note"));
  assert.ok(idx.keys.includes("third-note"));
});

const ENEX = `<?xml version="1.0" encoding="UTF-8"?>
<en-export><note>
<title>Trip &amp; Budget</title>
<content><![CDATA[<?xml version="1.0"?><en-note><div>Flights <b>booked</b> for <a href="https://example.com">the trip</a>.</div><ul><li>Pack</li><li>Passport</li></ul><div><en-todo checked="true"/>Visa</div><en-crypt>secret</en-crypt></en-note>]]></content>
<created>20231213T164000Z</created><updated>20240101T120000Z</updated>
<tag>travel</tag><tag>finance/budget</tag>
<note-attributes><author>James</author></note-attributes>
<resource><data encoding="base64">aGVsbG8=</data><mime>text/plain</mime>
<resource-attributes><file-name>receipt.txt</file-name></resource-attributes></resource>
</note></en-export>`;

test("ENEX parse: title/tags/dates/author/resource/encrypted", () => {
  const { notes, encryptedCount, collection } = U.parseEnex(ENEX, "Travel Notebook.enex");
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(collection, "Travel Notebook");
  assert.strictEqual(encryptedCount, 1);
  const n = notes[0];
  assert.strictEqual(n.title, "Trip & Budget");
  assert.deepStrictEqual(n.collections, ["Travel Notebook"]);
  assert.ok(n.tags.includes("travel") && n.tags.includes("finance/budget"));
  assert.strictEqual(n.createdAt, "2023-12-13T16:40:00.000Z");
  assert.strictEqual(n.updatedAt, "2024-01-01T12:00:00.000Z");
  assert.strictEqual(n.author, "James");
  assert.strictEqual(n.source, "evernote");
  assert.strictEqual(n.resources.length, 1);
  assert.strictEqual(n.resources[0].name, "receipt.txt");
  assert.ok(n.body.includes("**booked**"));
  assert.ok(n.body.includes("[the trip](https://example.com)"));
  assert.ok(n.body.includes("- Pack"));
  assert.ok(n.body.includes("[x] Visa"));
  assert.ok(n.body.includes("Encrypted section"));
  assert.ok(!n.body.includes("secret"));
});

test("markdown render escapes XSS, renders basics", () => {
  const html = U.renderMarkdown(
    '# Hi <script>alert(1)</script>\n\n**bold** and `code`\n\n- one\n- two\n\n[link](https://example.com)\n\n[bad](javascript:alert(1))');
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("<strong>bold</strong>"));
  assert.ok(html.includes("<li>one</li>"));
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(!html.includes('href="javascript:'));
});

test("export -> import round-trip preserves note data", () => {
  const original = U.normalizeNote({
    title: "Round Trip: Notes & Ideas", body: "Body with **bold**.\n\n- item",
    tags: ["alpha", "beta"], collections: ["Personal", "Ideas"],
    createdAt: "2022-05-06T07:08:09.000Z", updatedAt: "2024-05-06T07:08:09.000Z",
    pinned: true, source: "evernote"
  });
  const entries = U.planExport([original], [{ id: "a1", name: "pic.png" }]);
  const md = entries.find(e => e.content);
  assert.ok(md.path.startsWith("personal/"));
  assert.ok(entries.some(e => e.path === "attachments/pic.png"));
  const back = U.noteFromMarkdownFile(md.path, md.content, undefined, "mem");
  assert.strictEqual(back.title, original.title);
  assert.strictEqual(back.body.trim(), original.body.trim());
  assert.deepStrictEqual(back.tags, original.tags);
  assert.deepStrictEqual(back.collections, original.collections);
  assert.strictEqual(back.createdAt, original.createdAt);
  assert.strictEqual(back.updatedAt, original.updatedAt);
  assert.strictEqual(back.pinned, true);
});

test("export excludes soft-deleted, dedupes filenames", () => {
  const a = U.normalizeNote({ title: "Same", body: "1", collections: ["X"] });
  const b = U.normalizeNote({ title: "Same", body: "2", collections: ["X"] });
  const gone = U.normalizeNote({ title: "Gone", body: "3", deletedAt: new Date().toISOString() });
  const entries = U.planExport([a, b, gone], []);
  const paths = entries.map(e => e.path);
  assert.strictEqual(paths.length, 2);
  assert.notStrictEqual(paths[0], paths[1]);
});

test("search ranks title over body, requires all terms, skips deleted", () => {
  const notes = [
    U.normalizeNote({ title: "Budget plan", body: "numbers" }),
    U.normalizeNote({ title: "Other", body: "budget budget" }),
    U.normalizeNote({ title: "Budget deleted", body: "budget", deletedAt: new Date().toISOString() })
  ];
  const hits = U.searchNotes(notes, "budget");
  assert.strictEqual(hits.length, 2);
  assert.strictEqual(hits[0].note.title, "Budget plan");
  assert.strictEqual(U.searchNotes(notes, "budget missing").length, 0);
});

test("sync-ready model: UUID-ish id, soft-delete default, source", () => {
  const n = U.normalizeNote({ title: "X" });
  assert.ok(n.id.length >= 8);
  assert.strictEqual(n.deletedAt, null);
  assert.strictEqual(n.source, "manual");
  assert.ok(!isNaN(Date.parse(n.createdAt)));
});

test("scale smoke: 2000 notes parse/search/export-plan", () => {
  const started = Date.now();
  const notes = [];
  for (let i = 0; i < 2000; i++) {
    notes.push(U.noteFromMarkdownFile("notes/note-" + i + ".md",
      "---\ntitle: Note " + i + "\ntags: [bulk]\n---\nBody about topic " + (i % 50) +
      " with searchable word zebra" + (i === 1999 ? " unique-needle" : ""),
      "2024-01-01T00:00:00.000Z", "mem"));
  }
  const hits = U.searchNotes(notes, "unique-needle");
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(U.planExport(notes, []).length, 2000);
  const ms = Date.now() - started;
  console.log("  (2000-note parse+search+export-plan: " + ms + "ms)");
  assert.ok(ms < 10000, "too slow: " + ms + "ms");
});


test("re-export dedupe: same content, new entry date, same key + source_id", () => {
  const a = U.noteFromMarkdownFile("notes/x.md", "Same body #tag", "2026-12-01T00:00:00.000Z", "mem");
  const b = U.noteFromMarkdownFile("notes/x.md", "Same body #tag", "2026-12-20T00:00:00.000Z", "mem");
  assert.strictEqual(U.dedupeKey(a), U.dedupeKey(b));
  assert.strictEqual(a.sourceId, b.sourceId);
  assert.ok(a.sourceId.startsWith("mem:"));
});


test("funnel: guest is demo-only — no write/import/export/access", () => {
  const g = U.trialState(null);
  assert.strictEqual(g.status, "guest");
  assert.strictEqual(g.demo, true);
  assert.strictEqual(g.locked, false);
  assert.strictEqual(g.canAccess, false);
  assert.strictEqual(g.canWrite, false);
  assert.strictEqual(g.canImport, false);
  assert.strictEqual(g.canExport, false);
  assert.strictEqual(U.canWrite(null), false);
  // Signed in, pre-migration profile without trial stamp: writable.
  assert.strictEqual(U.canWrite({ plan: "free" }), true);
});

test("trial: active trial counts days remaining, can write", () => {
  const now = "2026-12-13T12:00:00.000Z";
  const t = U.trialState(
    { plan: "trial", plan_status: "trialing", trial_ends_at: "2026-12-27T12:00:00.000Z" }, now);
  assert.strictEqual(t.status, "trial");
  assert.strictEqual(t.daysRemaining, 14);
  assert.strictEqual(t.canWrite, true);
  assert.strictEqual(t.canImport, true);
  assert.strictEqual(t.canExport, true);
  assert.strictEqual(t.locked, false);
  const lastDay = U.trialState(
    { plan: "trial", trial_ends_at: "2026-12-13T18:00:00.000Z" }, now);
  assert.strictEqual(lastDay.daysRemaining, 1);
  assert.strictEqual(lastDay.canWrite, true);
});

test("trial: expired trial is LOCKED OUT — no access/read/export", () => {
  const t = U.trialState(
    { plan: "trial", plan_status: "trialing", trial_ends_at: "2026-12-12T12:00:00.000Z" },
    "2026-12-13T12:00:00.000Z");
  assert.strictEqual(t.status, "expired");
  assert.strictEqual(t.locked, true);
  assert.strictEqual(t.canAccess, false);
  assert.strictEqual(t.canWrite, false);
  assert.strictEqual(t.canImport, false);
  assert.strictEqual(t.canExport, false);
  assert.strictEqual(t.daysRemaining, 0);
});

test("trial: paid plans write past trial end; canceled falls back to trial", () => {
  const past = "2026-01-01T00:00:00.000Z", now = "2026-12-13T00:00:00.000Z";
  for (const plan of ["personal", "pro", "founding", "migration"]) {
    assert.strictEqual(U.trialState(
      { plan, plan_status: "active", trial_ends_at: past }, now).status, "paid", plan);
    assert.strictEqual(U.canWrite(
      { plan, plan_status: "active", trial_ends_at: past }, now), true, plan);
  }
  const canceled = U.trialState(
    { plan: "personal", plan_status: "canceled", trial_ends_at: past }, now);
  assert.strictEqual(canceled.status, "expired");
  assert.strictEqual(canceled.canWrite, false);
});

test("admin gating: only is_admin === true counts; admin always writes", () => {
  assert.strictEqual(U.isAdminProfile({ is_admin: true }), true);
  assert.strictEqual(U.isAdminProfile({ is_admin: false }), false);
  assert.strictEqual(U.isAdminProfile({ is_admin: "true" }), false);
  assert.strictEqual(U.isAdminProfile({}), false);
  assert.strictEqual(U.isAdminProfile(null), false);
  const t = U.trialState(
    { is_admin: true, plan: "free", trial_ends_at: "2020-01-01T00:00:00.000Z" },
    "2026-12-13T00:00:00.000Z");
  assert.strictEqual(t.status, "admin");
  assert.strictEqual(t.canWrite, true);
});

test("view routing: guest=landing, signed-in=dashboard, expired=locked", () => {
  const user = { id: "u1", email: "a@example.com" };
  const now = "2026-12-14T12:00:00.000Z";
  assert.strictEqual(U.viewForUser(null, null, now), "landing");
  assert.strictEqual(U.viewForUser(user, null, now), "dashboard");
  assert.strictEqual(U.viewForUser(user,
    { plan: "trial", plan_status: "trialing", trial_ends_at: "2026-12-28T12:00:00.000Z" }, now),
    "dashboard");
  assert.strictEqual(U.viewForUser(user,
    { plan: "personal", plan_status: "active", trial_ends_at: "2026-01-01T00:00:00.000Z" }, now),
    "dashboard");
  assert.strictEqual(U.viewForUser(user,
    { is_admin: true, plan: "free" }, now), "dashboard");
  assert.strictEqual(U.viewForUser(user,
    { plan: "trial", plan_status: "trialing", trial_ends_at: "2026-12-01T12:00:00.000Z" }, now),
    "locked");
});

console.log("\n" + passed + " tests passed" + (process.exitCode ? " (with failures)" : ""));
