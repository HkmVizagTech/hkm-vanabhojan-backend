const { startDb, stopDb, clearDb, adminHeader, createEvent } = require('./helpers');
const Candidate = require('../src/models/Candidate');
const ScheduledSend = require('../src/models/ScheduledSend');
const whatsapp = require('../src/services/whatsapp.service');
const { tick } = require('../src/jobs/scheduledSends');

jest.mock('../src/config/env', () => {
  const real = jest.requireActual('../src/config/env');
  return { ...real, integrations: { ...real.integrations, whatsapp: true } };
});

beforeAll(startDb);
afterAll(stopDb);

let event;
let spy;
beforeEach(async () => {
  await clearDb();
  const created = await createEvent(await adminHeader());
  event = created._id || created.id;
  spy = jest.spyOn(whatsapp, 'sendReminder').mockResolvedValue({ ok: true });
});
afterEach(() => spy.mockRestore());

const person = (name, overrides = {}) =>
  Candidate.create({ name, whatsappNumber: '919876543210', paymentAmount: 49, paymentStatus: 'Paid', adminAction: 'Accepted', gender: 'Male', event, ...overrides });

const schedule = (overrides = {}) =>
  ScheduledSend.create({
    _id: 'reminder-test',
    event,
    runAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 3 * 3600 * 1000),
    timeText: '8:45 AM',
    ...overrides,
  });

describe('scheduled reminder', () => {
  it('sends only to people who are paid AND accepted, with the report time, and never twice', async () => {
    await person('Accepted One');
    await person('Accepted Two', { whatsappNumber: '919876543211' });
    await person('Rejected', { adminAction: 'Rejected', whatsappNumber: '919876543212' });
    await person('Waiting For ID', { adminAction: null, whatsappNumber: '919876543213' });
    await person('Refunded', { paymentStatus: 'Refunded', adminAction: 'Refunded', whatsappNumber: '919876543214' });
    await person('Pending', { paymentStatus: 'Pending', adminAction: null, whatsappNumber: '919876543215' });
    await schedule();

    await tick();
    expect(spy.mock.calls.map(([c]) => c.name).sort()).toEqual(['Accepted One', 'Accepted Two']);
    expect(spy.mock.calls.every(([, time]) => time === '8:45 AM')).toBe(true);
    expect(await ScheduledSend.findById('reminder-test')).toMatchObject({ status: 'done', sent: 2, failed: 0 });

    spy.mockClear();
    await tick(); // another minute passes: nothing is sent again
    expect(spy).not.toHaveBeenCalled();
  });

  it('waits until the planned time and does not send after it has expired', async () => {
    await person('Accepted One');
    await schedule({ runAt: new Date(Date.now() + 3600 * 1000) });
    await tick();
    expect(spy).not.toHaveBeenCalled();

    await ScheduledSend.updateOne({ _id: 'reminder-test' }, { runAt: new Date(Date.now() - 7200 * 1000), expiresAt: new Date(Date.now() - 1000) });
    await tick();
    expect(spy).not.toHaveBeenCalled();
  });

  it('retries the people who failed and does not message the ones who already got it', async () => {
    await person('Works');
    await person('Flaky', { whatsappNumber: '919876543211' });
    spy.mockImplementation(async c => (c.name === 'Flaky' ? { ok: false, error: 'provider hiccup' } : { ok: true }));
    await schedule();

    await tick();
    expect(await ScheduledSend.findById('reminder-test')).toMatchObject({ status: 'pending', sent: 1, failed: 1 });

    spy.mockClear();
    spy.mockResolvedValue({ ok: true });
    await ScheduledSend.updateOne({ _id: 'reminder-test' }, { runAt: new Date(Date.now() - 1000) }); // the retry delay has passed
    await tick();
    expect(spy.mock.calls.map(([c]) => c.name)).toEqual(['Flaky']);
    expect(await ScheduledSend.findById('reminder-test')).toMatchObject({ status: 'done', sent: 2 });
  });

  it('stops early when the provider rejects everything (template not approved) and tries again later', async () => {
    for (let i = 0; i < 8; i++) await person(`P${i}`, { whatsappNumber: `91987654400${i}` });
    spy.mockResolvedValue({ ok: false, error: 'Template vb_reminder is not approved yet' });
    await schedule();
    await tick();
    expect(spy).toHaveBeenCalledTimes(5); // gave up after five failures in a row instead of hammering the provider
    expect(await ScheduledSend.findById('reminder-test')).toMatchObject({ status: 'pending', sent: 0 });
  });
});
