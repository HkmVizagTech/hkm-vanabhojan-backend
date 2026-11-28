const cron = require('node-cron');
const { integrations } = require('../config/env');
const Candidate = require('../models/Candidate');
const ScheduledSend = require('../models/ScheduledSend');
const candidates = require('../services/candidate.service');
const whatsapp = require('../services/whatsapp.service');
const logger = require('../utils/logger');

const STALE_MS = 3 * 60 * 1000; // a run that has not reported in for this long is taken over (the server restarted mid-send)
const RETRY_MS = 3 * 60 * 1000; // wait this long before trying the people who failed
const MAX_ATTEMPTS = 200; // with the 3-minute wait this keeps trying until the send expires, which covers a template that Meta approves late
const GIVE_UP_AFTER_FAILURES_IN_A_ROW = 5; // the provider or the template is the problem, not the people

let task = null;
let running = false;

const claim = now =>
  ScheduledSend.findOneAndUpdate(
    {
      kind: 'reminder',
      runAt: { $lte: now },
      expiresAt: { $gt: now },
      $or: [{ status: 'pending' }, { status: 'running', heartbeatAt: { $lt: new Date(now.getTime() - STALE_MS) } }],
    },
    { $set: { status: 'running', heartbeatAt: now }, $inc: { attempts: 1 } },
    { sort: { runAt: 1 }, new: true }
  );

/** Sends one scheduled reminder to everyone who has not had it yet. Resolves to { sent, failed, aborted }. */
async function runReminder(job) {
  const rows = await Candidate.find({ ...candidates.reminderAudience({ event: job.event }), reminderKey: { $ne: job._id } }).select('_id name whatsappNumber event');
  let sent = 0;
  let failed = 0;
  let inARow = 0;
  for (const candidate of rows) {
    const outcome = await whatsapp.sendReminder(candidate, job.timeText);
    if (outcome.ok) {
      sent += 1;
      inARow = 0;
      await Candidate.updateOne({ _id: candidate._id }, { $set: { reminderKey: job._id } });
    } else {
      failed += 1;
      inARow += 1;
      if (inARow >= GIVE_UP_AFTER_FAILURES_IN_A_ROW) return { sent, failed, aborted: true, error: outcome.error };
    }
    if ((sent + failed) % 20 === 0) await ScheduledSend.updateOne({ _id: job._id }, { $set: { heartbeatAt: new Date() } });
  }
  return { sent, failed, aborted: false };
}

async function tick() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const job = await claim(now);
    if (!job) return;
    logger.info({ job: job._id, attempt: job.attempts }, 'Scheduled reminder started');

    const result = integrations.whatsapp ? await runReminder(job) : { sent: 0, failed: 0, aborted: true, error: 'WhatsApp is not configured' };
    const total = job.sent + result.sent;
    const finished = !result.aborted && result.failed === 0;
    const giveUp = job.attempts >= MAX_ATTEMPTS || Date.now() + RETRY_MS >= job.expiresAt.getTime();
    const done = finished || giveUp;
    await ScheduledSend.updateOne(
      { _id: job._id },
      {
        $set: {
          status: done ? 'done' : 'pending',
          runAt: done ? job.runAt : new Date(Date.now() + RETRY_MS),
          sent: total,
          failed: result.failed,
          ...(done ? { finishedAt: new Date() } : {}),
          ...(result.error ? { note: `Last error: ${result.error}` } : {}),
        },
      }
    );
    logger.info({ job: job._id, sent: total, failed: result.failed, aborted: result.aborted, done }, 'Scheduled reminder pass finished');
  } catch (error) {
    logger.error({ err: error.message }, 'Scheduled sends failed');
  } finally {
    running = false;
  }
}

function startScheduledSends() {
  task = cron.schedule('* * * * *', tick); // every minute; a query that finds nothing is cheap
  logger.info('Scheduled sends started');
}

const stopScheduledSends = () => task?.stop();

module.exports = { startScheduledSends, stopScheduledSends, tick };
