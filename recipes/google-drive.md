# Google Docs in a Drive folder

Each conversation becomes a Google Doc in one folder of your Drive, where anything that reads
your Drive (a search, an assistant) can find it. During a schedule, the Docs go into a subfolder
named after it ("Trade Expo 2027").

There is no Google API key involved. A small script of yours runs inside your Google account and
receives the conversations; the router can only add and update Docs in that one folder, and can't
read or list anything.

## 1. The script

At [script.google.com](https://script.google.com) make a new project and paste this over `Code.gs`.
Replace `PUT-A-LONG-RANDOM-TOKEN-HERE` with a token of your own (`openssl rand -hex 32` makes one);
the script refuses to work until you have.

```js
// Receives conversations from bee-router and turns each into a Google Doc in one Drive folder.
const TOKEN = "PUT-A-LONG-RANDOM-TOKEN-HERE";
const FOLDER_NAME = "Bee conversations";

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return reply_({ ok: false, error: "not JSON" }); }
  // A token copied from the instructions is one everybody knows.
  if (TOKEN.indexOf("PUT-") === 0 || TOKEN.length < 20) return reply_({ ok: false, error: "set a long random TOKEN in the script first" });
  if (!req || typeof req.token !== "string" || req.token !== TOKEN) return reply_({ ok: false, error: "unauthorized" });
  if (req.ping) return reply_({ ok: true, folder: folder_().getUrl() });

  const id = String(req.id || "").replace(/[^0-9A-Za-z_-]/g, "");
  if (!id) return reply_({ ok: false, error: "missing id" });

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const props = PropertiesService.getScriptProperties();
    const key = "doc:" + id;
    const known = props.getProperty(key);
    if (req.delete) {
      if (!known) return reply_({ ok: true, deleted: false });
      try {
        const f = DriveApp.getFileById(known);
        if (!f.isTrashed()) f.setTrashed(true);
      } catch (err) {}
      props.deleteProperty(key);
      return reply_({ ok: true, deleted: true });
    }
    const title = String(req.title || "Bee conversation " + id).slice(0, 200);
    const targetFolder = targetFolder_(req.subfolder);

    if (known) {
      try {
        const existingFile = DriveApp.getFileById(known);
        if (!existingFile.isTrashed()) {
          // A retry gets the Doc that is already there. A resend from the console (force) rewrites it in place.
          if (!req.force) return reply_({ ok: true, url: existingFile.getUrl(), existed: true });
          const existingDoc = DocumentApp.openById(known);
          const body = existingDoc.getBody();
          body.clear();
          render_(body, req.blocks || []);
          existingDoc.saveAndClose();
          existingFile.setName(title);
          existingFile.moveTo(targetFolder);
          return reply_({ ok: true, url: existingFile.getUrl(), updated: true });
        }
      } catch (err) {}
    }

    const doc = DocumentApp.create(title);
    render_(doc.getBody(), req.blocks || []);
    doc.saveAndClose();
    const file = DriveApp.getFileById(doc.getId());
    file.moveTo(targetFolder);
    props.setProperty(key, doc.getId());
    return reply_({ ok: true, url: file.getUrl() });
  } finally {
    lock.releaseLock();
  }
}

/** blocks: [{ type: "title" | "meta" | "heading" | "kv" | "text" | "bullet" | "line", text, label, who }] */
function render_(body, blocks) {
  const first = body.getParagraphs()[0];
  let usedFirst = false;
  const para = (text) => {
    if (!usedFirst) { usedFirst = true; first.setText(text); return first; }
    return body.appendParagraph(text);
  };
  blocks.forEach(function (b) {
    const text = String(b.text || "");
    if (b.type === "title") para(text).setHeading(DocumentApp.ParagraphHeading.TITLE);
    else if (b.type === "heading") para(text).setHeading(DocumentApp.ParagraphHeading.HEADING2);
    else if (b.type === "meta") para(text).setHeading(DocumentApp.ParagraphHeading.NORMAL).editAsText().setItalic(true).setForegroundColor("#666666");
    else if (b.type === "bullet") {
      usedFirst = true;
      body.appendListItem(text).setGlyphType(DocumentApp.GlyphType.BULLET);
    } else if (b.type === "kv") {
      usedFirst = true;
      const label = String(b.label || "") + ": ";
      const li = body.appendListItem(label + text).setGlyphType(DocumentApp.GlyphType.BULLET);
      if (label.length > 2) li.editAsText().setBold(0, label.length - 1, true);
    } else if (b.type === "line") {
      const who = String(b.who || "unknown") + ": ";
      const p = para(who + text).setHeading(DocumentApp.ParagraphHeading.NORMAL);
      p.editAsText().setBold(0, who.length - 1, true);
    } else para(text).setHeading(DocumentApp.ParagraphHeading.NORMAL);
  });
}

function folder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty("folderId");
  if (id) { try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) {} }
  const found = DriveApp.getRootFolder().getFoldersByName(FOLDER_NAME);
  const f = found.hasNext() ? found.next() : DriveApp.getRootFolder().createFolder(FOLDER_NAME);
  props.setProperty("folderId", f.getId());
  return f;
}

function targetFolder_(subfolderName) {
  const root = folder_();
  const clean = String(subfolderName || "").replace(/[\\/]+/g, " - ").trim().slice(0, 100);
  if (!clean) return root;
  const found = root.getFoldersByName(clean);
  while (found.hasNext()) {
    const sub = found.next();
    if (!sub.isTrashed()) return sub;
  }
  return root.createFolder(clean);
}

function reply_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
```

## 2. Deploy it

**Deploy › New deployment**, type **Web app**, execute as **Me**, who has access **Anyone**.
Allow the access it asks for and copy the web app URL.

"Anyone" means the address needs no Google sign-in, which a program can't do. Every request still
has to carry the token, which only your router has. (A Google Workspace whose administrator
doesn't allow this won't offer "Anyone"; then this recipe isn't available in that account.)

If you change the script later, deploy it again as a new version of the same deployment, so the
address stays the same.

## 3. The router

The quick way is the **Google Docs** preset. It writes the destination shown below and asks for
the two values. In the console, open **Destinations**, select **Add a destination**, pick **Google
Docs**, paste the web app URL and the token, and tick the routes that should send to it. Or in a
terminal:

```sh
bee-router destination add drive --preset google-docs
bee-router destination set drive --route Work
```

The first command asks for the web app address and the token, and shows neither as you type. They
are kept in `.env` as `DRIVE_WEBAPP_URL` and `DRIVE_TOKEN`. The second says which route sends to
it: use a route of yours.

Started from the `work-and-personal` example? Then `drive` is already there and only its two
values are missing. Fill them in under **Destinations** in the console, or:

```sh
bee-router secret set DRIVE_WEBAPP_URL
bee-router secret set DRIVE_TOKEN
```

By hand, it is this. In `.env`:

```
DRIVE_WEBAPP_URL=https://script.google.com/macros/s/.../exec
DRIVE_TOKEN=the token you put in the script
```

In the config:

```json
"drive": {
  "type": "webhook",
  "url": "${DRIVE_WEBAPP_URL}",
  "body": {
    "token": "${DRIVE_TOKEN}",
    "id": "{{id}}",
    "title": "{{doc.title}}",
    "blocks": "{{doc.blocks}}",
    "subfolder": "{{doc.subfolder}}",
    "force": "{{resend}}"
  },
  "response": { "ok": "ok", "error": "error", "link": "url" },
  "check": { "body": { "ping": true, "token": "${DRIVE_TOKEN}" }, "detail": "folder" },
  "delete": { "body": { "delete": true, "token": "${DRIVE_TOKEN}", "id": "{{id}}" } }
}
```

The token travels in the body because a script like this can't read request headers.

Then:

```sh
bee-router check            # "drive ... answers: https://drive.google.com/drive/folders/..."
bee-router test --sample --deliver --to drive
```

The Doc's link shows on the item in the console. Sending a conversation again from the console
rewrites its Doc in place; an automatic retry never makes a second one.

## Notes

- The title is "2027-02-07 · Topic", with the kind's `titlePrefix` in front when there is one.
- Only want the summary in Drive? Add `"transcript": false` to the destination.
- The script remembers each Doc by the `id` it was sent. If you also send todos, voice notes or
  daily summaries here, write `"id": "{{type}}-{{id}}"`, so a todo and a conversation with the
  same number don't share a Doc.
- The Docs belong to the account that deployed the script. For a work account, deploy it there
  and send only your work route to it.
