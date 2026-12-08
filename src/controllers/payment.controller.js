const Candidate = require('../models/Candidate');
const payments = require('../services/payment.service');
const paymentAudit = require('../services/paymentAudit.service');
const candidates = require('../services/candidate.service');
const { handleWebhook } = require('../services/webhook.service');
const ApiError = require('../utils/ApiError');
const logger = require('../utils/logger');
const { PAYMENT_STATUS, REGISTRATION_URL } = require('../config/constants');
const { env, integrations } = require('../config/env');

const summary = c => ({
  name: c.name,
  email: c.email,
  paymentStatus: c.paymentStatus,
  paymentId: c.paymentId,
  orderId: c.orderId,
  paymentAmount: c.paymentAmount,
});

exports.createOrder = async (req, res) => {
  // A student must upload their ID, which only the multipart route carries.
  if (req.body.formData.collegeOrWorking === 'College') throw ApiError.badRequest('Student ID card is required');
  const order = await payments.createOrder({ formData: req.body.formData });
  // The key id is public. Sending it from the server means checkout always uses the key that created the order.
  res.json({ ...order, keyId: env.RAZORPAY_KEY_ID });
};

exports.createOrderWithFile = async (req, res) => {
  const { formData } = req.body;
  if (formData.collegeOrWorking === 'College' && !req.file) {
    throw ApiError.badRequest('Student ID card is required');
  }
  const order = await payments.createOrder({ formData, file: req.file });
  // The key id is public. Sending it from the server means checkout always uses the key that created the order.
  res.json({ ...order, keyId: env.RAZORPAY_KEY_ID });
};

exports.verifyPayment = async (req, res) => {
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;
  if (!payments.verifyCheckoutSignature({ orderId, paymentId, signature })) {
    return res.status(400).json({ status: 'fail', message: 'Payment verification failed' });
  }
  const candidate = await Candidate.findOne({ orderId });
  if (!candidate) return res.status(404).json({ status: 'fail', message: 'Candidate not found' });

  const { candidate: result, changed } = await payments.markPaid(candidate._id, { paymentId, source: 'manual' });
  res.json({ message: changed ? 'success' : 'Already Registered', candidate: summary(result) });
};

/** Where to send the person after Razorpay's redirect checkout: the site they paid from, if it is one of ours. */
const returnSite = to => {
  const ours = env.CORS_ORIGINS.split(',').map(o => o.trim().replace(/\/+$/, '')).filter(o => /^https?:\/\//.test(o));
  const wanted = String(to || '').replace(/\/+$/, '');
  if (ours.includes(wanted)) return wanted;
  return ours.find(o => o.startsWith('https://')) || REGISTRATION_URL.replace(/\/+$/, '');
};

/**
 * Return leg of Razorpay's redirect checkout, the fallback the site uses when the checkout window cannot open in a
 * browser (blocked script, strict privacy settings). Razorpay POSTs the result here; we confirm it and send the person
 * back to the thank-you page. The webhook and the background check still confirm the payment if this step is missed.
 */
exports.paymentReturn = async (req, res) => {
  const site = returnSite(req.query.to);
  const body = req.body || {};
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = body;
  if (orderId && paymentId && signature && payments.verifyCheckoutSignature({ orderId, paymentId, signature })) {
    const candidate = await Candidate.findOne({ orderId });
    if (candidate) {
      await payments
        .markPaid(candidate._id, { paymentId, source: 'manual' })
        .catch(err => logger.warn({ err, orderId }, 'payment return: could not mark paid, the webhook or background check will'));
    }
    return res.redirect(303, `${site}/thankyou/${encodeURIComponent(paymentId)}`);
  }
  const reason = body.error?.description || body['error[description]'] || 'The payment was not completed.';
  logger.info({ orderId: body.error?.metadata?.order_id, reason }, 'payment return: not paid');
  return res.redirect(303, `${site}/?payment=failed&reason=${encodeURIComponent(reason)}`);
};

/** Razorpay server-to-server webhook. `req.body` is the raw Buffer (see app.js). */
exports.webhook = async (req, res) => {
  if (!integrations.razorpayWebhook) throw new ApiError(500, 'Webhook secret not configured');
  const signature = req.headers['x-razorpay-signature'];
  if (!signature) throw ApiError.badRequest('No signature provided');
  if (!payments.verifyWebhookSignature(req.body, signature)) throw ApiError.badRequest('Invalid signature');

  let body;
  try {
    body = JSON.parse(req.body.toString('utf8'));
  } catch {
    throw ApiError.badRequest('Malformed JSON body');
  }
  const result = await handleWebhook(body);
  logger.debug(result, 'webhook');
  res.json({ status: 'ok', ...result });
};

exports.paymentStatus = async (req, res) => {
  const candidate = await candidates.paymentStatusFor(req.params.id);
  res.json({ success: true, status: 'success', candidate });
};

exports.verifyImmediately = async (req, res) => {
  const { orderId, paymentId } = req.body;
  const candidate = await Candidate.findOne(orderId ? { orderId } : { paymentId });
  if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found' });

  const outcome = await payments.reconcileCandidate(candidate, 'immediate_verification');
  const verified = outcome.candidate.paymentStatus === PAYMENT_STATUS.PAID;
  res.json({
    success: verified,
    message: verified ? 'Payment verified and updated successfully' : 'Payment not found or not captured yet',
    candidate: summary(outcome.candidate),
  });
};

exports.checkPending = async (req, res) => {
  const limit = Number(req.query.limit) || undefined;
  const result = await payments.reconcilePending({ limit, source: 'manual_check' });
  res.json({
    status: 'success',
    message: `Checked ${result.totalChecked} pending payments, updated ${result.totalUpdated}`,
    ...result,
  });
};

exports.audit = async (req, res) => {
  res.json({ status: 'success', ...(await paymentAudit.audit({ event: req.query.event })) });
};

exports.forceCheck = async (req, res) => {
  const candidate = await candidates.findOrFail(req.params.candidateId);
  if (!candidate.orderId) throw ApiError.badRequest('No order ID found for this candidate');
  const outcome = await payments.reconcileCandidate(candidate, 'manual_verification');
  res.json({
    status: outcome.candidate.paymentStatus === PAYMENT_STATUS.PAID ? 'success' : 'pending',
    message:
      outcome.status === 'updated'
        ? 'Payment verified and updated successfully'
        : outcome.status === 'already_paid'
          ? 'Payment already confirmed'
          : 'Payment is still pending or failed',
    candidate: outcome.candidate,
  });
};
