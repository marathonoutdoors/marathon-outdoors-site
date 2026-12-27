// The Google Apps Script mailer (apps-script/Code.gs), run here with stand-ins for Gmail, Sheets and Drive,
// so we know it works before it's deployed to a Google account.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

test.beforeEach(({}, info) => test.skip(info.project.name !== 'chrome-laptop', 'no browser needed; run once'));

// sessions: what the pretend Stripe knows, { id: {...} }. ready: false = "setup" was never run.
function loadMailer({ sessions = {}, ready = true } = {}) {
  const sent = [], rows = [], files = [], asked = [], triggers = [];
  const props = ready ? { STRIPE_KEY: 'rk_test_fake', START: '1000' } : {};
  const sheet = {
    appendRow: (r) => rows.push(r), setFrozenRows: () => {},
    getRange: (r) => ({ setValues: ([v]) => { rows[r - 1] = v; } }),
  };
  const iter = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; };
  const live = () => files.filter((f) => !f.trashed);
  const folder = {
    getId: () => 'folder-1',
    createFile: (name, text) => {
      const f = { name, text, trashed: false, created: new Date(), setTrashed: (t) => { f.trashed = t; }, getDateCreated: () => f.created,
        getBlob: () => ({ getDataAsString: () => text }) };
      files.push(f); return f;
    },
    getFilesByName: (n) => iter(live().filter((f) => f.name === n)),
    getFiles: () => iter(live()),
  };
  const answer = (code, body) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
  const ctx = {
    console: { log: () => {}, error: () => {} },
    MailApp: { sendEmail: (o) => { if (ctx.mailDown) throw new Error('mail is down'); sent.push(o); }, getRemainingDailyQuota: () => 100 },
    Utilities: {
      base64Decode: (b) => [...Buffer.from(b, 'base64')],
      newBlob: (bytes, type, name) => ({ bytes, type, name }),
    },
    SpreadsheetApp: {
      create: () => ({ getId: () => 'sheet-1', getSheets: () => [sheet] }),
      openById: () => ({ getSheets: () => [sheet] }),
    },
    DriveApp: { createFolder: () => folder, getFolderById: () => folder },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    ScriptApp: {
      getProjectTriggers: () => triggers, deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => triggers.push({ getHandlerFunction: () => fn }) }) }) }),
    },
    UrlFetchApp: {
      fetch: (url, o) => {
        asked.push(url);
        if (o.headers.Authorization !== 'Bearer rk_test_fake') return answer(401, { error: { message: 'Invalid API key' } });
        const id = (url.match(/sessions\/(\w+)$/) || [])[1];
        if (id) return sessions[id] ? answer(200, sessions[id]) : answer(404, { error: { message: 'No such checkout session' } });
        return answer(200, { data: Object.values(sessions).filter((x) => x.status === 'complete'), has_more: false });
      },
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ setMimeType: () => JSON.parse(t) }) },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8'), ctx);
  const post = (body) => ctx.doPost({ postData: { contents: JSON.stringify(body) } });
  const back = (id) => post({ action: 'paid', session_id: id });      // the customer returns from Stripe
  return { post, back, sent, rows, ctx, props, held: live, asked, triggers };
}
const session = (id, more = {}) => ({ [id]: {
  id, status: 'complete', payment_status: 'paid', amount_total: 15000, livemode: true, client_reference_id: 'MO-TEST1',
  customer_details: { name: 'Pat Doe', email: 'pat@example.com', phone: null }, ...more } });
const S1 = 'cs_live_aaaaaaaaaaaaaaaaaaaa1', S2 = 'cs_live_bbbbbbbbbbbbbbbbbbbb2';

const REQUEST = {
  stage: 'awaiting-payment', _subject: 'Quote request: Pat Doe ($10,500–$12,000)', _replyto: 'pat@example.com', reference: 'MO-TEST1',
  name: 'Pat Doe', phone: '919-555-0199', email: 'pat@example.com', zip: '27511', projects: 'patio',
  sizes: 'Patio · 320 sq ft', material: 'Concrete pavers', slope: 'flat', access: 'wide',
  estimate: '$10,500 – $12,000', budgetFit: 'Yes, works', budget: 'not given', path: 'Booking', notes: 'Gate is 4 ft <wide> & "tight"',
  photos: '2 attached', _honey: '',
  photoFiles: [
    { name: 'backyard.jpg', type: 'image/jpeg', data: Buffer.from('fake-jpeg-1').toString('base64') },
    { name: 'side.jpg', type: 'image/jpeg', data: Buffer.from('fake-jpeg-2').toString('base64') },
  ],
};

test('BEFORE payment: the request is held and Tom gets no email', () => {
  const m = loadMailer({ sessions: session(S1, { status: 'open', payment_status: 'unpaid' }) });
  expect(m.post(REQUEST)).toEqual({ ok: true, held: true });
  m.ctx.checkPayments();
  expect(m.back(S1)).toEqual({ ok: true, paid: false });     // came back without paying
  expect(m.sent).toHaveLength(0);
  expect(m.rows).toHaveLength(0);
  expect(m.held()).toHaveLength(1);
});

test('AFTER payment: Tom gets one email that says PAID, with every detail, the photos and reply-to the customer', () => {
  const m = loadMailer({ sessions: session(S1) });
  m.post(REQUEST);
  expect(m.sent).toHaveLength(0);
  expect(m.back(S1)).toEqual({ ok: true, paid: true });
  expect(m.sent).toHaveLength(1);
  const e = m.sent[0];
  expect(e.to).toBe(vm.runInContext('SEND_TO', m.ctx));
  expect(e.replyTo).toBe('pat@example.com');
  expect(e.subject).toBe('PAID $150: Pat Doe booked a consultation');
  expect(e.attachments.map((a) => a.name)).toEqual(['backyard.jpg', 'side.jpg']);
  expect(Buffer.from(e.attachments[0].bytes).toString()).toBe('fake-jpeg-1');
  for (const v of ['PAID $150 (confirmed by Stripe)', 'MO-TEST1', '919-555-0199', '27511', '$10,500 – $12,000']) expect(e.htmlBody).toContain(v);
  expect(m.held(), 'held copy removed').toHaveLength(0);
});

test('the customer paid but closed the tab: the 10-minute check still emails Tom', () => {
  const m = loadMailer({ sessions: session(S1) });
  m.post(REQUEST);
  m.ctx.checkPayments();
  expect(m.sent.map((e) => e.subject)).toEqual(['PAID $150: Pat Doe booked a consultation']);
});

test('the same payment never emails Tom twice', () => {
  const m = loadMailer({ sessions: session(S1) });
  m.post(REQUEST);
  m.back(S1); m.back(S1); m.ctx.checkPayments(); m.ctx.checkPayments();
  expect(m.sent).toHaveLength(1);
});

test('a made-up payment is ignored: only Stripe can say it was paid', () => {
  const m = loadMailer();
  m.post({ ...REQUEST, payment: 'PAID $150' });
  expect(m.back('cs_live_madeup123').ok).toBe(false);        // Stripe has never heard of it
  expect(m.back('../customers')).toEqual({ ok: true, paid: false });
  expect(m.back('')).toEqual({ ok: true, paid: false });
  expect(m.sent).toHaveLength(0);
});

test('if the email fails, the request is kept and tried again', () => {
  const m = loadMailer({ sessions: session(S1) });
  m.post(REQUEST);
  m.ctx.mailDown = true;
  expect(m.back(S1).ok).toBe(false);
  expect(() => m.ctx.checkPayments()).toThrow(/mail is down/);   // Google then warns the script's owner
  expect(m.held()).toHaveLength(1);
  m.ctx.mailDown = false;
  m.ctx.checkPayments();
  expect(m.sent).toHaveLength(1);
});

test('the customer goes Back and fixes their phone before paying: Tom gets the newest version only', () => {
  const m = loadMailer({ sessions: session(S1) });
  m.post(REQUEST);
  m.post({ ...REQUEST, phone: '919-555-0123' });
  expect(m.held()).toHaveLength(1);
  m.back(S1);
  expect(m.sent).toHaveLength(1);
  expect(m.sent[0].htmlBody).toContain('919-555-0123');
});

test('a payment with no waiting request (paid twice) still reaches Tom', () => {
  const m = loadMailer({ sessions: { ...session(S1), ...session(S2) } });
  m.post(REQUEST);
  m.ctx.checkPayments();
  expect(m.sent).toHaveLength(2);
  expect(m.sent[1].htmlBody).toContain('second payment');
});

test('Stripe payments that did not come from the website are left alone', () => {
  const m = loadMailer({ sessions: session(S1, { client_reference_id: null }) });
  m.ctx.checkPayments();
  expect(m.sent).toHaveLength(0);
});

test('a test-mode payment is clearly labelled as not real money', () => {
  const id = 'cs_test_ccccccccccccccccccc3';
  const m = loadMailer({ sessions: session(id, { livemode: false }) });
  m.post(REQUEST); m.back(id);
  expect(m.sent[0].subject).toMatch(/^TEST, no real money: PAID \$150/);
});

test('"send my info, no fee" is emailed right away and marked as not paid', () => {
  const m = loadMailer();
  expect(m.post({ ...REQUEST, stage: 'no-fee' })).toEqual({ ok: true });
  expect(m.sent[0].subject).toBe('No fee, over budget: Pat Doe');
  expect(m.sent[0].htmlBody).toContain('NOT a paid booking');
  expect(m.held()).toHaveLength(0);
});

test('not set up yet: bookings are refused (so nobody pays unseen), and "setup" makes it ready', () => {
  const m = loadMailer({ ready: false });
  expect(m.post(REQUEST).ok).toBe(false);
  expect(m.ctx.doGet().ok).toBe(false);
  expect(() => m.ctx.setup()).toThrow(/STRIPE_KEY is missing/);
  m.props.STRIPE_KEY = 'rk_test_fake';
  m.ctx.setup(); m.ctx.setup();
  expect(m.triggers, 'one 10-minute check, even if setup runs twice').toHaveLength(1);
  expect(m.ctx.doGet().ok).toBe(true);
  expect(m.post(REQUEST)).toEqual({ ok: true, held: true });
});

test('requests never paid are deleted after 30 days', () => {
  const m = loadMailer();
  m.post(REQUEST);
  m.post({ ...REQUEST, reference: 'MO-NEW' });
  m.held()[0].created = new Date(Date.now() - 31 * 86400e3);
  m.ctx.checkPayments();
  expect(m.held().map((f) => f.name)).toEqual(['MO-NEW.json']);
});

test('customer text is shown safely in the email (no HTML injection)', () => {
  const m = loadMailer({ sessions: session(S1) });
  m.post({ ...REQUEST, name: 'Pat <b>Doe</b>' }); m.back(S1);
  expect(m.sent[0].htmlBody).toContain('Gate is 4 ft &lt;wide&gt; &amp; &quot;tight&quot;');
  expect(m.sent[0].htmlBody).not.toContain('<wide>');
  expect(m.sent[0].htmlBody).not.toContain('<b>Doe');
});

test('logs each paid request as a row in a Google Sheet (header row created once)', () => {
  const m = loadMailer({ sessions: { ...session(S1), ...session(S2, { client_reference_id: 'MO-TEST2' }) } });
  m.post(REQUEST);
  m.post({ ...REQUEST, reference: 'MO-TEST2' });
  m.back(S1); m.back(S2);
  expect(m.rows).toHaveLength(3);                       // header + 2 requests
  expect(m.rows[0][0]).toBe('Received');
  expect(m.rows[0]).toContain('Project address');
  expect(m.rows[0].at(-1)).toBe('Payment');
  expect(m.rows[1]).toContain('MO-TEST1');
  expect(m.rows[1].at(-1)).toMatch(/^PAID \$150/);
  expect(m.rows[2]).toContain('MO-TEST2');
});

test('a bot that filled the honeypot gets "ok" but nothing is emailed or logged', () => {
  const m = loadMailer();
  expect(m.post({ ...REQUEST, _honey: 'http://spam.example' })).toEqual({ ok: true });
  expect(m.sent).toHaveLength(0);
  expect(m.held()).toHaveLength(0);
});

test('a request missing name, phone or email is refused', () => {
  const m = loadMailer();
  expect(m.post({ ...REQUEST, phone: '' }).ok).toBe(false);
  expect(m.sent).toHaveLength(0);
});

test('only the first 5 photos are attached', () => {
  const m = loadMailer({ sessions: session(S1) });
  const photoFiles = Array.from({ length: 8 }, (_, i) => ({ name: `p${i}.jpg`, type: 'image/jpeg', data: 'AAAA' }));
  m.post({ ...REQUEST, photoFiles });
  m.back(S1);
  expect(m.sent[0].attachments).toHaveLength(5);
});

test('a garbled request returns a clear error instead of crashing', () => {
  const m = loadMailer();
  const r = m.ctx.doPost({ postData: { contents: 'not json' } });
  expect(r.ok).toBe(false);
});
