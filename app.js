/*
 * Mindtrotter — local-first notes for Mem / Evernote refugees.
 *
 * Architecture (phase-2 ready, no rewrite needed):
 *   UI  ->  NoteStore interface  ->  IndexedDBNoteStore (v1, this file)
 *                               ->  SupabaseNoteStore (phase 2, same interface)
 * The UI never touches IndexedDB directly. Note model is sync-ready:
 * stable UUID ids, createdAt/updatedAt, soft-delete via deletedAt,
 * source: "mem" | "evernote" | "manual".
 * No secrets in static code, ever. Later: Supabase anon key + RLS is fine
 * in the frontend; Stripe/AI secrets belong in edge functions only.
 */
(function () {
  "use strict";

  /* ================= pure helpers (Node-testable) ================= */

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function decodeEntities(text) {
    return String(text || "")
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
      .replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(parseInt(d, 10)); })
      .replace(/&nbsp;/gi, " ").replace(/&quot;/gi, '"').replace(/&apos;/gi, "'")
      .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
  }

  function slugify(text) {
    var slug = String(text || "untitled").toLowerCase()
      .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
    return slug || "untitled";
  }

  function newId() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
    // UUIDv4-shaped fallback (ids must be uuids for the sync backend).
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function toIso(value, fallback) {
    if (!value) return fallback || new Date().toISOString();
    var d = value instanceof Date ? value : new Date(value);
    return isNaN(d.getTime()) ? (fallback || new Date().toISOString()) : d.toISOString();
  }

  function uniqueStrings(list) {
    var seen = {}, out = [];
    (list || []).forEach(function (item) {
      var v = String(item || "").trim();
      if (v && !seen[v.toLowerCase()]) { seen[v.toLowerCase()] = true; out.push(v); }
    });
    return out;
  }

  /* ---------- markdown rendering (escape first, always) ---------- */
  function renderInline(text) {
    var out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+|mailto:[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return out;
  }

  function renderMarkdown(markdown) {
    var lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    var html = [], inCode = false, codeBuf = [], listType = null, quoteBuf = [];
    function closeList() { if (listType) { html.push("</" + listType + ">"); listType = null; } }
    function flushQuote() {
      if (quoteBuf.length) {
        html.push("<blockquote>" + quoteBuf.map(function (l) { return "<p>" + renderInline(l) + "</p>"; }).join("") + "</blockquote>");
        quoteBuf = [];
      }
    }
    lines.forEach(function (line) {
      if (/^```/.test(line.trim())) {
        if (inCode) { html.push("<pre><code>" + escapeHtml(codeBuf.join("\n")) + "</code></pre>"); codeBuf = []; inCode = false; }
        else { closeList(); flushQuote(); inCode = true; }
        return;
      }
      if (inCode) { codeBuf.push(line); return; }
      var heading = line.match(/^(#{1,6})\s+(.*)$/);
      var ul = line.match(/^\s*[-*+]\s+(.*)$/);
      var ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
      var quote = line.match(/^>\s?(.*)$/);
      if (heading) {
        closeList(); flushQuote();
        var level = Math.min(heading[1].length + 1, 6);
        html.push("<h" + level + ">" + renderInline(heading[2]) + "</h" + level + ">");
      } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        closeList(); flushQuote(); html.push("<hr>");
      } else if (ul || ol) {
        flushQuote();
        var type = ul ? "ul" : "ol";
        if (listType !== type) { closeList(); html.push("<" + type + ">"); listType = type; }
        html.push("<li>" + renderInline((ul || ol)[1]) + "</li>");
      } else if (quote) {
        closeList(); quoteBuf.push(quote[1]);
      } else if (!line.trim()) {
        closeList(); flushQuote();
      } else {
        closeList(); flushQuote();
        html.push("<p>" + renderInline(line) + "</p>");
      }
    });
    if (inCode) html.push("<pre><code>" + escapeHtml(codeBuf.join("\n")) + "</code></pre>");
    closeList(); flushQuote();
    return html.join("\n");
  }

  /* ---------- frontmatter (defensive: Mem format is undocumented) ---------- */
  function parseScalar(raw) {
    var v = String(raw || "").trim();
    if ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'")) {
      try { return v[0] === '"' ? JSON.parse(v) : v.slice(1, -1).replace(/''/g, "'"); }
      catch (e) { return v.slice(1, -1); }
    }
    if (v[0] === "[" && v[v.length - 1] === "]") {
      var inner = v.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map(function (part) { return parseScalar(part); });
    }
    if (/^(true|false)$/i.test(v)) return /^true$/i.test(v);
    return v;
  }

  function parseFrontmatter(text) {
    var source = String(text || "").replace(/^\uFEFF/, "");
    var match = source.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/);
    if (!match) return { data: {}, body: source };
    var data = {}, currentKey = null;
    match[1].split(/\r?\n/).forEach(function (line) {
      var item = line.match(/^\s*-\s+(.*)$/);
      if (item && currentKey) {
        if (!Array.isArray(data[currentKey])) data[currentKey] = data[currentKey] ? [data[currentKey]] : [];
        data[currentKey].push(parseScalar(item[1]));
        return;
      }
      var pair = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (pair) {
        currentKey = pair[1];
        data[currentKey] = pair[2].trim() === "" ? [] : parseScalar(pair[2]);
      }
    });
    Object.keys(data).forEach(function (k) {
      if (Array.isArray(data[k]) && data[k].length === 0) data[k] = "";
    });
    return { data: data, body: source.slice(match[0].length) };
  }

  function extractHashtags(body) {
    var tags = [], re = /(?:^|\s)#([A-Za-z][A-Za-z0-9_/-]*)/g, m;
    while ((m = re.exec(String(body || "")))) tags.push(m[1]);
    return uniqueStrings(tags);
  }

  function asArray(value) {
    if (Array.isArray(value)) return value.map(String);
    if (value == null || value === "") return [];
    return String(value).split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  }

  function normalizeNote(raw) {
    raw = raw || {};
    var collections = uniqueStrings(
      asArray(raw.collections).concat(raw.collection ? [raw.collection] : []));
    var now = new Date().toISOString();
    return {
      id: raw.id || newId(),
      title: String(raw.title || "Untitled").trim() || "Untitled",
      body: String(raw.body || ""),
      tags: uniqueStrings(asArray(raw.tags)),
      collections: collections,
      collection: collections[0] || "",
      createdAt: toIso(raw.createdAt, now),
      updatedAt: toIso(raw.updatedAt, raw.createdAt ? toIso(raw.createdAt, now) : now),
      pinned: !!raw.pinned,
      archived: !!raw.archived,
      deletedAt: raw.deletedAt || null,
      source: ["mem", "evernote", "manual"].indexOf(raw.source) >= 0 ? raw.source : "manual",
      sourceId: raw.sourceId ? String(raw.sourceId).slice(0, 500) : null,
      author: raw.author ? String(raw.author) : "",
      attachmentIds: Array.isArray(raw.attachmentIds) ? raw.attachmentIds.slice() : []
    };
  }

  function noteFromMarkdownFile(path, text, fallbackDate, source) {
    var parsed = parseFrontmatter(text);
    var data = parsed.data, body = parsed.body.replace(/^\n+/, "");
    var fileName = String(path || "").split("/").pop() || "untitled.md";
    var baseTitle = fileName.replace(/\.(md|markdown|txt)$/i, "").replace(/[-_]+/g, " ").trim();
    var heading = body.match(/^#\s+(.+)$/m);
    var title = data.title || (heading ? heading[1].trim() : baseTitle) || "Untitled";
    if (heading && !data.title && heading[1].trim() === title) {
      body = body.replace(/^#\s+.+\n?/m, "").replace(/^\n+/, "");
    }
    var parts = String(path || "").split("/").filter(Boolean);
    parts.pop();
    if (parts[0] && /^(notes?|export)$/i.test(parts[0])) parts.shift();
    var folderCollection = parts.join("/");
    var collections = uniqueStrings(
      asArray(data.collections).concat(asArray(data.collection))
        .concat(folderCollection ? [folderCollection] : []));
    var tags = uniqueStrings(asArray(data.tags).concat(asArray(data.tag)));
    if (!tags.length) tags = extractHashtags(body);
    var created = data.createdAt || data.created || data.date || data.created_at;
    var updated = data.updatedAt || data.updated || data.modified || data.updated_at || created;
    return normalizeNote({
      title: title, body: body, tags: tags, collections: collections,
      createdAt: created ? toIso(created, fallbackDate) : fallbackDate,
      updatedAt: updated ? toIso(updated, fallbackDate) : fallbackDate,
      pinned: data.pinned === true, archived: data.archived === true,
      source: source || "mem", author: data.author || "",
      sourceId: data.sourceId || (source === "mem"
        ? "mem:" + contentHash(title + "\n" + body) : null)
    });
  }

  /* Mem collections/ index files: map note references -> collection name.
     Format is undocumented, so parse defensively: markdown links,
     [[wikilinks]], and plain filename/title lines. */
  function parseCollectionIndex(path, text) {
    var parsed = parseFrontmatter(text);
    var fileName = String(path || "").split("/").pop() || "";
    var name = parsed.data.title || parsed.data.name ||
      fileName.replace(/\.(md|markdown|txt)$/i, "").replace(/[-_]+/g, " ").trim();
    var refs = [], body = parsed.body, m;
    var linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
    while ((m = linkRe.exec(body))) refs.push(decodeURIComponent(m[1].split("#")[0]));
    var wikiRe = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;
    while ((m = wikiRe.exec(body))) refs.push(m[1]);
    asArray(parsed.data.notes).concat(asArray(parsed.data.members)).forEach(function (r) { refs.push(r); });
    body.split(/\r?\n/).forEach(function (line) {
      var t = line.replace(/^\s*[-*+]\s+/, "").trim();
      if (/\.md$/i.test(t)) refs.push(t);
    });
    var keys = uniqueStrings(refs.map(function (ref) {
      var base = String(ref).split("/").pop().replace(/\.(md|markdown)$/i, "");
      return base.toLowerCase();
    }).concat(refs.map(function (ref) { return String(ref).toLowerCase(); })));
    return { name: name, keys: keys };
  }

  function serializeNoteMarkdown(note) {
    var n = normalizeNote(note);
    function q(v) { return JSON.stringify(String(v)); }
    var lines = ["---",
      "title: " + q(n.title),
      "tags: [" + n.tags.map(q).join(", ") + "]",
      "collections: [" + n.collections.map(q).join(", ") + "]",
      "createdAt: " + q(n.createdAt),
      "updatedAt: " + q(n.updatedAt),
      "pinned: " + n.pinned,
      "archived: " + n.archived,
      "source: " + q(n.source)];
    if (n.sourceId) lines.push("sourceId: " + q(n.sourceId));
    if (n.author) lines.push("author: " + q(n.author));
    lines.push("---", "", n.body.replace(/\s+$/, ""), "");
    return lines.join("\n");
  }

  /* ---------- Evernote ENEX ---------- */
  function parseEvernoteDate(value) {
    var m = String(value || "").match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
    if (!m) return null;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])).toISOString();
  }

  function enNoteToMarkdown(xhtml) {
    var s = String(xhtml || "");
    s = s.replace(/<\?xml[\s\S]*?\?>/g, "").replace(/<!DOCTYPE[\s\S]*?>/g, "");
    s = s.replace(/<en-crypt[\s\S]*?<\/en-crypt>/gi,
      "\n\n[Encrypted section — decrypt it in Evernote and re-export to bring this text across.]\n\n");
    s = s.replace(/<en-media[^>]*>/gi, "\n\n[Attachment — see Files below.]\n\n");
    s = s.replace(/<en-todo[^>]*checked="true"[^>]*\/?>/gi, "[x] ");
    s = s.replace(/<en-todo[^>]*\/?>/gi, "[ ] ");
    s = s.replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, function (_, href, text) {
      var label = decodeEntities(text.replace(/<[^>]+>/g, "")).trim();
      return label ? "[" + label + "](" + decodeEntities(href) + ")" : decodeEntities(href);
    });
    s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, function (_, level, text) {
      return "\n\n" + "#".repeat(+level) + " " + text.replace(/<[^>]+>/g, "").trim() + "\n\n";
    });
    s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, function (_, text) {
      return "\n- " + text.replace(/<\/?(div|p)[^>]*>/gi, " ").replace(/<[^>]+>/g, "").trim();
    });
    s = s.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, "**$2**");
    s = s.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, "*$2*");
    s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`");
    s = s.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, function (_, text) {
      return "\n\n> " + text.replace(/<\/?(div|p)[^>]*>/gi, "\n> ").replace(/<[^>]+>/g, "").trim() + "\n\n";
    });
    s = s.replace(/<hr[^>]*\/?>/gi, "\n\n---\n\n");
    s = s.replace(/<br[^>]*\/?>/gi, "\n");
    s = s.replace(/<\/(div|p|tr|table|ul|ol|en-note)>/gi, "\n\n");
    s = s.replace(/<td[^>]*>/gi, " | ");
    s = s.replace(/<[^>]+>/g, "");
    s = decodeEntities(s);
    return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  function xmlTag(block, tag) {
    var m = String(block).match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"));
    if (!m) return "";
    var inner = m[1].trim();
    var cdata = inner.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
    return cdata ? cdata[1] : decodeEntities(inner);
  }

  function parseEnex(xml, fileName) {
    var collection = String(fileName || "Evernote import")
      .split("/").pop().replace(/\.enex$/i, "").trim() || "Evernote import";
    var notes = [], encryptedCount = 0;
    var noteBlocks = String(xml || "").match(/<note(?:\s[^>]*)?>[\s\S]*?<\/note>/gi) || [];
    noteBlocks.forEach(function (block) {
      var content = xmlTag(block, "content");
      var encrypted = /<en-crypt[\s>]/i.test(content);
      if (encrypted) encryptedCount++;
      var tags = [];
      var tagRe = /<tag>([\s\S]*?)<\/tag>/gi, tm;
      while ((tm = tagRe.exec(block))) tags.push(decodeEntities(tm[1]).trim());
      var resources = [];
      var resBlocks = block.match(/<resource(?:\s[^>]*)?>[\s\S]*?<\/resource>/gi) || [];
      resBlocks.forEach(function (res, i) {
        var mime = xmlTag(res, "mime") || "application/octet-stream";
        var name = xmlTag(res, "file-name") ||
          ("attachment-" + (i + 1) + "." + (mime.split("/")[1] || "bin").replace(/[^a-z0-9]/gi, ""));
        var data = xmlTag(res, "data").replace(/\s+/g, "");
        if (data) resources.push({ name: name, mime: mime, base64: data });
      });
      var created = parseEvernoteDate(xmlTag(block, "created"));
      var updated = parseEvernoteDate(xmlTag(block, "updated")) || created;
      var note = normalizeNote({
        title: xmlTag(block, "title") || "Untitled",
        body: enNoteToMarkdown(content),
        tags: tags, collections: [collection],
        createdAt: created || undefined, updatedAt: updated || undefined,
        source: "evernote", author: xmlTag(block, "author"),
        sourceId: collection + "|" + (xmlTag(block, "title") || "") + "|" + (created || "")
      });
      note.resources = resources;
      note.encrypted = encrypted;
      notes.push(note);
    });
    return { notes: notes, encryptedCount: encryptedCount, collection: collection };
  }

  /* ---------- search / export planning ---------- */
  function searchNotes(notes, query) {
    var terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    var live = (notes || []).filter(function (n) { return !n.deletedAt; });
    if (!terms.length) return live.map(function (n) { return { note: n, score: 0 }; });
    var results = [];
    live.forEach(function (note) {
      var title = note.title.toLowerCase(), body = note.body.toLowerCase();
      var tags = note.tags.join(" ").toLowerCase();
      var collections = note.collections.join(" ").toLowerCase();
      var score = 0, matched = true;
      terms.forEach(function (term) {
        var s = 0;
        if (title.indexOf(term) >= 0) s += 8;
        if (tags.indexOf(term) >= 0) s += 5;
        if (collections.indexOf(term) >= 0) s += 3;
        if (body.indexOf(term) >= 0) s += 2;
        if (!s) matched = false;
        score += s;
      });
      if (matched) results.push({ note: note, score: score });
    });
    return results.sort(function (a, b) { return b.score - a.score; });
  }

  function planExport(notes, attachments) {
    var used = {}, entries = [];
    (notes || []).filter(function (n) { return !n.deletedAt; }).forEach(function (note) {
      var folder = note.collections[0]
        ? note.collections[0].split("/").map(slugify).join("/") + "/" : "";
      var base = folder + slugify(note.title), path = base + ".md", i = 2;
      while (used[path]) { path = base + "-" + i + ".md"; i++; }
      used[path] = true;
      entries.push({ path: path, content: serializeNoteMarkdown(note), noteId: note.id });
    });
    var usedFiles = {};
    (attachments || []).forEach(function (att) {
      var name = String(att.name || "attachment").split("/").pop();
      var path = "attachments/" + name, i = 2;
      while (usedFiles[path]) {
        path = "attachments/" + name.replace(/(\.[^.]+)?$/, "-" + i + "$1"); i++;
      }
      usedFiles[path] = true;
      entries.push({ path: path, attachmentId: att.id });
    });
    return entries;
  }

  function contentHash(text) {
    var h1 = 0x811c9dc5, h2 = 0x01000193, str = String(text || "");
    for (var i = 0; i < str.length; i++) {
      h1 = Math.imul(h1 ^ str.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 + str.charCodeAt(i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  function dedupeKey(note) {
    // Content-keyed, not date-keyed: a re-exported ZIP (new entry dates)
    // still dedupes against the first import.
    return note.title.toLowerCase() + "|" + contentHash(note.title + "\n" + note.body);
  }

  /* ---------- trial / plan / admin (pure) ---------- */
  var PAID_PLANS = ["personal", "pro", "founding", "migration"];
  function isAdminProfile(profile) {
    return !!(profile && profile.is_admin === true);
  }
  function trialState(profile, now) {
    var at = now ? new Date(now).getTime() : Date.now();
    if (!profile) {
      // Guest: DEMO ONLY (James, Dec 13). Sample notes, click-through,
      // nothing saves/imports/exports until signup starts the trial.
      return { status: "guest", demo: true, locked: false, canAccess: false,
               canWrite: false, canImport: false, canExport: false,
               daysRemaining: null, trialEndsAt: null };
    }
    if (isAdminProfile(profile)) {
      return { status: "admin", demo: false, locked: false, canAccess: true,
               canWrite: true, canImport: true, canExport: true, daysRemaining: null,
               trialEndsAt: profile.trial_ends_at || null };
    }
    var plan = String(profile.plan || "free").toLowerCase();
    var planStatus = String(profile.plan_status || "").toLowerCase();
    if (PAID_PLANS.indexOf(plan) >= 0 &&
        planStatus !== "canceled" && planStatus !== "expired") {
      return { status: "paid", demo: false, locked: false, canAccess: true,
               canWrite: true, canImport: true, canExport: true, daysRemaining: null,
               trialEndsAt: profile.trial_ends_at || null };
    }
    if (!profile.trial_ends_at) {
      // Signed in but no trial stamp (backend migration not applied yet).
      return { status: "trial", demo: false, locked: false, canAccess: true,
               canWrite: true, canImport: true, canExport: true,
               daysRemaining: null, trialEndsAt: null };
    }
    var ends = new Date(profile.trial_ends_at).getTime();
    if (isNaN(ends)) {
      return { status: "trial", demo: false, locked: false, canAccess: true,
               canWrite: true, canImport: true, canExport: true,
               daysRemaining: null, trialEndsAt: null };
    }
    if (ends > at) {
      return { status: "trial", demo: false, locked: false, canAccess: true,
               canWrite: true, canImport: true, canExport: true,
               daysRemaining: Math.max(1, Math.ceil((ends - at) / 86400000)),
               trialEndsAt: profile.trial_ends_at };
    }
    // Trial ended, no upgrade: LOCKED OUT (James, Dec 13). No reading,
    // no export — upgrade is the only door back in. Data is retained.
    return { status: "expired", demo: false, locked: true, canAccess: false,
             canWrite: false, canImport: false, canExport: false, daysRemaining: 0,
             trialEndsAt: profile.trial_ends_at };
  }
  function canWrite(profile, now) { return trialState(profile, now).canWrite; }
  /* View routing (James, Dec 14): logged out = landing page;
   * logged in = app dashboard as its own screen; expired trial =
   * standalone lock screen. Never the landing page while signed in. */
  function viewForUser(user, profile, now) {
    if (!user) return "landing";
    if (!profile) return "dashboard"; // profile loading: don't flash landing
    return trialState(profile, now).locked ? "locked" : "dashboard";
  }

  var Pure = {
    escapeHtml: escapeHtml, decodeEntities: decodeEntities, slugify: slugify,
    renderMarkdown: renderMarkdown, parseFrontmatter: parseFrontmatter,
    extractHashtags: extractHashtags, normalizeNote: normalizeNote,
    noteFromMarkdownFile: noteFromMarkdownFile,
    parseCollectionIndex: parseCollectionIndex,
    serializeNoteMarkdown: serializeNoteMarkdown,
    parseEvernoteDate: parseEvernoteDate, enNoteToMarkdown: enNoteToMarkdown,
    parseEnex: parseEnex, searchNotes: searchNotes, planExport: planExport,
    dedupeKey: dedupeKey, contentHash: contentHash,
    trialState: trialState, canWrite: canWrite, isAdminProfile: isAdminProfile,
    viewForUser: viewForUser
  };
  if (typeof module !== "undefined" && module.exports) module.exports = Pure;
  if (typeof document === "undefined") return;

  /* ================= NoteStore interface =================
   * Implementations must provide (all Promise-based):
   *   listNotes() listAttachments()
   *   putNote(note) putNotes(notes) removeNote(id)        // hard remove (trash purge)
   *   putAttachment(att) removeAttachment(id)
   * Soft-delete is a note field (deletedAt) handled above the store.
   * Phase 2: SupabaseNoteStore implements the same surface; UI unchanged.
   */
  function IndexedDBNoteStore(dbName) { this.dbName = dbName || "uncounted"; this.db = null; }
  IndexedDBNoteStore.prototype.open = function () {
    var self = this;
    if (this.db) return Promise.resolve(this.db);
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(self.dbName, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains("notes")) db.createObjectStore("notes", { keyPath: "id" });
        if (!db.objectStoreNames.contains("attachments")) {
          var store = db.createObjectStore("attachments", { keyPath: "id" });
          store.createIndex("noteId", "noteId", { unique: false });
        }
      };
      req.onsuccess = function () { self.db = req.result; resolve(self.db); };
      req.onerror = function () { reject(req.error); };
    });
  };
  IndexedDBNoteStore.prototype.tx = function (storeName, mode, work) {
    return this.open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(storeName, mode);
        var request = work(tx.objectStore(storeName));
        tx.oncomplete = function () { resolve(request && request.result); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  };
  IndexedDBNoteStore.prototype.listNotes = function () {
    return this.tx("notes", "readonly", function (s) { return s.getAll(); })
      .then(function (rows) { return (rows || []).map(normalizeNote); });
  };
  IndexedDBNoteStore.prototype.listAttachments = function () {
    return this.tx("attachments", "readonly", function (s) { return s.getAll(); })
      .then(function (rows) { return rows || []; });
  };
  IndexedDBNoteStore.prototype.putNote = function (note) {
    var clean = normalizeNote(note);
    return this.tx("notes", "readwrite", function (s) { return s.put(clean); })
      .then(function () { return clean; });
  };
  IndexedDBNoteStore.prototype.putNotes = function (notes) {
    var self = this;
    return this.open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction("notes", "readwrite"), store = tx.objectStore("notes");
        notes.forEach(function (n) { store.put(normalizeNote(n)); });
        tx.oncomplete = function () { resolve(notes.length); };
        tx.onerror = function () { reject(tx.error); };
      });
    }).then(function (count) { return count; });
  };
  IndexedDBNoteStore.prototype.removeNote = function (id) {
    return this.tx("notes", "readwrite", function (s) { return s.delete(id); });
  };
  IndexedDBNoteStore.prototype.putAttachment = function (att) {
    return this.tx("attachments", "readwrite", function (s) { return s.put(att); })
      .then(function () { return att; });
  };
  IndexedDBNoteStore.prototype.removeAttachment = function (id) {
    return this.tx("attachments", "readwrite", function (s) { return s.delete(id); });
  };


  /* ---------- sync: LocalStore (IndexedDB) + SupabaseStore ----------
   * Guest / unconfigured / backend down: local only, never hard-fail.
   * Signed in: Supabase is source of truth, IndexedDB is the cache.
   * Writes land locally first, then push; failures queue in localStorage
   * and retry on reconnect/sign-in. Last-write-wins on client updated_at.
   * Soft-delete tombstones propagate like any other edit. */
  var localStore = new IndexedDBNoteStore("uncounted");
  var backend = { client: null, user: null, profile: null, configured: false, collectionIds: {} };
  (function initBackend() {
    var cfg = window.UNCOUNTED_CONFIG || {};
    if (cfg.supabaseUrl && cfg.supabaseAnonKey &&
        typeof window.supabase !== "undefined" && window.supabase.createClient) {
      try {
        backend.client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
        backend.configured = true;
      } catch (e) { backend.client = null; backend.configured = false; }
    }
  })();

  function queueKey(kind) { return "uncounted-dirty-" + kind; }
  function queueIds(kind) {
    try { return JSON.parse(window.localStorage.getItem(queueKey(kind)) || "[]"); }
    catch (e) { return []; }
  }
  function queueAdd(kind, id) {
    var ids = queueIds(kind);
    if (ids.indexOf(id) < 0) ids.push(id);
    window.localStorage.setItem(queueKey(kind), JSON.stringify(ids));
  }
  function queueRemove(kind, id) {
    window.localStorage.setItem(queueKey(kind),
      JSON.stringify(queueIds(kind).filter(function (x) { return x !== id; })));
  }

  function ensureCollectionId(name) {
    if (backend.collectionIds[name]) return Promise.resolve(backend.collectionIds[name]);
    var sb = backend.client, user = backend.user;
    var parentName = name.indexOf("/") > 0 ? name.split("/")[0] : null;
    var parentPromise = parentName && parentName !== name
      ? ensureCollectionId(parentName) : Promise.resolve(null);
    return parentPromise.then(function (parentId) {
      return sb.from("collections").select("id").eq("user_id", user.id)
        .eq("name", name).limit(1);
    }).then(function (res) {
      if (res.error) throw res.error;
      if (res.data && res.data[0]) {
        backend.collectionIds[name] = res.data[0].id;
        return res.data[0].id;
      }
      var parentId = parentName ? backend.collectionIds[parentName] : null;
      return sb.from("collections").insert({
        user_id: user.id, name: name, kind: "collection", parent_id: parentId
      }).select("id").single().then(function (ins) {
        if (ins.error) throw ins.error;
        backend.collectionIds[name] = ins.data.id;
        return ins.data.id;
      });
    });
  }

  function pushNote(note) {
    if (!backend.client || !backend.user) return Promise.resolve(false);
    var sb = backend.client, user = backend.user;
    var collectionPromises = note.collections.map(ensureCollectionId);
    return Promise.all(collectionPromises).then(function (collectionIds) {
      var row = {
        id: note.id, user_id: user.id, title: note.title, body_md: note.body,
        collection_id: collectionIds[0] || null, tags: note.tags,
        source: note.source, source_id: note.sourceId || null,
        pinned: note.pinned, archived: note.archived,
        created_at: note.createdAt, updated_at: note.updatedAt,
        deleted_at: note.deletedAt || null
      };
      var upsert = note.sourceId
        ? sb.from("notes").upsert(row, { onConflict: "user_id,source,source_id" })
        : sb.from("notes").upsert(row);
      return upsert.then(function (res) {
        if (res.error) throw res.error;
        return sb.from("note_collections").delete()
          .eq("note_id", note.id).eq("user_id", user.id);
      }).then(function (res) {
        if (res.error) throw res.error;
        if (!collectionIds.length) return null;
        return sb.from("note_collections").insert(collectionIds.map(function (cid) {
          return { note_id: note.id, collection_id: cid, user_id: user.id };
        }));
      }).then(function (res) {
        if (res && res.error) throw res.error;
        queueRemove("notes", note.id);
        return true;
      });
    });
  }

  function pushAttachment(att) {
    if (!backend.client || !backend.user || !att.blob) return Promise.resolve(false);
    var sb = backend.client, user = backend.user;
    var path = user.id + "/" + att.id + "/" + att.name;
    return sb.storage.from("attachments").upload(path, att.blob, { upsert: true })
      .then(function (res) {
        if (res.error) throw res.error;
        return sb.from("attachments").upsert({
          id: att.id, user_id: user.id, note_id: att.noteId || null,
          filename: att.name, mime: att.type || null,
          size: att.size || null, storage_path: path
        });
      }).then(function (res) {
        if (res.error) throw res.error;
        att.storagePath = path;
        queueRemove("attachments", att.id);
        return localStore.putAttachment(att).then(function () { return true; });
      });
  }

  function flushQueue() {
    if (!backend.client || !backend.user) return Promise.resolve();
    return Promise.all([localStore.listNotes(), localStore.listAttachments()])
      .then(function (rows) {
        var chain = Promise.resolve();
        queueIds("notes").forEach(function (id) {
          var note = rows[0].filter(function (n) { return n.id === id; })[0];
          if (note) chain = chain.then(function () {
            return pushNote(note).catch(function () { /* stays queued */ });
          });
          else queueRemove("notes", id);
        });
        queueIds("attachments").forEach(function (id) {
          var att = rows[1].filter(function (a) { return a.id === id; })[0];
          if (att) chain = chain.then(function () {
            return pushAttachment(att).catch(function () { /* stays queued */ });
          });
          else queueRemove("attachments", id);
        });
        return chain;
      }).catch(function () { /* backend down: local mode carries on */ });
  }

  function pullAndMerge() {
    if (!backend.client || !backend.user) return Promise.resolve({ remote: 0 });
    var sb = backend.client, user = backend.user;
    return Promise.all([
      sb.from("collections").select("id,name").eq("user_id", user.id),
      sb.from("notes").select("*").eq("user_id", user.id),
      sb.from("note_collections").select("note_id,collection_id").eq("user_id", user.id),
      sb.from("attachments").select("*").eq("user_id", user.id)
    ]).then(function (results) {
      results.forEach(function (r) { if (r.error) throw r.error; });
      var collectionNames = {};
      results[0].data.forEach(function (c) {
        collectionNames[c.id] = c.name;
        backend.collectionIds[c.name] = c.id;
      });
      var memberships = {};
      results[2].data.forEach(function (m) {
        (memberships[m.note_id] = memberships[m.note_id] || []).push(collectionNames[m.collection_id]);
      });
      var remoteNotes = results[1].data.map(function (row) {
        var collections = uniqueStrings(
          (row.collection_id ? [collectionNames[row.collection_id]] : [])
            .concat(memberships[row.id] || []));
        return normalizeNote({
          id: row.id, title: row.title, body: row.body_md, tags: row.tags || [],
          collections: collections, createdAt: row.created_at,
          updatedAt: row.updated_at, pinned: row.pinned, archived: row.archived,
          deletedAt: row.deleted_at, source: row.source, sourceId: row.source_id
        });
      });
      return localStore.listNotes().then(function (localNotes) {
        var byId = {}, bySource = {};
        localNotes.forEach(function (n) {
          byId[n.id] = n;
          if (n.sourceId) bySource[n.source + "|" + n.sourceId] = n;
        });
        var chain = Promise.resolve();
        remoteNotes.forEach(function (remote) {
          var local = byId[remote.id] ||
            (remote.sourceId ? bySource[remote.source + "|" + remote.sourceId] : null);
          if (!local) {
            chain = chain.then(function () { return localStore.putNote(remote); });
          } else if (remote.updatedAt > local.updatedAt) {
            chain = chain.then(function () {
              var merged = Object.assign({}, remote, { attachmentIds: local.attachmentIds });
              return localStore.putNote(merged).then(function () {
                if (local.id !== remote.id) return localStore.removeNote(local.id);
              });
            });
          } else if (local.updatedAt > remote.updatedAt) {
            queueAdd("notes", local.id);
          }
        });
        return chain.then(function () {
          return mergeRemoteAttachments(results[3].data);
        }).then(function () { return { remote: remoteNotes.length }; });
      });
    });
  }

  function mergeRemoteAttachments(remoteAtts) {
    return localStore.listAttachments().then(function (localAtts) {
      var have = {};
      localAtts.forEach(function (a) { have[a.id] = a; });
      var chain = Promise.resolve();
      remoteAtts.forEach(function (row) {
        if (have[row.id] && have[row.id].blob) return;
        chain = chain.then(function () {
          return backend.client.storage.from("attachments")
            .createSignedUrl(row.storage_path, 3600)
            .then(function (res) {
              if (res.error || !res.data) throw res.error || new Error("no signed url");
              return fetch(res.data.signedUrl);
            })
            .then(function (resp) { return resp.blob(); })
            .then(function (blob) {
              return localStore.putAttachment({
                id: row.id, noteId: row.note_id, name: row.filename,
                type: row.mime, size: row.size, blob: blob,
                storagePath: row.storage_path
              });
            })
            .catch(function () {
              // Metadata-only placeholder; download link resolves via signed URL.
              return localStore.putAttachment({
                id: row.id, noteId: row.note_id, name: row.filename,
                type: row.mime, size: row.size, blob: null,
                storagePath: row.storage_path
              });
            });
        });
      });
      return chain;
    });
  }

  /* Store facade used by the UI. */
  var store = {
    listNotes: function () { return localStore.listNotes(); },
    listAttachments: function () { return localStore.listAttachments(); },
    putNote: function (note) {
      return localStore.putNote(note).then(function (saved) {
        if (backend.user) {
          queueAdd("notes", saved.id);
          pushNote(saved).catch(function () { /* queued for reconnect */ });
        }
        return saved;
      });
    },
    putNotes: function (notes) {
      return localStore.putNotes(notes).then(function (count) {
        if (backend.user) {
          notes.forEach(function (n) { queueAdd("notes", n.id); });
          flushQueue();
        }
        return count;
      });
    },
    removeNote: function (id) {
      return localStore.removeNote(id).then(function () {
        queueRemove("notes", id);
        if (backend.client && backend.user) {
          return backend.client.from("notes").delete()
            .eq("id", id).eq("user_id", backend.user.id)
            .then(function () {}, function () {});
        }
      });
    },
    putAttachment: function (att) {
      return localStore.putAttachment(att).then(function (saved) {
        if (backend.user) {
          queueAdd("attachments", saved.id);
          pushAttachment(saved).catch(function () { /* queued */ });
        }
        return saved;
      });
    },
    removeAttachment: function (id) {
      return localStore.removeAttachment(id).then(function () {
        queueRemove("attachments", id);
        if (backend.client && backend.user) {
          return backend.client.from("attachments").delete()
            .eq("id", id).eq("user_id", backend.user.id)
            .then(function () {}, function () {});
        }
      });
    }
  };


  /* Funnel gate (James, Dec 13): guests get a click-through DEMO only;
   * signup (no card) starts the 14-day trial with full access incl.
   * import; trial end without upgrade = LOCKED OUT (no read/export),
   * data retained, upgrade restores access. Paid/admin always in.
   * Client enforcement for now; RLS-level gate is the pre-charging
   * follow-up noted in migration 0002. */
  function accessState() {
    if (!backend.user) return trialState(null); // guest = demo
    if (!backend.profile) {
      // Signed in, profile not loaded / pre-migration: treat as trial
      // rather than locking a paying/admin user out on a fetch error.
      return { status: "trial", demo: false, locked: false, canAccess: true,
               canWrite: true, canImport: true, canExport: true,
               daysRemaining: null, trialEndsAt: null };
    }
    return trialState(backend.profile);
  }
  function promptSignup(action) {
    /* Distinct login screen step: landing -> login -> dashboard. */
    if (window.__mtShowLogin) window.__mtShowLogin("signup");
    setStatus("That's the demo — sample notes only, nothing saves here. " +
      "Start your free 14-day trial (no card) to " +
      (action || "use Mindtrotter for real") + ".", true);
    var authStatus = document.getElementById("auth-status");
    if (authStatus) authStatus.textContent =
      "Create your account to start the free 14-day trial — no card required.";
    var email = document.getElementById("auth-email");
    if (email) setTimeout(function () { email.focus(); }, 150);
  }
  function guardWrite(action) {
    var a = accessState();
    if (a.canWrite) return true;
    if (a.demo) { promptSignup(action); return false; }
    setStatus("Your 14-day trial has ended and your library is locked. " +
      "Your notes are kept safe — upgrade to get back in.", true);
    window.scrollTo({ top: 0, behavior: "smooth" });
    return false;
  }
  function demoNotes() {
    var now = Date.now();
    return [
      { id: "demo-1", title: "Welcome to the Mindtrotter demo", collections: ["Getting started"], tags: ["demo"], pinned: true,
        body: "This is a **click-through demo** with sample notes — look around, search, open notes. Nothing here saves.\n\nStart your free 14-day trial (no card) and this becomes your real library: import your **Mem ZIP** or **Evernote ENEX** and see your whole life already there.",
        createdAt: new Date(now - 86400000 * 2).toISOString() },
      { id: "demo-2", title: "Moving from Mem checklist", collections: ["Migration"], tags: ["mem", "checklist"],
        body: "1. Mem \u2192 Settings \u2192 Exports \u2192 Start new export\n2. My Computer, download the ZIP\n3. Start your Mindtrotter trial and drop the ZIP in\n4. Notes, collections, tags, and dates come across\n\nMem notes go read-only December 18, 2026.",
        createdAt: new Date(now - 86400000).toISOString() },
      { id: "demo-3", title: "Leaving Evernote checklist", collections: ["Migration"], tags: ["evernote", "checklist"],
        body: "1. Evernote **desktop** app (export doesn't exist on Web/phone)\n2. Right-click each notebook \u2192 Export\u2026 \u2192 ENEX\n3. Start your trial, drop every .enex file in at once\n\nPersonal is $7.99/mo \u2014 the price you remember, locked in. We will never raise your price on you.",
        createdAt: new Date(now - 3600000).toISOString() },
      { id: "demo-4", title: "Ideas while wandering", collections: ["Personal"], tags: ["ideas"],
        body: "Your mind roams. Your notes follow. No feed, no rot, no note counter \u2014 60 notes or 60,000, same price.",
        createdAt: new Date(now - 1800000).toISOString() }
    ].map(function (s) {
      return normalizeNote(Object.assign(s, { updatedAt: s.createdAt, source: "manual" }));
    });
  }
  function fetchProfile() {
    if (!backend.client || !backend.user) {
      backend.profile = null;
      return Promise.resolve(null);
    }
    return backend.client.from("profiles").select("*")
      .eq("id", backend.user.id).single()
      .then(function (res) {
        // Pre-migration backend or transient error: profile stays null,
        // trialState() treats that as writable — never hard-fail.
        backend.profile = (!res.error && res.data) ? res.data : null;
        return backend.profile;
      }).catch(function () { backend.profile = null; return null; });
  }

  /* ================= UI ================= */
  var state = {
    notes: [], attachments: [], selectedId: null, editingId: null,
    view: "stream", objectUrls: []
  };
  var $ = function (id) { return document.getElementById(id); };
  var els = {};
  ["search-input", "collection-filter", "tag-filter", "sort-select", "note-list",
   "note-count", "empty-state", "note-detail", "collection-list", "tag-list",
   "file-list", "status", "capture-form", "capture-input"].forEach(function (id) {
    els[id] = $(id);
  });

  function setStatus(message, isError) {
    els.status.textContent = message || "";
    els.status.classList.toggle("is-error", !!isError);
  }
  function liveNotes() { return state.notes.filter(function (n) { return !n.deletedAt; }); }
  function selectedNote() {
    return state.notes.filter(function (n) { return n.id === state.selectedId; })[0] || null;
  }
  function formatDate(iso) {
    var d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleDateString(undefined,
      { year: "numeric", month: "short", day: "numeric" });
  }
  function snippet(note) {
    return note.body.replace(/[#>*`\-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  }

  function refresh() {
    var access = accessState();
    if (access.demo || access.locked) {
      // Demo shows in-memory samples only; locked shows nothing.
      // Real local/account data is never rendered in either state.
      state.notes = access.demo ? demoNotes() : [];
      state.attachments = [];
      state.editingId = null;
      if (!selectedNote()) {
        var first = visibleNotes()[0];
        state.selectedId = first ? first.id : null;
      }
      render();
      return Promise.resolve();
    }
    return Promise.all([store.listNotes(), store.listAttachments()]).then(function (rows) {
      state.notes = rows[0]; state.attachments = rows[1];
      if (!selectedNote()) {
        var first = visibleNotes()[0];
        state.selectedId = first ? first.id : null;
      }
      render();
    });
  }

  function visibleNotes() {
    var query = els["search-input"].value.trim();
    var collection = els["collection-filter"].value;
    var tag = els["tag-filter"].value;
    var pool;
    if (state.view === "trash") pool = state.notes.filter(function (n) { return n.deletedAt; });
    else if (state.view === "archived") pool = liveNotes().filter(function (n) { return n.archived; });
    else if (state.view === "pinned") pool = liveNotes().filter(function (n) { return n.pinned && !n.archived; });
    else pool = liveNotes().filter(function (n) { return !n.archived; });

    var scored = query
      ? searchNotes(pool.map(function (n) {
          var copy = Object.assign({}, n); copy.deletedAt = null; return copy;
        }), query).map(function (r) {
          return pool.filter(function (n) { return n.id === r.note.id; })[0];
        }).filter(Boolean)
      : pool.slice();
    if (collection) scored = scored.filter(function (n) { return n.collections.indexOf(collection) >= 0; });
    if (tag) scored = scored.filter(function (n) { return n.tags.indexOf(tag) >= 0; });
    if (!query) {
      var sort = els["sort-select"].value;
      scored.sort(function (a, b) {
        if (state.view === "stream" && a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (sort === "title-asc") return a.title.localeCompare(b.title);
        if (sort === "updated-asc") return a.updatedAt.localeCompare(b.updatedAt);
        if (sort === "created-desc") return b.createdAt.localeCompare(a.createdAt);
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    }
    return scored;
  }

  function countsBy(values) {
    var counts = {};
    values.forEach(function (v) { counts[v] = (counts[v] || 0) + 1; });
    return Object.keys(counts).sort().map(function (k) { return [k, counts[k]]; });
  }

  function renderFilters() {
    var collections = countsBy([].concat.apply([], liveNotes().map(function (n) { return n.collections; })));
    var tags = countsBy([].concat.apply([], liveNotes().map(function (n) { return n.tags; })));
    function fill(select, pairs, allLabel) {
      var current = select.value;
      select.innerHTML = '<option value="">' + escapeHtml(allLabel) + "</option>" +
        pairs.map(function (pair) {
          return '<option value="' + escapeHtml(pair[0]) + '">' +
            escapeHtml(pair[0]) + " (" + pair[1] + ")</option>";
        }).join("");
      select.value = pairs.some(function (p) { return p[0] === current; }) ? current : "";
    }
    fill(els["collection-filter"], collections, "All notebooks");
    fill(els["tag-filter"], tags, "All tags");

    els["collection-list"].innerHTML = collections.length ? collections.map(function (pair) {
      var stack = pair[0].indexOf("/") > 0
        ? ' <span class="rail-count">stack: ' + escapeHtml(pair[0].split("/")[0]) + "</span>" : "";
      return '<li><button type="button" data-collection="' + escapeHtml(pair[0]) + '"' +
        (els["collection-filter"].value === pair[0] ? ' class="is-active"' : "") + ">" +
        "<span>" + escapeHtml(pair[0]) + stack + '</span><span class="rail-count">' + pair[1] + "</span></button></li>";
    }).join("") : '<li class="rail-empty">No notebooks yet — import or capture.</li>';

    els["tag-list"].innerHTML = tags.length ? tags.map(function (pair) {
      return '<li><button type="button" data-tag="' + escapeHtml(pair[0]) + '"' +
        (els["tag-filter"].value === pair[0] ? ' class="is-active"' : "") + ">" +
        "<span>#" + escapeHtml(pair[0]) + '</span><span class="rail-count">' + pair[1] + "</span></button></li>";
    }).join("") : '<li class="rail-empty">No tags yet.</li>';

    state.objectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    state.objectUrls = [];
    els["file-list"].innerHTML = state.attachments.length ? state.attachments.map(function (att) {
      var url = att.blob ? URL.createObjectURL(att.blob) : "#";
      if (att.blob) state.objectUrls.push(url);
      return '<li><a href="' + url + '" download="' + escapeHtml(att.name) + '"' +
        (att.blob ? "" : ' data-storage-path="' + escapeHtml(att.storagePath || "") + '"') + '><span>' +
        escapeHtml(att.name) + '</span><span class="rail-count">' +
        Math.max(1, Math.round((att.size || 0) / 1024)) + " KB</span></a></li>";
    }).join("") : '<li class="rail-empty">No files yet.</li>';
  }

  function renderList() {
    var notes = visibleNotes();
    var total = liveNotes().length;
    els["note-count"].textContent = notes.length + " shown · " + total +
      " in library · never counted against you";
    els["empty-state"].hidden = notes.length > 0;
    els["note-list"].innerHTML = notes.map(function (note) {
      return '<li><button type="button" class="note-item' +
        (note.id === state.selectedId ? " is-selected" : "") +
        '" data-note-id="' + note.id + '">' +
        '<p class="note-item-title">' + (note.pinned ? "📌 " : "") + escapeHtml(note.title) + "</p>" +
        '<p class="note-item-snippet">' + escapeHtml(snippet(note) || "No text yet.") + "</p>" +
        '<p class="note-item-meta"><span>' + formatDate(note.updatedAt) + "</span>" +
        note.collections.map(function (c) { return '<span class="chip">' + escapeHtml(c) + "</span>"; }).join("") +
        note.tags.slice(0, 3).map(function (t) { return '<span class="chip chip-plain">#' + escapeHtml(t) + "</span>"; }).join("") +
        "</p></button></li>";
    }).join("");
  }

  function renderDetail() {
    var note = selectedNote();
    var detail = els["note-detail"];
    if (state.editingId !== null) { renderEditor(); return; }
    if (!note) {
      detail.innerHTML = '<div class="detail-placeholder"><h3 class="detail-title">Your stream is quiet.</h3>' +
        "<p>Capture a thought above or import your Mem ZIP or Evernote ENEX.</p></div>";
      return;
    }
    var atts = state.attachments.filter(function (a) {
      return note.attachmentIds.indexOf(a.id) >= 0 || a.noteId === note.id;
    });
    var inTrash = !!note.deletedAt;
    detail.innerHTML =
      '<button type="button" class="button button-ghost button-small mobile-back" data-action="mobile-back">← All notes</button>' +
      '<h3 class="detail-title">' + escapeHtml(note.title) + "</h3>" +
      '<p class="detail-meta">' +
        (note.collections.length ? escapeHtml(note.collections.join(" · ")) + " · " : "") +
        "Created " + formatDate(note.createdAt) + " · Updated " + formatDate(note.updatedAt) +
        " · Source: " + escapeHtml(note.source) +
        (note.tags.length ? " · " + note.tags.map(function (t) { return "#" + escapeHtml(t); }).join(" ") : "") +
      "</p>" +
      '<div class="detail-actions">' +
        (inTrash
          ? '<button class="button button-primary button-small" data-action="restore" type="button">Restore</button>' +
            '<button class="button button-danger button-small" data-action="purge" type="button">Delete forever</button>'
          : '<button class="button button-primary button-small" data-action="edit" type="button">Edit</button>' +
            '<button class="button button-ghost button-small" data-action="pin" type="button">' + (note.pinned ? "Unpin" : "Pin") + "</button>" +
            '<button class="button button-ghost button-small" data-action="archive" type="button">' + (note.archived ? "Unarchive" : "Archive") + "</button>" +
            '<button class="button button-danger button-small" data-action="delete" type="button">Delete</button>') +
      "</div>" +
      '<div class="markdown-body">' + (renderMarkdown(note.body) || "<p><em>Empty note.</em></p>") + "</div>" +
      (atts.length
        ? "<h4>Files</h4><ul class=\"attachment-list\">" + atts.map(function (att) {
            var url = URL.createObjectURL(att.blob);
            state.objectUrls.push(url);
            return '<li><a href="' + url + '" download="' + escapeHtml(att.name) + '">' +
              escapeHtml(att.name) + "</a> (" + Math.max(1, Math.round((att.size || 0) / 1024)) + " KB)</li>";
          }).join("") + "</ul>"
        : "");
  }

  function renderEditor() {
    var note = state.editingId ? selectedNote() : null;
    els["note-detail"].innerHTML =
      '<form id="editor-form" class="editor-grid">' +
      '<label class="field"><span>Title</span>' +
      '<input id="editor-title" type="text" required value="' + escapeHtml(note ? note.title : "") + '"></label>' +
      '<div class="editor-row">' +
      '<label class="field"><span>Notebooks / collections (comma separated — a note can live in several)</span>' +
      '<input id="editor-collections" type="text" placeholder="Personal, Ideas" value="' +
        escapeHtml(note ? note.collections.join(", ") : "") + '"></label>' +
      '<label class="field"><span>Tags (comma separated)</span>' +
      '<input id="editor-tags" type="text" placeholder="work, travel" value="' +
        escapeHtml(note ? note.tags.join(", ") : "") + '"></label></div>' +
      '<label class="field"><span>Note (Markdown)</span>' +
      '<textarea id="editor-body">' + escapeHtml(note ? note.body : "") + "</textarea></label>" +
      '<div class="detail-actions">' +
      '<button class="button button-primary button-small" type="submit">Save note</button>' +
      '<button class="button button-ghost button-small" type="button" data-action="cancel-edit">Cancel</button>' +
      (note ? '<button class="button button-danger button-small" type="button" data-action="delete">Delete</button>' : "") +
      "</div></form>";
    var title = $("editor-title");
    if (title) title.focus();
    $("editor-form").addEventListener("submit", function (event) {
      event.preventDefault();
      var now = new Date().toISOString();
      var saved = normalizeNote(Object.assign({}, note || {}, {
        id: note ? note.id : newId(),
        title: $("editor-title").value,
        body: $("editor-body").value,
        collections: $("editor-collections").value.split(","),
        tags: $("editor-tags").value.split(","),
        createdAt: note ? note.createdAt : now,
        updatedAt: now,
        source: note ? note.source : "manual"
      }));
      if (!guardWrite("save changes")) return;
      store.putNote(saved).then(function () {
        state.editingId = null; state.selectedId = saved.id;
        setStatus("Saved “" + saved.title + "”.");
        return refresh();
      }).catch(reportError);
    });
  }

  function render() { renderFilters(); renderList(); renderDetail(); }
  function reportError(error) {
    setStatus("Something went wrong: " + (error && error.message ? error.message : error), true);
  }

  function updateNote(note, changes, message) {
    if (!guardWrite("make changes")) return Promise.resolve();
    var updated = normalizeNote(Object.assign({}, note, changes,
      { updatedAt: new Date().toISOString() }));
    return store.putNote(updated).then(function () {
      if (message) setStatus(message);
      return refresh();
    }).catch(reportError);
  }

  /* ---------- import ---------- */
  function base64ToBlob(base64, mime) {
    var binary = atob(base64), bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime || "application/octet-stream" });
  }

  function saveImported(notes, attachments, report) {
    var existing = {};
    liveNotes().forEach(function (n) { existing[dedupeKey(n)] = n.id; });
    var fresh = [], skipped = 0, remap = {};
    notes.forEach(function (note) {
      var key = dedupeKey(note);
      if (existing[key]) { skipped++; remap[note.id] = existing[key]; return; }
      existing[key] = note.id;
      fresh.push(note);
    });
    // Dedupe attachments too: re-import must not orphan duplicates.
    var attKeys = {};
    state.attachments.forEach(function (a) {
      attKeys[(a.noteId || "") + "|" + a.name + "|" + (a.size || 0)] = true;
    });
    attachments = attachments.filter(function (att) {
      if (att.noteId && remap[att.noteId]) att.noteId = remap[att.noteId];
      var key = (att.noteId || "") + "|" + att.name + "|" + (att.size || 0);
      if (attKeys[key]) return false;
      attKeys[key] = true;
      return true;
    });
    return store.putNotes(fresh).then(function () {
      var chain = Promise.resolve();
      attachments.forEach(function (att) {
        chain = chain.then(function () { return store.putAttachment(att); });
      });
      return chain;
    }).then(function () {
      if (fresh[0]) state.selectedId = fresh[0].id;
      state.view = "stream";
      document.querySelectorAll(".view-tab").forEach(function (tab) {
        var active = tab.dataset.view === "stream";
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", active ? "true" : "false");
      });
      var parts = ["Imported " + fresh.length + " note" + (fresh.length === 1 ? "" : "s")];
      if (attachments.length) parts.push(attachments.length + " file" + (attachments.length === 1 ? "" : "s"));
      if (skipped) parts.push(skipped + " duplicate" + (skipped === 1 ? "" : "s") + " skipped");
      if (report.encrypted) parts.push(report.encrypted + " encrypted note" +
        (report.encrypted === 1 ? "" : "s") + " flagged — decrypt in Evernote and re-export those");
      if (report.exportReport) parts.push("Mem export-report.md found — check it in your ZIP for anything Mem couldn't include");
      var totalBytes = attachments.reduce(function (sum, a) { return sum + (a.size || 0); }, 0);
      if (totalBytes > 100 * 1024 * 1024) {
        parts.push("heads-up: " + Math.round(totalBytes / 1048576) +
          " MB of attachments — free cloud storage is 1 GB total, so large Evernote libraries fill it fast; local mode or trimming big files keeps you free");
      }
      setStatus(parts.join(" · ") + ".");
      return refresh();
    });
  }

  function importMemZip(file) {
    if (typeof JSZip === "undefined") {
      return Promise.reject(new Error("ZIP library didn't load — check your connection and reload."));
    }
    return JSZip.loadAsync(file).then(function (zip) {
      var entries = Object.keys(zip.files).filter(function (path) {
        return !zip.files[path].dir && path.indexOf("__MACOSX/") !== 0 &&
          !/(^|\/)\.DS_Store$/.test(path);
      });
      var report = { encrypted: 0, exportReport: false };
      var collectionIndexes = [], noteFiles = [], attachmentFiles = [];
      entries.forEach(function (path) {
        var lower = path.toLowerCase();
        if (/(^|\/)export-report\.md$/.test(lower)) { report.exportReport = true; return; }
        if (/(^|\/)collections\//.test(lower) && /\.(md|markdown|txt)$/.test(lower)) collectionIndexes.push(path);
        else if (/\.(md|markdown)$/.test(lower)) noteFiles.push(path);
        else attachmentFiles.push(path);
      });
      var indexPromise = Promise.all(collectionIndexes.map(function (path) {
        return zip.files[path].async("string").then(function (text) {
          return parseCollectionIndex(path, text);
        });
      }));
      var notesPromise = Promise.all(noteFiles.map(function (path) {
        return zip.files[path].async("string").then(function (text) {
          var note = noteFromMarkdownFile(path, text,
            zip.files[path].date ? zip.files[path].date.toISOString() : undefined, "mem");
          note._path = path;
          return note;
        });
      }));
      var attsPromise = Promise.all(attachmentFiles.map(function (path) {
        return zip.files[path].async("blob").then(function (blob) {
          return {
            id: newId(), noteId: null, name: path.split("/").pop(),
            path: path, type: blob.type, size: blob.size, blob: blob
          };
        });
      }));
      return Promise.all([indexPromise, notesPromise, attsPromise]).then(function (all) {
        var indexes = all[0], notes = all[1], attachments = all[2];
        notes.forEach(function (note) {
          var keys = [note._path.toLowerCase(),
            note._path.split("/").pop().replace(/\.(md|markdown)$/i, "").toLowerCase(),
            note.title.toLowerCase(), slugify(note.title)];
          indexes.forEach(function (index) {
            if (index.keys.some(function (k) { return keys.indexOf(k) >= 0; })) {
              note.collections = uniqueStrings(note.collections.concat([index.name]));
            }
          });
          note.collection = note.collections[0] || "";
          attachments.forEach(function (att) {
            var escaped = att.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            var exactRef = new RegExp("(^|[^A-Za-z0-9._-])" + escaped + "([^A-Za-z0-9._-]|$)");
            if (exactRef.test(note.body)) {
              att.noteId = note.id;
              note.attachmentIds.push(att.id);
            }
          });
          delete note._path;
        });
        return saveImported(notes, attachments, report);
      });
    });
  }

  function importEnex(file) {
    return file.text().then(function (xml) {
      var parsed = parseEnex(xml, file.name);
      var attachments = [];
      parsed.notes.forEach(function (note) {
        (note.resources || []).forEach(function (res) {
          var blob = base64ToBlob(res.base64, res.mime);
          var att = { id: newId(), noteId: note.id, name: res.name,
            type: res.mime, size: blob.size, blob: blob };
          attachments.push(att);
          note.attachmentIds.push(att.id);
        });
        delete note.resources; delete note.encrypted;
      });
      return saveImported(parsed.notes, attachments,
        { encrypted: parsed.encryptedCount, exportReport: false });
    });
  }

  function importFiles(fileList) {
    if (!guardWrite("import more notes")) return;
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    setStatus("Importing " + files.length + " file" + (files.length === 1 ? "" : "s") + "…");
    var chain = Promise.resolve();
    files.forEach(function (file) {
      chain = chain.then(function () {
        var lower = file.name.toLowerCase();
        if (/\.zip$/.test(lower)) return importMemZip(file);
        if (/\.enex$/.test(lower)) return importEnex(file);
        if (/\.(md|markdown)$/.test(lower)) {
          return file.text().then(function (text) {
            return saveImported(
              [noteFromMarkdownFile(file.name, text, new Date(file.lastModified).toISOString(), "manual")],
              [], { encrypted: 0, exportReport: false });
          });
        }
        throw new Error("Unsupported file: " + file.name + " (use .zip, .enex, or .md)");
      });
    });
    chain.catch(reportError);
  }

  /* ---------- export ---------- */
  function exportZip() {
    if (!accessState().canExport) { guardWrite("export your notes"); return; }
    if (typeof JSZip === "undefined") {
      setStatus("ZIP library didn't load — check your connection and reload.", true);
      return;
    }
    var notes = liveNotes();
    if (!notes.length) { setStatus("Nothing to export yet — import or write a note first.", true); return; }
    var zip = new JSZip();
    var byId = {};
    state.attachments.forEach(function (a) { byId[a.id] = a; });
    planExport(notes, state.attachments).forEach(function (entry) {
      if (entry.content != null) zip.file(entry.path, entry.content);
      else if (byId[entry.attachmentId]) zip.file(entry.path, byId[entry.attachmentId].blob);
    });
    zip.generateAsync({ type: "blob" }).then(function (blob) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = "mindtrotter-export-" + new Date().toISOString().slice(0, 10) + ".zip";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      setStatus("Exported " + notes.length + " notes as Markdown ZIP. Yours, anytime.");
    }).catch(reportError);
  }

  /* ---------- sample notes ---------- */
  function loadSamples() {
    if (!guardWrite("add notes")) return;
    var now = Date.now();
    var samples = [
      { title: "Welcome to Mindtrotter", collections: ["Getting started"], tags: ["welcome"],
        body: "We never count your notes.\n\n- Import your **Mem ZIP** or **Evernote ENEX** above\n- Capture thoughts in the bar at the top\n- Pin what matters, archive what's done\n- Export a Markdown ZIP whenever you want\n\nYour trial library syncs to your account. Export a Markdown ZIP anytime while subscribed.",
        createdAt: new Date(now - 86400000 * 2).toISOString(), pinned: true },
      { title: "Moving from Mem checklist", collections: ["Getting started", "Migration"], tags: ["mem", "checklist"],
        body: "1. Mem → Settings → Exports → Start new export\n2. Choose My Computer, tick audio only if you want recordings\n3. Download the ZIP when ready\n4. Drop it into Mindtrotter\n5. Repeat with a final export after December 18, 2026\n\nMem Chat history isn't in the export — nobody can import that part.",
        createdAt: new Date(now - 86400000).toISOString() },
      { title: "Leaving Evernote checklist", collections: ["Migration"], tags: ["evernote", "checklist"],
        body: "1. Open the Evernote **desktop** app (export doesn't exist on Web/phone)\n2. Decrypt any encrypted notes first\n3. Right-click each notebook → Export… → ENEX, all attributes ticked\n4. Drop every .enex file into Mindtrotter at once\n\nNested tags export flat — rename child tags to Parent/Child first if the hierarchy matters.",
        createdAt: new Date(now - 3600000).toISOString() }
    ].map(function (s) {
      return normalizeNote(Object.assign(s, { updatedAt: s.createdAt, source: "manual" }));
    });
    saveImported(samples, [], { encrypted: 0, exportReport: false }).catch(reportError);
  }

  /* ---------- BYO-key AI ask ---------- */
  var AI_KEY_STORAGE = "uncounted-openai-key";
  function askNotes() {
    if (!accessState().canAccess) { guardWrite("ask your notes"); return; }
    var key = ($("ai-key-input").value || "").trim() ||
      (window.localStorage.getItem(AI_KEY_STORAGE) || "");
    var question = $("ai-question-input").value.trim();
    var answerBox = $("ai-answer");
    if (!question) { answerBox.innerHTML = "<p>Ask a question first.</p>"; return; }
    var hitsEarly = searchNotes(liveNotes().filter(function (n) { return !n.archived; }), question).slice(0, 5);
    if (backend.client && backend.user && hitsEarly.length) {
      answerBox.innerHTML = "<p>Asking your notes…</p>";
      backend.client.functions.invoke("ai-ask", { body: {
        question: question,
        excerpts: hitsEarly.map(function (h) { return { title: h.note.title, text: h.note.body.slice(0, 4000) }; })
      } }).then(function (res) {
        if (res.error || !res.data || !res.data.answer) throw new Error("unconfigured");
        answerBox.innerHTML = '<div class="answer-body">' + escapeHtml(res.data.answer) + "</div>" +
          '<p class="ask-sources">Sources: ' + hitsEarly.map(function (h, i) {
            return "[" + (i + 1) + "] " + escapeHtml(h.note.title);
          }).join(" · ") + "</p>";
      }).catch(function () {
        answerBox.innerHTML = "<p><strong>Hosted AI is opening soon.</strong> " +
          (key ? "Falling back to your own key…" :
            "Add your own OpenAI key above to ask today, or use full-text search.") + "</p>";
        if (key) askWithByoKey(key, question, hitsEarly, answerBox);
      });
      return;
    }
    if (!key) {
      answerBox.innerHTML = "<p><strong>No key, no AI — by design.</strong> Mindtrotter v1 has no AI server. " +
        "Paste your own OpenAI API key above to enable ask-your-notes, or use full-text search, which is local and free.</p>";
      return;
    }
    var hits = searchNotes(liveNotes().filter(function (n) { return !n.archived; }), question).slice(0, 5);
    if (!hits.length) {
      answerBox.innerHTML = "<p>No notes matched that question, so nothing was sent anywhere. Try different words.</p>";
      return;
    }
    var context = hits.map(function (hit, i) {
      return "[" + (i + 1) + "] " + hit.note.title + "\n" + hit.note.body.slice(0, 1200);
    }).join("\n\n---\n\n");
    answerBox.innerHTML = "<p>Asking with excerpts from " + hits.length + " note" +
      (hits.length === 1 ? "" : "s") + "…</p>";
    fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
      body: JSON.stringify({
        model: $("ai-model-input").value.trim() || "gpt-4o-mini",
        messages: [
          { role: "system", content: "Answer only from the user's note excerpts. Cite sources like [1]. If the excerpts don't answer it, say so plainly." },
          { role: "user", content: "Question: " + question + "\n\nNote excerpts:\n" + context }
        ]
      })
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error((data.error && data.error.message) || ("OpenAI returned " + res.status));
        return data;
      });
    }).then(function (data) {
      var text = data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content : "(empty answer)";
      answerBox.innerHTML = '<div class="answer-body">' + escapeHtml(text) + "</div>" +
        '<p class="ask-sources">Sources: ' + hits.map(function (hit, i) {
          return "[" + (i + 1) + "] " + escapeHtml(hit.note.title);
        }).join(" · ") + "</p>";
    }).catch(function (error) {
      answerBox.innerHTML = "<p>AI request failed: " + escapeHtml(error.message) +
        ". Your notes and key stayed in this browser; check the key/model and try again.</p>";
    });
  }

  function askWithByoKey(key, question, hits, answerBox) {
    var context = hits.map(function (hit, i) {
      return "[" + (i + 1) + "] " + hit.note.title + "\n" + hit.note.body.slice(0, 1200);
    }).join("\n\n---\n\n");
    fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
      body: JSON.stringify({
        model: $("ai-model-input").value.trim() || "gpt-4o-mini",
        messages: [
          { role: "system", content: "Answer only from the user's note excerpts. Cite sources like [1]. If the excerpts don't answer it, say so plainly." },
          { role: "user", content: "Question: " + question + "\n\nNote excerpts:\n" + context }
        ]
      })
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error((data.error && data.error.message) || ("OpenAI returned " + res.status));
        return data;
      });
    }).then(function (data) {
      var text = data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content : "(empty answer)";
      answerBox.innerHTML = '<div class="answer-body">' + escapeHtml(text) + "</div>" +
        '<p class="ask-sources">Sources: ' + hits.map(function (hit, i) {
          return "[" + (i + 1) + "] " + escapeHtml(hit.note.title);
        }).join(" · ") + "</p>";
    }).catch(function (error) {
      answerBox.innerHTML = "<p>AI request failed: " + escapeHtml(error.message) + "</p>";
    });
  }

  /* ---------- wiring ---------- */
  function applyBrand() {
    var name = (window.UNCOUNTED_CONFIG || {}).appName || "Mindtrotter";
    document.title = document.title.replace(/Mindtrotter/g, name);
    document.querySelectorAll("[data-brand-text]").forEach(function (el) {
      el.textContent = name;
    });
    var mark = document.querySelector(".brand-mark");
    if (mark && name) mark.textContent = name.charAt(0).toUpperCase();
    var brand = document.querySelector(".brand");
    if (brand) brand.setAttribute("aria-label", name + " home");
  }
  function init() {
    applyBrand();
    ["search-input", "collection-filter", "tag-filter", "sort-select"].forEach(function (id) {
      els[id].addEventListener("input", render);
      els[id].addEventListener("change", render);
    });
    document.querySelectorAll(".view-tab").forEach(function (tab) {
      tab.addEventListener("click", function () {
        state.view = tab.dataset.view;
        document.querySelectorAll(".view-tab").forEach(function (t) {
          var active = t === tab;
          t.classList.toggle("is-active", active);
          t.setAttribute("aria-selected", active ? "true" : "false");
        });
        var first = visibleNotes()[0];
        state.selectedId = first ? first.id : null;
        state.editingId = null;
        render();
      });
    });
    els["capture-form"].addEventListener("submit", function (event) {
      event.preventDefault();
      if (!guardWrite("capture new notes")) return;
      var text = els["capture-input"].value.trim();
      if (!text) return;
      var now = new Date().toISOString();
      var title = text.length > 70 ? text.slice(0, 70).trim() + "…" : text;
      var note = normalizeNote({ title: title, body: text, collections: ["Stream"],
        createdAt: now, updatedAt: now, source: "manual" });
      store.putNote(note).then(function () {
        els["capture-input"].value = "";
        state.selectedId = note.id; state.view = "stream";
        setStatus("Captured. Filing is optional — search finds everything.");
        return refresh();
      }).catch(reportError);
    });
    $("new-note-button").addEventListener("click", function () {
      if (!guardWrite("write new notes")) return;
      state.editingId = ""; state.selectedId = null; renderDetail();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    $("export-button").addEventListener("click", exportZip);
    $("sample-button").addEventListener("click", loadSamples);
    var importButton = $("import-button");
    if (importButton) importButton.addEventListener("click", function () {
      if (!guardWrite("import your Mem or Evernote library")) return;
      $("app-file-input").click();
    });
    document.querySelectorAll("[data-start-trial]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (backend.user) { showDashboard(); return; }
        promptSignup("import your library and use Mindtrotter for real");
      });
    });
    ["app-file-input"].forEach(function (id) {
      $(id).addEventListener("change", function (event) {
        importFiles(event.target.files);
        event.target.value = "";
      });
    });
    var dropzone = $("hero-dropzone");
    if (dropzone) {
      // Landing card is a demo preview now — import lives behind signup.
      dropzone.addEventListener("click", function () {
        document.getElementById("app").scrollIntoView({ behavior: "smooth" });
      });
      dropzone.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          document.getElementById("app").scrollIntoView({ behavior: "smooth" });
        }
      });
    }
    document.addEventListener("dragover", function (e) {
      e.preventDefault();
      document.body.classList.add("is-dragging-file");
    });
    document.addEventListener("dragleave", function (e) {
      if (!e.relatedTarget) document.body.classList.remove("is-dragging-file");
    });
    document.addEventListener("drop", function (e) {
      e.preventDefault();
      document.body.classList.remove("is-dragging-file");
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        importFiles(e.dataTransfer.files);
      }
    });

    els["note-list"].addEventListener("click", function (event) {
      var button = event.target.closest("[data-note-id]");
      if (!button) return;
      state.selectedId = button.dataset.noteId;
      state.editingId = null;
      if (window.innerWidth <= 760) {
        document.getElementById("app").classList.add("mobile-detail-open");
      }
      render();
    });
    els["collection-list"].addEventListener("click", function (event) {
      var button = event.target.closest("[data-collection]");
      if (!button) return;
      els["collection-filter"].value =
        els["collection-filter"].value === button.dataset.collection ? "" : button.dataset.collection;
      render();
    });
    els["tag-list"].addEventListener("click", function (event) {
      var button = event.target.closest("[data-tag]");
      if (!button) return;
      els["tag-filter"].value =
        els["tag-filter"].value === button.dataset.tag ? "" : button.dataset.tag;
      render();
    });
    els["note-detail"].addEventListener("click", function (event) {
      var button = event.target.closest("[data-action]");
      if (!button) return;
      var note = selectedNote(), action = button.dataset.action;
      if (action === "cancel-edit") { state.editingId = null; render(); return; }
      if (action === "mobile-back") {
        document.getElementById("app").classList.remove("mobile-detail-open");
        return;
      }
      if (!note) return;
      if (action === "edit") {
        if (!guardWrite("edit notes")) return;
        state.editingId = note.id; renderDetail();
      }
      else if (action === "pin") updateNote(note, { pinned: !note.pinned }, note.pinned ? "Unpinned." : "Pinned to your stream.");
      else if (action === "archive") updateNote(note, { archived: !note.archived }, note.archived ? "Back in the stream." : "Archived. Still searchable from Archive.");
      else if (action === "delete") {
        state.editingId = null;
        updateNote(note, { deletedAt: new Date().toISOString() },
          "Moved to Trash. Restore it from the Trash tab anytime.");
      } else if (action === "restore") updateNote(note, { deletedAt: null }, "Restored.");
      else if (action === "purge") {
        if (!guardWrite("delete notes")) return;
        if (!window.confirm("Delete “" + note.title + "” forever? This cannot be undone.")) return;
        var atts = state.attachments.filter(function (a) { return a.noteId === note.id; });
        var chain = Promise.resolve();
        atts.forEach(function (a) {
          chain = chain.then(function () { return store.removeAttachment(a.id); });
        });
        chain.then(function () { return store.removeNote(note.id); }).then(function () {
          state.selectedId = null;
          setStatus("Deleted forever.");
          return refresh();
        }).catch(reportError);
      }
    });

    var askPanel = $("ask-panel"), askToggle = $("ask-toggle");
    function toggleAsk(force) {
      var show = typeof force === "boolean" ? force : askPanel.hidden;
      askPanel.hidden = !show;
      askToggle.setAttribute("aria-expanded", show ? "true" : "false");
      if (show) $("ai-question-input").focus();
    }
    askToggle.addEventListener("click", function () {
      if (!accessState().canAccess) { guardWrite("ask your notes"); return; }
      toggleAsk();
    });
    $("capture-ask-button").addEventListener("click", function () {
      if (!accessState().canAccess) { guardWrite("ask your notes"); return; }
      toggleAsk(true);
    });
    if (window.localStorage.getItem(AI_KEY_STORAGE)) {
      $("ai-key-input").placeholder = "Key saved in this browser (paste to replace)";
    }
    $("ai-save-key").addEventListener("click", function () {
      var key = $("ai-key-input").value.trim();
      if (!key) { setStatus("Paste a key first.", true); return; }
      window.localStorage.setItem(AI_KEY_STORAGE, key);
      $("ai-key-input").value = "";
      $("ai-key-input").placeholder = "Key saved in this browser (paste to replace)";
      setStatus("Key saved in this browser only. Clear it anytime above.");
    });
    $("ai-clear-key").addEventListener("click", function () {
      window.localStorage.removeItem(AI_KEY_STORAGE);
      $("ai-key-input").value = "";
      $("ai-key-input").placeholder = "sk-…";
      setStatus("Key cleared from this browser.");
    });
    $("ai-ask-button").addEventListener("click", askNotes);
    $("ai-question-input").addEventListener("keydown", function (e) {
      if (e.key === "Enter") askNotes();
    });
    var mobileCapture = $("mobile-capture-link"), mobileSearch = $("mobile-search-link");
    var mobileImport = $("mobile-import-link"), mobileAccount = $("mobile-account-link");
    var mobileNotes = $("mobile-notes-link");
    if (mobileImport) mobileImport.addEventListener("click", function (e) {
      e.preventDefault();
      if (!guardWrite("import your Mem or Evernote library")) return;
      $("app-file-input").click();
    });
    if (mobileCapture) mobileCapture.addEventListener("click", function (e) {
      e.preventDefault(); window.scrollTo({ top: 0 });
      els["capture-input"].focus();
    });
    if (mobileSearch) mobileSearch.addEventListener("click", function (e) {
      e.preventDefault(); window.scrollTo({ top: 0 });
      els["search-input"].focus();
    });
    if (mobileNotes) mobileNotes.addEventListener("click", function (e) {
      e.preventDefault(); showDashboard();
    });
    if (mobileAccount) mobileAccount.addEventListener("click", function (e) {
      e.preventDefault(); openAccount();
    });
    document.querySelectorAll("[data-start-trial-link]").forEach(function (link) {
      link.addEventListener("click", function (e) {
        e.preventDefault();
        promptSignup("import your library and use Mindtrotter for real");
      });
    });


    /* ---------- trial banner + super admin ---------- */
    var loginOpen = false;
    function placeAuthPanel(inDashboard) {
      var panel = $("auth-panel");
      if (!panel) return;
      if (inDashboard) {
        var app = document.getElementById("app");
        var banner = $("trial-banner");
        if (panel.parentNode !== app) app.insertBefore(panel, banner);
      } else {
        var login = $("login-view");
        if (login && panel.parentNode !== login) login.appendChild(panel);
        panel.hidden = false;
      }
    }
    function applyAccessUI() {
      var a = accessState();
      var view = (!backend.user && loginOpen) ? "login"
        : viewForUser(backend.user, backend.profile);
      document.documentElement.classList.remove("session-pending");
      document.body.dataset.view = view;
      document.body.classList.toggle("is-signed-in",
        view === "dashboard" || view === "locked");
      document.body.classList.toggle("is-login", view === "login");
      var loginView = $("login-view");
      if (loginView) loginView.hidden = view !== "login";
      document.body.classList.toggle("is-demo", !!a.demo);
      document.body.classList.toggle("is-locked", !!a.locked);
      var demoBanner = $("demo-banner");
      if (demoBanner) demoBanner.hidden = !a.demo;
      var lock = $("lock-screen");
      if (lock) lock.hidden = !a.locked;
      var title = $("app-title");
      if (title) title.textContent = a.locked ? "Your library is locked"
        : a.demo ? "Try the demo" : "Your library";
      var eyebrow = $("app-eyebrow");
      if (eyebrow) eyebrow.textContent = a.locked ? "Trial ended"
        : a.demo ? "Demo — sample notes, nothing saves" : "Dashboard — your notes, synced";
      var headerSignout = $("header-signout");
      if (headerSignout) headerSignout.hidden = !backend.user;
      var mobileApp = $("mobile-nav-app");
      if (mobileApp) mobileApp.hidden = !backend.user;
      var brand = document.querySelector(".brand");
      if (brand) brand.setAttribute("href", backend.user ? "#/app" : "#top");
      return view;
    }
    function setHash(hash) {
      if (window.location.hash !== hash) {
        try { history.replaceState(null, "", hash); }
        catch (e) { window.location.hash = hash; }
      }
    }
    function showDashboard() {
      loginOpen = false;
      applyAccessUI();
      setHash("#/app");
      window.scrollTo({ top: 0 });
    }
    function showLanding() {
      loginOpen = false;
      applyAccessUI();
      setHash("#top");
      window.scrollTo({ top: 0 });
    }
    function showLogin(mode) {
      if (backend.user) { showDashboard(); return; }
      loginOpen = true;
      placeAuthPanel(false);
      if (mode === "signup") {
        $("auth-title").textContent = "Start your free 14-day trial";
        $("auth-copy").textContent = "Create an account — no card — for 14 days of full access: import your whole Mem or Evernote library, search it, sync it. Then Personal is $7.99/mo, locked in. We will never raise your price on you.";
      } else {
        $("auth-title").textContent = "Welcome back";
        $("auth-copy").textContent = "Sign in to your Mindtrotter dashboard — your library, exactly where you left it.";
      }
      applyAccessUI();
      setHash("#/login");
      window.scrollTo({ top: 0 });
      var email = $("auth-email");
      if (email) setTimeout(function () { email.focus(); }, 100);
    }
    window.__mtShowLogin = showLogin;
    var loginBack = $("login-back");
    if (loginBack) loginBack.addEventListener("click", showLanding);
    function openAccount() {
      /* Account opens inside the dashboard — never scrolls to demo. */
      if (!backend.user) { promptSignup("reach your library"); return; }
      showDashboard();
      placeAuthPanel(true);
      var panel = $("auth-panel");
      panel.hidden = !panel.hidden;
      window.scrollTo({ top: 0 });
    }
    function renderTrialBanner() {
      applyAccessUI();
      var banner = $("trial-banner");
      if (!banner) return;
      if (!backend.user || !backend.profile) { banner.hidden = true; return; }
      var t = trialState(backend.profile);
      if (t.status === "trial" && t.daysRemaining !== null) {
        banner.hidden = false;
        banner.className = "trial-banner";
        banner.innerHTML = "<strong>Free trial:</strong> " + t.daysRemaining +
          " day" + (t.daysRemaining === 1 ? "" : "s") +
          " left of full access. Import everything, search it all — then " +
          "Personal is $7.99/mo, the price Evernote used to charge. " +
          '<button type="button" class="button button-primary button-small" ' +
          'data-upgrade="personal" data-interval="monthly" data-migration="false">' +
          "Upgrade — Personal $7.99/mo</button>";
      } else if (t.status === "expired") {
        banner.hidden = false;
        banner.className = "trial-banner is-expired";
        banner.innerHTML = "<strong>Your 14-day trial has ended.</strong> " +
          "Your library is locked and your notes are kept safe — upgrade " +
          "to get back in: Personal $7.99/mo or Pro $9.99/mo, the price " +
          "you remember, locked in. Checkout is opening soon. " +
          '<button type="button" class="button button-primary button-small" ' +
          'data-upgrade="personal" data-interval="monthly" data-migration="false">' +
          "Upgrade — Personal $7.99/mo</button>";
      } else {
        banner.hidden = true;
      }
    }

    var adminUsers = [];
    function renderAdminVisibility() {
      var show = !!(backend.user && isAdminProfile(backend.profile));
      var toggle = $("admin-toggle"), panel = $("admin-panel");
      if (toggle) toggle.hidden = !show;
      if (panel && !show) panel.hidden = true;
      return show;
    }
    function adminStatus(message, isError) {
      var el = $("admin-status");
      if (!el) return;
      el.textContent = message || "";
      el.classList.toggle("is-error", !!isError);
    }
    function renderAdminUsers() {
      var wrap = $("admin-users");
      if (!wrap) return;
      var query = ($("admin-search").value || "").trim().toLowerCase();
      var rows = adminUsers.filter(function (u) {
        return !query || (u.email || "").toLowerCase().indexOf(query) >= 0 ||
          (u.display_name || "").toLowerCase().indexOf(query) >= 0;
      });
      if (!rows.length) {
        wrap.innerHTML = '<p class="admin-empty">No users match.</p>';
        return;
      }
      var plans = ["free", "trial", "personal", "pro", "founding", "migration"];
      wrap.innerHTML = '<div class="table-wrap"><table class="admin-table">' +
        "<thead><tr><th>Email</th><th>Plan</th><th>Status</th><th>Trial ends</th>" +
        "<th>Notes</th><th>Collections</th><th>Joined</th><th>Admin</th><th>Actions</th></tr></thead><tbody>" +
        rows.map(function (u) {
          var t = trialState(u);
          return "<tr data-user-id=\"" + u.id + "\">" +
            "<td>" + escapeHtml(u.email || "") +
              (u.display_name ? '<br><span class="admin-sub">' + escapeHtml(u.display_name) + "</span>" : "") + "</td>" +
            '<td><select data-admin-plan aria-label="Plan for ' + escapeHtml(u.email || "") + '">' +
              plans.map(function (plan) {
                return '<option value="' + plan + '"' +
                  (u.plan === plan ? " selected" : "") + ">" + plan + "</option>";
              }).join("") + "</select></td>" +
            "<td>" + escapeHtml(u.plan_status || "") +
              (t.status === "trial" && t.daysRemaining !== null
                ? '<br><span class="admin-sub">' + t.daysRemaining + "d left</span>" : "") +
              (t.status === "expired" ? '<br><span class="admin-sub">expired</span>' : "") + "</td>" +
            "<td>" + (u.trial_ends_at ? formatDate(u.trial_ends_at) : "—") + "</td>" +
            "<td>" + u.note_count + "</td><td>" + u.collection_count + "</td>" +
            "<td>" + formatDate(u.created_at) + "</td>" +
            "<td>" + (u.is_admin ? "★ admin" : "—") + "</td>" +
            '<td class="admin-actions">' +
              '<button type="button" class="button button-ghost button-small" data-admin-extend>+14d trial</button>' +
              '<button type="button" class="button button-ghost button-small" data-admin-toggle>' +
                (u.is_admin ? "Remove admin" : "Make admin") + "</button>" +
            "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    function loadAdminUsers() {
      if (!backend.client || !isAdminProfile(backend.profile)) return Promise.resolve();
      adminStatus("Loading users…");
      return backend.client.rpc("admin_user_stats").then(function (res) {
        if (res.error) throw res.error;
        adminUsers = res.data || [];
        adminStatus(adminUsers.length + " user" + (adminUsers.length === 1 ? "" : "s") + ".");
        renderAdminUsers();
      }).catch(function (error) {
        adminStatus("Couldn't load users: " + error.message, true);
      });
    }
    function adminUpdateUser(userId, patch, message) {
      return backend.client.from("profiles").update(patch).eq("id", userId)
        .then(function (res) {
          if (res.error) throw res.error;
          adminStatus(message);
          if (backend.user && userId === backend.user.id) {
            return fetchProfile().then(function () {
              renderTrialBanner(); renderAdminVisibility();
            });
          }
        }).then(loadAdminUsers)
        .catch(function (error) { adminStatus("Update failed: " + error.message, true); });
    }
    var adminToggle = $("admin-toggle");
    if (adminToggle) adminToggle.addEventListener("click", function () {
      var panel = $("admin-panel");
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        showDashboard();
        loadAdminUsers();
      }
    });
    var adminRefresh = $("admin-refresh");
    if (adminRefresh) adminRefresh.addEventListener("click", loadAdminUsers);
    var adminSearch = $("admin-search");
    if (adminSearch) adminSearch.addEventListener("input", renderAdminUsers);
    var adminWrap = $("admin-users");
    if (adminWrap) {
      adminWrap.addEventListener("change", function (event) {
        var select = event.target.closest("[data-admin-plan]");
        if (!select) return;
        var row = event.target.closest("[data-user-id]");
        var plan = select.value;
        var patch = { plan: plan };
        if (PAID_PLANS.indexOf(plan) >= 0) patch.plan_status = "active";
        else if (plan === "trial") patch.plan_status = "trialing";
        else patch.plan_status = "free";
        adminUpdateUser(row.dataset.userId, patch, "Plan set to " + plan + ".");
      });
      adminWrap.addEventListener("click", function (event) {
        var row = event.target.closest("[data-user-id]");
        if (!row) return;
        var user = adminUsers.filter(function (u) { return u.id === row.dataset.userId; })[0];
        if (!user) return;
        if (event.target.closest("[data-admin-extend]")) {
          var base = user.trial_ends_at && new Date(user.trial_ends_at) > new Date()
            ? new Date(user.trial_ends_at) : new Date();
          var ends = new Date(base.getTime() + 14 * 86400000).toISOString();
          adminUpdateUser(user.id,
            { trial_ends_at: ends, plan_status: PAID_PLANS.indexOf(user.plan) >= 0 ? "active" : "trialing" },
            "Trial extended to " + formatDate(ends) + " for " + user.email + ".");
        } else if (event.target.closest("[data-admin-toggle]")) {
          var makeAdmin = !user.is_admin;
          if (backend.user && user.id === backend.user.id && !makeAdmin) {
            adminStatus("You can't remove your own admin access here — ask another admin.", true);
            return;
          }
          if (!window.confirm((makeAdmin ? "Make " : "Remove admin from ") +
              user.email + "? Admins can see every user's email, plan, and note counts.")) return;
          adminUpdateUser(user.id, { is_admin: makeAdmin },
            user.email + (makeAdmin ? " is now an admin." : " is no longer an admin."));
        }
      });
    }

    /* ---------- auth + sync wiring ---------- */
    function setAuthStatus(message, isError) {
      var el = $("auth-status");
      el.textContent = message || "";
      el.classList.toggle("is-error", !!isError);
    }
    function renderAuthState() {
      var label = $("auth-state"), toggle = $("auth-toggle");
      var signout = $("auth-signout"), syncNote = $("sync-note");
      if (!backend.configured) {
        label.textContent = "Demo — accounts opening soon";
        toggle.textContent = "Sign in";
        syncNote.textContent = "Demo with sample notes. Start your free " +
          "14-day trial to import your real library.";
        applyAccessUI();
        return;
      }
      if (backend.user) {
        label.textContent = "Synced · " + backend.user.email;
        toggle.textContent = "Account";
        signout.hidden = false;
        $("auth-title").textContent = "You're signed in";
        $("auth-copy").textContent = "Signed in as " + backend.user.email +
          ". Notes sync to your account; this browser keeps a local cache for offline use.";
        syncNote.textContent = "Synced to your account (" + backend.user.email +
          "). Offline edits queue and sync on reconnect.";
        var plan = $("account-plan");
        if (plan) {
          var t = backend.profile ? trialState(backend.profile) : null;
          plan.hidden = false;
          plan.textContent = !t ? "Account: " + backend.user.email
            : t.status === "admin" ? "Super admin — full access, no charge."
            : t.status === "paid" ? "Paid plan — full access. Price locked in."
            : t.status === "trial" ? "Free trial" +
                (t.daysRemaining !== null ? " — " + t.daysRemaining + " day" +
                  (t.daysRemaining === 1 ? "" : "s") + " left" : "") +
                ". Full access, no card on file."
            : "Trial ended — upgrade to unlock your library.";
        }
      } else {
        var planEl = $("account-plan");
        if (planEl) planEl.hidden = true;
        label.textContent = "Demo — sample notes only";
        toggle.textContent = "Sign in";
        signout.hidden = true;
        syncNote.textContent = "Demo: click through sample notes — nothing " +
          "saves. Start your free 14-day trial (no card) to import your " +
          "Mem or Evernote library for real.";
      }
      applyAccessUI();
    }
    function afterSignIn(user, isNewSession) {
      backend.user = user;
      $("auth-panel").hidden = true;
      renderAuthState();
      showDashboard();
      return fetchProfile().then(function () {
        renderTrialBanner();
        renderAdminVisibility();
        if (accessState().locked) return { remote: -1 };
        return pullAndMerge();
      }).then(function (result) {
        renderAuthState(); renderTrialBanner(); renderAdminVisibility();
        if (accessState().locked) { showDashboard(); return refresh(); }
        if (result.remote === -1) return refresh();
        return localStore.listNotes().then(function (localNotes) {
          var localOnly = localNotes.filter(function (n) {
            return !n.deletedAt && queueIds("notes").indexOf(n.id) < 0;
          });
          var migrateFlag = "uncounted-migrated-" + user.id;
          if (isNewSession && result.remote === 0 && localOnly.length &&
              !window.localStorage.getItem(migrateFlag)) {
            var move = window.confirm("Move " + localOnly.length +
              " local note" + (localOnly.length === 1 ? "" : "s") +
              " into your account so they sync?");
            window.localStorage.setItem(migrateFlag, move ? "yes" : "no");
            if (move) {
              localOnly.forEach(function (n) { queueAdd("notes", n.id); });
              state.attachments.forEach(function (a) { queueAdd("attachments", a.id); });
            }
          }
          return flushQueue();
        });
      }).then(function () {
        setAuthStatus("Signed in. Your library is synced.");
        return refresh();
      }).catch(function () {
        setAuthStatus("Signed in, but sync couldn't reach the backend. " +
          "Your notes are safe locally and will sync on reconnect.", true);
        return refresh();
      });
    }
    $("auth-toggle").addEventListener("click", function () {
      if (backend.user) { openAccount(); return; }
      showLogin("signin");
      if (!backend.configured) {
        setAuthStatus("Accounts are opening soon — the backend isn't connected " +
          "to this build yet.", false);
      }
    });
    $("auth-form").addEventListener("submit", function (event) {
      event.preventDefault();
      if (!backend.configured) { setAuthStatus("Accounts opening soon — local mode for now.", true); return; }
      setAuthStatus("Signing in…");
      backend.client.auth.signInWithPassword({
        email: $("auth-email").value.trim(), password: $("auth-password").value
      }).then(function (res) {
        if (res.error) throw res.error;
        return afterSignIn(res.data.user, true);
      }).catch(function (error) { setAuthStatus(error.message, true); });
    });
    $("auth-signup").addEventListener("click", function () {
      if (!backend.configured) { setAuthStatus("Accounts opening soon — local mode for now.", true); return; }
      var email = $("auth-email").value.trim(), password = $("auth-password").value;
      if (!email || password.length < 6) {
        setAuthStatus("Enter an email and a password of at least 6 characters.", true);
        return;
      }
      setAuthStatus("Creating your account…");
      backend.client.auth.signUp({ email: email, password: password })
        .then(function (res) {
          if (res.error) throw res.error;
          if (res.data.session && res.data.user) return afterSignIn(res.data.user, true);
          setAuthStatus("Account created. Check your email to confirm, then sign in.");
        }).catch(function (error) { setAuthStatus(error.message, true); });
    });
    function handleSignOut() {
      if (!backend.client) return;
      backend.client.auth.signOut().then(function () {
        backend.user = null;
        backend.profile = null;
        $("auth-panel").hidden = true;
        var adminPanel = $("admin-panel");
        if (adminPanel) adminPanel.hidden = true;
        renderAuthState();
        renderTrialBanner();
        renderAdminVisibility();
        showLanding();
        setAuthStatus("Signed out. Sign in to reach your library.");
        return refresh();
      });
    }
    $("auth-signout").addEventListener("click", handleSignOut);
    var headerSignoutBtn = $("header-signout");
    if (headerSignoutBtn) headerSignoutBtn.addEventListener("click", handleSignOut);
    document.addEventListener("click", function (event) {
      var button = event.target.closest("[data-upgrade]");
      if (!button) return;
      (function () {
        var plan = button.dataset.upgrade;
        var interval = button.dataset.interval || "monthly";
        var migration = button.dataset.migration === "true";
        if (!backend.user) {
          promptSignup("upgrade and unlock your library");
          setAuthStatus("Create your free 14-day trial account first, then upgrade — so your plan attaches to your library.");
          return;
        }
        showDashboard();
        if (!backend.configured) {
          setStatus("Checkout opening soon — Personal will be $7.99/mo " +
            "($69.99/yr), Pro $9.99/mo ($99.99/yr), migration first year " +
            "half price. Your 14-day trial is free today.");
          return;
        }
        setStatus("Opening checkout…");
        backend.client.functions.invoke("stripe-checkout", {
          body: { plan: plan, interval: interval, migration: migration }
        })
          .then(function (res) {
            if (res.error || !res.data || !res.data.url) throw new Error("unconfigured");
            window.location.href = res.data.url;
          }).catch(function () {
            setStatus("Checkout opening soon — you're signed in and your " +
              "migration price will be honored when billing starts.");
          });
      })();
    });
    document.addEventListener("click", function (event) {
      var link = event.target.closest("a[data-storage-path]");
      if (!link || !link.dataset.storagePath) return;
      event.preventDefault();
      if (!backend.client || !backend.user) {
        setStatus("Sign in to download this file from your account.", true);
        return;
      }
      backend.client.storage.from("attachments")
        .createSignedUrl(link.dataset.storagePath, 3600)
        .then(function (res) {
          if (res.error || !res.data) throw res.error || new Error("no signed url");
          window.open(res.data.signedUrl, "_blank", "noopener");
        }).catch(function () { setStatus("Couldn't fetch that file right now.", true); });
    });
    window.addEventListener("online", function () { flushQueue().then(refresh); });
    renderAuthState();
    window.addEventListener("hashchange", function () {
      if (!backend.user && window.location.hash === "#/login") {
        showLogin("signin");
      } else if (backend.user && window.location.hash !== "#/app") {
        /* Signed in: landing anchors don't exist — stay on dashboard. */
        showDashboard();
      } else if (!backend.user && window.location.hash === "#/app") {
        document.getElementById("app").scrollIntoView({ behavior: "smooth" });
      }
    });
    if (backend.client) {
      backend.client.auth.getSession().then(function (res) {
        var session = res.data && res.data.session;
        if (session && session.user) return afterSignIn(session.user, false);
        applyAccessUI(); /* no session: landing */
      }).catch(function () { applyAccessUI(); });
      backend.client.auth.onAuthStateChange(function (event, session) {
        if (event === "SIGNED_OUT") {
          backend.user = null; backend.profile = null;
          $("auth-panel").hidden = true;
          renderAuthState(); renderTrialBanner(); renderAdminVisibility();
          showLanding(); refresh();
        } else if (event === "SIGNED_IN" && session && session.user &&
                   !backend.user) {
          afterSignIn(session.user, true);
        }
      });
    } else {
      applyAccessUI();
    }

    refresh().then(function () {
      if (accessState().demo) {
        setStatus("Demo mode: sample notes only, nothing saves. Start your free 14-day trial to import your real library.");
      } else if (!liveNotes().length && !accessState().locked) {
        setStatus("Welcome. Import your Mem ZIP or Evernote ENEX, load sample notes, or capture a thought.");
      }
    }).catch(function (error) {
      setStatus("Could not open local storage (IndexedDB): " + error.message +
        ". Try a non-private browser window.", true);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
