import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectAttention, isInformationalReceipt, isOneTimeCodeMessage, isOptionalFeedbackRequest } from '../app/server/detectors.mjs';
import { openDatabase, ThreadmarkStore } from '../app/server/store.mjs';

// All texts are synthetic, modelled on the shapes of messages users marked "Not relevant".

test('payment processor and shop confirmations are receipts, not payment items', () => {
  const receipts = [
    'Confirmare de plata\n\nStimate client,\n\nPlata dumneavoastra initiata prin formularul online pentru factura Exemplu la data 2026-01-05 a fost aprobata. Suma: 40,00 RON.',
    'Confirmare comanda online www.exemplu.ro\n\nPlata dumneavoastra - online aferenta facturii Exemplu este in curs de procesare. Total de plata: 40,00 RON',
    'Confirmare înregistrare comandă #100200\n\nÎți mulțumim pentru comandă. Total: 99,90 Lei',
    'Confirmare plata pentru comanda #100200\n\nPlata online a fost acceptată. Total 99,90 Lei',
    'Confirmare plata www.exemplu.ro\n\nVa confirmam ca plata dumneavoastra a fost autorizata.\n\nTotal de plata: 12,00 RON',
    'Plata acceptata - comanda 4242\n\nAvem o veste buna, plata de 75,32 RON a fost aprobata.',
    'Plati inregistrate - confirmare plati\n\nStimate client, am inregistrat plata facturii de 120,00 RON.',
    'Verificați statusul plății (12345)\n\nAm înregistrat plata dumneavoastră de 50,00 RON. Vom transfera plata către destinatar in maxim 1 zi lucrătoare.',
  ];
  for (const text of receipts) {
    assert.equal(isInformationalReceipt(text), true, text.split('\n')[0]);
    assert.equal(detectAttention({ text }).some((item) => item.type === 'payment'), false, text.split('\n')[0]);
  }
});

test('real bills and explicit requests are still payment items', () => {
  for (const text of [
    'Factura ta Exemplu e aici\n\nValoare: 135,85 lei. Data scadentă: 20.01.2026.',
    'Data scadenței facturii a fost depășită\n\nTe rugăm să achiți factura de 126,49 lei.',
    'Confirmare comanda #55\n\nPlata ramburs: vă rog plătiți 80,00 RON curierului.',
  ]) {
    assert.equal(detectAttention({ text }).some((item) => item.type === 'payment'), true, text.split('\n')[0]);
  }
});

test('satisfaction surveys and login codes are recognised', () => {
  for (const text of ['Cât de mulțumit ai fost de experiența cu Magazin?', 'Ce părere aveți despre achiziția dumneavoastră?', 'Recomanzi Magazin?',
    'Ai 5 minute? Spune-ne sincer ce îți place.', 'How did we do? Rate your order.']) assert.equal(isOptionalFeedbackRequest(text), true, text);
  for (const text of ['Confirm your email address\n\nEnter the following code: 123456', '492977 este codul tău de logare', 'Your one-time passcode for Service',
    'Confirmă adresa de email — Exemplu']) assert.equal(isOneTimeCodeMessage(text), true, text);
  for (const text of ['Poți să-mi trimiți formularul semnat până vineri?', 'Please review the attached contract and reply by Monday.']) {
    assert.equal(isOptionalFeedbackRequest(text) || isOneTimeCodeMessage(text), false, text);
  }
});

test('repeated "Not relevant" on a Gmail sender quiets that kind of item until marked useful', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'threadmark-learned-'));
  const db = openDatabase(directory);
  try {
    const store = new ThreadmarkStore(db);
    const inbox = { id: 'gmail:label:INBOX', name: 'Inbox', kind: 'gmail_label' };
    store.upsertGmailSources([inbox]);
    store.selectGmailSource(inbox.id, true);
    let n = 0;
    const send = (sender, key = 'jev-monitor-parcel', details = {}) => store.ingestMessage({
      id: `learned-${n += 1}`, sourceId: inbox.id, sourceName: inbox.name, sourceKind: inbox.kind, senderId: sender,
      senderName: 'Synthetic courier', text: `Parcel ${n} is waiting in the locker.`, sentAt: new Date(Date.now() + n * 1000).toISOString(),
    }, [{ type: 'reminder', key, title: 'Deliveries', confidence: 0.9, amountMinor: null, currency: null, eventAt: null, notify: true, details: { detector: 'jev', monitorId: 'parcel', ...details } }], { includeLocal: false }).items[0];
    const courier = 'gmail:sender:synthetic-courier';
    store.setItemFeedback(send(courier).id, { feedback: 'not_relevant' });
    const afterOne = send(courier);
    assert.notEqual(afterOne.details.attentionTriage?.disposition, 'promotional');
    store.setItemFeedback(afterOne.id, { feedback: 'not_relevant' });

    const quiet = send(courier);
    assert.equal(quiet.details.attentionTriage.disposition, 'promotional');
    assert.equal(quiet.details.attentionTriage.learnedFromFeedback.notRelevant, 2);
    assert.equal(quiet.notify, false);
    assert.notEqual(send('gmail:sender:someone-else').details.attentionTriage?.disposition, 'promotional');
    assert.notEqual(send(courier, 'jev-reply-needed').details.attentionTriage?.disposition, 'promotional');

    store.setItemFeedback(quiet.id, { feedback: 'useful' });
    assert.notEqual(send(courier).details.attentionTriage?.disposition, 'promotional');
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('learned quieting never applies to WhatsApp or to payment safety warnings', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'threadmark-learned-safe-'));
  const db = openDatabase(directory);
  try {
    const store = new ThreadmarkStore(db);
    const inbox = { id: 'gmail:label:INBOX', name: 'Inbox', kind: 'gmail_label' };
    store.upsertGmailSources([inbox]);
    store.selectGmailSource(inbox.id, true);
    let n = 0;
    const sendPayment = (iban, safetyAlerts) => store.ingestMessage({
      id: `safe-${n += 1}`, sourceId: inbox.id, sourceName: inbox.name, sourceKind: inbox.kind, senderId: 'gmail:sender:synthetic-biller',
      senderName: 'Synthetic biller', text: `Pay 10 RON to ${iban}.`, sentAt: new Date(Date.now() + n * 1000).toISOString(),
    }, [{ type: 'payment', key: 'payment', title: 'Payment', confidence: 0.9, amountMinor: 1000, currency: 'RON', eventAt: null, details: { iban, ...(safetyAlerts ? { safetyAlerts } : {}) } }], { includeLocal: false }).items[0];
    store.setItemFeedback(sendPayment('RO00TEST0000000000000001').id, { feedback: 'not_relevant' });
    store.setItemFeedback(sendPayment('RO00TEST0000000000000001').id, { feedback: 'not_relevant' });
    assert.equal(sendPayment('RO00TEST0000000000000001').details.attentionTriage.disposition, 'promotional');
    const flagged = sendPayment('RO00TEST0000000000000002', ['Jev recommends verifying this payment request']);
    assert.notEqual(flagged.details.attentionTriage?.disposition, 'promotional');

    const id = '15550100009@s.whatsapp.net';
    store.upsertContacts([{ id, name: 'Synthetic contact' }]);
    store.selectContact(id, true);
    const sendChat = () => store.ingestMessage({ id: `chat-${n += 1}`, sourceId: id, sourceName: 'Synthetic contact', sourceKind: 'contact', senderId: id, text: 'Adu formularul mâine.', sentAt: new Date().toISOString() },
      [{ type: 'reminder', key: 'jev-reminder', title: 'Reminder', confidence: 0.9, amountMinor: null, currency: null, eventAt: null, details: { detector: 'jev' } }], { includeLocal: false }).items[0];
    store.setItemFeedback(sendChat().id, { feedback: 'not_relevant' });
    store.setItemFeedback(sendChat().id, { feedback: 'not_relevant' });
    assert.notEqual(sendChat().details.attentionTriage?.disposition, 'promotional');
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
