const Candidate = require('../models/Candidate');
const logger = require('../utils/logger');
const qrDelivery = require('./qrDelivery.service');
const { PAYMENT_STATUS, ADMIN_ACTIONS } = require('../config/constants');
const ApiError = require('../utils/ApiError');
const { escapeRegex } = require('../utils/text');
const payments = require('./payment.service');
const events = require('./event.service');
const whatsapp = require('./whatsapp.service');

const findOrFail = async id => {
  const candidate = await Candidate.findById(id);
  if (!candidate) throw ApiError.notFound('Candidate not found');
  return candidate;
};

/** Resolves the `event` query value to a Mongo filter: an id, "all", or (omitted) the current event. */
async function eventFilter(event) {
  if (event === 'all') return {};
  if (event) return { event };
  const current = await events.getCurrent();
  return current ? { event: current._id } : {};
}

const nameWords = name => String(name).toLowerCase().split(/[^a-z0-9\u0900-\u0dff]+/i).filter(Boolean);
// An initial ("B") matches any word starting with it ("Balaka"); a full word must match exactly.
const wordMatches = (a, b) => a === b || (a.length === 1 && b.startsWith(a)) || (b.length === 1 && a.startsWith(b));

/** Same person spelled differently: "B.Sanjana joshitha" and "Sanjana joshitha Balaka". Needs two matching words, so relatives sharing a surname stay apart. */
function sameName(x, y) {
  const [short, long] = [nameWords(x), nameWords(y)].sort((m, n) => m.length - n.length);
  if (!short.length) return false;
  if (short.length === long.length && short.every((w, i) => w === long[i])) return true;
  return short.length >= 2 && short.every(w => long.some(l => wordMatches(w, l)));
}
const phoneKey = c => `${c.event}|${c.whatsappNumber}`;

/**
 * The registrations an admin sees. Someone whose payment failed and then succeeded has two rows; the leftover
 * Pending/Failed attempts of a person who has since paid are hidden (kept in the database so a late payment on
 * an old order can still be matched and refunded).
 */
async function list(filter) {
  const rows = await Candidate.find(filter).select('-razorpayPaymentData').sort({ registrationDate: -1 });
  const { paymentStatus: _ignored, ...scope } = filter;
  const paidRows = await Candidate.find({ ...scope, paymentStatus: { $in: [PAYMENT_STATUS.PAID, PAYMENT_STATUS.REFUNDED] } }).select('event whatsappNumber name');
  const paidBy = new Map();
  paidRows.forEach(c => paidBy.set(phoneKey(c), [...(paidBy.get(phoneKey(c)) || []), c.name]));
  const leftover = c =>
    (c.paymentStatus === PAYMENT_STATUS.FAILED || c.paymentStatus === PAYMENT_STATUS.PENDING) &&
    (paidBy.get(phoneKey(c)) || []).some(name => sameName(name, c.name));
  return rows.filter(c => !leftover(c));
}

/** Public payment-status lookup used by the thank-you page; exposes only what that page shows. */
async function paymentStatusFor(id) {
  let candidate = await Candidate.findOne({ $or: [{ paymentId: id }, { orderId: id }] });
  if (!candidate) throw ApiError.notFound('Candidate not found');

  // Still pending but Razorpay may already have captured it (webhook delayed): settle it now.
  if (candidate.paymentStatus === PAYMENT_STATUS.PENDING) {
    try {
      candidate = (await payments.reconcileCandidate(candidate, 'manual_verification')).candidate || candidate;
    } catch {
      /* Razorpay unreachable: report the stored status */
    }
  }

  return {
    name: candidate.name,
    email: candidate.email,
    paymentStatus: candidate.paymentStatus,
    paymentFailureReason: candidate.paymentFailureReason,
    orderId: candidate.orderId,
    paymentId: candidate.paymentId,
    paymentDate: candidate.paymentDate,
    paymentAmount: candidate.paymentAmount,
    collegeOrWorking: candidate.collegeOrWorking,
    paymentMethod: candidate.paymentMethod,
  };
}

/**
 * The entry QR of one paid registration, for an admin to show or resend when someone loses theirs.
 * An online student's QR is only available once their ID is approved.
 */
async function qrFor(id) {
  const candidate = await findOrFail(id);
  if (candidate.paymentStatus !== PAYMENT_STATUS.PAID) throw ApiError.badRequest('Payment is not completed: no QR for this registration');
  if (qrDelivery.needsIdVerification(candidate) && candidate.adminAction !== ADMIN_ACTIONS.ACCEPTED) {
    throw ApiError.badRequest("Approve the student's ID first: the QR is issued after approval");
  }
  const { ensureToken } = require('./attendance.service'); // lazy: attendance.service depends on this module
  return ensureToken(candidate);
}

async function sendQr(id) {
  const candidate = await qrFor(id);
  const outcome = await qrDelivery.deliverPass(candidate);
  return { candidate: await Candidate.findById(candidate._id), outcome };
}

/** Only students have an ID to approve; working professionals get their QR automatically when they pay. */
const assertStudent = candidate => {
  if (candidate.collegeOrWorking !== 'College') throw ApiError.badRequest('Only student registrations are approved or rejected');
};

async function accept(id) {
  const candidate = await findOrFail(id);
  assertStudent(candidate);
  Object.assign(candidate, { adminAction: ADMIN_ACTIONS.ACCEPTED, adminActionDate: new Date() });
  await candidate.save();
  await whatsapp.notifyAccepted(candidate);
  if (candidate.paymentStatus === PAYMENT_STATUS.PAID && qrDelivery.needsIdVerification(candidate)) await qrDelivery.deliverPass(candidate);
  return candidate;
}

/**
 * Rejects a registration, tells the person, and refunds an online payment (the rejected message promises it).
 * A refund problem never undoes the rejection: the admin can retry the refund from the candidate.
 * Resolves to { candidate, refund: 'processed' | 'failed' | 'skipped', refundError? }.
 */
async function reject(id) {
  const candidate = await findOrFail(id);
  assertStudent(candidate);
  Object.assign(candidate, { adminAction: ADMIN_ACTIONS.REJECTED, adminActionDate: new Date() });
  await candidate.save();
  await whatsapp.notifyRejected(candidate);

  const refundable = candidate.paymentStatus === PAYMENT_STATUS.PAID && candidate.paymentMethod !== 'Cash' && candidate.paymentId;
  if (!refundable) return { candidate, refund: 'skipped' };
  try {
    await payments.refund(candidate);
    // payments.refund marks the action as Refunded; keep the reason visible as Rejected.
    candidate.adminAction = ADMIN_ACTIONS.REJECTED;
    await candidate.save();
    return { candidate, refund: 'processed' };
  } catch (error) {
    logger.error({ candidateId: candidate._id, err: error.message }, 'Refund after rejection failed');
    return { candidate, refund: 'failed', refundError: error.message };
  }
}

async function refund(id) {
  return payments.refund(await findOrFail(id));
}

async function update(id, changes) {
  const candidate = await Candidate.findByIdAndUpdate(id, { $set: changes }, { new: true, runValidators: true });
  if (!candidate) throw ApiError.notFound('Candidate not found');
  return candidate;
}

async function remove(id) {
  const candidate = await Candidate.findByIdAndDelete(id);
  if (!candidate) throw ApiError.notFound('Candidate not found');
  await Candidate.deleteMany({ groupLeadId: candidate._id }); // the family came with this payment
  return candidate;
}

async function removeByName(name) {
  const result = await Candidate.deleteMany({ name: { $regex: escapeRegex(name), $options: 'i' } });
  return result.deletedCount;
}

/** Bulk reminder to every paid registration with a valid number. Sequential to respect provider limits. */
/**
 * Who a reminder goes to: people whose payment is confirmed AND whose registration has been accepted. That leaves out rejected people
 * (still waiting for a refund) and students whose ID is not approved yet (they have no QR). Family members share the payer's number
 * and are covered by the payer's message.
 */
const reminderAudience = scope => ({ paymentStatus: PAYMENT_STATUS.PAID, adminAction: ADMIN_ACTIONS.ACCEPTED, groupLeadId: null, ...scope });

async function sendReminders(time) {
  // Current edition only: last year's attendees must not get this year's reminder.
  const paid = await Candidate.find(reminderAudience(await eventFilter()));
  const results = [];
  for (const candidate of paid) {
    const outcome = await whatsapp.sendReminder(candidate, time);
    results.push({ user: candidate.name, number: candidate.whatsappNumber, status: outcome.ok ? 'sent' : 'failed', ...(outcome.ok ? {} : { error: outcome.error }) });
  }
  return { total: paid.length, valid: results.filter(r => r.status === 'sent').length, results };
}

module.exports = { qrFor, sendQr, eventFilter, findOrFail, list, paymentStatusFor, accept, reject, refund, update, remove, removeByName, sendReminders, reminderAudience };
