/**
 * Marathon Outdoors: consultation-request mailer (Google Apps Script)
 *
 * Tom gets ONE email per booking, and only after Stripe confirms the $150 was paid (changed 12/27):
 *   1. The customer fills in their contact info. The website sends it here and it is HELD (a file in the Google Drive
 *      folder "Marathon Outdoors – waiting for payment"). Nobody is emailed.
 *   2. The customer pays on Stripe. This script asks Stripe "was this really paid?". If yes, it emails the request
 *      (yard photos attached, Reply-To = the customer) to SEND_TO, adds a row to the "Marathon Outdoors – Quote Requests"
 *      Google Sheet, and removes the held file.
 *   It checks the moment the customer lands back on the website, and again every 10 minutes, so a customer who closes
 *   the tab right after paying is not missed.
 * Requests that are never paid are deleted after 30 days.
 * The one email without a payment: visitors who say the price is over budget and tap "Send my info to Tom" (no fee).
 *
 * SETUP (about 10 minutes, once):
 *   1. Go to https://script.google.com → New project. Name it "Marathon Outdoors quote mailer".
 *   2. Delete what's in Code.gs and paste this whole file. Check SEND_TO below. Click Save.
 *   3. Stripe key: in Stripe → Developers → API keys → Create restricted key. Give it ONE permission: Checkout Sessions = Read.
 *      Then here: Project Settings (gear) → Script properties → Add: name STRIPE_KEY, value = that key (starts with rk_).
 *      Never paste the key into this file, the website or a chat. Test-mode link = test key; live link = live key.
 *   4. In the editor, choose "setup" in the function menu and click Run. Allow the permissions (email, Drive, Sheets,
 *      connect to Stripe, run on a timer). The log should say "Ready".
 *      ("Google hasn't verified this app" → Advanced → Go to project. It's your own script.)
 *   5. Deploy → New deployment → gear icon → "Web app".   Execute as: Me   Who has access: Anyone
 *   6. Copy the Web app URL (ends in /exec) and put it in data/site.json → "formEndpoint".
 *
 * UPDATING this code later: paste, Save, then Deploy → Manage deployments → edit (pencil) → Version: New version → Deploy.
 * The /exec URL stays the same. Changing Stripe accounts: replace STRIPE_KEY, then run "setup" again.
 * Open the /exec URL in a browser any time to see whether it's ready.
 */

const SEND_TO = 'johnpaulmack1@gmail.com';          // Tom's inbox once testing is done: MarathonOutdoorsNC@gmail.com
const SHEET_NAME = 'Marathon Outdoors – Quote Requests';
const HOLD_FOLDER = 'Marathon Outdoors – waiting for payment';
const HOLD_DAYS = 30;                                // unpaid requests are deleted after this many days
const LOOK_BACK_DAYS = 3;                            // how far back the 10-minute check looks for payments
const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 6 * 1024 * 1024;             // per photo, after the website shrinks it (usually ~300 KB)

// Rows of the email/sheet, in order: [field name sent by the website, label Tom sees]
const FIELDS = [
  ['reference', 'Reference'], ['name', 'Name'], ['phone', 'Phone'], ['email', 'Email'],
  ['address', 'Project address'], ['zip', 'ZIP'],
  ['projects', 'Projects'], ['sizes', 'Sizes'], ['material', 'Material'], ['slope', 'Slope'], ['access', 'Machine access'],
  ['estimate', 'Estimate shown'], ['budgetFit', 'Budget fit'], ['budget', 'Budget'], ['path', 'Next step'],
  ['notes', 'Notes'], ['photos', 'Photos'],
  ['payment', 'Payment'],                            // filled in by this script from Stripe, never by the website
];

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    // Spam trap: real visitors never fill the hidden "_honey" field. Pretend it worked.
    if (data._honey) return reply({ ok: true });

    // The customer just came back from Stripe. We don't take the browser's word for it: Stripe is asked.
    if (data.action === 'paid') return reply({ ok: true, paid: confirmSession(String(data.session_id || '')) });

    if (!data.name || !data.email || !data.phone) return reply({ ok: false, message: 'Missing name, email or phone.' });
    delete data.payment;                             // only Stripe can say a request is paid
    photoBlobs(data);                                // a broken or huge photo is refused now, not after the customer pays

    // "Send my info to Tom" (over budget, no fee): there's no payment to wait for.
    if (data.stage === 'no-fee' || (!data.stage && /^Over budget/.test(data.path || ''))) {
      data.payment = 'No fee (over budget, asked Tom to reach out)';
      emailTom(data, `No fee, over budget: ${data.name}`, 'NOT a paid booking. This visitor said the price is over budget and asked you to reach out if you can help.');
      return reply({ ok: true });
    }
    hold(data);
    return reply({ ok: true, held: true });
  } catch (err) {
    console.error(err);
    return reply({ ok: false, message: String(err.message || err) });
  }
}

// Visiting the /exec URL in a browser shows this, so you can check the deployment is up and set up.
function doGet() {
  const p = PropertiesService.getScriptProperties();
  return p.getProperty('STRIPE_KEY') && p.getProperty('START')
    ? reply({ ok: true, message: 'Marathon Outdoors quote mailer is running. Tom is emailed after payment.' })
    : reply({ ok: false, message: 'NOT READY: add STRIPE_KEY in Script properties, then run "setup". See the top of Code.gs.' });
}

// ---------- run once by hand ----------
function setup() {
  stripe('checkout/sessions?limit=1');               // stops here with Stripe's message if the key is missing or wrong
  holdFolder();
  ScriptApp.getProjectTriggers().forEach((t) => { if (t.getHandlerFunction() === 'checkPayments') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkPayments').timeBased().everyMinutes(10).create();
  PropertiesService.getScriptProperties().setProperty('START', String(Math.floor(Date.now() / 1000)));   // ignore older payments
  console.log(`Ready. Paid bookings will be emailed to ${SEND_TO}. (${MailApp.getRemainingDailyQuota()} emails left today)`);
}

// ---------- 1. hold the request until it's paid ----------
function hold(data) {
  const p = PropertiesService.getScriptProperties();
  // Better to stop the customer here ("please call") than to let them pay and have Tom never hear about it.
  if (!p.getProperty('STRIPE_KEY') || !p.getProperty('START')) throw new Error('Mailer is not set up yet.');
  if (!/^MO-[A-Z0-9]+$/.test(data.reference || '')) throw new Error('Missing reference.');
  const old = heldFiles(data.reference);
  holdFolder().createFile(`${data.reference}.json`, JSON.stringify(data), 'application/json');
  old.forEach((f) => f.setTrashed(true));            // customer went Back and changed something: keep the newest only
}

function holdFolder() {
  const p = PropertiesService.getScriptProperties();
  const id = p.getProperty('HOLD_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  const folder = DriveApp.createFolder(HOLD_FOLDER);
  p.setProperty('HOLD_FOLDER_ID', folder.getId());
  return folder;
}

function heldFiles(reference) {
  const out = [], it = holdFolder().getFilesByName(`${reference}.json`);
  while (it.hasNext()) out.push(it.next());
  return out;
}

// ---------- 2. ask Stripe, then email Tom ----------
function stripe(path) {
  const key = PropertiesService.getScriptProperties().getProperty('STRIPE_KEY');
  if (!key) throw new Error('STRIPE_KEY is missing: Project Settings → Script properties.');
  const r = UrlFetchApp.fetch(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${key}` }, muteHttpExceptions: true });
  const body = JSON.parse(r.getContentText());
  if (r.getResponseCode() !== 200) throw new Error(`Stripe: ${(body.error && body.error.message) || r.getResponseCode()}`);
  return body;
}

// The customer is back on the website: check that one payment right away. Returns true if Stripe says it's paid.
function confirmSession(id) {
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(id)) return false;
  return handlePaid(stripe(`checkout/sessions/${id}`));
}

// Runs every 10 minutes: catches customers who paid but never came back to the website.
// If it fails (for example the Stripe key was deleted), Google emails the script's owner a failure notice.
function checkPayments() {
  const start = Number(PropertiesService.getScriptProperties().getProperty('START') || 0);
  const since = Math.max(start, Math.floor(Date.now() / 1000) - LOOK_BACK_DAYS * 86400);
  let page = '', list, failed = null;
  do {
    list = stripe(`checkout/sessions?limit=100&status=complete&created%5Bgte%5D=${since}${page}`);
    // One bad request must not stop the others from reaching Tom.
    list.data.forEach((s) => { try { handlePaid(s); } catch (err) { console.error(s.id, err); failed = err; } });
    page = list.data.length ? `&starting_after=${list.data[list.data.length - 1].id}` : '';
  } while (list.has_more && page);
  deleteOldHolds();
  if (failed) throw failed;
}

// Email Tom about one Stripe checkout, once. Safe to call again and again for the same payment.
function handlePaid(session) {
  const reference = String(session.client_reference_id || '');
  if (session.payment_status !== 'paid' || !/^MO-[A-Z0-9]+$/.test(reference)) return false;
  const lock = LockService.getScriptLock();          // the website and the 10-minute check may arrive together
  lock.waitLock(30000);
  try {
    const p = PropertiesService.getScriptProperties();
    const done = JSON.parse(p.getProperty('DONE') || '[]');
    const mark = session.id.slice(-16);
    if (done.indexOf(mark) >= 0) return true;        // Tom already has this one

    const amount = `$${(session.amount_total / 100).toFixed(2).replace(/\.00$/, '')}`;
    const test = session.livemode === false ? 'TEST, no real money: ' : '';
    const files = heldFiles(reference);
    const who = session.customer_details || {};
    const data = files.length ? JSON.parse(files[0].getBlob().getDataAsString())
      // Paid, but no held request (for example they paid twice). Tom must still hear about the money.
      : { reference, name: who.name || 'Unknown', email: who.email || '', phone: who.phone || '',
          notes: 'Payment received, but no request is waiting under this reference. It may be a second payment: check earlier emails with the same reference.' };
    data.payment = `${test}PAID ${amount} (confirmed by Stripe)`;
    if (files.length) data.path = 'Text the customer to set up a quick call and the visit';
    emailTom(data, `${test}PAID ${amount}: ${data.name} booked a consultation`,
      `${test}${data.name} paid the ${amount} consultation fee. Confirmed by Stripe.`);

    done.push(mark);
    p.setProperty('DONE', JSON.stringify(done.slice(-300)));
    files.forEach((f) => f.setTrashed(true));
    return true;
  } finally { lock.releaseLock(); }
}

function deleteOldHolds() {
  const cutoff = Date.now() - HOLD_DAYS * 86400 * 1000, it = holdFolder().getFiles();
  while (it.hasNext()) { const f = it.next(); if (f.getDateCreated().getTime() < cutoff) f.setTrashed(true); }
}

// ---------- the email and the sheet ----------
function photoBlobs(data) {
  return (data.photoFiles || []).slice(0, MAX_PHOTOS).map((p, i) => {
    const bytes = Utilities.base64Decode(p.data);
    if (bytes.length > MAX_PHOTO_BYTES) throw new Error('Photo too large.');
    return Utilities.newBlob(bytes, p.type || 'image/jpeg', p.name || `photo-${i + 1}.jpg`);
  });
}

function emailTom(data, subject, headline) {
  const photos = photoBlobs(data);
  const rows = FIELDS.map(([k, label]) =>
    `<tr><td style="padding:6px 12px;background:#f2f2f0;font-weight:bold;vertical-align:top">${label}</td>` +
    `<td style="padding:6px 12px;white-space:pre-wrap">${esc(data[k])}</td></tr>`).join('');
  const mail = {
    to: SEND_TO,
    name: 'Marathon Outdoors website',
    subject: String(subject).slice(0, 200),
    htmlBody: `<p style="font:bold 18px Arial,sans-serif">${esc(headline)}</p>` +
      `<p>Reply to this email to reach the customer.</p>` +
      `<table style="border-collapse:collapse;font:14px Arial,sans-serif">${rows}</table>`,
    attachments: photos,
  };
  if (data.email) mail.replyTo = data.email;
  MailApp.sendEmail(mail);
  // The email is what matters: a problem with the sheet must not make Tom get the same email again.
  try { logRow(data, photos.length); } catch (err) { console.error('Sheet not updated:', err); }
}

function logRow(data, photoCount) {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('SHEET_ID');
  let sheet;
  const header = ['Received'].concat(FIELDS.map(([, label]) => label));
  if (id) {
    sheet = SpreadsheetApp.openById(id).getSheets()[0];
    // Keep the header row in step with FIELDS (e.g. "Project address" was added 12/10).
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
  } else {
    const ss = SpreadsheetApp.create(SHEET_NAME);
    props.setProperty('SHEET_ID', ss.getId());
    sheet = ss.getSheets()[0];
    sheet.appendRow(header);
    sheet.setFrozenRows(1);
  }
  sheet.appendRow([new Date()].concat(FIELDS.map(([k]) => (k === 'photos' ? photoCount : data[k] || ''))));
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
